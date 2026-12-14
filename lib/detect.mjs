import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildRequest, loadDetector } from "lmfpd-sdk";
import { DEFAULT_GATEWAY_URL, ensureLoopbackNoProxy, resolveMagpieApiBase } from "./magpie.mjs";
import { cleanApiKey, validateBaseUrl } from "./secrets.mjs";

export const SUPPORTED_APIS = ["responses", "chat_completions", "messages", "gemini"];

let detectorInstance = null;
let bankMeta = {
  loaded: false,
  builtAt: null,
  sourceKind: "unloaded", // 'online' | 'cache' | 'offline_dir' | 'unloaded'
  offlineDir: "",
  lastCheckedAt: null,
  lastError: null,
};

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

/**
 * Resilient reference bank loader:
 * 1. If forceRefresh or checkOnline is requested, tries upstream first (ttl: 0, bounded timeout).
 * 2. If offline / upstream fails, automatically falls back to:
 *    (a) in-memory detector or local cached data.bin,
 *    (b) user-configured offlineDir (unified_bank.json + shared_detector.bin).
 */
export async function getDetector(options = {}) {
  const loadImpl = options.loadDetectorImpl || loadDetector;
  const offlineDir = typeof options.offlineDir === "string" ? options.offlineDir.trim() : "";
  const forceRefresh = Boolean(options.forceRefresh);
  const checkOnline = options.checkOnline !== false;
  const onlineTimeoutMs = options.onlineTimeoutMs ?? 8_000;

  // Throttle automatic pre-detect online re-checks to at most once every 5 minutes unless forced
  const checkedRecently =
    bankMeta.lastCheckedAt && Date.now() - Date.parse(bankMeta.lastCheckedAt) < 5 * 60_000;

  if (detectorInstance && !forceRefresh && (!checkOnline || checkedRecently)) {
    return detectorInstance;
  }

  let onlineErr = null;

  // Step 1: Online-first attempt (forces upstream check with ttl: 0 when refreshing)
  if (checkOnline || forceRefresh) {
    try {
      const det = await withTimeout(
        loadImpl({ ttl: forceRefresh ? 0 : 3600 }),
        onlineTimeoutMs,
        "online_bank_timeout",
      );
      detectorInstance = det;
      bankMeta = {
        loaded: true,
        builtAt: det.builtAt ?? null,
        sourceKind: "online",
        offlineDir,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
      };
      return det;
    } catch (err) {
      onlineErr = err?.message || String(err);
    }
  }

  // Step 2: Automatic fallback to local OS cache (data.bin)
  try {
    const det = await loadImpl({ ttl: 86400 * 3650 });
    detectorInstance = det;
    bankMeta = {
      loaded: true,
      builtAt: det.builtAt ?? null,
      sourceKind: "cache",
      offlineDir,
      lastCheckedAt: new Date().toISOString(),
      lastError: onlineErr,
    };
    return det;
  } catch (cacheErr) {
    onlineErr = onlineErr || cacheErr?.message || String(cacheErr);
  }

  // Step 3: Automatic fallback to user-configured local offline directory
  if (offlineDir) {
    const check = validateOfflineDir(offlineDir);
    if (check.valid) {
      const det = await loadImpl({ source: check.dir });
      detectorInstance = det;
      bankMeta = {
        loaded: true,
        builtAt: det.builtAt ?? null,
        sourceKind: "offline_dir",
        offlineDir: check.dir,
        lastCheckedAt: new Date().toISOString(),
        lastError: onlineErr,
      };
      return det;
    }
    throw new Error(
      `Online bank unavailable (${onlineErr}) and offline directory invalid (${check.reason})`,
    );
  }

  if (detectorInstance) {
    bankMeta = { ...bankMeta, lastError: onlineErr };
    return detectorInstance;
  }

  throw new Error(`Failed to load Dubias reference bank: ${onlineErr || "unknown error"}`);
}

