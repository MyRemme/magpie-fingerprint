import { randomUUID } from "node:crypto";
import {
  isAcceptedSample,
  isPredictionMatchingClaimed,
  runDetection,
  runSingleSample,
  scoreSamples,
} from "./detect.mjs";
import { DEFAULT_GATEWAY_URL, fetchMagpieCatalog } from "./magpie.mjs";
import { resolveCredentialApiKeyAsync, resolveTargetApiKeyAsync } from "./secrets.mjs";
import { buildRunKey } from "./store.mjs";

export const VALID_INTERVAL_HOURS = [6, 12, 24];
export const MIN_INTERVAL_HOURS = 0.5;
export const MAX_INTERVAL_HOURS = 720;
export const VALID_ACCOUNT_MODES = ["default", "all_enabled", "specific"];
export const VALID_SAMPLE_STRATEGIES = ["standard_3", "adaptive_1_to_3", "fast_1"];
const DEFAULT_TICK_MS = 60_000;

export function normalizeIntervalHours(raw, { allowNull = false } = {}) {
  if (allowNull && (raw === null || raw === undefined || raw === "")) {
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_INTERVAL_HOURS || n > MAX_INTERVAL_HOURS) {
    throw new Error(`intervalHours must be between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS} hours`);
  }
  return Math.round(n * 100) / 100;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

export function createScheduler({
  store,
  jobs,
  runDetectionImpl = runDetection,
  runSingleSampleImpl = runSingleSample,
  scoreSamplesImpl = scoreSamples,
  fetchCatalogImpl = fetchMagpieCatalog,
  getGatewayUrl = () => DEFAULT_GATEWAY_URL,
  tickMs = DEFAULT_TICK_MS,
  jitterRangeMs = [2000, 5000],
  sameProviderJitterRangeMs = [5000, 12000],
  nowFn = () => Date.now(),
}) {
  let timer = null;
  let stopped = false;
  let activeRun = null;
  let catalogBackoff = null;
  const emptyTargetWarnings = new Map();

  function randomJitter(range = jitterRangeMs) {
    const [minMs, maxMs] = range;
    if (maxMs <= minMs) return Math.max(0, minMs);
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  }

  function displayModel(target) {
    return target.sourceMode === "external" ? target.model : target.claimedDisplayName || target.model;
  }

  function initialSampleCount(target) {
    return target.sampleStrategy === "adaptive_1_to_3" || target.sampleStrategy === "fast_1" ? 1 : 3;
  }

  function formatDisplayAlias(target, accLabel = "") {
    if (!accLabel) return target.alias;
    const base = target.alias || displayModel(target);
    return `${base} [${accLabel}]`;
  }

  function expandTargetToRunItems(target, { catalog = null, onlyAccountKey = "" } = {}) {
    const sourceMode =
      target.sourceMode === "magpie" || target.auth?.type === "magpie" ? "magpie" : "external";
    const providerKey =
      sourceMode === "magpie"
        ? `magpie:${target.providerId || target.magpieModelId || target.id}`
        : `ext:${target.baseUrl || target.id}`;
    const wantKey = String(onlyAccountKey || "").trim();

    if (sourceMode === "magpie") {
      const accountMode = target.accountMode || "default";
      const prov = catalog?.providers?.find((p) => p.id === target.providerId) || null;
      const provAccounts = Array.isArray(prov?.accounts) ? prov.accounts : [];

      if (wantKey) {
        const matched = provAccounts.find((a) => a.pin === wantKey);
        const label =
          matched?.label || target.accountLabels?.[wantKey] || wantKey;
        return [
          {
            target,
            accountKey: wantKey,
            accountPin: wantKey,
            accountLabel: label,
            credentialId: "",
            credentialLabel: "",
            credential: null,
            displayAlias: formatDisplayAlias(target, label),
            providerKey,
          },
        ];
      }

      if (accountMode === "all_enabled") {
        // No account list is never permission to spend quota on the default route.
        if (catalog?.accountsAvailable === false) return [];
        const picked = provAccounts.filter(
          (a) => typeof a?.pin === "string" && a.pin.trim() && (target.includeDisabledAccounts || a.on === true),
        );
        return picked.map((acc) => ({
          target,
          accountKey: acc.pin,
          accountPin: acc.pin,
          accountLabel: acc.label || acc.pin,
          credentialId: "",
          credentialLabel: "",
          credential: null,
          displayAlias: formatDisplayAlias(target, acc.label || acc.pin),
          providerKey,
        }));
      }

      if (accountMode === "specific") {
        const pins = Array.isArray(target.accountPins) ? target.accountPins.filter(Boolean) : [];
        if (pins.length === 0) return [];
        return pins.map((pin) => {
          const matched = provAccounts.find((a) => a.pin === pin);
          const label = matched?.label || target.accountLabels?.[pin] || pin;
          return {
            target,
            accountKey: pin,
            accountPin: pin,
            accountLabel: label,
            credentialId: "",
            credentialLabel: "",
            credential: null,
            displayAlias: formatDisplayAlias(target, label),
            providerKey,
          };
        });
      }

      return [
        {
          target,
          accountKey: "",
          accountPin: "",
          accountLabel: "",
          credentialId: "",
          credentialLabel: "",
          credential: null,
          displayAlias: target.alias,
          providerKey,
        },
      ];
    }

    // External mode: multi-credential pool or single auth
    const creds = Array.isArray(target.credentials) ? target.credentials : [];
    if (target.credentialMode === "multi" && creds.length > 0) {
      const selected = wantKey
        ? creds.filter((c) => c.id === wantKey)
        : creds.filter((c) => c.enabled !== false);
      return selected.map((cred) => ({
        target,
        accountKey: cred.id,
        accountPin: "",
        accountLabel: "",
        credentialId: cred.id,
        credentialLabel: cred.label || cred.id,
        credential: cred,
        displayAlias: formatDisplayAlias(target, cred.label || cred.id),
        providerKey,
      }));
    }

    if (wantKey) return [];
    return [
      {
        target,
        accountKey: "",
        accountPin: "",
        accountLabel: "",
        credentialId: "",
        credentialLabel: "",
        credential: null,
        displayAlias: target.alias,
        providerKey,
      },
    ];
  }

  function normalizeRunItems(inputList) {
    const items = [];
    for (const entry of Array.isArray(inputList) ? inputList : []) {
      if (entry && typeof entry === "object" && entry.target) {
        items.push(entry);
      } else if (entry && typeof entry === "object" && entry.id) {
        items.push(...expandTargetToRunItems(entry));
      }
    }
    return items;
  }

  function isRunItemDue(item, state, nowMs) {
    const t = item.target;
    const hours = Number(t.intervalHours || state.defaultIntervalHours || 12);
    if (!Number.isFinite(hours) || hours < MIN_INTERVAL_HOURS) return false;
    const runKey = buildRunKey(t.id, item.accountKey);
    const last = state.lastRuns?.[runKey];
    const lastMs = Math.max(Date.parse(last?.lastRunAt) || 0, Date.parse(last?.lastAttemptAt) || 0);
    return !lastMs || nowMs - lastMs >= hours * 3600_000;
  }

  function isAggregateTargetDue(target, state, nowMs) {
    const hours = Number(target.intervalHours || state.defaultIntervalHours || 12);
    if (!Number.isFinite(hours) || hours < MIN_INTERVAL_HOURS) return false;
    const last = state.lastRuns?.[target.id];
    const lastMs = Math.max(Date.parse(last?.lastRunAt) || 0, Date.parse(last?.lastAttemptAt) || 0);
    return !lastMs || nowMs - lastMs >= hours * 3600_000;
  }

  function targetWarningCooldownMs(target, state) {
    const hours = Number(target.intervalHours || state.defaultIntervalHours || 12);
    if (Number.isFinite(hours) && hours >= MIN_INTERVAL_HOURS) {
      return hours * 3600_000;
    }
    return DEFAULT_TICK_MS * 15;
  }

  function dueTargets(nowMs = nowFn()) {
    const state = store.getState();
    if (!state.schedulerEnabled) return [];
    const targets = store.listTargets().filter((t) => t.enabled);
    const due = [];
    for (const t of targets) {
      const hours = Number(t.intervalHours || state.defaultIntervalHours || 12);
      if (!Number.isFinite(hours) || hours < MIN_INTERVAL_HOURS) continue;
      const isMagpie = t.sourceMode === "magpie" || t.auth?.type === "magpie";
      if (isMagpie && t.accountMode === "all_enabled") {
        // Needs live catalog expansion in tick(); check recorded per-account runs first,
        // then warning cooldown and aggregate last run/attempt timestamps.
        const prefix = `${t.id}::`;
        const accountKeys = Object.keys(state.lastRuns || {}).filter((k) => k.startsWith(prefix));
        if (accountKeys.length > 0) {
          const anyAccountDue = accountKeys.some((k) => {
            const last = state.lastRuns[k];
            const lastMs = Math.max(Date.parse(last?.lastRunAt) || 0, Date.parse(last?.lastAttemptAt) || 0);
            return !lastMs || nowMs - lastMs >= hours * 3600_000;
          });
          if (anyAccountDue) {
            due.push(t);
          }
          continue;
        }
        const warn = emptyTargetWarnings.get(t.id);
        if (warn && warn.updatedAt === t.updatedAt && nowMs < warn.until) {
          continue;
        }
        if (isAggregateTargetDue(t, state, nowMs)) {
          due.push(t);
        }
        continue;
      }
      const items = expandTargetToRunItems(t);
      if (items.some((it) => isRunItemDue(it, state, nowMs))) {
        due.push(t);
      }
    }
    return due;
  }

  async function loadCatalog(signal, scheduled) {
    const gatewayUrl = getGatewayUrl();
    // Explicit requests can retry immediately. Avoid hammering a failing gateway on each tick.
    if (scheduled && catalogBackoff?.gatewayUrl === gatewayUrl && nowFn() < catalogBackoff.until) {
      return { accountsAvailable: false, accountsStatus: catalogBackoff.reason, deferred: true };
    }

    let catalog;
    try {
      catalog = await fetchCatalogImpl({ gatewayUrl, signal });
    } catch {
      catalog = null;
    }
    if (signal?.aborted) return null;
    if (!catalog || catalog.accountsAvailable === false) {
      const reason = catalog?.accountsStatus || "unavailable";
      const previous = catalogBackoff?.gatewayUrl === gatewayUrl ? catalogBackoff.delay : 0;
      const delay = Math.min(15 * 60_000, Math.max(DEFAULT_TICK_MS, previous * 2));
      catalogBackoff = { gatewayUrl, reason, delay, until: nowFn() + delay };
      return { accountsAvailable: false, accountsStatus: reason };
    }
    catalogBackoff = null;
    return catalog;
  }

  async function prepareItems(targets, { signal, trigger, onlyAccountKey = "", warnings, nowMs = nowFn() }) {
    const scheduled = trigger === "scheduled";
    const needsCatalog = targets.some(
      (t) =>
        (t.sourceMode === "magpie" || t.auth?.type === "magpie") &&
        (onlyAccountKey || t.accountMode === "all_enabled" || t.accountMode === "specific"),
    );
    const catalog = needsCatalog ? await loadCatalog(signal, scheduled && Boolean(signal)) : null;
    if (signal?.aborted) return [];

    // Loading the catalog can take seconds. Never dispatch a stale target after an edit.
    const state = store.getState();
    if (scheduled && !state.schedulerEnabled) return [];
    const current = new Map(store.listTargets().map((t) => [t.id, t]));
    if (scheduled) {
      for (const id of Array.from(emptyTargetWarnings.keys())) {
        if (!current.has(id)) emptyTargetWarnings.delete(id);
      }
    }
    const items = [];
    for (const t of targets) {
      if (!isCurrentTarget(t, current.get(t.id), trigger)) continue;
      const isMagpie = t.sourceMode === "magpie" || t.auth?.type === "magpie";
      const expanded = expandTargetToRunItems(t, { catalog, onlyAccountKey });
      if (isMagpie && t.accountMode === "all_enabled") {
        if (expanded.length > 0) {
          emptyTargetWarnings.delete(t.id);
        } else if (!catalog?.deferred) {
          const reason = catalog?.accountsAvailable === false ? catalog.accountsStatus : "no_accounts";
          if (!scheduled) {
            warnings.push({ alias: t.alias || t.model || t.id, reason });
          } else if (isAggregateTargetDue(t, state, nowMs)) {
            const prevWarn = emptyTargetWarnings.get(t.id);
            const inCooldown =
              prevWarn &&
              prevWarn.reason === reason &&
              prevWarn.updatedAt === t.updatedAt &&
              nowMs < prevWarn.until;
            if (!inCooldown) {
              warnings.push({ alias: t.alias || t.model || t.id, reason });
              if (signal) {
                emptyTargetWarnings.set(t.id, {
                  reason,
                  updatedAt: t.updatedAt,
                  warnedAt: nowMs,
                  until: nowMs + targetWarningCooldownMs(t, state),
                });
              }
            }
          }
        }
      }
      for (const item of expanded) {
        if (!scheduled || isRunItemDue(item, state, nowMs)) items.push(item);
      }
    }
    return items;
  }

  function isCurrentTarget(target, current, trigger) {
    if (!current || target.updatedAt !== current.updatedAt) return false;
    // A manual "run this target/account" may explicitly select a disabled target.
    return current.enabled || trigger === "manual_target" || trigger === "manual_account";
  }

  async function dueRunItems(nowMs = nowFn(), { signal, warnings = [] } = {}) {
    if (!store.getState().schedulerEnabled) return [];
    const targets = store.listTargets().filter((t) => t.enabled);
    if (!targets.length) return [];
    return prepareItems(targets, { trigger: "scheduled", signal, warnings, nowMs });
  }

  async function detectItem(item, { signal, isCurrent, onSample }) {
    const target = item.target;
    const initialCount = initialSampleCount(target);
    const sourceMode =
      target.sourceMode === "magpie" || target.auth?.type === "magpie" ? "magpie" : "external";
    const apiKey = item.credential
      ? await resolveCredentialApiKeyAsync(item.credential)
      : await resolveTargetApiKeyAsync(target);
    if (!isCurrent()) return null;
    const latestState = store.getState();
    const targetParallel =
      Number.isInteger(target.parallel) && target.parallel >= 1 && target.parallel <= 3
        ? target.parallel
        : 3;
    const targetTimeout =
      Number.isFinite(target.timeout) && target.timeout >= 10 && target.timeout <= 600
        ? target.timeout
        : 120;
    const detectCfg = {
      sourceMode,
      providerId: target.providerId || "",
      providerName: target.providerName || "",
      magpieModelId: target.magpieModelId || "",
      accountPin: item.accountPin,
      accountLabel: item.accountLabel,
      credentialId: item.credentialId,
      credentialLabel: item.credentialLabel,
      claimedDisplayName: sourceMode === "magpie" ? target.claimedDisplayName || "" : "",
      baseUrl: target.baseUrl,
      apiKey,
      model: sourceMode === "magpie" ? target.magpieModelId || target.model : target.model,
      claimedModel: target.model,
      api: target.api || "chat_completions",
      effort: target.effort || undefined,
      serviceTier: target.serviceTier || undefined,
      count: initialCount,
      parallel: Math.min(initialCount, targetParallel),
      stream: true,
      timeout: targetTimeout,
    };
    const detectStartMs = Date.now();
    const options = {
      signal,
      offlineBankDir: latestState.offlineBankDir || "",
      drainGraceMs: latestState.drainGraceMs,
      gatewayUrl: getGatewayUrl(),
    };
    const minProbability = latestState.minProbability ?? 0.5;
    let res = await runDetectionImpl(detectCfg, {
      ...options,
      minProbability,
      checkBankBeforeDetect: latestState.checkBankBeforeDetect !== false,
      onSample,
    });
    if (!isCurrent()) return null;

    // Both escalation and retries add samples to the same round. Discard unfinished
    // rounds on cancellation, even if a previous attempt already produced an analysis.
    async function fillAndScore(cfg, samples, indices) {
      for (const index of indices) {
        if (!isCurrent()) return null;
        try {
          const extra = await runSingleSampleImpl(cfg, {
            ...options,
            index,
            checkBankBeforeDetect: false,
            onSample: (sample) => onSample(index, sample),
          });
          if (extra?.sample) samples[index] = extra.sample;
        } catch (err) {
          if (samples[index].state === "queued") {
            samples[index] = { ...samples[index], state: "failed", error: err?.message || String(err) };
          }
        }
      }
      if (!isCurrent()) return null;
      return scoreSamplesImpl(cfg, samples, {
        ...options,
        minProbability,
        durationMs: Math.max(res.durationMs || 0, Date.now() - detectStartMs),
      });
    }

    let adaptiveStage = null;
    if (target.sampleStrategy === "adaptive_1_to_3" && isAcceptedSample(res?.samples?.[0])) {
      const fastMatch =
        !res.verdict?.responseModelMismatch &&
        !res.verdict?.routedAccountMismatch &&
        isPredictionMatchingClaimed(detectCfg.claimedModel, detectCfg.claimedDisplayName, res.analysis);
      if (fastMatch) {
        adaptiveStage = "fast_pass";
      } else {
        adaptiveStage = "escalated_3";
        const samples = [
          { ...res.samples[0], index: 0 },
          { index: 1, state: "queued", count: 0, expected_count: 0 },
          { index: 2, state: "queued", count: 0, expected_count: 0 },
        ];
        for (const sample of samples) onSample(sample.index, sample);
        res = await fillAndScore({ ...detectCfg, count: 3, parallel: 1 }, samples, [1, 2]);
        if (!res || !isCurrent()) return null;
      }
    }

    // Retry failed samples once, only on partial failures.
    const allowRetry = latestState.autoRetryFailedSample !== false && target.autoRetryFailedSample !== false;
    if (allowRetry && Array.isArray(res.samples) && res.samples.length > 1) {
      const failed = res.samples.map((s, i) => isAcceptedSample(s) ? -1 : i).filter((i) => i >= 0);
      if (failed.length && failed.length < res.samples.length) {
        const retryCfg = { ...detectCfg, count: res.samples.length };
        res = await fillAndScore(retryCfg, res.samples.map((s) => ({ ...s })), failed);
        if (!res || !isCurrent()) return null;
      }
    }
    return { ...res, adaptiveStage };
  }

  function detectionFailure(target, err) {
    const sourceMode =
      target.sourceMode === "magpie" || target.auth?.type === "magpie" ? "magpie" : "external";
    return {
      sourceMode,
      providerId: target.providerId || "",
      providerName: target.providerName || "",
      magpieModelId: target.magpieModelId || "",
      baseUrl: target.baseUrl,
      claimedModel: target.model,
      claimedDisplayName: sourceMode === "magpie" ? target.claimedDisplayName || "" : "",
      api: target.api || "chat_completions",
      effort: target.effort || "",
      serviceTier: target.serviceTier || "",
      durationMs: 0,
      verdict: { code: "error", severity: "error", reason: "execution_error" },
      analysis: null,
      samples: [],
      error: err?.message || String(err),
    };
  }

  async function saveResult(item, res, trigger, runTimeIso) {
    const target = item.target;
    const adaptiveStage = res.adaptiveStage ?? null;
    const saved = store.appendResult({
      source: "auto",
      sourceMode: res.sourceMode,
      providerId: res.providerId,
      providerName: res.providerName,
      magpieModelId: res.magpieModelId,
      accountPin: item.accountPin || res.accountPin || "",
      accountLabel: item.accountLabel || res.accountLabel || "",
      credentialId: item.credentialId || res.credentialId || "",
      credentialLabel: item.credentialLabel || res.credentialLabel || "",
      routedAccount: res.routedAccount ?? null,
      adaptiveStage,
      targetId: target.id,
      targetAlias: item.displayAlias,
      baseUrl: res.baseUrl,
      claimedModel: res.claimedModel,
      claimedDisplayName: res.claimedDisplayName,
      api: res.api,
      effort: res.effort,
      serviceTier: res.serviceTier ?? "",
      durationMs: res.durationMs,
      usage: res.usage ?? null,
      builtAt: res.builtAt,
      bankSource: res.bankSource,
      verdict: res.verdict,
      analysis: res.analysis,
      samples: res.samples,
      error: res.error,
    });
    const summary = {
      status: res.error && !res.analysis ? "error" : "done",
      verdictCode: res.verdict?.code ?? null,
      verdictReason: res.verdict?.reason ?? null,
      verdictContext: {
        claimedModel: res.claimedModel,
        topModel: res.verdict?.topModel,
        decision: res.analysis?.decision,
        minProbability: res.verdict?.minProbability,
        usedOutputs: res.analysis?.used_outputs,
      },
      prediction: res.verdict?.reason?.startsWith("version_") ? res.verdict.topModel
        : res.analysis?.prediction_name ?? res.analysis?.prediction ?? null,
      probability: res.analysis?.probability ?? null,
      adaptiveStage,
      error: res.error ?? null,
    };
    if (item.accountPin && res.verdict?.routedAccountMismatch) {
      // Rate-limit attempts without replacing the last result for the requested account.
      const key = buildRunKey(target.id, item.accountKey);
      const { lastRuns = {} } = store.getState();
      store.saveState({
        lastRuns: { ...lastRuns, [key]: { ...lastRuns[key], lastAttemptAt: runTimeIso } },
      });
      return { ...summary, status: "error", verdictReason: "routing_mismatch", error: "Account routing mismatch. Recheck this account." };
    }

    store.recordTargetRun(
      target.id,
      {
        lastRunAt: runTimeIso,
        lastStatus: summary.status,
        lastVerdict: summary.verdictCode,
        lastVerdictReason: summary.verdictReason,
        lastVerdictContext: summary.verdictContext,
        lastPrediction: summary.prediction,
        lastProbability: summary.probability,
        lastAdaptiveStage: adaptiveStage,
        lastError: summary.error,
      },
      item.accountKey,
    );
    await jobs.recordAnomalyIfNeeded?.(saved, {
      source: "auto",
      trigger,
      dedup: trigger === "scheduled",
    });
    return summary;
  }

  async function runBatch(targetOrRunList, trigger = "scheduled", { warnings = [], controller } = {}) {
    const runItems = normalizeRunItems(targetOrRunList);
    if (!runItems.length && !warnings.length) return { started: false, reason: "no_targets" };
    if (jobs.isAutoRunning() || (activeRun && activeRun.controller !== controller)) {
      return { started: false, reason: "already_running" };
    }
    if (controller?.signal.aborted) return { started: false, reason: "cancelled" };

    const ctrl = controller || new AbortController();
    const signal = ctrl.signal;
    const batchId = randomUUID();
    const batchState = {
      warnings,
      id: batchId,
      source: "auto",
      trigger,
      status: "running",
      startedAt: new Date(nowFn()).toISOString(),
      finishedAt: null,
      total: runItems.length,
      completed: 0,
      currentIndex: 0,
      currentTarget: null,
      items: runItems.map((it) => ({
        targetId: it.target.id,
        accountKey: it.accountKey,
        accountPin: it.accountPin,
        accountLabel: it.accountLabel,
        credentialId: it.credentialId,
        credentialLabel: it.credentialLabel,
        alias: it.displayAlias,
        model: displayModel(it.target),
        providerName: it.target.providerName || "",
        status: "queued",
        verdictCode: null,
        prediction: null,
        probability: null,
        adaptiveStage: null,
        error: null,
      })),
    };
    jobs.setAutoJobState(structuredClone(batchState), ctrl);

    // Keep persistence outside the detector catch: a failed write must never be retried
    // as a detection error, or leave the next scheduled tick blocked by a running job.
    try {
      for (const [i, item] of runItems.entries()) {
        if (signal.aborted) break;
        if (i > 0) {
          const prev = runItems[i - 1];
          const sameProvider = prev.providerKey === item.providerKey && (item.accountKey || prev.accountKey);
          await sleep(randomJitter(sameProvider ? sameProviderJitterRangeMs : jitterRangeMs), signal);
        }

        const target = item.target;
        const isCurrent = () => {
          if (signal.aborted) return false;
          // Standalone runBatch is also used with explicit, unsaved targets.
          if (!controller) return true;
          if (trigger === "scheduled" && !store.getState().schedulerEnabled) {
            ctrl.abort(new Error("scheduler_disabled"));
            return false;
          }
          const current = store.getTarget
            ? store.getTarget(target.id)
            : store.listTargets().find((t) => t.id === target.id);
          return isCurrentTarget(target, current, trigger);
        };
        if (!isCurrent()) {
          batchState.items[i].status = "cancelled";
          continue;
        }

        batchState.currentIndex = i;
        batchState.currentTarget = {
          targetId: target.id,
          accountKey: item.accountKey,
          alias: item.displayAlias,
          model: displayModel(target),
          samples: Array.from({ length: initialSampleCount(target) }, (_, index) => ({
            index,
            state: "queued",
            count: 0,
            expected_count: 0,
          })),
        };
        batchState.items[i].status = "running";
        jobs.setAutoJobState(structuredClone(batchState));

        const runTimeIso = new Date(nowFn()).toISOString();
        let result;
        try {
          result = await detectItem(item, {
            signal,
            isCurrent,
            onSample(index, sample) {
              if (signal.aborted || batchState.currentIndex !== i || !batchState.currentTarget) return;
              batchState.currentTarget.samples[index] = sample;
              jobs.broadcast("sample", {
                jobId: batchId,
                source: "auto",
                targetId: target.id,
                accountKey: item.accountKey,
                index,
                sample,
              });
            },
          });
        } catch (err) {
          result = detectionFailure(target, err);
        }

        if (result && isCurrent()) {
          Object.assign(batchState.items[i], await saveResult(item, result, trigger, runTimeIso));
          batchState.completed++;
        } else {
          batchState.items[i].status = "cancelled";
        }
        jobs.setAutoJobState(structuredClone(batchState));
      }
    } catch (err) {
      batchState.error = err?.message || String(err);
      const currentItem = batchState.items[batchState.currentIndex];
      if (currentItem?.status === "running") {
        currentItem.status = "error";
        currentItem.error = batchState.error;
      }
    } finally {
      for (const entry of batchState.items) {
        if (entry.status === "queued" || entry.status === "running") entry.status = "cancelled";
      }
      batchState.currentTarget = null;
      if (signal.aborted) batchState.status = "cancelled";
      else if (batchState.error || !runItems.length) batchState.status = "error";
      else batchState.status = batchState.completed ? "done" : "cancelled";
      batchState.finishedAt = new Date(nowFn()).toISOString();
      jobs.setAutoJobState(structuredClone(batchState), null);
    }
    return { started: true, batchId };
  }

  async function launch(trigger, targets = [], onlyAccountKey = "") {
    const controller = new AbortController();
    const signal = controller.signal;
    activeRun = { controller, trigger };
    try {
      const warnings = [];
      const items = trigger === "scheduled"
        ? await dueRunItems(nowFn(), { signal, warnings })
        : await prepareItems(targets, { signal, trigger, onlyAccountKey, warnings });
      if (signal.aborted) return;
      for (const { alias, reason } of warnings) {
        console.warn(`[magpie-fingerprint] skipping ${alias}: ${reason}`);
      }
      if (items.length) {
        await runBatch(items, trigger, { controller, warnings });
      } else if (warnings.length) {
        const existingAutoJob = jobs.snapshot?.()?.autoJob ?? null;
        if (trigger !== "scheduled" || !existingAutoJob) {
          await runBatch(items, trigger, { controller, warnings });
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        console.error(`[magpie-fingerprint] ${trigger} check failed: ${err?.message || err}`);
      }
    } finally {
      if (activeRun?.controller === controller) activeRun = null;
    }
  }

  function tick() {
    if (stopped || activeRun || jobs.isAutoRunning()) return;
    return launch("scheduled");
  }

  function runAllNow(onlyTargetId = "", onlyAccountKey = "") {
    if (stopped) return { started: false, reason: "stopped" };
    const all = store.listTargets();
    const list = onlyTargetId
      ? all.filter((t) => t.id === onlyTargetId)
      : all.filter((t) => t.enabled);
    if (!list.length) return { started: false, reason: "no_enabled_targets" };
    if (activeRun || jobs.isAutoRunning()) return { started: false, reason: "already_running" };
    const trigger = onlyTargetId
      ? onlyAccountKey ? "manual_account" : "manual_target"
      : "manual_all";
    void launch(trigger, list, onlyAccountKey);
    return { started: true, count: list.length };
  }

  function cancel() {
    // Own the controller before account discovery starts. A late response from an
    // earlier run cannot start jobs or clear a replacement run's controller.
    if (activeRun) {
      activeRun.controller.abort(new Error("cancelled_by_user"));
      activeRun = null;
      return true;
    }
    return jobs.cancelAutoJob();
  }

  function cancelScheduled() {
    return activeRun?.trigger === "scheduled" ? cancel() : false;
  }

  function start() {
    if (timer) return;
    stopped = false;
    timer = setInterval(tick, tickMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    cancel();
  }

  return {
    start,
    stop,
    cancel,
    cancelScheduled,
    tick,
    dueTargets,
    dueRunItems,
    expandTargetToRunItems,
    runAllNow,
    runBatch,
  };
}
