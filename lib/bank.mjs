import { randomUUID } from "node:crypto";
import { rename, unlink } from "node:fs/promises";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadDetector } from "lmfpd-sdk";
import { findClaimedInBank } from "./models.mjs";

const sources = new WeakMap();
let active = null;
let catalog = null;
let generation = 0;

function lmfpdCacheRoot() {
  const home = homedir();
  const root =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "darwin"
      ? join(home, "Library", "Caches")
      : process.platform === "win32"
        ? process.env.LOCALAPPDATA || join(home, "AppData", "Local")
        : join(home, ".cache"));
  return join(root, "lmfpd");
}

function normalizeBankModelEntry(m) {
  if (!m || typeof m !== "object") return null;
  const model = String(m.id || m.model || "").trim();
  if (!model) return null;
  return {
    model,
    display_name: String(m.display_name || model).trim(),
    family: String(m.family || "").trim(),
    family_name: String(m.family_name || m.family || "").trim(),
  };
}

export function readBankModelsFromDataBin(cachePath = join(lmfpdCacheRoot(), "data.bin")) {
  if (!cachePath || !existsSync(cachePath)) return null;
  let fd;
  try {
    fd = openSync(cachePath, "r");
    const lenBuf = Buffer.alloc(4);
    const readLen = readSync(fd, lenBuf, 0, 4, 0);
    if (readLen < 4) return null;
    const headerLen = lenBuf.readUInt32LE(0);
    if (headerLen <= 0 || headerLen > 16 * 1024 * 1024) return null;
    const jsonBuf = Buffer.alloc(headerLen);
    const readJson = readSync(fd, jsonBuf, 0, headerLen, 4);
    if (readJson < headerLen) return null;
    const bundle = JSON.parse(jsonBuf.toString("utf8"));
    const models = Array.isArray(bundle?.models)
      ? bundle.models.map(normalizeBankModelEntry).filter(Boolean)
      : [];
    return {
      builtAt: bundle?.built_at ?? null,
      models,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function readBankModelsFromOfflineDir(dir) {
  const check = validateOfflineDir(dir);
  if (!check.valid) return null;
  try {
    const raw = JSON.parse(readFileSync(join(check.dir, "unified_bank.json"), "utf8"));
    const models = Array.isArray(raw?.models)
      ? raw.models.map(normalizeBankModelEntry).filter(Boolean)
      : [];
    return {
      builtAt: raw?.built_at ?? null,
      models,
    };
  } catch {
    return null;
  }
}

function cacheFile(options) {
  return options.cachePath || join(lmfpdCacheRoot(), "data.bin");
}

function catalogFor(sourceKind, offlineDir, cachePath) {
  return sourceKind === "offline_dir"
    ? readBankModelsFromOfflineDir(offlineDir)
    : readBankModelsFromDataBin(cachePath);
}

export function getBankModels(options = {}) {
  const offlineDir = options.offlineDir ?? active?.offlineDir ?? "";
  const dirFirst = Boolean(offlineDir && options.checkOnline === false);
  const cachePath = options.cachePath || active?.cachePath || cacheFile(options);
  if (
    active && active.offlineDir === offlineDir && active.cachePath === cachePath &&
    (!dirFirst || !active.online || active.sourceKind === "offline_dir")
  ) {
    // The SDK may update data.bin in the background. A newer bank on disk
    // must not replace the model list for the detector still scoring in memory.
    if (options.reload || !active.models.length) {
      const fresh = catalogFor(active.sourceKind, offlineDir, cachePath);
      if (fresh && fresh.builtAt === active.detector.builtAt) active.models = fresh.models;
    }
    return { builtAt: active.detector.builtAt, count: active.models.length, models: active.models };
  }
  const key = JSON.stringify([offlineDir, cachePath, dirFirst]);
  if (!catalog || catalog.key !== key || options.reload) {
    const loaded = dirFirst
      ? readBankModelsFromOfflineDir(offlineDir) || readBankModelsFromDataBin(cachePath)
      : readBankModelsFromDataBin(cachePath) || readBankModelsFromOfflineDir(offlineDir);
    catalog = loaded ? { key, ...loaded } : null;
  }
  const models = catalog?.models || [];
  return { builtAt: catalog?.builtAt ?? null, count: models.length, models };
}

export function rememberBankModels(detector, results) {
  if (active && detector === active.detector && !active.models.length && Array.isArray(results)) {
    active.models = results.map(normalizeBankModelEntry).filter(Boolean);
  }
}

export function detectorSource(detector) {
  return sources.get(detector) || "unloaded";
}

export function checkModelInBank(claimedModel, claimedDisplayName = "", options = {}) {
  const { models, builtAt } = getBankModels(options);
  if (!models.length) {
    return {
      loaded: false,
      inBank: null,
      matched: null,
      totalModels: 0,
      builtAt,
    };
  }
  const matched = findClaimedInBank(claimedModel, models, claimedDisplayName);
  return {
    loaded: true,
    inBank: Boolean(matched),
    matched: matched
      ? {
          model: matched.model,
          display_name: matched.display_name,
          family: matched.family,
          family_name: matched.family_name || matched.family,
          ...(matched.versionGroup ? { versionGroup: true } : {}),
        }
      : null,
    totalModels: models.length,
    builtAt,
  };
}

function withTimeout(promise, ms, label = "timeout") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function validateOfflineDir(dir) {
  const clean = typeof dir === "string" ? dir.trim() : "";
  if (!clean) return { valid: false, dir: "", reason: "empty" };
  const hasBank = existsSync(join(clean, "unified_bank.json"));
  const hasBin = existsSync(join(clean, "shared_detector.bin"));
  if (!hasBank || !hasBin) {
    return {
      valid: false,
      dir: clean,
      reason: `Missing ${!hasBank ? "unified_bank.json" : ""}${!hasBank && !hasBin ? " & " : ""}${!hasBin ? "shared_detector.bin" : ""}`,
    };
  }
  return { valid: true, dir: clean, reason: null };
}

// An existing SDK cache is returned immediately even with ttl: 0. Download
// into a new file for explicit refreshes, then promote only a completed load.
async function refreshOnline(load, cache, timeoutMs) {
  const staging = `${cache}.refresh-${randomUUID()}`;
  const pending = load({ cache: staging, ttl: 0 });
  try {
    const detector = await withTimeout(pending, timeoutMs, "online_bank_timeout");
    await rename(staging, cache);
    return detector;
  } catch (error) {
    // A timed-out SDK download can still finish. Never publish it later.
    Promise.resolve(pending).catch(() => {}).then(() => unlink(staging).catch(() => {}));
    throw error;
  }
}

export async function getDetector(options = {}) {
  const startedIn = generation;
  const load = options.loadDetectorImpl || loadDetector;
  const offlineDir = typeof options.offlineDir === "string" ? options.offlineDir.trim() : "";
  const cachePath = cacheFile(options);
  const offlineOnly = Boolean(offlineDir && options.preferOfflineDir);
  const force = Boolean(options.forceRefresh && !offlineOnly);
  const online = !offlineOnly && (force || options.checkOnline !== false);
  const current = active?.offlineDir === offlineDir && active.cachePath === cachePath ? active : null;
  if (!force && !offlineOnly && current &&
      (options.reuseActive || (current.online === online && Date.now() - current.loadedAt < 300_000))) {
    return current.detector;
  }

  let lastError = null;
  function activate(detector, sourceKind) {
    sources.set(detector, sourceKind);
    // A settings change invalidates any load started with the old preferences.
    if (startedIn !== generation) return detector;
    const info = catalogFor(sourceKind, offlineDir, cachePath);
    const models = Array.isArray(detector.models)
      ? detector.models.map(normalizeBankModelEntry).filter(Boolean)
      : info && info.builtAt === detector.builtAt ? info.models : [];
    active = { detector, models, sourceKind, offlineDir, cachePath, online, lastError, loadedAt: Date.now() };
    catalog = null;
    return detector;
  }

  if (online) {
    try {
      const cached = !force && readBankModelsFromDataBin(cachePath);
      const timeout = options.onlineTimeoutMs ?? (force ? 60_000 : cached ? 8_000 : 30_000);
      const detector = force
        ? await refreshOnline(load, cachePath, timeout)
        : await withTimeout(load({ cache: cachePath, ttl: 3600 }), timeout, "online_bank_timeout");
      return activate(detector, cached && cached.builtAt === detector.builtAt ? "cache" : "online");
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  // Cache TTL alone cannot prevent network calls if data.bin is absent or
  // corrupt. Empty SDK sources permit cache reads but have no download URLs.
  const localSources = !online && offlineDir ? ["offline_dir", "cache"] : ["cache", "offline_dir"];
  for (const sourceKind of localSources) {
    try {
      if (sourceKind === "offline_dir") {
        if (!offlineDir) continue;
        const check = validateOfflineDir(offlineDir);
        if (!check.valid) throw new Error(`Offline bank directory invalid: ${check.reason}`);
        return activate(await load({ source: resolve(check.dir) }), sourceKind);
      }
      return activate(await load({ cache: cachePath, source: [], ttl: Infinity }), sourceKind);
    } catch (err) {
      if (offlineOnly) throw err;
      if (sourceKind === "offline_dir") lastError ||= err?.message || String(err);
    }
  }
  if (current) {
    if (startedIn === generation) active = { ...current, lastError, loadedAt: Date.now(), online };
    return current.detector;
  }
  throw new Error(
    `No usable local Dubias reference bank. Download once or configure an offline directory.${lastError ? " " + lastError : ""}`,
  );
}

export async function refreshDetector(options = {}) {
  const detector = await getDetector({ ...options, forceRefresh: true });
  if (active?.detector !== detector) throw new Error("Reference bank preferences changed while loading.");
  return getDetectorStatus();
}

export function getDetectorStatus() {
  return {
    loaded: Boolean(active),
    builtAt: active?.detector.builtAt ?? null,
    sourceKind: active?.sourceKind || "unloaded",
    offlineDir: active?.offlineDir || "",
    lastCheckedAt: active ? new Date(active.loadedAt).toISOString() : null,
    lastError: active?.lastError ?? null,
    modelCount: active?.models.length ?? getBankModels().count,
  };
}

export function resetDetectorCache() {
  generation++;
  active = null;
  catalog = null;
}
