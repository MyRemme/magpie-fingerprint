import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getBankModels,
  getDetectorStatus,
  probeProtocol,
  refreshDetector,
  resetDetectorCache,
  SUPPORTED_APIS,
  SUPPORTED_SERVICE_TIERS,
  validateOfflineDir,
} from "./detect.mjs";
import {
  DEFAULT_GATEWAY_URL,
  fetchMagpieCatalog,
  normalizeGatewayUrl,
  resolveMagpieApiBase,
  updateProviderIcons,
  updateProviderNames,
} from "./magpie.mjs";
import {
  isDesktopNotifySupported,
  sendDesktopNotificationAsync,
  sendWebhookNotification,
  TOAST_APP_NAME,
  validateWebhookUrl,
} from "./notify.mjs";
import {
  buildAuthDescriptorAsync,
  buildCredentialsAsync,
  isDpapiSupported,
  resolveCredentialApiKeyAsync,
  resolveTargetApiKeyAsync,
  sanitizeTargetForClient,
  validateBaseUrl,
} from "./secrets.mjs";
import {
  normalizeIntervalHours,
  VALID_ACCOUNT_MODES,
  VALID_INTERVAL_HOURS,
  VALID_SAMPLE_STRATEGIES,
} from "./schedule.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(__dirname, "..", "ui");
const PAGE_DIR = join(__dirname, "..", "page");
const WORKBENCH_SCRIPTS = new Map([
  ["/workbench.js", join(UI_DIR, "workbench.js")],
  ["/workbench-helpers.js", join(UI_DIR, "workbench-helpers.js")],
  ["/models.mjs", join(__dirname, "models.mjs")],
]);

function historyFilters(params) {
  const source = params.get("source") || "all";
  if (!["manual", "auto", "all"].includes(source)) throw new Error("Invalid history source");
  return {
    source,
    targetId: params.get("targetId") || "",
    accountKey: params.get("accountKey") || "",
  };
}

// A saved credential belongs to its configured origin. Both manual endpoints
// must check that binding before resolving a stored key.
function validateTargetSource(target, { sourceMode, baseUrl }) {
  const savedMode = target.sourceMode || (target.auth?.type === "magpie" ? "magpie" : "external");
  if (sourceMode && sourceMode !== savedMode) {
    throw new Error("Saved credentials cannot be used for a different source mode");
  }
  if (savedMode !== "magpie" && new URL(validateBaseUrl(baseUrl)).origin !== new URL(target.baseUrl).origin) {
    throw new Error("Saved credentials cannot be used for a different origin");
  }
  return savedMode;
}
const PKG_META = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
    const repoUrl = String(raw.repository?.url || "")
      .replace(/^git\+/, "")
      .replace(/\.git$/, "") || "https://github.com/MyRemme/magpie-fingerprint";
    const name = raw.name || "magpie-fingerprint";
    return {
      name,
      version: raw.version || "0.3.0",
      license: raw.license || "MIT",
      repoUrl,
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
    };
  } catch {
    return {
      name: "magpie-fingerprint",
      version: "0.3.0",
      license: "MIT",
      repoUrl: "https://github.com/MyRemme/magpie-fingerprint",
      npmUrl: "https://www.npmjs.com/package/magpie-fingerprint",
    };
  }
})();
const PKG_VERSION = PKG_META.version;

function compareSemver(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function defaultCheckUpdate(fetchImpl = fetch) {
  const checkedAt = new Date().toISOString();
  const base = {
    currentVersion: PKG_META.version,
    latestVersion: PKG_META.version,
    updateAvailable: false,
    npmPublished: false,
    source: "local",
    checkedAt,
    repoUrl: PKG_META.repoUrl,
    npmUrl: PKG_META.npmUrl,
  };
  const timeoutSignal = () => AbortSignal.timeout(5000);
  // 1. Check npm registry first
  try {
    const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(PKG_META.name)}/latest`, {
      headers: { accept: "application/json" },
      signal: timeoutSignal(),
    });
    if (res.ok) {
      const data = await res.json();
      const latest = String(data?.version || PKG_META.version).replace(/^v/i, "");
      return {
        ...base,
        latestVersion: latest,
        updateAvailable: compareSemver(latest, PKG_META.version) > 0,
        npmPublished: true,
        source: "npm",
      };
    }
  } catch {
    // fall through to GitHub tags
  }
  // 2. Fallback to GitHub tags
  try {
    const m = PKG_META.repoUrl.match(/github\.com\/([^/]+\/[^/]+)/i);
    if (m) {
      const res = await fetchImpl(`https://api.github.com/repos/${m[1]}/tags?per_page=1`, {
        headers: { accept: "application/vnd.github+json", "user-agent": `${PKG_META.name}/${PKG_META.version}` },
        signal: timeoutSignal(),
      });
      if (res.ok) {
        const tags = await res.json();
        const tag = Array.isArray(tags) && tags[0]?.name ? String(tags[0].name).replace(/^v/i, "") : "";
        if (tag) {
          return {
            ...base,
            latestVersion: tag,
            updateAvailable: compareSemver(tag, PKG_META.version) > 0,
            source: "github",
          };
        }
      }
    }
  } catch {
    // ignore network failure
  }
  return base;
}

export const TOKEN_HEADER = "x-fp-token";
export const DEFAULT_PORT = 43881;
export const PLUGIN_SIGNATURE = "magpie-fingerprint-workbench-v1";

function parseHttpOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (trimmed !== u.origin) return null;
    return u;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost";
}

