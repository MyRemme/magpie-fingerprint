import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";

export const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425";

const providerNameCache = new Map();
const providerIconCache = new Map();
const providerIconSlugCache = new Map();
const iconFileDataCache = new Map();
const explicitProviderNames = new Set();
const explicitProviderIcons = new Set();
const pluginProviderSyncedNames = new Map();
const pluginProviderSyncedIcons = new Map();
let installedPluginIconsLoaded = false;
let pluginProvidersJsonPath = "";
let pluginProvidersJsonStamp = "";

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

export function getMagpieConfigDir() {
  const candidates = [
    process.env.MAGPIE_CONFIG_DIR || "",
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "",
    join(homedir(), ".config", "magpie"),
    process.env.APPDATA ? join(process.env.APPDATA, "magpie") : "",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0] || join(homedir(), ".config", "magpie");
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

function clearSyncedPluginProviderEntries() {
  for (const [id, prevVal] of pluginProviderSyncedNames) {
    if (!explicitProviderNames.has(id) && providerNameCache.get(id) === prevVal) {
      providerNameCache.delete(id);
    }
  }
  pluginProviderSyncedNames.clear();
  for (const [idLow, prevVal] of pluginProviderSyncedIcons) {
    if (!explicitProviderIcons.has(idLow) && providerIconCache.get(idLow) === prevVal) {
      providerIconCache.delete(idLow);
    }
  }
  pluginProviderSyncedIcons.clear();
}

/**
 * Sync installed plugin provider display names & icons from Magpie's non-credential
 * plugin-providers.json (never reads providers.json or any credential/key file).
 * Re-reads automatically whenever plugin-providers.json changes.
 */
function syncMagpiePluginProviders() {
  const magpieDir = getMagpieConfigDir();
  const ppPath = join(magpieDir, "plugin-providers.json");
  if (!existsSync(ppPath)) {
    if (pluginProvidersJsonPath) {
      clearSyncedPluginProviderEntries();
      pluginProvidersJsonPath = "";
      pluginProvidersJsonStamp = "";
    }
    return;
  }
  try {
    const st = statSync(ppPath);
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (ppPath === pluginProvidersJsonPath && stamp === pluginProvidersJsonStamp) return;
    pluginProvidersJsonPath = ppPath;
    pluginProvidersJsonStamp = stamp;
    const parsed = JSON.parse(readFileSync(ppPath, "utf8"));
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? Object.entries(parsed).map(([k, v]) => ({ _k: k, ...(v && typeof v === "object" ? v : {}) }))
        : [];
    clearSyncedPluginProviderEntries();
    for (const p of entries) {
      const id = String(p?.id || p?._k || "").trim();
      if (!id) continue;
      const idLow = id.toLowerCase();
      const name = typeof p?.name === "string" ? p.name.trim() : "";
      if (name && !explicitProviderNames.has(id)) {
        providerNameCache.set(id, name);
        pluginProviderSyncedNames.set(id, name);
      }
      const icon = typeof p?.icon === "string" ? p.icon.trim() : "";
      let resolvedIcon = "";
      if (icon.startsWith("file:")) {
        resolvedIcon = loadLocalIconFileAsDataUri(magpieDir, icon);
      } else if (isSafeIconUrl(icon)) {
        resolvedIcon = icon;
      }
      if (resolvedIcon && !explicitProviderIcons.has(idLow)) {
        providerIconCache.set(idLow, resolvedIcon);
        pluginProviderSyncedIcons.set(idLow, resolvedIcon);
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
      if (overwrite) explicitProviderIcons.add(idLow);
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
      if (overwrite) explicitProviderIcons.add(idLow);
    }
    return;
  }

  if (isSafeIconUrl(icon)) {
    if (overwrite || !providerIconCache.has(idLow)) {
      providerIconCache.set(idLow, icon);
      if (overwrite) explicitProviderIcons.add(idLow);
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
      if (id && name) {
        providerNameCache.set(id, name);
        explicitProviderNames.add(id);
      }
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
        explicitProviderNames.add(id.trim());
      } else if (val && typeof val === "object") {
        const name = String(val.name || val.label || "").trim();
        if (name) {
          providerNameCache.set(id.trim(), name);
          explicitProviderNames.add(id.trim());
        }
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

function isNonChatCatalogModel(item) {
  if (!item || typeof item !== "object") return false;
  const kind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "";
  if (kind && kind !== "chat") {
    return true;
  }
  if (/^(embedding|image|audio|video|rerank|tts|stt|transcription|moderation)(_|$)/i.test(String(item.type || ""))) {
    return true;
  }
  if (
    Array.isArray(item.modalities?.output) &&
    item.modalities.output.length > 0 &&
    !item.modalities.output.includes("text")
  ) {
    return true;
  }
  const eps = Array.isArray(item.native_endpoints) ? item.native_endpoints : [];
  if (
    eps.length > 0 &&
    eps.every((ep) => typeof ep === "string" && /\/(images|embeddings|audio|videos|rerank|moderations)\b/i.test(ep))
  ) {
    return true;
  }
  if (!kind) {
    const idLower = String(item.id || "").trim().toLowerCase();
    const rawName = idLower.includes("/") ? idLower.slice(idLower.lastIndexOf("/") + 1) : idLower;
    if (
      /(?:^|[-_.:/])(embedding|embeddings|embed|rerank|reranker|whisper|tts|dall-e|dalle|imagen|midjourney|moderation|omni-moderation|sora|veo|flux|stable-diffusion|sdxl)(?:$|[-_.:/\d])/i.test(
        rawName,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeServiceTiers(rawTiers) {
  const list = Array.isArray(rawTiers) ? rawTiers : [];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    let raw = "";
    if (typeof entry === "string") {
      raw = entry;
    } else if (entry && typeof entry === "object") {
      for (const candidate of [entry.id, entry.tier, entry.value]) {
        if (typeof candidate === "string" && candidate.trim()) {
          raw = candidate;
          break;
        }
      }
    }
    const tier = raw.trim().toLowerCase();
    if (tier && !seen.has(tier)) {
      seen.add(tier);
      result.push(tier);
    }
  }
  return result;
}

function buildCatalogModelEntry(item, fullId, providerId, rawModel) {
  const nativeEndpoints = Array.isArray(item?.native_endpoints) ? item.native_endpoints : [];
  const reasoningLevels = Array.isArray(item?.reasoning_levels)
    ? item.reasoning_levels.filter((x) => typeof x === "string" && x.trim())
    : [];

  return {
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
    serviceTiers: normalizeServiceTiers(item?.service_tiers ?? item?.serviceTiers),
  };
}

function normalizeAccountEntry(acc, providerId) {
  if (!acc || typeof acc !== "object") return null;
  const id = String(acc.id ?? "").trim();
  const rawPin = String(acc.pin ?? "").trim();
  const pin = rawPin || (id ? `${providerId}/${id}` : "");
  if (!pin) return null;
  const kind = String(acc.kind || "").trim().toLowerCase() === "key" ? "key" : "account";
  const label = String(acc.label || acc.email || acc.name || id || pin).trim();
  const on = acc.on === true;
  const preferred = Boolean(acc.preferred);
  const plan = String(acc.plan || acc.tier || "").trim();
  const rawModels = Array.isArray(acc.models) ? acc.models : [];
  const modelIds = [];
  const seenModels = new Set();
  for (const m of rawModels) {
    if (typeof m === "string") {
      const clean = m.trim();
      if (!clean) continue;
      const fid = clean.startsWith(`${providerId}/`) ? clean : `${providerId}/${clean}`;
      if (!seenModels.has(fid)) {
        seenModels.add(fid);
        modelIds.push(fid);
      }
    } else if (m && typeof m === "object") {
      if (isNonChatCatalogModel(m)) continue;
      const cleanId = String(m.id || "").trim();
      if (!cleanId) continue;
      const fid = cleanId.startsWith(`${providerId}/`)
        ? cleanId
        : cleanId.includes("/")
          ? cleanId
          : `${providerId}/${cleanId}`;
      if (!seenModels.has(fid)) {
        seenModels.add(fid);
        modelIds.push(fid);
      }
    }
  }
  return {
    id: id || pin,
    pin,
    kind,
    label,
    on,
    preferred,
    plan,
    modelIds,
  };
}

export function parseMagpieCatalog(modelsArray = [], gatewayUrl = DEFAULT_GATEWAY_URL, options = {}) {
  syncMagpiePluginProviders();
  const items = Array.isArray(modelsArray) ? modelsArray : [];
  const accounts = Array.isArray(options?.accounts) ? options.accounts : [];
  const accountsAvailable =
    options?.accountsAvailable !== undefined ? Boolean(options.accountsAvailable) : accounts.length > 0;

  // Sync friendly provider display names exposed by /v1/magpie/accounts (never overwrites explicit names).
  for (const acc of accounts) {
    const pid = String(acc?.provider || "").trim();
    const pname = String(acc?.providerName || "").trim();
    if (pid && pname && !providerNameCache.has(pid)) {
      providerNameCache.set(pid, pname);
    }
  }

  const allIds = new Set();
  for (const item of items) {
    const id = String(item?.id || "").trim();
    if (id) allIds.add(id);
  }

  const providerMap = new Map();
  const seenModelsByProvider = new Map();
  const listedProviderIds = new Set();

  for (const item of items) {
    if (isNonChatCatalogModel(item)) continue;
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
    if (!isGroup) listedProviderIds.add(providerId);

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
        unlisted: false,
        accounts: [],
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

    providerMap.get(providerId).models.push(buildCatalogModelEntry(item, fullId, providerId, rawModel));
  }

  // Merge active providers hidden from /v1/models (e.g. "Only through routing groups" / Unlisted)
  // via Magpie's /v1/magpie/accounts?models=full endpoint. Listed providers are untouched so their
  // user-picked model subset from /v1/models is never flooded with unpicked catalog models.
  for (const acc of accounts) {
    if (!acc || acc.on !== true) continue;
    const providerId = String(acc.provider || "").trim();
    if (!providerId || providerId === "group" || providerId === "auto" || listedProviderIds.has(providerId)) {
      continue;
    }
    const accModels = Array.isArray(acc.models) ? acc.models : [];
    if (!accModels.length) continue;

    let seen = seenModelsByProvider.get(providerId);
    if (!seen) {
      seen = new Set();
      seenModelsByProvider.set(providerId, seen);
    }

    for (const rawItem of accModels) {
      let item;
      let fullId;
      let rawModel;
      if (typeof rawItem === "string") {
        const clean = rawItem.trim();
        if (!clean) continue;
        if (clean.startsWith(`${providerId}/`)) {
          fullId = clean;
          rawModel = clean.slice(providerId.length + 1);
        } else {
          fullId = `${providerId}/${clean}`;
          rawModel = clean;
        }
        item = { id: fullId, display_name: rawModel, owned_by: providerId };
      } else if (rawItem && typeof rawItem === "object") {
        if (isNonChatCatalogModel(rawItem)) continue;
        const cleanId = String(rawItem.id || "").trim();
        if (!cleanId) continue;
        if (cleanId.startsWith(`${providerId}/`)) {
          fullId = cleanId;
          rawModel = cleanId.slice(providerId.length + 1);
        } else {
          const slashIdx = cleanId.indexOf("/");
          fullId = slashIdx > 0 ? cleanId : `${providerId}/${cleanId}`;
          rawModel = slashIdx > 0 ? cleanId.slice(slashIdx + 1) : cleanId;
        }
        item = rawItem;
      } else {
        continue;
      }

      if (!rawModel || seen.has(rawModel)) continue;
      seen.add(rawModel);

      if (!providerMap.has(providerId)) {
        const pName =
          String(acc.providerName || "").trim() || inferProviderLabelFromModel(item, providerId);
        providerMap.set(providerId, {
          id: providerId,
          name: pName,
          icon: resolveProviderIcon(providerId, pName),
          isGroup: false,
          unlisted: true,
          accounts: [],
          models: [],
        });
      }

      providerMap.get(providerId).models.push(buildCatalogModelEntry(item, fullId, providerId, rawModel));
    }
  }

  // Attach normalized per-provider accounts/keys (both enabled and disabled) to active providers
  const seenAccountPinsByProvider = new Map();
  for (const acc of accounts) {
    if (!acc || typeof acc !== "object") continue;
    const providerId = String(acc.provider || "").trim();
    if (!providerId || !providerMap.has(providerId)) continue;
    const prov = providerMap.get(providerId);
    if (prov.isGroup) continue;
    const entry = normalizeAccountEntry(acc, providerId);
    if (!entry) continue;
    let seenPins = seenAccountPinsByProvider.get(providerId);
    if (!seenPins) {
      seenPins = new Set();
      seenAccountPinsByProvider.set(providerId, seenPins);
    }
    if (seenPins.has(entry.pin)) continue;
    seenPins.add(entry.pin);
    prov.accounts.push(entry);
  }
  for (const prov of providerMap.values()) {
    if (Array.isArray(prov.accounts) && prov.accounts.length > 1) {
      prov.accounts.sort((a, b) => {
        if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
        if (a.on !== b.on) return a.on ? -1 : 1;
        return a.label.localeCompare(b.label, "zh-CN");
      });
    }
  }

  // Sort real providers first, routing groups at the end
  const providers = Array.from(providerMap.values()).sort((a, b) => {
    if (a.isGroup !== b.isGroup) return a.isGroup ? 1 : -1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return {
    ok: true,
    gatewayUrl: normalizeGatewayUrl(gatewayUrl),
    accountsAvailable,
    accountsStatus: options?.accountsStatus || (accountsAvailable ? "ok" : "unavailable"),
    totalModels: providers.reduce((sum, p) => sum + p.models.length, 0),
    providers,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Fetch live provider & model catalog from the local Magpie gateway (/v1/models),
 * plus best-effort enrichment from /v1/magpie/accounts?models=full so providers
 * configured as "only through routing groups" (Unlisted) remain selectable.
 */
export async function fetchMagpieCatalog(options = {}) {
  ensureLoopbackNoProxy();
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const includeAccounts = options.includeAccounts !== false;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("magpie_catalog_timeout")), timeoutMs);
  const signal = options.signal ? AbortSignal.any([ctrl.signal, options.signal]) : ctrl.signal;
  try {
    const modelsPromise = (async () => {
      const res = await fetchImpl(`${gatewayUrl}/v1/models`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal,
      });
      if (!res.ok) {
        throw new Error(`Magpie /v1/models returned HTTP ${res.status}`);
      }
      const json = await res.json();
      return Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    })();

    const accountsPromise = includeAccounts
      ? (async () => {
          try {
            const res = await fetchImpl(`${gatewayUrl}/v1/magpie/accounts?models=full`, {
              method: "GET",
              headers: { accept: "application/json" },
              signal,
            });
            if (!res.ok) {
              const status = res.status === 404 ? "unsupported"
                : res.status === 401 || res.status === 403 ? "forbidden" : "unavailable";
              return { accounts: [], status };
            }
            const json = await res.json();
            const list = Array.isArray(json?.data) ? json.data : json;
            return Array.isArray(list)
              ? { accounts: list, status: "ok" }
              : { accounts: [], status: "unavailable" };
          } catch {
            return { accounts: [], status: "unavailable" };
          }
        })()
      : Promise.resolve({ accounts: [], status: "disabled" });

    const [list, accountsRes] = await Promise.all([modelsPromise, accountsPromise]);
    options.signal?.throwIfAborted();
    return parseMagpieCatalog(list, gatewayUrl, {
      accounts: accountsRes.accounts,
      accountsAvailable: accountsRes.status === "ok",
      accountsStatus: accountsRes.status,
    });
  } finally {
    clearTimeout(timer);
    ctrl.abort(); // If /models failed first, stop the other request too.
  }
}
