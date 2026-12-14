import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";

export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425";

const providerNameCache = new Map();
const providerIconCache = new Map();
const providerIconSlugCache = new Map();
const iconFileDataCache = new Map();
let installedPluginIconsLoaded = false;
let pluginProvidersJsonMtime = -1;

const MAX_ICON_FILE_BYTES = 512 * 1024;
const MIME_BY_EXT = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
};

function getMagpieConfigDir() {
  const candidates = [
    process.env.MAGPIE_CONFIG_DIR || "",
    join(homedir(), ".config", "magpie"),
    process.env.APPDATA ? join(process.env.APPDATA, "magpie") : "",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return join(homedir(), ".config", "magpie");
}

function isSafeIconUrl(val) {
  if (typeof val !== "string") return false;
  const s = val.trim();
  return /^data:image\/(svg\+xml|png|webp|jpeg|gif|x-icon);/i.test(s) || /^https:\/\//i.test(s);
}

function loadLocalIconFileAsDataUri(magpieDir, fileRef) {
  const raw = String(fileRef || "").trim();
  if (!raw.startsWith("file:")) return "";
  const filename = raw.slice(5).trim();
  // Strict single-segment safe filename check (prevents path traversal)
  if (!filename || filename === "." || filename === ".." || filename.includes("..") || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
    return "";
  }
  const fullPath = join(magpieDir, "icons", filename);
  if (!existsSync(fullPath)) return "";
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ICON_FILE_BYTES) return "";
    const cached = iconFileDataCache.get(fullPath);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.dataUri;
    const ext = extname(filename).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) return "";
    const b64 = readFileSync(fullPath).toString("base64");
    const dataUri = `data:${mime};base64,${b64}`;
    iconFileDataCache.set(fullPath, { mtimeMs: st.mtimeMs, dataUri });
    return dataUri;
  } catch {
    return "";
  }
}

/**
 * Sync installed plugin provider display names & icons from Magpie's non-credential
 * plugin-providers.json (never reads providers.json or any credential/key file).
 * Re-reads automatically whenever plugin-providers.json changes.
 */
function syncMagpiePluginProviders() {
  const magpieDir = getMagpieConfigDir();
  const ppPath = join(magpieDir, "plugin-providers.json");
  if (!existsSync(ppPath)) return;
  try {
    const st = statSync(ppPath);
    if (st.mtimeMs === pluginProvidersJsonMtime) return;
    pluginProvidersJsonMtime = st.mtimeMs;
    const parsed = JSON.parse(readFileSync(ppPath, "utf8"));
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? Object.entries(parsed).map(([k, v]) => ({ _k: k, ...(v && typeof v === "object" ? v : {}) }))
        : [];
    for (const p of entries) {
      const id = String(p?.id || p?._k || "").trim();
      if (!id) continue;
      const idLow = id.toLowerCase();
      const name = typeof p?.name === "string" ? p.name.trim() : "";
      if (name && !providerNameCache.has(id)) providerNameCache.set(id, name);
      const icon = typeof p?.icon === "string" ? p.icon.trim() : "";
      if (icon.startsWith("file:")) {
        const dataUri = loadLocalIconFileAsDataUri(magpieDir, icon);
        if (dataUri && !providerIconCache.has(idLow)) providerIconCache.set(idLow, dataUri);
      } else if (isSafeIconUrl(icon) && !providerIconCache.has(idLow)) {
        providerIconCache.set(idLow, icon);
      }
    }
  } catch {
    // ignore malformed plugin-providers.json
  }
}