export async function refreshDetector(options = {}) {
  const offlineDir = typeof options.offlineDir === "string" ? options.offlineDir.trim() : "";
  // If user specifically wants to load from offline dir without internet, handle cleanly
  if (options.preferOfflineDir && offlineDir) {
    const check = validateOfflineDir(offlineDir);
    if (!check.valid) {
      throw new Error(`Offline bank directory invalid: ${check.reason}`);
    }
    const loadImpl = options.loadDetectorImpl || loadDetector;
    const det = await loadImpl({ source: check.dir });
    detectorInstance = det;
    bankMeta = {
      loaded: true,
      builtAt: det.builtAt ?? null,
      sourceKind: "offline_dir",
      offlineDir: check.dir,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    };
    return getDetectorStatus();
  }
  await getDetector({ ...options, forceRefresh: true, checkOnline: true });
  return getDetectorStatus();
}

export function getDetectorStatus() {
  return { ...bankMeta };
}

export function resetDetectorCache() {
  detectorInstance = null;
  bankMeta = {
    loaded: false,
    builtAt: null,
    sourceKind: "unloaded",
    offlineDir: "",
    lastCheckedAt: null,
    lastError: null,
  };
}

/**
 * Identify which of Dubias's 5 challenge languages (zh/en/ja/ko/fr) was randomly drawn.
 */
export function detectChallengeLanguage(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) return "unknown";
  if (/[\uac00-\ud7af]/.test(prompt)) return "ko";
  if (/[\u3040-\u30ff]/.test(prompt)) return "ja";
  if (/[\u4e00-\u9fff]/.test(prompt)) return "zh";
  if (/[éèêàçùôîûœ]/i.test(prompt) || /\bentiers\b/i.test(prompt)) return "fr";
  return "en";
}

/**
 * Normalize model names for resilient comparison across vendor prefixes,
 * region namespaces (e.g. global:deepseek-v4.1-flash-sg), dots vs hyphens, and tags.
 */
export function normalizeModelName(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  const slashIdx = s.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < s.length - 1) {
    s = s.slice(slashIdx + 1);
  }
  s = s.replace(/^(?:global|us|eu|ap|cn|sg):/i, "");
  s = s.replace(/:[a-z0-9._-]+$/i, "");
  s = s.replace(/\([^)]*\)/g, "");
  s = s.replace(/[._\s]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return s;
}

function stripDateOrRegionSuffix(norm) {
  return norm
    .replace(/-(?:20\d{2}-?\d{2}-?\d{2})$/, "")
    .replace(/-(?:\d{4})$/, "")
    .replace(/-(?:sg|us|eu|cn|global|latest|basic)$/, "");
}

function modelsMatch(a, b) {
  const na = normalizeModelName(a);
  const nb = normalizeModelName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return stripDateOrRegionSuffix(na) === stripDateOrRegionSuffix(nb);
}

export function findClaimedInBank(claimedModel, results = [], claimedDisplayName = "") {
  if ((!claimedModel && !claimedDisplayName) || !Array.isArray(results) || results.length === 0) {
    return null;
  }
  const candidates = [claimedModel, claimedDisplayName].filter(Boolean);
  for (const cand of candidates) {
    for (const item of results) {
      if (modelsMatch(cand, item.model) || modelsMatch(cand, item.display_name)) {
        return item;
      }
    }
  }
  return null;
}

