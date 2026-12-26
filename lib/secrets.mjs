import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const GEMINI_STREAM_ENDPOINT_RE = /\/models\/[^/]+:streamGenerateContent$/;

/**
 * Validate a target API base URL. Allows http/https only, rejects embedded credentials,
 * URL fragments, and query strings (except ?alt=sse on full Gemini streaming endpoints).
 */
export function validateBaseUrl(raw) {
  if (typeof raw !== "string") {
    throw new Error("Base URL is required");
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("Base URL contains invalid characters");
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid Base URL format");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Base URL must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("Base URL must not include embedded credentials");
  }
  if (url.hash || trimmed.includes("#")) {
    throw new Error("Base URL must not include a fragment");
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const isGeminiStreamEndpoint = GEMINI_STREAM_ENDPOINT_RE.test(cleanPath);
  if (url.search) {
    if (!(isGeminiStreamEndpoint && url.search === "?alt=sse")) {
      throw new Error("Base URL must not include a query string (except ?alt=sse on Gemini streaming endpoints)");
    }
  } else if (trimmed.includes("?")) {
    throw new Error("Base URL must not include a query string");
  }
  return trimmed.replace(/\/+$/, "");
}

export function validateEnvVarName(name) {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name.trim())) {
    throw new Error("Environment variable name must match ^[A-Za-z_][A-Za-z0-9_]*$");
  }
  return name.trim();
}