function loadInstalledPluginIconsOnce() {
  if (installedPluginIconsLoaded) return;
  installedPluginIconsLoaded = true;
  const roots = [
    join(getMagpieConfigDir(), "plugins", "node_modules"),
    join(homedir(), ".config", "magpie", "plugins", "node_modules"),
    process.env.APPDATA ? join(process.env.APPDATA, "magpie", "plugins", "node_modules") : "",
  ].filter(Boolean);

  for (const nm of new Set(roots)) {
    if (!existsSync(nm)) continue;
    const pkgDirs = [];
    try {
      for (const entry of readdirSync(nm, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith("@")) {
          const scopeDir = join(nm, entry.name);
          for (const sub of readdirSync(scopeDir, { withFileTypes: true })) {
            if (sub.isDirectory()) pkgDirs.push(join(scopeDir, sub.name));
          }
        } else {
          pkgDirs.push(join(nm, entry.name));
        }
      }
    } catch {
      continue;
    }

    for (const dir of pkgDirs) {
      const pjPath = join(dir, "package.json");
      if (!existsSync(pjPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pjPath, "utf8"));
        const icon = pkg?.magpie?.icon;
        if (!isSafeIconUrl(icon)) continue;
        const keys = new Set();
        const rawName = String(pkg?.name || "").replace(/^@[^/]+\//, "").toLowerCase();
        if (rawName) {
          keys.add(rawName);
          const stripped = rawName
            .replace(/^(opencode|magpie)-/, "")
            .replace(/-auth$/, "")
            .replace(/-plugin$/, "");
          if (stripped) {
            keys.add(stripped);
            keys.add(stripped.split("-")[0]);
          }
        }
        if (Array.isArray(pkg?.magpie?.providers)) {
          for (const pid of pkg.magpie.providers) {
            if (typeof pid === "string" && pid.trim()) keys.add(pid.trim().toLowerCase());
          }
        }
        if (typeof pkg?.magpie?.name === "string" && pkg.magpie.name.trim()) {
          keys.add(pkg.magpie.name.trim().toLowerCase());
        }
        for (const k of keys) {
          if (k && !providerIconCache.has(k)) {
            providerIconCache.set(k, icon.trim());
          }
        }
      } catch {
        // ignore unreadable package.json
      }
    }
  }
}

function isSafeIconSlug(val) {
  return typeof val === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(val.trim());
}

function storeProviderIconValue(idRaw, iconRaw, magpieDir = getMagpieConfigDir(), overwrite = true) {
  const idLow = String(idRaw || "").trim().toLowerCase();
  if (!idLow || typeof iconRaw !== "string") return;
  const icon = iconRaw.trim();
  if (!icon) return;

  if (icon.startsWith("file:")) {
    const dataUri = loadLocalIconFileAsDataUri(magpieDir, icon);
    if (dataUri && (overwrite || !providerIconCache.has(idLow))) {
      providerIconCache.set(idLow, dataUri);
    }
    return;
  }

  // Handle Magpie local icon URLs such as /icons/<hash>.png or http://127.0.0.1:.../icons/<hash>.svg
  const localMatch = icon.match(
    /^(?:(?:https?:\/\/(?:127\.0\.0\.1|localhost|wails\.localhost)(?::\d+)?|wails:\/\/localhost)?\/)?icons\/([a-zA-Z0-9._-]+)$/i,
  );
  if (localMatch) {
    const dataUri = loadLocalIconFileAsDataUri(magpieDir, `file:${localMatch[1]}`);
    if (dataUri && (overwrite || !providerIconCache.has(idLow))) {
      providerIconCache.set(idLow, dataUri);
    }
    return;
  }

  if (isSafeIconUrl(icon)) {
    if (overwrite || !providerIconCache.has(idLow)) {
      providerIconCache.set(idLow, icon);
    }
    return;
  }

  const slug = icon.startsWith("slug:") ? icon.slice(5).trim() : icon;
  if (isSafeIconSlug(slug) && (overwrite || !providerIconSlugCache.has(idLow))) {
    providerIconSlugCache.set(idLow, slug.toLowerCase());
  }
}

export function updateProviderIcons(map, options = {}) {
  if (!map || typeof map !== "object") return;
  const magpieDir = options.magpieDir || getMagpieConfigDir();
  for (const [id, icon] of Object.entries(map)) {
    if (id && typeof icon === "string") {
      storeProviderIconValue(id, icon, magpieDir, true);
    }
  }
}