export function evaluateVerdict(claimedModel, analysis, samples = [], options = {}) {
  const minProbability = typeof options.minProbability === "number" ? options.minProbability : 0.5;
  const claimedDisplayName = typeof options.claimedDisplayName === "string" ? options.claimedDisplayName : "";
  const responseModels = Array.from(
    new Set(
      (Array.isArray(samples) ? samples : [])
        .map((s) => (typeof s?.response_model === "string" ? s.response_model.trim() : ""))
        .filter(Boolean),
    ),
  );
  const responseModelMismatch =
    Boolean(claimedModel || claimedDisplayName) &&
    responseModels.length > 0 &&
    !responseModels.some(
      (rm) => modelsMatch(claimedModel, rm) || (claimedDisplayName && modelsMatch(claimedDisplayName, rm)),
    );

  if (!analysis) {
    return {
      code: "error",
      severity: "error",
      claimedModel,
      claimedInBank: false,
      matchedEntry: null,
      topModel: null,
      topModelName: null,
      topFamily: null,
      topFamilyName: null,
      probability: null,
      responseModels,
      responseModelMismatch,
      reason: "no_analysis",
    };
  }

  const base = {
    claimedModel,
    topModel: analysis.prediction || null,
    topModelName: analysis.prediction_name || analysis.prediction || null,
    topFamily: analysis.family_prediction || null,
    topFamilyName: analysis.family_prediction_name || analysis.family_prediction || null,
    probability: typeof analysis.probability === "number" ? analysis.probability : null,
    decision: analysis.decision,
    responseModels,
    responseModelMismatch,
  };

  if (analysis.decision === "not_model") {
    return {
      ...base,
      code: "not_model",
      severity: "danger",
      claimedInBank: false,
      matchedEntry: null,
      reason: "non_model_sequence",
    };
  }

  const bankEntry = findClaimedInBank(claimedModel, analysis.results, claimedDisplayName);

  const isClosedSetDisclaimer =
    analysis.decision === "scored" &&
    analysis.probability_status === "reference_calibrated" &&
    analysis.evidence?.method === "reference-calibrated-ranking";
  const evidenceInsufficient =
    analysis.evidence?.insufficient === true && !isClosedSetDisclaimer;

  if (
    analysis.decision !== "scored" ||
    evidenceInsufficient ||
    base.probability === null ||
    base.probability < minProbability
  ) {
    return {
      ...base,
      code: "insufficient",
      severity: "muted",
      claimedInBank: Boolean(bankEntry),
      matchedEntry: bankEntry
        ? { model: bankEntry.model, display_name: bankEntry.display_name, family: bankEntry.family }
        : null,
      reason:
        analysis.decision !== "scored"
          ? `decision_${analysis.decision}`
          : evidenceInsufficient
            ? analysis.evidence.reason || "evidence_insufficient"
            : "low_probability",
    };
  }

  if (!bankEntry) {
    return {
      ...base,
      code: "out_of_set",
      severity: "info",
      claimedInBank: false,
      matchedEntry: null,
      reason: "claimed_model_not_in_reference_bank",
    };
  }

  if (
    modelsMatch(bankEntry.model, analysis.prediction) ||
    modelsMatch(claimedModel, analysis.prediction) ||
    modelsMatch(claimedModel, analysis.prediction_name) ||
    (claimedDisplayName &&
      (modelsMatch(claimedDisplayName, analysis.prediction) ||
        modelsMatch(claimedDisplayName, analysis.prediction_name)))
  ) {
    return {
      ...base,
      code: "match",
      severity: "ok",
      claimedInBank: true,
      matchedEntry: {
        model: bankEntry.model,
        display_name: bankEntry.display_name,
        family: bankEntry.family,
      },
      reason: "exact_or_alias_match",
    };
  }

  if (
    bankEntry.family &&
    analysis.family_prediction &&
    bankEntry.family.toLowerCase() === analysis.family_prediction.toLowerCase()
  ) {
    return {
      ...base,
      code: "family_mismatch",
      severity: "warn",
      claimedInBank: true,
      matchedEntry: {
        model: bankEntry.model,
        display_name: bankEntry.display_name,
        family: bankEntry.family,
      },
      reason: "same_family_different_model",
    };
  }

  return {
    ...base,
    code: "mismatch",
    severity: "danger",
    claimedInBank: true,
    matchedEntry: {
      model: bankEntry.model,
      display_name: bankEntry.display_name,
      family: bankEntry.family,
    },
    reason: "cross_family_mismatch",
  };
}

