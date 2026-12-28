import { buildRequest } from "lmfpd-sdk";
import { readProbeResponse } from "./probe.mjs";
import { detectorSource, getDetector, rememberBankModels } from "./bank.mjs";
import { compareModelIds, findClaimedInBank, modelsMatch, normalizeModelName } from "./models.mjs";
import { DEFAULT_GATEWAY_URL, ensureLoopbackNoProxy, resolveMagpieApiBase } from "./magpie.mjs";
import { cleanApiKey, validateBaseUrl } from "./secrets.mjs";
import {
  aggregateUsage,
  attachMetricsToSamples,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_NO_THINK_MAX_TOKENS,
  withCleanStreamDrain,
} from "./stream-drain.mjs";

export {
  checkModelInBank,
  getBankModels,
  getDetector,
  getDetectorStatus,
  readBankModelsFromDataBin,
  readBankModelsFromOfflineDir,
  refreshDetector,
  resetDetectorCache,
  validateOfflineDir,
} from "./bank.mjs";
export { findClaimedInBank, modelsMatch, normalizeModelName } from "./models.mjs";
export const SUPPORTED_APIS = ["responses", "chat_completions", "messages", "gemini"];
export const SUPPORTED_SERVICE_TIERS = ["flex", "default", "fast", "ultrafast"];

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

function compareEntries(claimed, predicted) {
  if (!claimed || !predicted) return "different";
  if (claimed.family && predicted.family && claimed.family.toLowerCase() !== predicted.family.toLowerCase()) {
    return "different";
  }
  if (claimed.model === predicted.model) return "exact";
  const relation = compareModelIds(claimed.model, predicted.model);
  // Two explicit bank IDs with identical short names may belong to distinct
  // providers. Only dated variants may bridge two distinct rows.
  if (relation === "exact" && !claimed.versionGroup && !predicted.versionGroup &&
      normalizeModelName(claimed.model) === normalizeModelName(predicted.model)) {
    return "different";
  }
  return relation;
}

export function isPredictionMatchingClaimed(claimedModel, claimedDisplayName, analysis) {
  if (!analysis || !["scored", "partial"].includes(analysis.decision)) return false;
  // Formatted results contain only ten candidates. Preserve the comparison
  // made against the full bank before truncating the ranking.
  if (!analysis.results && typeof analysis.predictionMatchesClaimed === "boolean") {
    return analysis.predictionMatchesClaimed;
  }
  const results = analysis.results || analysis.topResults || [];
  const predicted = analysis.prediction || analysis.prediction_name;
  if (!predicted) return false;
  if (!results.length) return modelsMatch(claimedModel, predicted);
  const claimed = findClaimedInBank(claimedModel, results, claimedDisplayName);
  const relation = compareEntries(claimed, findClaimedInBank(predicted, results));
  return relation === "exact" || relation === "version_match";
}

function distribution(samples, field, normalize = (name) => name) {
  const counts = new Map();
  let missing = 0;
  for (const sample of samples) {
    const raw = sample[field];
    const name = typeof raw === "string" ? normalize(raw.trim()) : "";
    if (!name) missing++;
    else counts.set(name, (counts.get(name) || 0) + 1);
  }
  return { names: [...counts.keys()], counts: Object.fromEntries(counts), missing };
}

function summarizeResponses(samples, claimedModel, bankEntry, results, options) {
  const usable = (Array.isArray(samples) ? samples : []).filter(
    (s) => s && (!s.state || s.state === "complete" || s.state === "truncated"),
  );
  const responseEntries = new Map();
  const models = distribution(usable, "response_model", (name) => {
    const entry = findClaimedInBank(name, results);
    if (entry) {
      responseEntries.set(entry.model, entry);
      return entry.model;
    }
    // A gateway can echo an opaque request ID even when only its display
    // name is known to the bank.
    if (bankEntry && modelsMatch(claimedModel, name)) {
      responseEntries.set(bankEntry.model, bankEntry);
      return bankEntry.model;
    }
    return normalizeModelName(name);
  });
  const accounts = distribution(usable, "routed_account");
  const pin = options.accountPin?.trim();
  const mismatches = models.names.filter((name) => {
    if (!bankEntry) return !modelsMatch(claimedModel, name);
    const relation = compareEntries(bankEntry, responseEntries.get(name));
    return relation !== "exact" && relation !== "version_match";
  });
  const status = !models.names.length || (!claimedModel && !bankEntry) ? "unknown"
    : !mismatches.length ? "match"
    : mismatches.length === models.names.length ? "mismatch" : "partial_mismatch";
  return {
    responseModels: models.names,
    responseModelCounts: models.counts,
    responseModelMissing: models.missing,
    responseModelStatus: status,
    responseModelMismatch: status === "mismatch" || status === "partial_mismatch",
    routedAccounts: accounts.names,
    routedAccountCounts: accounts.counts,
    routedAccountMissing: accounts.missing,
    routedAccountMismatch: accounts.names.length > 1 || Boolean(pin && accounts.names.some((name) => name !== pin)),
  };
}