export function resolveProviderIcon(providerId, providerName = "") {
  syncMagpiePluginProviders();
  loadInstalledPluginIconsOnce();
  const idLow = String(providerId || "").trim().toLowerCase();
  const nameLow = String(providerName || "").trim().toLowerCase();
  if (idLow && providerIconCache.has(idLow)) return providerIconCache.get(idLow);
  if (idLow.includes("-")) {
    const base = idLow.split("-")[0];
    if (providerIconCache.has(base)) return providerIconCache.get(base);
  }
  if (nameLow && providerIconCache.has(nameLow)) return providerIconCache.get(nameLow);
  if (idLow && providerIconSlugCache.has(idLow)) return `slug:${providerIconSlugCache.get(idLow)}`;
  if (idLow.includes("-")) {
    const base = idLow.split("-")[0];
    if (providerIconSlugCache.has(base)) return `slug:${providerIconSlugCache.get(base)}`;
  }
  if (nameLow && providerIconSlugCache.has(nameLow)) return `slug:${providerIconSlugCache.get(nameLow)}`;
  return "";
}

/**
 * Ensure loopback hosts bypass any system HTTP_PROXY/HTTPS_PROXY inherited by magpie-bun
 * without disturbing proxy routing for external URLs.
 */
export function ensureLoopbackNoProxy() {
  const required = ["127.0.0.1", "localhost", "::1"];
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const existing = String(process.env[key] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const lower = new Set(existing.map((s) => s.toLowerCase()));
    for (const host of required) {
      if (!lower.has(host)) {
        existing.push(host);
        lower.add(host);
      }
    }
    process.env[key] = existing.join(",");
  }
}

export function normalizeGatewayUrl(raw) {
  const text = String(raw || DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, "");
  try {
    const u = new URL(text);
    if (u.protocol !== "http:" && u.protocol !== "https:") return DEFAULT_GATEWAY_URL;
    return `${u.protocol}//${u.host}`;
  } catch {
    return DEFAULT_GATEWAY_URL;
  }
}

export function resolveMagpieApiBase(gatewayUrl = DEFAULT_GATEWAY_URL) {
  return `${normalizeGatewayUrl(gatewayUrl)}/v1`;
}

/**
 * Cache friendly provider display names obtained from magpie.read("providers:list") on the shell page.
 */
export function updateProviderNames(list) {
  if (!list) return;
  if (Array.isArray(list)) {
    for (const item of list) {
      const id = String(item?.id || item?.key || "").trim();
      const name = String(item?.name || item?.label || item?.title || "").trim();
      if (id && name) providerNameCache.set(id, name);
      const icon = item?.icon || item?.iconUrl || item?.logo;
      if (id && typeof icon === "string") storeProviderIconValue(id, icon, getMagpieConfigDir(), true);
    }
    return;
  }
  if (typeof list === "object") {
    for (const [id, val] of Object.entries(list)) {
      if (!id) continue;
      if (typeof val === "string" && val.trim()) {
        providerNameCache.set(id.trim(), val.trim());
      } else if (val && typeof val === "object") {
        const name = String(val.name || val.label || "").trim();
        if (name) providerNameCache.set(id.trim(), name);
        const icon = val.icon || val.iconUrl || val.logo;
        if (typeof icon === "string") storeProviderIconValue(id, icon, getMagpieConfigDir(), true);
      }
    }
  }
}

export function pickRecommendedApi(nativeEndpoints = []) {
  const eps = Array.isArray(nativeEndpoints) ? nativeEndpoints : [];
  if (eps.includes("/v1/chat/completions")) return "chat_completions";
  if (eps.includes("/v1/responses")) return "responses";
  if (eps.includes("/v1/messages")) return "messages";
  return "chat_completions";
}

function inferProviderLabelFromModel(modelObj, providerId) {
  if (providerNameCache.has(providerId)) {
    return providerNameCache.get(providerId);
  }
  const label = String(modelObj?.magpie_label || "");
  const sepIdx = label.lastIndexOf(" · ");
  if (sepIdx > 0 && sepIdx + 3 < label.length) {
    return label.slice(sepIdx + 3).trim();
  }
  if (providerId === "group") return "路由组 / Routing Groups";
  if (providerId === "auto") return "自动路由 / Auto";
  return providerId;
}