export function sanitizeSample(sample, index, challenge = null) {
  const prompt = challenge?.prompt ?? null;
  return {
    index,
    state: sample?.state ?? "queued",
    count: sample?.count ?? 0,
    expected_count: sample?.expected_count ?? challenge?.expected_count ?? 0,
    first_byte_ms: sample?.first_byte_ms ?? null,
    response_model: sample?.response_model ?? null,
    response_id: sample?.response_id ?? null,
    error: sample?.error ?? null,
    language: prompt ? detectChallengeLanguage(prompt) : sample?.language ?? null,
    challengePrompt: prompt,
    parsedText: typeof sample?.text === "string" ? sample.text : null,
  };
}

export function validateDetectInput(raw, gatewayUrl = DEFAULT_GATEWAY_URL) {
  const sourceMode = raw?.sourceMode === "magpie" ? "magpie" : "external";
  let baseUrl;
  let apiKey;
  let requestModel;
  let claimedModel;
  let claimedDisplayName = String(raw?.claimedDisplayName || "").trim();
  let providerId = String(raw?.providerId || "").trim();
  let providerName = String(raw?.providerName || "").trim();
  let magpieModelId = String(raw?.magpieModelId || "").trim();

  if (sourceMode === "magpie") {
    if (!magpieModelId) {
      magpieModelId = String(raw?.model || "").trim();
    }
    if (!magpieModelId) {
      throw new Error("Please select a Magpie provider model");
    }
    baseUrl = resolveMagpieApiBase(raw?.gatewayUrl || gatewayUrl);
    apiKey = cleanApiKey(raw?.apiKey) || "magpie-fingerprint";
    requestModel = magpieModelId;
    const slashIdx = magpieModelId.indexOf("/");
    if (!providerId && slashIdx > 0) providerId = magpieModelId.slice(0, slashIdx);
    const rawPart = slashIdx > 0 ? magpieModelId.slice(slashIdx + 1) : magpieModelId;
    claimedModel = String(raw?.claimedModel || rawPart).trim();
  } else {
    baseUrl = validateBaseUrl(raw?.baseUrl);
    apiKey = cleanApiKey(raw?.apiKey);
    if (!apiKey) {
      throw new Error("API Key is required");
    }
    requestModel = String(raw?.model || "").trim();
    if (!requestModel) {
      throw new Error("Model name is required");
    }
    claimedModel = String(raw?.claimedModel || requestModel).trim();
  }

  const api = raw?.api || "chat_completions";
  if (!SUPPORTED_APIS.includes(api)) {
    throw new Error(`Unsupported API protocol: ${api}`);
  }
  if (sourceMode === "magpie" && api === "gemini") {
    throw new Error("Magpie gateway models use chat_completions, responses, or messages");
  }

  const count = raw?.count === undefined ? 3 : Number(raw.count);
  if (!Number.isInteger(count) || count < 1 || count > 3) {
    throw new Error("count must be an integer between 1 and 3");
  }
  const parallel = raw?.parallel === undefined ? count : Math.min(count, Math.max(1, Number(raw.parallel)));
  const timeout = raw?.timeout === undefined ? 120 : Number(raw.timeout);
  if (!Number.isFinite(timeout) || timeout < 5 || timeout > 600) {
    throw new Error("timeout must be between 5 and 600 seconds");
  }
  const effort = typeof raw?.effort === "string" && raw.effort.trim() ? raw.effort.trim() : undefined;
  const stream = raw?.stream === undefined ? true : Boolean(raw.stream);
  const strict = Boolean(raw?.strict);

  return {
    sourceMode,
    providerId,
    providerName,
    magpieModelId,
    baseUrl,
    apiKey,
    requestModel,
    claimedModel,
    claimedDisplayName,
    api,
    effort,
    count,
    parallel,
    timeout,
    stream,
    strict,
  };
}