export function cleanApiKey(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^Bearer\s+/i, "");
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function runPowerShellWithStdin(script, stdinText) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    {
      input: stdinText,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    },
  );
  if (res.error) {
    throw new Error(`DPAPI helper failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`DPAPI helper exited ${res.status}: ${(res.stderr || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

function runPowerShellWithStdinAsync(script, stdinText, timeoutMs = 10_000) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    let child;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } catch (err) {
      finish(new Error(`DPAPI helper failed: ${err.message}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(new Error("DPAPI helper timed out"));
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish(new Error(`DPAPI helper failed: ${err.message}`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`DPAPI helper exited ${code}: ${stderr.trim()}`));
        return;
      }
      finish(null, stdout.trim());
    });

    try {
      child.stdin?.on("error", () => {});
      child.stdin.write(stdinText);
      child.stdin.end();
    } catch (err) {
      finish(new Error(`DPAPI helper failed: ${err.message}`));
    }
  });
}

const DPAPI_PROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$b64 = ([Console]::In.ReadToEnd()).Trim()",
  "$bytes = [Convert]::FromBase64String($b64)",
  "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($enc))",
].join("; ");

const DPAPI_UNPROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$b64 = ([Console]::In.ReadToEnd()).Trim()",
  "$enc = [Convert]::FromBase64String($b64)",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($bytes))",
].join("; ");

export function isDpapiSupported() {
  return process.platform === "win32";
}

/**
 * Encrypts a secret using Windows DPAPI (CurrentUser scope).
 * Plaintext is passed via stdin as UTF-8 Base64 so it never appears in process command lines
 * and cannot be corrupted by the Windows PowerShell OEM console code page (e.g. CP936).
 */
export function protectSecretDpapi(plaintext) {
  if (!isDpapiSupported()) {
    throw new Error("DPAPI secret storage is only supported on Windows; use env var reference instead");
  }
  const clean = cleanApiKey(plaintext);
  if (!clean) {
    throw new Error("API key is empty or invalid");
  }
  const plainB64 = Buffer.from(clean, "utf8").toString("base64");
  return runPowerShellWithStdin(DPAPI_PROTECT_PS, plainB64);
}

export async function protectSecretDpapiAsync(plaintext) {
  if (!isDpapiSupported()) {
    throw new Error("DPAPI secret storage is only supported on Windows; use env var reference instead");
  }
  const clean = cleanApiKey(plaintext);
  if (!clean) {
    throw new Error("API key is empty or invalid");
  }
  const plainB64 = Buffer.from(clean, "utf8").toString("base64");
  return runPowerShellWithStdinAsync(DPAPI_PROTECT_PS, plainB64);
}

/**
 * Decrypts a DPAPI-protected base64 cipher string for the current Windows user.
 */
export function unprotectSecretDpapi(cipherBase64) {
  if (!isDpapiSupported()) {
    throw new Error("DPAPI secret storage is only supported on Windows");
  }
  if (typeof cipherBase64 !== "string" || !cipherBase64.trim()) {
    throw new Error("Missing encrypted credential");
  }
  const plainB64 = runPowerShellWithStdin(DPAPI_UNPROTECT_PS, cipherBase64.trim());
  return Buffer.from(plainB64, "base64").toString("utf8");
}

export async function unprotectSecretDpapiAsync(cipherBase64) {
  if (!isDpapiSupported()) {
    throw new Error("DPAPI secret storage is only supported on Windows");
  }
  if (typeof cipherBase64 !== "string" || !cipherBase64.trim()) {
    throw new Error("Missing encrypted credential");
  }
  const plainB64 = await runPowerShellWithStdinAsync(DPAPI_UNPROTECT_PS, cipherBase64.trim());
  return Buffer.from(plainB64, "base64").toString("utf8");
}

/**
 * Build a storable auth descriptor from user input.
 * Supports:
 * - { type: "magpie" } : uses Magpie's already-connected provider auth via local gateway
 * - { type: "env", envVar } : reads process.env[envVar] at runtime
 * - { type: "dpapi", apiKey } : Windows CurrentUser DPAPI encrypted storage
 */
export function buildAuthDescriptor(input, existingAuth = null) {
  if (!input || typeof input !== "object") {
    if (existingAuth) return existingAuth;
    throw new Error("Credential configuration is required");
  }
  if (input.type === "magpie") {
    return { type: "magpie" };
  }
  if (input.type === "env") {
    return { type: "env", envVar: validateEnvVarName(input.envVar) };
  }
  if (input.type === "dpapi") {
    if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      return { type: "dpapi", cipher: protectSecretDpapi(input.apiKey) };
    }
    if (existingAuth?.type === "dpapi" && existingAuth.cipher) {
      return existingAuth;
    }
    throw new Error("API key is required when saving with DPAPI");
  }
  throw new Error(`Unsupported auth type: ${input.type}`);
}

export async function buildAuthDescriptorAsync(input, existingAuth = null) {
  if (!input || typeof input !== "object") {
    if (existingAuth) return existingAuth;
    throw new Error("Credential configuration is required");
  }
  if (input.type === "magpie") {
    return { type: "magpie" };
  }
  if (input.type === "env") {
    return { type: "env", envVar: validateEnvVarName(input.envVar) };
  }
  if (input.type === "dpapi") {
    if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      return { type: "dpapi", cipher: await protectSecretDpapiAsync(input.apiKey) };
    }
    if (existingAuth?.type === "dpapi" && existingAuth.cipher) {
      return existingAuth;
    }
    throw new Error("API key is required when saving with DPAPI");
  }
  throw new Error(`Unsupported auth type: ${input.type}`);
}

/**
 * Resolve a target's stored auth descriptor to an actual API key in memory only.
 */
export function resolveTargetApiKey(target, env = process.env) {
  const auth = target?.auth;
  if (!auth || typeof auth !== "object") {
    if (target?.sourceMode === "magpie") return "magpie-fingerprint";
    throw new Error("Target has no configured credential");
  }
  if (auth.type === "magpie") {
    return "magpie-fingerprint";
  }
  if (auth.type === "env") {
    const val = cleanApiKey(env[auth.envVar] ?? "");
    if (!val) {
      throw new Error(`Environment variable ${auth.envVar} is not set or empty`);
    }
    return val;
  }
  if (auth.type === "dpapi") {
    const val = cleanApiKey(unprotectSecretDpapi(auth.cipher));
    if (!val) {
      throw new Error("Decrypted API key is empty");
    }
    return val;
  }
  throw new Error(`Unsupported credential type: ${auth.type}`);
}

export async function resolveTargetApiKeyAsync(target, env = process.env) {
  const auth = target?.auth;
  if (!auth || typeof auth !== "object") {
    if (target?.sourceMode === "magpie") return "magpie-fingerprint";
    throw new Error("Target has no configured credential");
  }
  if (auth.type === "magpie") {
    return "magpie-fingerprint";
  }
  if (auth.type === "env") {
    const val = cleanApiKey(env[auth.envVar] ?? "");
    if (!val) {
      throw new Error(`Environment variable ${auth.envVar} is not set or empty`);
    }
    return val;
  }
  if (auth.type === "dpapi") {
    const val = cleanApiKey(await unprotectSecretDpapiAsync(auth.cipher));
    if (!val) {
      throw new Error("Decrypted API key is empty");
    }
    return val;
  }
  throw new Error(`Unsupported credential type: ${auth.type}`);
}

export async function buildCredentialsAsync(inputList, existingList = []) {
  if (!Array.isArray(inputList) || inputList.length === 0) {
    throw new Error("At least one external credential is required");
  }
  if (inputList.length > 50) {
    throw new Error("Too many credentials (max 50 per target)");
  }
  const existingMap = new Map(
    (Array.isArray(existingList) ? existingList : [])
      .filter((c) => c && typeof c === "object" && c.id)
      .map((c) => [String(c.id), c]),
  );
  const seenIds = new Set();
  const out = [];
  for (let i = 0; i < inputList.length; i++) {
    const item = inputList[i];
    if (!item || typeof item !== "object") {
      throw new Error(`Invalid credential entry at index ${i}`);
    }
    let id;
    if (typeof item.id === "string" && item.id.length > 0) {
      if (CONTROL_CHAR_RE.test(item.id)) {
        throw new Error("Credential ID contains invalid characters");
      }
      const trimmedId = item.id.trim();
      if (trimmedId) {
        id = trimmedId.slice(0, 128);
        if (id.includes("::")) {
          throw new Error("Credential ID must not contain '::'");
        }
      } else {
        id = randomUUID();
      }
    } else {
      id = randomUUID();
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate credential ID: ${id}`);
    }
    seenIds.add(id);
    const existing = existingMap.get(id) || null;
    if (item.auth?.type === "magpie") {
      throw new Error("External credentials cannot use magpie auth type");
    }
    const auth = await buildAuthDescriptorAsync(item.auth, existing?.auth || null);
    const label = String(item.label || "").trim().slice(0, 80) || `Key #${i + 1}`;
    out.push({
      id,
      label,
      enabled: item.enabled !== false,
      auth,
    });
  }
  return out;
}

export async function resolveCredentialApiKeyAsync(credential, env = process.env) {
  return resolveTargetApiKeyAsync({ sourceMode: "external", auth: credential?.auth }, env);
}

function sanitizeAuthDescriptor(auth = {}, sourceMode = "external", env = process.env) {
  if (auth?.type === "magpie" || sourceMode === "magpie") {
    return { type: "magpie", configured: true };
  }
  if (auth?.type === "env") {
    return {
      type: "env",
      envVar: auth.envVar,
      configured: Boolean(cleanApiKey(env[auth.envVar] ?? "")),
    };
  }
  if (auth?.type === "dpapi") {
    return {
      type: "dpapi",
      configured: Boolean(auth.cipher),
    };
  }
  return { type: "none", configured: false };
}

/**
 * Produce a UI-safe view of a target without exposing any secret or ciphertext.
 */
export function sanitizeTargetForClient(target, env = process.env) {
  const auth = target?.auth ?? {};
  const sourceMode = target.sourceMode || (auth.type === "magpie" ? "magpie" : "external");
  const authInfo = sanitizeAuthDescriptor(auth, sourceMode, env);
  const rawCreds = Array.isArray(target.credentials) ? target.credentials : [];
  const credentials = rawCreds.map((c, idx) => ({
    id: String(c?.id || `cred-${idx + 1}`),
    label: String(c?.label || `Key #${idx + 1}`),
    enabled: c?.enabled !== false,
    auth: sanitizeAuthDescriptor(c?.auth, "external", env),
  }));
  const credentialMode =
    sourceMode === "external" && (target.credentialMode === "multi" || credentials.length > 0)
      ? "multi"
      : "single";
  return {
    id: target.id,
    alias: target.alias,
    sourceMode,
    providerId: target.providerId || "",
    providerName: target.providerName || "",
    magpieModelId: target.magpieModelId || "",
    claimedDisplayName: target.claimedDisplayName || "",
    accountMode: sourceMode === "magpie" ? target.accountMode || "default" : "default",
    includeDisabledAccounts: sourceMode === "magpie" ? Boolean(target.includeDisabledAccounts) : false,
    accountPins:
      sourceMode === "magpie" && Array.isArray(target.accountPins) ? target.accountPins.slice() : [],
    accountLabels:
      sourceMode === "magpie" && target.accountLabels && typeof target.accountLabels === "object"
        ? { ...target.accountLabels }
        : {},
    sampleStrategy: target.sampleStrategy || "standard_3",
    credentialMode,
    credentials,
    baseUrl: target.baseUrl || "",
    model: target.model,
    api: target.api,
    effort: target.effort ?? "",
    serviceTier: target.serviceTier ?? "",
    parallel: Number.isInteger(target.parallel) ? target.parallel : 3,
    timeout: Number.isFinite(target.timeout) ? target.timeout : 120,
    autoRetryFailedSample: target.autoRetryFailedSample !== false,
    enabled: Boolean(target.enabled),
    intervalHours: target.intervalHours,
    auth: authInfo,
    createdAt: target.createdAt,
    updatedAt: target.updatedAt,
  };
}

const SECRET_KEYS = new Set([
  "apikey",
  "api_key",
  "authorization",
  "x-api-key",
  "cipher",
  "secret",
  "token",
  "password",
  "webhookurl",
  "webhook_url",
]);

/**
 * Deeply strip any credential-like fields before writing logs or exporting JSON.
 */
export function stripSecrets(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecrets(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEYS.has(k.toLowerCase())) continue;
    out[k] = stripSecrets(v);
  }
  return out;
}