export function parseMagpieCatalog(modelsArray = [], gatewayUrl = DEFAULT_GATEWAY_URL) {
  syncMagpiePluginProviders();
  const items = Array.isArray(modelsArray) ? modelsArray : [];
  const allIds = new Set();
  for (const item of items) {
    const id = String(item?.id || "").trim();
    if (id) allIds.add(id);
  }

  const providerMap = new Map();
  const seenModelsByProvider = new Map();

  for (const item of items) {
    const fullId = String(item?.id || "").trim();
    if (!fullId) continue;
    const ownedBy = String(item?.owned_by || "").trim();
    if (
      (ownedBy && allIds.has(`${ownedBy}/${fullId}`)) ||
      allIds.has(`group/${fullId}`) ||
      allIds.has(`auto/${fullId}`)
    ) {
      continue;
    }

    const slashIdx = fullId.indexOf("/");
    const providerId = slashIdx > 0 ? fullId.slice(0, slashIdx) : ownedBy || "magpie";
    const rawModel = slashIdx > 0 ? fullId.slice(slashIdx + 1) : fullId;
    const isGroup = providerId === "group" || providerId === "auto";

    let seen = seenModelsByProvider.get(providerId);
    if (!seen) {
      seen = new Set();
      seenModelsByProvider.set(providerId, seen);
    }
    if (seen.has(rawModel)) continue;
    seen.add(rawModel);

    if (!providerMap.has(providerId)) {
      const pName = inferProviderLabelFromModel(item, providerId);
      providerMap.set(providerId, {
        id: providerId,
        name: pName,
        icon: isGroup ? "" : resolveProviderIcon(providerId, pName),
        isGroup,
        models: [],
      });
    } else if (!providerNameCache.has(providerId)) {
      const current = providerMap.get(providerId);
      if (current.name === providerId) {
        const inferred = inferProviderLabelFromModel(item, providerId);
        if (inferred !== providerId) {
          current.name = inferred;
          if (!current.icon && !current.isGroup) {
            current.icon = resolveProviderIcon(providerId, inferred);
          }
        }
      }
    }

    const nativeEndpoints = Array.isArray(item?.native_endpoints) ? item.native_endpoints : [];
    const reasoningLevels = Array.isArray(item?.reasoning_levels)
      ? item.reasoning_levels.filter((x) => typeof x === "string" && x.trim())
      : [];

    providerMap.get(providerId).models.push({
      id: fullId,
      providerId,
      rawModel,
      displayName: String(item?.display_name || rawModel),
      label: String(item?.magpie_label || item?.display_name || fullId),
      ownedBy: String(item?.owned_by || providerId),
      nativeEndpoints,
      recommendedApi: pickRecommendedApi(nativeEndpoints),
      reasoning: Boolean(item?.reasoning),
      reasoningLevels,
      serviceTiers: Array.isArray(item?.service_tiers) ? item.service_tiers : [],
    });
  }

  // Sort real providers first, routing groups at the end
  const providers = Array.from(providerMap.values()).sort((a, b) => {
    if (a.isGroup !== b.isGroup) return a.isGroup ? 1 : -1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return {
    ok: true,
    gatewayUrl: normalizeGatewayUrl(gatewayUrl),
    totalModels: providers.reduce((sum, p) => sum + p.models.length, 0),
    providers,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Fetch live provider & model catalog from the local Magpie gateway (/v1/models).
 */
export async function fetchMagpieCatalog(options = {}) {
  ensureLoopbackNoProxy();
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("magpie_catalog_timeout")), timeoutMs);
  try {
    const res = await fetchImpl(`${gatewayUrl}/v1/models`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`Magpie /v1/models returned HTTP ${res.status}`);
    }
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    return parseMagpieCatalog(list, gatewayUrl);
  } finally {
    clearTimeout(timer);
  }
}