export function isAcceptedSample(sample) {
  return Boolean(
    sample &&
      (sample.state === "complete" || sample.state === "truncated") &&
      typeof sample.parsedText === "string" &&
      sample.parsedText.length > 0,
  );
}

function formatDetectionResult({
  cfg,
  detector,
  bankSource,
  durationMs,
  samplesSummary,
  analysis,
  error,
  minProbability,
}) {
  const verdict = evaluateVerdict(cfg.claimedModel, analysis, samplesSummary, {
    minProbability,
    claimedDisplayName: cfg.claimedDisplayName,
  });
  return {
    builtAt: detector?.builtAt ?? null,
    bankSource: bankSource || bankMeta.sourceKind,
    sourceMode: cfg.sourceMode,
    providerId: cfg.providerId,
    providerName: cfg.providerName,
    magpieModelId: cfg.magpieModelId,
    baseUrl: cfg.baseUrl,
    claimedModel: cfg.claimedModel,
    claimedDisplayName: cfg.claimedDisplayName,
    api: cfg.api,
    effort: cfg.effort ?? "",
    durationMs,
    samples: samplesSummary,
    analysis: analysis
      ? {
          decision: analysis.decision,
          prediction: analysis.prediction,
          prediction_name: analysis.prediction_name,
          family_prediction: analysis.family_prediction,
          family_prediction_name: analysis.family_prediction_name,
          ranking_score: analysis.ranking_score,
          probability: analysis.probability,
          probability_status: analysis.probability_status,
          used_outputs: analysis.used_outputs,
          diagnostics: analysis.diagnostics,
          sequence: analysis.sequence,
          evidence: analysis.evidence,
          topResults: (analysis.results || []).slice(0, 10),
        }
      : null,
    verdict,
    error: error || null,
  };
}