function normalizedHostPort(host, protocol) {
  if (!host || /[/?#@\\\s]/.test(host)) return "";
  try {
    const u = new URL(`${protocol}//${host}`);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return "";
    return u.host.toLowerCase();
  } catch {
    return "";
  }
}

export function hostOK(req, port) {
  if (!port) return false;
  const host = String(req.headers.get("host") ?? "").toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function originOK(req, port, gatewayUrl = "") {
  const origin = req.headers.get("origin");
  if (origin === null || origin === "null") return true;
  if (port && (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`)) {
    return true;
  }
  const originUrl = parseHttpOrigin(origin);
  if (!originUrl) return false;

  // Allow configured Magpie gateway origin (and its 127.0.0.1/localhost loopback counterpart)
  // so local/configured `magpie web` `/_magpie/service/` reverse proxy requests pass.
  if (gatewayUrl) {
    try {
      const gw = new URL(gatewayUrl);
      if (gw.protocol === "http:" || gw.protocol === "https:") {
        if (originUrl.origin === gw.origin) return true;
        if (
          gw.protocol === "http:" &&
          originUrl.protocol === "http:" &&
          isLoopbackHost(gw.hostname) &&
          isLoopbackHost(originUrl.hostname) &&
          (originUrl.port || "80") === (gw.port || "80")
        ) {
          return true;
        }
      }
    } catch {
      // ignore invalid gatewayUrl
    }
  }

  // Allow safe same-origin requests forwarded through a reverse proxy (e.g. remote `magpie web`
  // `/_magpie/service/<plugin>/`). Reject any cross-site Fetch Metadata unconditionally.
  const secFetchSite = String(req.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }

  const rawFwdHost = String(req.headers.get("x-forwarded-host") ?? "").split(",")[0].trim();
  if (rawFwdHost) {
    const rawFwdProto = String(req.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
    if (rawFwdProto && `${rawFwdProto}:` !== originUrl.protocol) {
      return false;
    }
    const expectedHost = normalizedHostPort(rawFwdHost, originUrl.protocol);
    if (expectedHost && expectedHost === originUrl.host.toLowerCase()) {
      return true;
    }
  }

  if (secFetchSite === "same-origin") {
    const referer = String(req.headers.get("referer") ?? "").trim();
    if (referer) {
      try {
        const refUrl = new URL(referer);
        if (refUrl.origin === originUrl.origin && refUrl.pathname.includes("/_magpie/service/")) {
          return true;
        }
      } catch {
        // ignore invalid referer
      }
    }
  }

  return false;
}

export function identityOriginOK(req, port, gatewayUrl = "") {
  if (originOK(req, port, gatewayUrl)) return true;
  const origin = String(req.headers.get("origin") ?? "");
  if (origin === "http://wails.localhost" || origin === "https://wails.localhost" || origin === "wails://localhost") {
    return true;
  }
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin);
}

function buildWorkbenchCsp(gatewayUrl) {
  const ancestors = [
    "'self'",
    "http://wails.localhost",
    "https://wails.localhost",
    "wails://localhost",
    "http://127.0.0.1:*",
    "http://localhost:*",
  ];
  if (gatewayUrl) {
    try {
      const gw = new URL(gatewayUrl);
      const h = gw.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (
        (gw.protocol === "http:" || gw.protocol === "https:") &&
        (h === "127.0.0.1" || h === "localhost" || h === "::1")
      ) {
        if (!ancestors.includes(gw.origin)) {
          ancestors.push(gw.origin);
        }
      }
    } catch {
      // ignore invalid gatewayUrl
    }
  }
  return `frame-ancestors ${ancestors.join(" ")}`;
}

export function corsHeaders(req) {
  if (req.headers.get("origin") !== "null") return {};
  return {
    "access-control-allow-origin": "null",
    "access-control-allow-headers": `${TOKEN_HEADER}, content-type`,
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    vary: "Origin",
  };
}

function identityCorsHeaders(req, port, gatewayUrl = "") {
  const origin = req.headers.get("origin");
  if (!origin || !identityOriginOK(req, port, gatewayUrl)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, OPTIONS",
    vary: "Origin",
  };
}

export function defaultOpenExternalUrl(url, spawnImpl = spawn) {
  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (process.platform === "darwin") {
    cmd = "open";
    args = [url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  const child = spawnImpl(cmd, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on?.("error", () => {});
  child.unref?.();
  return { opened: true, url };
}

async function resolveStoredTargetApiKey(target, requestedCredentialId = "") {
  const savedMode = target.sourceMode || (target.auth?.type === "magpie" ? "magpie" : "external");
  const credList = Array.isArray(target.credentials) ? target.credentials : [];
  const isMultiExternal = savedMode === "external" && (target.credentialMode === "multi" || credList.length > 0);
  const wantId = typeof requestedCredentialId === "string" ? requestedCredentialId.trim() : "";

  if (isMultiExternal) {
    let cred;
    if (wantId) {
      cred = credList.find((c) => String(c?.id || "") === wantId);
      if (!cred) {
        return { error: "Credential not found", status: 404 };
      }
    } else {
      cred = credList.find((c) => c && c.enabled !== false);
      if (!cred) {
        return { error: "Target has no enabled external credentials", status: 400 };
      }
    }
    const apiKey = await resolveCredentialApiKeyAsync(cred);
    return {
      apiKey,
      credentialId: String(cred.id || ""),
      credentialLabel: String(cred.label || ""),
    };
  }

  const apiKey = await resolveTargetApiKeyAsync(target);
  return { apiKey, credentialId: "", credentialLabel: "" };
}

export function createLoopbackServer({
  port = DEFAULT_PORT,
  store,
  jobs,
  scheduler,
  getGatewayUrl = () => DEFAULT_GATEWAY_URL,
  fetchCatalogImpl = fetchMagpieCatalog,
  probeProtocolImpl = probeProtocol,
  refreshDetectorImpl = refreshDetector,
  notifyImpl = sendDesktopNotificationAsync,
  webhookTestImpl = sendWebhookNotification,
  checkUpdateImpl = defaultCheckUpdate,
  openExternalImpl = defaultOpenExternalUrl,
  token = randomBytes(32).toString("hex"),
}) {
  let bunServer = null;

  function tokenOK(req) {
    const got = Buffer.from(String(req.headers.get(TOKEN_HEADER) ?? ""));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  function jsonResponse(req, data, status = 200) {
    return Response.json(data, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...corsHeaders(req),
      },
    });
  }

  function renderWorkbenchHtml() {
    const template = readFileSync(join(UI_DIR, "workbench.html"), "utf8");
    return template.replace("__FP_TOKEN__", token);
  }

  async function readJsonBody(req) {
    try {
      return await req.json();
    } catch {
      throw new Error("Invalid JSON request body");
    }
  }

  function currentGatewayUrl() {
    const fromState = typeof store?.getState === "function" ? store.getState()?.gatewayUrl : "";
    return fromState || getGatewayUrl();
  }

  async function handle(req) {
    const activePort = bunServer?.port ?? port;
    if (!hostOK(req, activePort)) {
      return new Response("Forbidden", { status: 403 });
    }

    const activeGatewayUrl = currentGatewayUrl();
    const url = new URL(req.url);
    const { pathname } = url;

    if (req.method === "OPTIONS") {
      if (pathname === "/api/identity") {
        if (!identityOriginOK(req, activePort, activeGatewayUrl)) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(null, { status: 204, headers: identityCorsHeaders(req, activePort, activeGatewayUrl) });
      }
      if (!originOK(req, activePort, activeGatewayUrl)) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/workbench")) {
      console.log(
        `[magpie-fingerprint] GET ${pathname} host=${req.headers.get("host")} origin=${req.headers.get("origin")}`,
      );
      return new Response(renderWorkbenchHtml(), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": buildWorkbenchCsp(activeGatewayUrl),
        },
      });
    }
    if (req.method === "GET" && pathname === "/workbench.css") {
      return new Response(readFileSync(join(UI_DIR, "workbench.css"), "utf8"), {
        headers: {
          "content-type": "text/css; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && WORKBENCH_SCRIPTS.has(pathname)) {
      return new Response(readFileSync(WORKBENCH_SCRIPTS.get(pathname), "utf8"), {
        headers: {
          // ES modules in an opaque-origin Magpie frame use CORS even for relative imports.
          ...corsHeaders(req),
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && pathname === "/icon.svg") {
      const isProbe = url.searchParams.has("probe");
      return new Response(readFileSync(join(PAGE_DIR, "icon.svg"), "utf8"), {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": isProbe ? "no-store" : "public, max-age=3600",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (req.method === "GET" && pathname === "/favicon.ico") {
      return new Response(null, {
        status: 204,
        headers: {
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
        },
      });
    }

    // Public identity probe so the shell page can verify this port belongs to magpie-fingerprint
    // before navigating, without exposing any user data or secrets.
    if (req.method === "GET" && pathname === "/api/identity") {
      if (!identityOriginOK(req, activePort, activeGatewayUrl)) {
        return new Response("Forbidden", { status: 403 });
      }
      return Response.json(
        {
          ok: true,
          plugin: PKG_META.name,
          signature: PLUGIN_SIGNATURE,
          version: PKG_VERSION,
          port: activePort,
        },
        {
          status: 200,
          headers: {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            ...identityCorsHeaders(req, activePort, activeGatewayUrl),
          },
        },
      );
    }

    if (pathname.startsWith("/api/")) {
      if (!originOK(req, activePort, activeGatewayUrl)) {
        return jsonResponse(req, { error: "Origin forbidden", code: "origin_forbidden" }, 403);
      }
      if (!tokenOK(req)) {
        return jsonResponse(req, { error: "Forbidden", code: "invalid_token" }, 403);
      }

      try {
        if (req.method === "GET" && pathname === "/api/health") {
          const st = store.getState();
          return jsonResponse(req, {
            ok: true,
            plugin: PKG_META.name,
            signature: PLUGIN_SIGNATURE,
            name: PKG_META.name,
            version: PKG_VERSION,
            license: PKG_META.license,
            repoUrl: PKG_META.repoUrl,
            npmUrl: PKG_META.npmUrl,
            port: activePort,
            gatewayUrl: getGatewayUrl(),
            dpapiSupported: isDpapiSupported(),
            toastSupported: isDesktopNotifySupported(),
            desktopNotifyPlatform: process.platform,
            toastEnabled: st.toastEnabled !== false,
            notifyOnError: Boolean(st.notifyOnError),
            alertCooldownMinutes: Number.isFinite(st.alertCooldownMinutes) ? st.alertCooldownMinutes : 60,
            webhookEnabled: Boolean(st.webhookEnabled),
            webhookUrl: st.webhookUrl || "",
            autoRetryFailedSample: st.autoRetryFailedSample !== false,
            drainGraceMs: st.drainGraceMs ?? 25_000,
            checkBankBeforeDetect: st.checkBankBeforeDetect !== false,
            offlineBankDir: st.offlineBankDir || "",
            offlineDirStatus: st.offlineBankDir ? validateOfflineDir(st.offlineBankDir) : null,
            unreadAnomalies: st.unreadAnomalies || 0,
            favorites: st.favorites || [],
            detector: getDetectorStatus(),
            dataDir: store.dataDir,
            supportedApis: SUPPORTED_APIS,
            supportedServiceTiers: SUPPORTED_SERVICE_TIERS,
          });
        }

        // --- Bank & Plugin Preferences ---
        if (req.method === "GET" && pathname === "/api/bank/models") {
          const st = store.getState();
          const reload = url.searchParams.get("reload") === "1";
          const catalogInfo = getBankModels({
            offlineDir: st.offlineBankDir || "", checkOnline: st.checkBankBeforeDetect !== false, reload,
          });
          return jsonResponse(req, { ok: true, ...catalogInfo });
        }

        if (req.method === "POST" && pathname === "/api/bank/refresh") {
          let body = {};
          try {
            body = await req.json();
          } catch {
            // empty body ok
          }
          const st = store.getState();
          const offlineDir =
            typeof body.offlineBankDir === "string" ? body.offlineBankDir.trim() : st.offlineBankDir || "";
          const status = await refreshDetectorImpl({
            offlineDir,
            preferOfflineDir: Boolean(body.preferOfflineDir),
          });
          const catalogInfo = getBankModels({ offlineDir, reload: true });
          return jsonResponse(req, { ok: true, detector: status, bankModelsCount: catalogInfo.count });
        }

        if (req.method === "PUT" && pathname === "/api/settings") {
          const body = await readJsonBody(req);
          const patch = {};
          if (body.toastEnabled !== undefined) {
            patch.toastEnabled = Boolean(body.toastEnabled);
          }
          if (body.notifyOnError !== undefined) {
            patch.notifyOnError = Boolean(body.notifyOnError);
          }
          if (body.alertCooldownMinutes !== undefined) {
            const mins = Number(body.alertCooldownMinutes);
            if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
              throw new Error("alertCooldownMinutes must be between 0 and 1440");
            }
            patch.alertCooldownMinutes = Math.round(mins);
          }
          if (body.webhookEnabled !== undefined) {
            patch.webhookEnabled = Boolean(body.webhookEnabled);
          }
          if (body.webhookUrl !== undefined) {
            patch.webhookUrl = validateWebhookUrl(body.webhookUrl);
          }
          if (body.autoRetryFailedSample !== undefined) {
            patch.autoRetryFailedSample = Boolean(body.autoRetryFailedSample);
          }
          if (body.drainGraceMs !== undefined) {
            const ms = Number(body.drainGraceMs);
            if (!Number.isFinite(ms) || ms < 0 || ms > 120_000) {
              throw new Error("drainGraceMs must be between 0 and 120000");
            }
            patch.drainGraceMs = Math.round(ms);
          }
          if (body.checkBankBeforeDetect !== undefined) {
            patch.checkBankBeforeDetect = Boolean(body.checkBankBeforeDetect);
          }
          if (body.offlineBankDir !== undefined) {
            const dir = String(body.offlineBankDir || "").trim();
            if (dir) {
              const check = validateOfflineDir(dir);
              if (!check.valid) {
                throw new Error(`Invalid offline directory: ${check.reason}`);
              }
            }
            patch.offlineBankDir = dir;
          }
          if (body.gatewayUrl !== undefined) {
            const rawGw = String(body.gatewayUrl || "").trim();
            if (rawGw) {
              let parsed;
              try {
                parsed = new URL(rawGw);
              } catch {
                throw new Error("Invalid gateway URL");
              }
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                throw new Error("Gateway URL must use http or https");
              }
              patch.gatewayUrl = normalizeGatewayUrl(rawGw);
            } else {
              patch.gatewayUrl = "";
            }
          }
          const prior = store.getState();
          const saved = store.saveState(patch);
          if (prior.offlineBankDir !== saved.offlineBankDir ||
              prior.checkBankBeforeDetect !== saved.checkBankBeforeDetect) {
            resetDetectorCache();
          }
          return jsonResponse(req, {
            ok: true,
            toastEnabled: saved.toastEnabled,
            notifyOnError: saved.notifyOnError,
            alertCooldownMinutes: saved.alertCooldownMinutes,
            webhookEnabled: saved.webhookEnabled,
            webhookUrl: saved.webhookUrl,
            autoRetryFailedSample: saved.autoRetryFailedSample,
            drainGraceMs: saved.drainGraceMs,
            checkBankBeforeDetect: saved.checkBankBeforeDetect,
            offlineBankDir: saved.offlineBankDir,
            gatewayUrl: saved.gatewayUrl || getGatewayUrl(),
          });
        }

        if (req.method === "POST" && pathname === "/api/notify/test") {
          const res = await notifyImpl({
            enabled: true,
            title: TOAST_APP_NAME,
            body: "桌面通知测试成功。检出指定版本或型号差异时将自动提醒。",
          });
          const ok = Boolean(res?.sent);
          return jsonResponse(
            req,
            ok
              ? { ok: true, result: res }
              : { ok: false, error: res?.reason || "桌面通知发送失败", result: res },
            ok ? 200 : 500,
          );
        }

        if (req.method === "POST" && pathname === "/api/notify/test-webhook") {
          let body = {};
          try {
            body = await req.json();
          } catch {
            // empty body ok
          }
          const targetUrl =
            typeof body?.webhookUrl === "string" && body.webhookUrl.trim()
              ? validateWebhookUrl(body.webhookUrl)
              : store.getState().webhookUrl || "";
          if (!targetUrl) {
            throw new Error("请先填写 Webhook URL");
          }
          const res = await webhookTestImpl({
            url: targetUrl,
            title: `${TOAST_APP_NAME} · 测试推送`,
            body: "Webhook 告警测试成功。检出指定版本或型号差异时将自动推送。",
          });
          const ok = Boolean(res?.sent);
          return jsonResponse(
            req,
            ok
              ? { ok: true, result: res }
              : { ok: false, error: res?.reason || "Webhook 推送失败", result: res },
            ok ? 200 : 500,
          );
        }

        // --- Favorites & Anomaly Badge ---
        if (req.method === "GET" && pathname === "/api/favorites") {
          return jsonResponse(req, { favorites: store.getState().favorites || [] });
        }

        if (req.method === "POST" && pathname === "/api/favorites/toggle") {
          const body = await readJsonBody(req);
          const res = store.toggleFavorite(body.modelId);
          return jsonResponse(req, { ok: true, ...res });
        }

        if (req.method === "POST" && pathname === "/api/anomalies/ack") {
          const count = store.clearUnreadAnomalies();
          jobs.broadcast("anomaly_update", { unreadAnomalies: count });
          return jsonResponse(req, { ok: true, unreadAnomalies: count });
        }

        // --- Magpie Provider Catalog ---
        if (req.method === "POST" && pathname === "/api/magpie/provider-names") {
          const body = await readJsonBody(req);
          updateProviderNames(body?.providers || body);
          if (body?.icons && typeof body.icons === "object") {
            updateProviderIcons(body.icons);
          }
          return jsonResponse(req, { ok: true });
        }

        if (req.method === "GET" && pathname === "/api/magpie/providers") {
          const catalog = await fetchCatalogImpl({ gatewayUrl: getGatewayUrl() });
          return jsonResponse(req, catalog);
        }

        if (req.method === "GET" && pathname === "/api/jobs/current") {
          return jsonResponse(req, jobs.snapshot());
        }

        if (req.method === "GET" && pathname === "/api/events") {
          const stream = jobs.subscribe();
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-store",
              connection: "keep-alive",
              "x-content-type-options": "nosniff",
              ...corsHeaders(req),
            },
          });
        }

        if (req.method === "POST" && pathname === "/api/probe") {
          const body = await readJsonBody(req);
          let apiKey = body.apiKey;
          let sourceMode = body.sourceMode || "external";
          if (!apiKey && body.targetId) {
            const target = store.getTarget(body.targetId);
            if (!target) return jsonResponse(req, { error: "Target not found" }, 404);
            sourceMode = validateTargetSource(target, body);
            const resolved = await resolveStoredTargetApiKey(target, body.credentialId);
            if (resolved.error) {
              return jsonResponse(req, { error: resolved.error }, resolved.status || 400);
            }
            apiKey = resolved.apiKey;
          }
          const result = await probeProtocolImpl(
            {
              sourceMode,
              magpieModelId: body.magpieModelId,
              accountPin: body.accountPin || "",
              baseUrl: body.baseUrl,
              apiKey,
              model: body.model,
              effort: body.effort,
              serviceTier: body.serviceTier,
            },
            { gatewayUrl: getGatewayUrl(), timeoutMs: 12_000 },
          );
          return jsonResponse(req, result);
        }

        if (req.method === "POST" && pathname === "/api/detect") {
          const body = await readJsonBody(req);
          const sourceMode = body.sourceMode === "magpie" ? "magpie" : "external";
          const isBatchMagpie = sourceMode === "magpie" && Array.isArray(body.accounts) && body.accounts.length >= 2;
          const isBatchExternal = sourceMode === "external" && Array.isArray(body.keys) && body.keys.length >= 2;
          console.log(
            `[magpie-fingerprint] POST /api/detect mode=${sourceMode}${isBatchMagpie || isBatchExternal ? "(batch)" : ""} model=${body.magpieModelId || body.model} api=${body.api || "chat_completions"} count=${body.count ?? 3} effort=${body.effort || "default"}`,
          );
          if (isBatchMagpie || isBatchExternal) {
            const validatedBaseUrl = isBatchExternal ? validateBaseUrl(body.baseUrl) : body.baseUrl;
            const job = jobs.startManualBatchJob({
              sourceMode,
              providerId: body.providerId || "",
              providerName: body.providerName || "",
              magpieModelId: body.magpieModelId || "",
              claimedDisplayName: sourceMode === "magpie" ? body.claimedDisplayName || "" : "",
              claimedModel: body.claimedModel || "",
              baseUrl: validatedBaseUrl,
              apiKey: body.apiKey,
              accounts: body.accounts,
              keys: body.keys,
              model: body.model,
              api: body.api || "chat_completions",
              effort: body.effort || "",
              serviceTier: body.serviceTier || "",
              modelReasoning: body.modelReasoning,
              count: body.count ?? 3,
              parallel: body.parallel ?? body.count ?? 3,
              timeout: body.timeout ?? 120,
              stream: body.stream !== false,
              strict: Boolean(body.strict),
              _batchJitterMs: body._batchJitterMs,
            });
            return jsonResponse(req, { ok: true, job }, 202);
          }

          const singleKey = sourceMode === "external" && Array.isArray(body.keys) && body.keys.length === 1
            ? body.keys[0] : null;
          let apiKey = singleKey ? singleKey.apiKey : body.apiKey;
          let resolvedMode = sourceMode;
          let resolvedCredentialId = singleKey ? randomUUID() : body.credentialId || "";
          let resolvedCredentialLabel = singleKey ? singleKey.label || "Key #1" : body.credentialLabel || "";
          if (!singleKey && !apiKey && body.targetId) {
            const target = store.getTarget(body.targetId);
            if (!target) return jsonResponse(req, { error: "Target not found" }, 404);
            resolvedMode = validateTargetSource(target, body);
            const resolved = await resolveStoredTargetApiKey(target, body.credentialId);
            if (resolved.error) {
              return jsonResponse(req, { error: resolved.error }, resolved.status || 400);
            }
            apiKey = resolved.apiKey;
            if (resolved.credentialId) resolvedCredentialId = resolved.credentialId;
            if (resolved.credentialLabel && !resolvedCredentialLabel) {
              resolvedCredentialLabel = resolved.credentialLabel;
            }
          }
          const validatedBaseUrl = resolvedMode === "external" ? validateBaseUrl(body.baseUrl) : body.baseUrl;
          const singleAccount =
            resolvedMode === "magpie" && Array.isArray(body.accounts) && body.accounts.length === 1
              ? body.accounts[0]
              : null;
          const job = jobs.startManualJob({
            sourceMode: resolvedMode,
            providerId: body.providerId || "",
            providerName: body.providerName || "",
            magpieModelId: body.magpieModelId || "",
            accountPin: body.accountPin || singleAccount?.pin || "",
            accountLabel: body.accountLabel || singleAccount?.label || "",
            credentialId: resolvedCredentialId,
            credentialLabel: resolvedCredentialLabel,
            claimedDisplayName: resolvedMode === "magpie" ? body.claimedDisplayName || "" : "",
            claimedModel: body.claimedModel || "",
            baseUrl: validatedBaseUrl,
            apiKey,
            model: body.model,
            api: body.api || "chat_completions",
            effort: body.effort || "",
            serviceTier: body.serviceTier || "",
            modelReasoning: body.modelReasoning,
            count: body.count ?? 3,
            parallel: body.parallel ?? body.count ?? 3,
            timeout: body.timeout ?? 120,
            stream: body.stream !== false,
            strict: Boolean(body.strict),
          });
          return jsonResponse(req, { ok: true, job }, 202);
        }

        if (req.method === "POST" && pathname === "/api/detect/retry-sample") {
          const body = await readJsonBody(req);
          const index = Number(body.index);
          console.log(
            `[magpie-fingerprint] POST /api/detect/retry-sample jobId=${body.jobId || "current"} index=${index}`,
          );
          const job = jobs.retryManualSample(index, { jobId: body.jobId });
          return jsonResponse(req, { ok: true, job }, 202);
        }

        if (req.method === "POST" && pathname === "/api/detect/cancel") {
          const cancelled = jobs.cancelManualJob();
          return jsonResponse(req, { ok: true, cancelled });
        }

        // --- Targets CRUD ---
        if (req.method === "GET" && pathname === "/api/targets") {
          const state = store.getState();
          const targets = store.listTargets().map((t) => ({
            ...sanitizeTargetForClient(t),
            lastRun: state.lastRuns?.[t.id] ?? null,
            accountRuns: store.getTargetAccountRuns ? store.getTargetAccountRuns(t.id) : {},
          }));
          return jsonResponse(req, { targets });
        }

        if (req.method === "POST" && pathname === "/api/targets") {
          const body = await readJsonBody(req);
          const sourceMode = body.sourceMode === "magpie" ? "magpie" : "external";
          let baseUrl;
          let model;
          let magpieModelId = "";
          let providerId = "";
          let providerName = "";
          const claimedDisplayName = sourceMode === "magpie" ? String(body.claimedDisplayName || "").trim() : "";
          let auth;
          let accountMode = "default";
          let includeDisabledAccounts = false;
          let accountPins = [];
          let accountLabels = {};
          let credentialMode = "single";
          let credentials = [];

          if (sourceMode === "magpie") {
            magpieModelId = String(body.magpieModelId || body.model || "").trim();
            if (!magpieModelId) throw new Error("Magpie model is required");
            const slash = magpieModelId.indexOf("/");
            providerId = String(body.providerId || (slash > 0 ? magpieModelId.slice(0, slash) : "")).trim();
            providerName = String(body.providerName || providerId).trim();
            model = String(body.model || (slash > 0 ? magpieModelId.slice(slash + 1) : magpieModelId)).trim();
            baseUrl = resolveMagpieApiBase(getGatewayUrl());
            auth = { type: "magpie" };
            accountMode = String(body.accountMode || "default").trim();
            if (!VALID_ACCOUNT_MODES.includes(accountMode)) {
              throw new Error(`Unsupported accountMode: ${accountMode}`);
            }
            includeDisabledAccounts = Boolean(body.includeDisabledAccounts);
            if (accountMode === "specific") {
              const rawPins = Array.isArray(body.accountPins) ? body.accountPins : [];
              accountPins = Array.from(
                new Set(
                  rawPins
                    .map((p) => String(p || "").trim())
                    .filter((p) => p && !/[\u0000-\u001f\u007f]/.test(p) && p.length <= 256),
                ),
              );
              if (accountPins.length === 0) {
                throw new Error("Please select at least one Magpie account/key");
              }
              if (accountPins.length > 50) {
                throw new Error("Too many accounts selected (max 50)");
              }
            }
            if (body.accountLabels && typeof body.accountLabels === "object") {
              for (const [k, v] of Object.entries(body.accountLabels)) {
                const ck = String(k || "").trim();
                const cv = String(v || "").trim().slice(0, 160);
                if (ck && cv) accountLabels[ck] = cv;
              }
            }
          } else {
            baseUrl = validateBaseUrl(body.baseUrl);
            model = String(body.model || "").trim();
            if (!model) throw new Error("Model name is required");
            credentialMode =
              body.credentialMode === "multi" || (Array.isArray(body.credentials) && body.credentials.length > 0)
                ? "multi"
                : "single";
            if (credentialMode === "multi") {
              credentials = await buildCredentialsAsync(body.credentials, []);
              auth = (credentials.find((c) => c.enabled !== false) || credentials[0])?.auth || { type: "none" };
            } else {
              auth = await buildAuthDescriptorAsync(body.auth);
              if (auth.type === "magpie") throw new Error("External targets require an external credential");
            }
          }

          const sampleStrategy = String(body.sampleStrategy || "standard_3").trim();
          if (!VALID_SAMPLE_STRATEGIES.includes(sampleStrategy)) {
            throw new Error(`Unsupported sampleStrategy: ${sampleStrategy}`);
          }

          const alias = String(
            body.alias || (providerName ? `${providerName} · ${claimedDisplayName || model}` : model),
          )
            .trim()
            .slice(0, 80);
          const api = body.api || "chat_completions";
          if (!SUPPORTED_APIS.includes(api)) throw new Error(`Unsupported API protocol: ${api}`);
          if (sourceMode === "magpie" && api === "gemini") {
            throw new Error("Magpie gateway models use chat_completions, responses, or messages");
          }
          const serviceTier = String(body.serviceTier || "").trim().toLowerCase();
          if (serviceTier && !SUPPORTED_SERVICE_TIERS.includes(serviceTier)) {
            throw new Error(`Unsupported serviceTier: ${serviceTier}`);
          }
          const parallel = body.parallel === undefined ? 3 : Number(body.parallel);
          if (!Number.isInteger(parallel) || parallel < 1 || parallel > 3) {
            throw new Error("parallel must be an integer between 1 and 3");
          }
          const timeout = body.timeout === undefined ? 120 : Number(body.timeout);
          if (!Number.isFinite(timeout) || timeout < 10 || timeout > 600) {
            throw new Error("timeout must be between 10 and 600 seconds");
          }
          const intervalHours =
            body.intervalHours === null || body.intervalHours === ""
              ? null
              : body.intervalHours === undefined
                ? null
                : normalizeIntervalHours(body.intervalHours);

          const created = store.upsertTarget({
            alias,
            sourceMode,
            providerId,
            providerName,
            magpieModelId,
            claimedDisplayName,
            accountMode,
            includeDisabledAccounts,
            accountPins,
            accountLabels,
            sampleStrategy,
            credentialMode,
            credentials,
            baseUrl,
            model,
            api,
            effort: String(body.effort || "").trim(),
            serviceTier: serviceTier && serviceTier !== "default" ? serviceTier : "",
            parallel,
            timeout,
            autoRetryFailedSample: body.autoRetryFailedSample !== false,
            enabled: body.enabled !== false,
            intervalHours,
            auth,
          });
          return jsonResponse(req, { ok: true, target: sanitizeTargetForClient(created) }, 201);
        }

        const targetMatch = pathname.match(/^\/api\/targets\/([^/]+)$/);
        if (targetMatch) {
          const targetId = decodeURIComponent(targetMatch[1]);
          if (req.method === "PUT") {
            const existing = store.getTarget(targetId);
            if (!existing) return jsonResponse(req, { error: "Target not found" }, 404);
            const body = await readJsonBody(req);
            const sourceMode = body.sourceMode ?? existing.sourceMode ?? "external";
            if (!["magpie", "external"].includes(sourceMode)) throw new Error("Invalid target source");
            let baseUrl = existing.baseUrl;
            let model = existing.model;
            let magpieModelId = existing.magpieModelId || "";
            let providerId = existing.providerId || "";
            let providerName = existing.providerName || "";
            let claimedDisplayName = "";
            let auth = existing.auth;
            let accountMode = existing.accountMode || "default";
            let includeDisabledAccounts = Boolean(existing.includeDisabledAccounts);
            let accountPins = Array.isArray(existing.accountPins) ? existing.accountPins : [];
            let accountLabels =
              existing.accountLabels && typeof existing.accountLabels === "object"
                ? { ...existing.accountLabels }
                : {};
            let credentialMode = existing.credentialMode || "single";
            let credentials = Array.isArray(existing.credentials) ? existing.credentials : [];

            const existingMode = existing.sourceMode || (existing.auth?.type === "magpie" ? "magpie" : "external");
            if (sourceMode === "magpie") {
              magpieModelId = String(body.magpieModelId || existing.magpieModelId || "").trim();
              if (!magpieModelId) throw new Error("Magpie model is required");
              claimedDisplayName = String(body.claimedDisplayName ??
                (magpieModelId === existing.magpieModelId ? existing.claimedDisplayName || "" : "")).trim();
              const prevProviderId = existing.providerId || "";
              const slash = magpieModelId.indexOf("/");
              providerId = String(body.providerId ?? (slash > 0 ? magpieModelId.slice(0, slash) : prevProviderId)).trim();
              const defaultProviderName =
                providerId === prevProviderId && existing.providerName ? existing.providerName : providerId;
              providerName = String(body.providerName ?? defaultProviderName).trim() || providerId;
              model = String(body.model ?? (slash > 0 ? magpieModelId.slice(slash + 1) : magpieModelId)).trim();
              baseUrl = resolveMagpieApiBase(getGatewayUrl());
              auth = { type: "magpie" };
              credentialMode = "single";
              credentials = [];
              if (body.accountMode !== undefined) {
                accountMode = String(body.accountMode || "default").trim();
                if (!VALID_ACCOUNT_MODES.includes(accountMode)) {
                  throw new Error(`Unsupported accountMode: ${accountMode}`);
                }
              }
              if (body.includeDisabledAccounts !== undefined) {
                includeDisabledAccounts = Boolean(body.includeDisabledAccounts);
              }
              if (accountMode === "specific") {
                const rawPins = body.accountPins !== undefined ? body.accountPins : accountPins;
                accountPins = Array.from(
                  new Set(
                    (Array.isArray(rawPins) ? rawPins : [])
                      .map((p) => String(p || "").trim())
                      .filter((p) => p && !/[\u0000-\u001f\u007f]/.test(p) && p.length <= 256),
                  ),
                );
                if (accountPins.length === 0) {
                  throw new Error("Please select at least one Magpie account/key");
                }
                if (accountPins.length > 50) {
                  throw new Error("Too many accounts selected (max 50)");
                }
              } else if (body.accountMode !== undefined) {
                accountPins = [];
              }
              if (body.accountLabels && typeof body.accountLabels === "object") {
                accountLabels = {};
                for (const [k, v] of Object.entries(body.accountLabels)) {
                  const ck = String(k || "").trim();
                  const cv = String(v || "").trim().slice(0, 160);
                  if (ck && cv) accountLabels[ck] = cv;
                }
              }
            } else {
              if (existingMode === "magpie") {
                if (body.baseUrl === undefined) {
                  throw new Error("Base URL is required when switching a target to external mode");
                }
                baseUrl = validateBaseUrl(body.baseUrl);
              } else {
                baseUrl = body.baseUrl !== undefined ? validateBaseUrl(body.baseUrl) : validateBaseUrl(existing.baseUrl);
              }
              const sameOrigin = existingMode !== "magpie" && existing.baseUrl &&
                new URL(baseUrl).origin === new URL(existing.baseUrl).origin;
              model = body.model !== undefined ? String(body.model).trim() : existing.model;
              if (!model) throw new Error("Model name is required");
              magpieModelId = "";
              providerId = "";
              providerName = "";
              accountMode = "default";
              includeDisabledAccounts = false;
              accountPins = [];
              accountLabels = {};
              if (body.credentialMode !== undefined) {
                credentialMode = body.credentialMode === "multi" ? "multi" : "single";
              } else if (Array.isArray(body.credentials) && body.credentials.length > 0) {
                credentialMode = "multi";
              }
              if (credentialMode === "multi") {
                if (!sameOrigin && !body.credentials) {
                  throw new Error("Re-enter credentials when changing the API origin");
                }
                credentials =
                  body.credentials !== undefined
                    ? await buildCredentialsAsync(body.credentials, sameOrigin ? existing.credentials || [] : [])
                    : existing.credentials || [];
                if (!credentials.length) {
                  throw new Error("At least one external credential is required");
                }
                auth = (credentials.find((c) => c.enabled !== false) || credentials[0])?.auth || existing.auth;
              } else {
                credentials = [];
                auth = await buildAuthDescriptorAsync(body.auth, sameOrigin ? existing.auth : null);
                if (auth.type === "magpie") throw new Error("External targets require an external credential");
              }
            }

            const sampleStrategy =
              body.sampleStrategy !== undefined
                ? String(body.sampleStrategy || "standard_3").trim()
                : existing.sampleStrategy || "standard_3";
            if (!VALID_SAMPLE_STRATEGIES.includes(sampleStrategy)) {
              throw new Error(`Unsupported sampleStrategy: ${sampleStrategy}`);
            }

            const api = body.api !== undefined ? body.api : existing.api;
            if (!SUPPORTED_APIS.includes(api)) throw new Error(`Unsupported API protocol: ${api}`);
            if (sourceMode === "magpie" && api === "gemini") {
              throw new Error("Magpie gateway models use chat_completions, responses, or messages");
            }
            const rawTier =
              body.serviceTier !== undefined
                ? String(body.serviceTier || "").trim().toLowerCase()
                : String(existing.serviceTier || "").trim().toLowerCase();
            if (rawTier && !SUPPORTED_SERVICE_TIERS.includes(rawTier)) {
              throw new Error(`Unsupported serviceTier: ${rawTier}`);
            }
            const parallel =
              body.parallel !== undefined
                ? Number(body.parallel)
                : Number.isInteger(existing.parallel)
                  ? existing.parallel
                  : 3;
            if (!Number.isInteger(parallel) || parallel < 1 || parallel > 3) {
              throw new Error("parallel must be an integer between 1 and 3");
            }
            const timeout =
              body.timeout !== undefined
                ? Number(body.timeout)
                : Number.isFinite(existing.timeout)
                  ? existing.timeout
                  : 120;
            if (!Number.isFinite(timeout) || timeout < 10 || timeout > 600) {
              throw new Error("timeout must be between 10 and 600 seconds");
            }
            const intervalHours =
              body.intervalHours === undefined
                ? existing.intervalHours ?? null
                : normalizeIntervalHours(body.intervalHours, { allowNull: true });
            const updated = store.upsertTarget({
              id: targetId,
              alias: body.alias !== undefined ? String(body.alias).trim().slice(0, 80) || model : existing.alias,
              sourceMode,
              providerId,
              providerName,
              magpieModelId,
              claimedDisplayName,
              accountMode,
              includeDisabledAccounts,
              accountPins,
              accountLabels,
              sampleStrategy,
              credentialMode,
              credentials,
              baseUrl,
              model,
              api,
              effort: body.effort !== undefined ? String(body.effort).trim() : existing.effort,
              serviceTier: rawTier && rawTier !== "default" ? rawTier : "",
              parallel,
              timeout,
              autoRetryFailedSample:
                body.autoRetryFailedSample !== undefined
                  ? Boolean(body.autoRetryFailedSample)
                  : existing.autoRetryFailedSample !== false,
              enabled: body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled,
              intervalHours,
              auth,
            });
            return jsonResponse(req, { ok: true, target: sanitizeTargetForClient(updated) });
          }
          if (req.method === "DELETE") {
            const deleted = store.deleteTarget(targetId);
            if (!deleted) return jsonResponse(req, { error: "Target not found" }, 404);
            return jsonResponse(req, { ok: true });
          }
        }

        // --- Schedule ---
        if (req.method === "GET" && pathname === "/api/schedule") {
          const state = store.getState();
          return jsonResponse(req, {
            schedulerEnabled: Boolean(state.schedulerEnabled),
            defaultIntervalHours: state.defaultIntervalHours ?? 12,
            minProbability: state.minProbability ?? 0.5,
            toastEnabled: state.toastEnabled !== false,
            autoRetryFailedSample: state.autoRetryFailedSample !== false,
            notifyOnError: Boolean(state.notifyOnError),
            alertCooldownMinutes: Number.isFinite(state.alertCooldownMinutes) ? state.alertCooldownMinutes : 60,
            autoJob: jobs.snapshot().autoJob,
          });
        }

        if (req.method === "PUT" && pathname === "/api/schedule") {
          const body = await readJsonBody(req);
          const patch = {};
          if (body.schedulerEnabled !== undefined) {
            patch.schedulerEnabled = Boolean(body.schedulerEnabled);
          }
          if (body.defaultIntervalHours !== undefined) {
            patch.defaultIntervalHours = normalizeIntervalHours(body.defaultIntervalHours);
          }
          if (body.minProbability !== undefined) {
            const p = Number(body.minProbability);
            if (!Number.isFinite(p) || p < 0 || p > 1) {
              throw new Error("minProbability must be between 0 and 1");
            }
            patch.minProbability = p;
          }
          if (body.toastEnabled !== undefined) {
            patch.toastEnabled = Boolean(body.toastEnabled);
          }
          if (body.autoRetryFailedSample !== undefined) {
            patch.autoRetryFailedSample = Boolean(body.autoRetryFailedSample);
          }
          if (body.notifyOnError !== undefined) {
            patch.notifyOnError = Boolean(body.notifyOnError);
          }
          if (body.alertCooldownMinutes !== undefined) {
            const mins = Number(body.alertCooldownMinutes);
            if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
              throw new Error("alertCooldownMinutes must be between 0 and 1440");
            }
            patch.alertCooldownMinutes = Math.round(mins);
          }
          const saved = store.saveState(patch);
          if (patch.schedulerEnabled === false) scheduler.cancelScheduled?.();
          return jsonResponse(req, {
            ok: true,
            schedulerEnabled: saved.schedulerEnabled,
            defaultIntervalHours: saved.defaultIntervalHours,
            minProbability: saved.minProbability,
            toastEnabled: saved.toastEnabled,
            autoRetryFailedSample: saved.autoRetryFailedSample,
            notifyOnError: saved.notifyOnError,
            alertCooldownMinutes: saved.alertCooldownMinutes,
          });
        }

        if (req.method === "POST" && pathname === "/api/schedule/run-all") {
          let targetId = "";
          let accountKey = "";
          try {
            const body = await req.json();
            if (body && typeof body.targetId === "string") targetId = body.targetId;
            if (body && typeof body.accountKey === "string") accountKey = body.accountKey.trim();
            else if (body && typeof body.accountPin === "string") accountKey = body.accountPin.trim();
            else if (body && typeof body.credentialId === "string") accountKey = body.credentialId.trim();
          } catch {
            // empty body is fine
          }
          const res = scheduler.runAllNow(targetId, accountKey);
          return jsonResponse(req, res, res.started ? 202 : 409);
        }

        if (req.method === "POST" && pathname === "/api/schedule/cancel") {
          const cancelled = scheduler.cancel?.() ?? jobs.cancelAutoJob();
          return jsonResponse(req, { ok: true, cancelled });
        }

        if (req.method === "GET" && pathname === "/api/update-check") {
          const info = await checkUpdateImpl();
          return jsonResponse(req, info);
        }

        if (req.method === "POST" && pathname === "/api/open-link") {
          const body = await readJsonBody(req);
          const allowlist = {
            npm: PKG_META.npmUrl,
            repo: PKG_META.repoUrl,
          };
          const url = allowlist[String(body?.target || "")];
          if (!url) {
            throw new Error("Unsupported link target (allowed: npm, repo)");
          }
          const res = await openExternalImpl(url);
          return jsonResponse(req, { ok: true, url, ...res });
        }

        // --- History ---
        if (req.method === "GET" && pathname === "/api/history") {
          const limit = Number(url.searchParams.get("limit") || 100);
          return jsonResponse(req, store.listHistory({ limit, ...historyFilters(url.searchParams) }));
        }

        if (req.method === "GET" && pathname === "/api/history/export") {
          return jsonResponse(req, store.exportHistory(historyFilters(url.searchParams)));
        }

        if (req.method === "DELETE" && pathname === "/api/history") {
          const filters = historyFilters(url.searchParams);
          if (url.searchParams.has("expectedCount")) {
            filters.expectedCount = Number(url.searchParams.get("expectedCount"));
          }
          const deleted = store.clearHistory(filters);
          if (deleted === null) {
            return jsonResponse(req, { error: "History changed. Refresh and confirm the deletion again." }, 409);
          }
          return jsonResponse(req, { ok: true, deleted });
        }

        return jsonResponse(req, { error: "Not found" }, 404);
      } catch (err) {
        return jsonResponse(req, { error: err?.message || String(err) }, 400);
      }
    }

    return new Response("Not found", { status: 404 });
  }

  function start(bindPort = port) {
    if (bunServer) return bunServer;
    bunServer = Bun.serve({
      hostname: "127.0.0.1",
      port: bindPort,
      idleTimeout: 120,
      fetch: handle,
    });
    return bunServer;
  }

  function stop() {
    if (bunServer) {
      bunServer.stop(true);
      bunServer = null;
    }
  }

  return {
    start,
    stop,
    get port() {
      return bunServer?.port ?? null;
    },
    get token() {
      return token;
    },
    handle,
  };
}