export function evaluateVerdict(claimedModel, analysis, samples = [], options = {}) {
  const minProbability = typeof options.minProbability === "number" ? options.minProbability : 0.5;
  const claimedDisplayName = typeof options.claimedDisplayName === "string" ? options.claimedDisplayName : "";
  const bankEntry = findClaimedInBank(claimedModel, analysis?.results, claimedDisplayName);
  const responses = summarizeResponses(samples, claimedModel, bankEntry, analysis?.results, options);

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
      ...responses,
      reason: "no_analysis",
    };
  }

  const base = {
    claimedModel,
    // Persist the actual cutoff so older runs never inherit a later setting.
    minProbability,
    topModel: analysis.prediction || null,
    topModelName: analysis.prediction_name || analysis.prediction || null,
    topFamily: analysis.family_prediction || null,
    topFamilyName: analysis.family_prediction_name || analysis.family_prediction || null,
    probability: typeof analysis.probability === "number" ? analysis.probability : null,
    decision: analysis.decision,
    ...responses,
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

  const isClosedSetDisclaimer =
    analysis.decision === "scored" &&
    analysis.probability_status === "reference_calibrated" &&
    analysis.evidence?.method === "reference-calibrated-ranking";
  const evidenceInsufficient =
    analysis.evidence?.insufficient === true && !isClosedSetDisclaimer;
  const matchedEntry = bankEntry ? {
    model: bankEntry.model, display_name: bankEntry.display_name, family: bankEntry.family,
    ...(bankEntry.versionGroup ? { versionGroup: true } : {}),
  } : null;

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
      matchedEntry,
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

  const prediction = findClaimedInBank(analysis.prediction || analysis.prediction_name, analysis.results);
  const relation = compareEntries(bankEntry, prediction);
  if (relation !== "different") {
    const differs = relation === "version_mismatch";
    const unknown = relation === "version_unconfirmed";
    return {
      ...base,
      code: differs ? "version_mismatch" : unknown ? "insufficient" : "match",
      severity: differs ? "warn" : unknown ? "muted" : "ok",
      claimedInBank: true,
      matchedEntry,
      reason: relation === "exact" ? "exact_or_alias_match" : relation,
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
      matchedEntry,
      reason: "same_family_different_model",
    };
  }

  return {
    ...base,
    code: "mismatch",
    severity: "danger",
    claimedInBank: true,
    matchedEntry,
    reason: "cross_family_mismatch",
  };
}

export function sanitizeSample(sample, index, challenge = null) {
  const prompt = challenge?.prompt ?? sample?.challengePrompt ?? null;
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
    parsedText: typeof sample?.text === "string" ? sample.text : typeof sample?.parsedText === "string" ? sample.parsedText : null,
    usage: sample?.usage ?? null,
    tokens_per_second: sample?.tokens_per_second ?? null,
    duration_ms: sample?.duration_ms ?? null,
    stream_drained: sample?.stream_drained ?? null,
    output_limited: Boolean(sample?.output_limited),
    routed_account: sample?.routed_account ?? null,
  };
}

function buildExtraHeadersForCfg(cfg) {
  if (cfg.sourceMode === "magpie" && cfg.accountPin) {
    let origin = "";
    try {
      origin = new URL(cfg.baseUrl).origin;
    } catch {
      origin = "";
    }
    return {
      extraHeaders: { "X-Magpie-Account": cfg.accountPin },
      extraHeadersOrigin: origin,
    };
  }
  return { extraHeaders: null, extraHeadersOrigin: "" };
}