export async function runDetection(rawConfig, options = {}) {
  const cfg = validateDetectInput(rawConfig, options.gatewayUrl);
  if (cfg.sourceMode === "magpie") {
    ensureLoopbackNoProxy();
  }
  const detector =
    options.detector ||
    (await getDetector({
      offlineDir: options.offlineBankDir || "",
      checkOnline: options.checkBankBeforeDetect !== false,
      ...(options.detectorOptions || {}),
    }));

  const ctrl = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => ctrl.abort(externalSignal.reason || new Error("cancelled"));
  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason || new Error("cancelled"));
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const totalTimeoutMs =
    options.totalTimeoutMs ?? Math.max(240_000, (cfg.timeout + 90) * 1000);
  let timedOut = false;
  const hardTimer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new Error("round_total_timeout"));
  }, totalTimeoutMs);

  const startedAt = Date.now();
  try {
    const result = await detector.detect(
      {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.requestModel,
        api: cfg.api,
        effort: cfg.effort,
        count: cfg.count,
        parallel: cfg.parallel,
        stream: cfg.stream,
        strict: cfg.strict,
        timeout: cfg.timeout,
      },
      {
        signal: ctrl.signal,
        onSample: (index, sample) => {
          options.onSample?.(index, sanitizeSample(sample, index));
        },
      },
    );

    const durationMs = Date.now() - startedAt;
    const challenges = Array.isArray(result.challenges) ? result.challenges : [];
    const samplesSummary = (result.samples || []).map((s, idx) =>
      sanitizeSample(s, idx, challenges[idx] ?? null),
    );
    const error = timedOut
      ? `Total round timeout after ${Math.round(totalTimeoutMs / 1000)}s`
      : result.error || null;

    return formatDetectionResult({
      cfg,
      detector,
      bankSource: bankMeta.sourceKind,
      durationMs,
      samplesSummary,
      analysis: result.analysis,
      error,
      minProbability: options.minProbability,
    });
  } finally {
    clearTimeout(hardTimer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Retry a single sample slot (0..count-1) with live streaming progress and cancellation support.
 */
export async function runSingleSample(rawConfig, options = {}) {
  const cfg = validateDetectInput(rawConfig, options.gatewayUrl);
  const sampleIndex = Number.isInteger(options.index) ? options.index : 0;
  if (cfg.sourceMode === "magpie") {
    ensureLoopbackNoProxy();
  }
  const detector =
    options.detector ||
    (await getDetector({
      offlineDir: options.offlineBankDir || "",
      checkOnline: options.checkBankBeforeDetect !== false,
      ...(options.detectorOptions || {}),
    }));

  const ctrl = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => ctrl.abort(externalSignal.reason || new Error("cancelled"));
  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason || new Error("cancelled"));
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const totalTimeoutMs =
    options.totalTimeoutMs ?? Math.max(180_000, (cfg.timeout + 60) * 1000);
  let timedOut = false;
  const hardTimer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new Error("sample_retry_timeout"));
  }, totalTimeoutMs);

  const startedAt = Date.now();
  try {
    const result = await detector.detect(
      {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.requestModel,
        api: cfg.api,
        effort: cfg.effort,
        count: 1,
        parallel: 1,
        stream: cfg.stream,
        strict: false,
        timeout: cfg.timeout,
      },
      {
        signal: ctrl.signal,
        onSample: (_idx, sample) => {
          options.onSample?.(sanitizeSample(sample, sampleIndex));
        },
      },
    );

    const durationMs = Date.now() - startedAt;
    const challenge = Array.isArray(result.challenges) ? result.challenges[0] ?? null : null;
    const rawSample = Array.isArray(result.samples) ? result.samples[0] ?? null : null;
    const sample = sanitizeSample(rawSample, sampleIndex, challenge);
    if (timedOut && sample.state !== "complete" && sample.state !== "truncated") {
      sample.state = "failed";
      sample.error = `Sample retry timeout after ${Math.round(totalTimeoutMs / 1000)}s`;
    }
    return {
      sample,
      builtAt: detector.builtAt ?? null,
      bankSource: bankMeta.sourceKind,
      durationMs,
      error: timedOut
        ? `Sample retry timeout after ${Math.round(totalTimeoutMs / 1000)}s`
        : sample.error || null,
    };
  } finally {
    clearTimeout(hardTimer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Score a set of collected samples (e.g. after retrying an interrupted sample) using the loaded detector.
 */
export async function scoreSamples(rawConfig, samples = [], options = {}) {
  const cfg = validateDetectInput(rawConfig, options.gatewayUrl);
  const detector =
    options.detector ||
    (await getDetector({
      offlineDir: options.offlineBankDir || "",
      checkOnline: false,
      ...(options.detectorOptions || {}),
    }));

  const normalizedSamples = (Array.isArray(samples) ? samples : []).map((s, idx) => ({
    ...s,
    index: idx,
  }));
  const acceptedCount = normalizedSamples.filter(isAcceptedSample).length;
  const durationMs = typeof options.durationMs === "number" ? options.durationMs : 0;

  let analysis = null;
  let error = null;

  if (!acceptedCount) {
    error = cfg.strict
      ? "Strict mode requires 3/3 successful samples; received 0/3."
      : "No valid samples. This round cannot be scored.";
  } else if (cfg.strict && acceptedCount !== 3) {
    error = `Strict mode requires 3/3 successful samples; received ${acceptedCount}/3.`;
  } else {
    const outputs = normalizedSamples.map((s) => ({
      text: isAcceptedSample(s) ? s.parsedText : "",
      expected_count:
        Number.isSafeInteger(Number(s?.expected_count)) && Number(s.expected_count) > 0
          ? Number(s.expected_count)
          : 300,
    }));
    try {
      analysis = detector.analyze(outputs, { strict: cfg.strict });
      if (!analysis?.results?.length) {
        error = analysis?.evidence?.reason || null;
      }
    } catch (err) {
      error = err?.message || "Scoring failed. Check that the reference bank and detector files are valid.";
    }
  }

  return formatDetectionResult({
    cfg,
    detector,
    bankSource: bankMeta.sourceKind,
    durationMs,
    samplesSummary: normalizedSamples,
    analysis,
    error,
    minProbability: options.minProbability,
  });
}

function orderedApisForProbe(baseUrl, model, sourceMode) {
  if (sourceMode === "magpie") {
    return ["chat_completions", "responses", "messages"];
  }
  const u = (baseUrl || "").toLowerCase();
  const m = (model || "").toLowerCase();
  if (u.includes("anthropic") || m.startsWith("claude")) {
    return ["messages", "chat_completions", "responses", "gemini"];
  }
  if (u.includes("generativelanguage") || m.startsWith("gemini")) {
    return ["gemini", "chat_completions", "responses", "messages"];
  }
  return ["chat_completions", "responses", "messages", "gemini"];
}

export async function probeProtocol(rawConfig, options = {}) {
  const sourceMode = rawConfig?.sourceMode === "magpie" ? "magpie" : "external";
  const baseUrl =
    sourceMode === "magpie"
      ? resolveMagpieApiBase(rawConfig?.gatewayUrl || options.gatewayUrl)
      : validateBaseUrl(rawConfig?.baseUrl);
  const apiKey =
    sourceMode === "magpie"
      ? cleanApiKey(rawConfig?.apiKey) || "magpie-fingerprint"
      : cleanApiKey(rawConfig?.apiKey);
  if (!apiKey) throw new Error("API Key is required");
  const model = String(
    sourceMode === "magpie" ? rawConfig?.magpieModelId || rawConfig?.model || "" : rawConfig?.model || "",
  ).trim();
  if (!model) throw new Error("Model name is required");
  const effort = typeof rawConfig?.effort === "string" && rawConfig.effort.trim() ? rawConfig.effort.trim() : undefined;

  if (sourceMode === "magpie") ensureLoopbackNoProxy();

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const attempts = [];

  for (const api of orderedApisForProbe(baseUrl, model, sourceMode)) {
    if (options.signal?.aborted) break;
    const reqSpec = buildRequest(
      { baseUrl, apiKey, model, api, effort, stream: true, timeout: Math.ceil(timeoutMs / 1000) },
      "Reply with only the number 1.",
    );
    if ("error" in reqSpec) {
      attempts.push({ api, ok: false, status: null, error: reqSpec.error });
      continue;
    }

    const body = { ...reqSpec.body };
    if (api === "chat_completions") body.max_tokens = 8;
    else if (api === "responses") body.max_output_tokens = 16;
    else if (api === "messages") body.max_tokens = 16;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("probe_timeout")), timeoutMs);
    const onExt = () => ctrl.abort(new Error("cancelled"));
    options.signal?.addEventListener("abort", onExt, { once: true });

    const started = Date.now();
    try {
      const res = await fetchImpl(reqSpec.url, {
        method: "POST",
        headers: reqSpec.headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const ms = Date.now() - started;
      if (!res.ok) {
        let snippet = "";
        try {
          snippet = (await res.text()).slice(0, 180);
        } catch {
          // ignore
        }
        attempts.push({ api, ok: false, status: res.status, ms, error: snippet || `HTTP ${res.status}` });
        continue;
      }
      const reader = res.body?.getReader?.();
      let gotData = false;
      if (reader) {
        const { value } = await reader.read();
        gotData = Boolean(value && value.byteLength > 0);
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      } else {
        gotData = true;
      }
      ctrl.abort();
      attempts.push({ api, ok: gotData, status: res.status, ms });
      if (gotData) {
        return { detectedApi: api, attempts };
      }
    } catch (err) {
      const ms = Date.now() - started;
      attempts.push({ api, ok: false, status: null, ms, error: err?.message || String(err) });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExt);
    }
  }

  return { detectedApi: null, attempts };
}