export function validateDetectInput(raw, gatewayUrl = DEFAULT_GATEWAY_URL) {
  const sourceMode = raw?.sourceMode === "magpie" ? "magpie" : "external";
  let baseUrl;
  let apiKey;
  let requestModel;
  let claimedModel;
  const claimedDisplayName = sourceMode === "magpie" ? String(raw?.claimedDisplayName || "").trim() : "";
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
  const rawParallel =
    raw?.parallel === undefined
      ? count
      : typeof raw.parallel === "boolean" || (typeof raw.parallel === "string" && !raw.parallel.trim())
        ? NaN
        : Number(raw.parallel);
  if (!Number.isInteger(rawParallel) || rawParallel < 1 || rawParallel > 3) {
    throw new Error("parallel must be an integer between 1 and 3");
  }
  const parallel = Math.min(count, rawParallel);
  const timeout = raw?.timeout === undefined ? 120 : Number(raw.timeout);
  if (!Number.isFinite(timeout) || timeout < 5 || timeout > 600) {
    throw new Error("timeout must be between 5 and 600 seconds");
  }
  const effort = typeof raw?.effort === "string" && raw.effort.trim() ? raw.effort.trim() : undefined;
  const rawTier = typeof raw?.serviceTier === "string" ? raw.serviceTier.trim().toLowerCase() : "";
  if (rawTier && !SUPPORTED_SERVICE_TIERS.includes(rawTier)) {
    throw new Error(`Unsupported serviceTier: ${rawTier} (allowed: ${SUPPORTED_SERVICE_TIERS.join(", ")})`);
  }
  const serviceTier = rawTier && rawTier !== "default" ? rawTier : undefined;
  const stream = raw?.stream === undefined ? true : Boolean(raw.stream);
  const strict = Boolean(raw?.strict);
  const modelReasoning = raw?.modelReasoning === undefined ? null : Boolean(raw.modelReasoning);
  const rawAccountPin = typeof raw?.accountPin === "string" ? raw.accountPin.trim() : "";
  if (rawAccountPin && (/[\u0000-\u001f\u007f]/.test(rawAccountPin) || rawAccountPin.length > 256)) {
    throw new Error("Invalid accountPin");
  }
  const accountPin = sourceMode === "magpie" ? rawAccountPin : "";
  const accountLabel =
    sourceMode === "magpie" && typeof raw?.accountLabel === "string"
      ? raw.accountLabel.trim().slice(0, 160)
      : "";
  const credentialId =
    sourceMode === "external" && typeof raw?.credentialId === "string"
      ? raw.credentialId.trim().slice(0, 128)
      : "";
  const credentialLabel =
    sourceMode === "external" && typeof raw?.credentialLabel === "string"
      ? raw.credentialLabel.trim().slice(0, 160)
      : "";

  return {
    sourceMode,
    providerId,
    providerName,
    magpieModelId,
    accountPin,
    accountLabel,
    credentialId,
    credentialLabel,
    baseUrl,
    apiKey,
    requestModel,
    claimedModel,
    claimedDisplayName,
    api,
    effort,
    serviceTier,
    modelReasoning,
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
  durationMs,
  samplesSummary,
  analysis,
  error,
  minProbability,
}) {
  if (Array.isArray(analysis?.results) && analysis.results.length > 0) {
    rememberBankModels(detector, analysis.results);
  }
  const verdict = evaluateVerdict(cfg.claimedModel, analysis, samplesSummary, {
    minProbability,
    claimedDisplayName: cfg.claimedDisplayName,
    accountPin: cfg.accountPin,
  });
  const routedAccount = verdict.routedAccounts.length === 1 ? verdict.routedAccounts[0] : null;
  return {
    builtAt: detector?.builtAt ?? null,
    bankSource: detectorSource(detector),
    sourceMode: cfg.sourceMode,
    providerId: cfg.providerId,
    providerName: cfg.providerName,
    magpieModelId: cfg.magpieModelId,
    accountPin: cfg.accountPin || "",
    accountLabel: cfg.accountLabel || "",
    credentialId: cfg.credentialId || "",
    credentialLabel: cfg.credentialLabel || "",
    routedAccount,
    baseUrl: cfg.baseUrl,
    claimedModel: cfg.claimedModel,
    claimedDisplayName: cfg.claimedDisplayName,
    api: cfg.api,
    effort: cfg.effort ?? "",
    serviceTier: cfg.serviceTier ?? "",
    durationMs,
    usage: aggregateUsage(samplesSummary),
    samples: samplesSummary,
    analysis: analysis
      ? {
          decision: analysis.decision,
          predictionMatchesClaimed: isPredictionMatchingClaimed(cfg.claimedModel, cfg.claimedDisplayName, analysis),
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

function resolveMaxTokensCap(cfg, options) {
  if (options.maxTokensCap !== undefined) return options.maxTokensCap;
  const noThink = cfg.effort === "none" || (cfg.modelReasoning === false && !cfg.effort);
  if (!noThink) return null;
  // OpenAI GPT-5.x / o-series reject max_tokens on chat_completions; lmfpd-sdk deliberately omits it.
  if (cfg.api === "chat_completions" && (cfg.effort === "none" || cfg.modelReasoning === true)) {
    return null;
  }
  return DEFAULT_NO_THINK_MAX_TOKENS;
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
  const maxTokensCap = resolveMaxTokensCap(cfg, options);
  try {
    const headerOpts = buildExtraHeadersForCfg(cfg);
    const { result, records } = await withCleanStreamDrain(
      {
        userSignal: ctrl.signal,
        firstNumberTimeoutMs: cfg.timeout * 1000,
        stallTimeoutMs: options.stallTimeoutMs,
        drainGraceMs: options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
        maxTokensCap,
        ...headerOpts,
      },
      async (drainCtx) => {
        const res = await detector.detect(
          {
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            model: cfg.requestModel,
            api: cfg.api,
            effort: cfg.effort,
            serviceTier: cfg.serviceTier,
            count: cfg.count,
            parallel: cfg.parallel,
            stream: cfg.stream,
            strict: cfg.strict,
            timeout: cfg.timeout,
          },
          {
            signal: ctrl.signal,
            onSample: (index, sample) => {
              drainCtx.progress[index]?.(sample.count);
              options.onSample?.(index, sanitizeSample(sample, index));
            },
          },
        );
        await drainCtx.waitForDrains();
        return { result: res, records: drainCtx.records };
      },
    );

    const durationMs = Date.now() - startedAt;
    const challenges = Array.isArray(result.challenges) ? result.challenges : [];
    const baseSamples = (result.samples || []).map((s, idx) =>
      sanitizeSample(s, idx, challenges[idx] ?? null),
    );
    const samplesSummary = attachMetricsToSamples(baseSamples, records);
    const error = timedOut
      ? `Total round timeout after ${Math.round(totalTimeoutMs / 1000)}s`
      : result.error || null;
    // The SDK skips scoring when its round signal aborts. Reuse only
    // accepted samples, never an interrupted stream or a user cancellation.
    if (timedOut && !externalSignal?.aborted && !cfg.strict && samplesSummary.some(isAcceptedSample)) {
      for (const sample of samplesSummary) {
        if (sample.state === "cancelled") {
          sample.state = "failed";
          sample.error = error;
        }
      }
      return scoreSamples(rawConfig, samplesSummary, { ...options, detector, durationMs });
    }

    return formatDetectionResult({
      cfg,
      detector,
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
      reuseActive: options.checkBankBeforeDetect === false,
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
  const maxTokensCap = resolveMaxTokensCap(cfg, options);
  try {
    const headerOpts = buildExtraHeadersForCfg(cfg);
    const { result, records } = await withCleanStreamDrain(
      {
        userSignal: ctrl.signal,
        firstNumberTimeoutMs: cfg.timeout * 1000,
        stallTimeoutMs: options.stallTimeoutMs,
        drainGraceMs: options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
        maxTokensCap,
        ...headerOpts,
      },
      async (drainCtx) => {
        const res = await detector.detect(
          {
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            model: cfg.requestModel,
            api: cfg.api,
            effort: cfg.effort,
            serviceTier: cfg.serviceTier,
            count: 1,
            parallel: 1,
            stream: cfg.stream,
            strict: false,
            timeout: cfg.timeout,
          },
          {
            signal: ctrl.signal,
            onSample: (_idx, sample) => {
              drainCtx.progress[0]?.(sample.count);
              options.onSample?.(sanitizeSample(sample, sampleIndex));
            },
          },
        );
        await drainCtx.waitForDrains();
        return { result: res, records: drainCtx.records };
      },
    );

    const durationMs = Date.now() - startedAt;
    const challenge = Array.isArray(result.challenges) ? result.challenges[0] ?? null : null;
    const rawSample = Array.isArray(result.samples) ? result.samples[0] ?? null : null;
    const baseSample = sanitizeSample(rawSample, sampleIndex, challenge);
    const sample = attachMetricsToSamples([baseSample], records)[0];
    if (timedOut && sample.state !== "complete" && sample.state !== "truncated") {
      sample.state = "failed";
      sample.error = `Sample retry timeout after ${Math.round(totalTimeoutMs / 1000)}s`;
    }
    return {
      sample,
      builtAt: detector.builtAt ?? null,
      bankSource: detectorSource(detector),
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
      reuseActive: true,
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
    durationMs,
    samplesSummary: normalizedSamples,
    analysis,
    error,
    minProbability: options.minProbability,
  });
}

function authSchemeForApi(api) {
  if (api === "messages") return "x-api-key";
  if (api === "gemini") return "x-goog-api-key";
  return "bearer";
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
  const rawTier = typeof rawConfig?.serviceTier === "string" ? rawConfig.serviceTier.trim().toLowerCase() : "";
  const serviceTier = rawTier && SUPPORTED_SERVICE_TIERS.includes(rawTier) && rawTier !== "default" ? rawTier : undefined;
  const rawAccountPin = typeof rawConfig?.accountPin === "string" ? rawConfig.accountPin.trim() : "";
  if (rawAccountPin && (/[\u0000-\u001f\u007f]/.test(rawAccountPin) || rawAccountPin.length > 256)) {
    throw new Error("Invalid accountPin");
  }
  const accountPin = sourceMode === "magpie" ? rawAccountPin : "";

  if (sourceMode === "magpie") ensureLoopbackNoProxy();

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const attempts = [];
  const failedAuthSchemes = new Set();
  let sawAuthFailure = false;

  for (const api of orderedApisForProbe(baseUrl, model, sourceMode)) {
    if (options.signal?.aborted) break;
    const authScheme = authSchemeForApi(api);
    if (failedAuthSchemes.has(authScheme)) continue;

    const reqSpec = buildRequest(
      { baseUrl, apiKey, model, api, effort, serviceTier, stream: true, timeout: Math.ceil(timeoutMs / 1000) },
      "Reply with only the number 1.",
    );
    if ("error" in reqSpec) {
      attempts.push({ api, ok: false, status: null, error: reqSpec.error });
      continue;
    }

    const body = { ...reqSpec.body };
    if (api === "responses") {
      if (!body.reasoning) body.max_output_tokens = 64;
    } else if (api === "messages") {
      if (!body.thinking || body.thinking.type === "disabled") body.max_tokens = 64;
    } else if (api === "gemini") {
      const tc = body.generationConfig?.thinkingConfig;
      if (!tc || tc.thinkingBudget === 0) {
        body.generationConfig = { ...body.generationConfig, maxOutputTokens: 64 };
      }
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("probe_timeout")), timeoutMs);
    const onExt = () => ctrl.abort(new Error("cancelled"));
    options.signal?.addEventListener("abort", onExt, { once: true });

    const started = Date.now();
    try {
      const reqHeaders = { ...(reqSpec.headers || {}) };
      if (accountPin) {
        reqHeaders["X-Magpie-Account"] = accountPin;
      }
      const res = await fetchImpl(reqSpec.url, {
        method: "POST",
        redirect: "error",
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const ms = Date.now() - started;
      const { ok, reason } = await readProbeResponse(res, api, ctrl.signal);
      attempts.push({
        api, ok, status: res.status, ms,
        ...(!ok ? { error: reason || (res.ok ? "invalid_probe_response" : `HTTP ${res.status}`) } : {}),
      });
      if (ok) return { detectedApi: api, attempts, reason: "" };
      if (reason === "rate_limited") return { detectedApi: null, attempts, reason };
      if (reason === "authentication") {
        sawAuthFailure = true;
        failedAuthSchemes.add(authScheme);
        continue;
      }
    } catch {
      const ms = Date.now() - started;
      const error = ctrl.signal.aborted
        ? (options.signal?.aborted ? "cancelled" : "probe_timeout")
        : "request_failed";
      attempts.push({ api, ok: false, status: null, ms, error });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExt);
    }
  }

  return {
    detectedApi: null,
    attempts,
    reason: options.signal?.aborted ? "" : sawAuthFailure ? "authentication" : "",
  };
}
