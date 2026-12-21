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
  let started = false;
  let startingAutoRun = false;

  function randomJitter(range = jitterRangeMs) {
    const [minMs, maxMs] = range;
    if (maxMs <= minMs) return Math.max(0, minMs);
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  }

  function formatDisplayAlias(target, accLabel = "") {
    if (!accLabel) return target.alias;
    const base = target.alias || target.claimedDisplayName || target.model;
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
        if (provAccounts.length > 0) {
          const picked = target.includeDisabledAccounts
            ? provAccounts
            : provAccounts.filter((a) => a.on === true);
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
        if (catalog?.accountsAvailable && prov) {
          return [];
        }
        // Fallback when older Magpie gateway has no /v1/magpie/accounts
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
    const lastIso = state.lastRuns?.[runKey]?.lastRunAt;
    const lastMs = lastIso ? Date.parse(lastIso) : 0;
    return !lastMs || nowMs - lastMs >= hours * 3600_000;
  }

  function dueTargets(nowMs = nowFn()) {
    const state = store.getState();
    if (!state.schedulerEnabled) return [];
    const targets = store.listTargets().filter((t) => t.enabled);
    const due = [];
    for (const t of targets) {
      const hours = Number(t.intervalHours || state.defaultIntervalHours || 12);
      if (!Number.isFinite(hours) || hours < MIN_INTERVAL_HOURS) continue;
      if (t.sourceMode === "magpie" && t.accountMode === "all_enabled") {
        // Needs live catalog expansion in tick(), check aggregate or always inspect
        const lastIso = state.lastRuns?.[t.id]?.lastRunAt;
        const lastMs = lastIso ? Date.parse(lastIso) : 0;
        if (!lastMs || nowMs - lastMs >= hours * 3600_000) {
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

  async function dueRunItems(nowMs = nowFn()) {
    const state = store.getState();
    if (!state.schedulerEnabled) return [];
    const targets = store.listTargets().filter((t) => t.enabled);
    if (targets.length === 0) return [];
    const needsCatalog = targets.some(
      (t) =>
        (t.sourceMode === "magpie" || t.auth?.type === "magpie") &&
        (t.accountMode === "all_enabled" || t.accountMode === "specific"),
    );
    let catalog = null;
    if (needsCatalog) {
      try {
        catalog = await fetchCatalogImpl({ gatewayUrl: getGatewayUrl() });
      } catch {
        catalog = null;
      }
    }
    const due = [];
    for (const t of targets) {
      const expanded = expandTargetToRunItems(t, { catalog });
      for (const item of expanded) {
        if (isRunItemDue(item, state, nowMs)) {
          due.push(item);
        }
      }
    }
    return due;
  }

  async function runBatch(targetOrRunList, trigger = "scheduled") {
    const runItems = normalizeRunItems(targetOrRunList);
    if (runItems.length === 0) {
      return { started: false, reason: "no_targets" };
    }
    if (jobs.isAutoRunning()) {
      return { started: false, reason: "already_running" };
    }

    const ctrl = new AbortController();
    const batchId = randomUUID();
    const state = store.getState();
    const minProbability = state.minProbability ?? 0.5;

    const batchState = {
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
        model: it.target.claimedDisplayName || it.target.model,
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

    for (let i = 0; i < runItems.length; i++) {
      if (ctrl.signal.aborted) {
        for (let j = i; j < batchState.items.length; j++) {
          if (batchState.items[j].status === "queued") {
            batchState.items[j].status = "cancelled";
          }
        }
        break;
      }

      const item = runItems[i];
      if (i > 0) {
        const prevItem = runItems[i - 1];
        const sameProv =
          prevItem.providerKey === item.providerKey && Boolean(item.accountKey || prevItem.accountKey);
        await sleep(
          randomJitter(sameProv ? sameProviderJitterRangeMs : jitterRangeMs),
          ctrl.signal,
        );
        if (ctrl.signal.aborted) {
          for (let j = i; j < batchState.items.length; j++) {
            if (batchState.items[j].status === "queued") {
              batchState.items[j].status = "cancelled";
            }
          }
          break;
        }
      }

      const target = item.target;
      const sampleStrategy = target.sampleStrategy || "standard_3";
      const initialCount = sampleStrategy === "fast_1" || sampleStrategy === "adaptive_1_to_3" ? 1 : 3;

      batchState.currentIndex = i;
      batchState.currentTarget = {
        targetId: target.id,
        accountKey: item.accountKey,
        alias: item.displayAlias,
        model: target.claimedDisplayName || target.model,
        samples: Array.from({ length: initialCount }, (_, idx) => ({
          index: idx,
          state: "queued",
          count: 0,
          expected_count: 0,
        })),
      };
      batchState.items[i].status = "running";
      jobs.setAutoJobState(structuredClone(batchState));

      const runTimeIso = new Date(nowFn()).toISOString();
      const sourceMode =
        target.sourceMode === "magpie" || target.auth?.type === "magpie" ? "magpie" : "external";
      try {
        const apiKey = item.credential
          ? await resolveCredentialApiKeyAsync(item.credential)
          : await resolveTargetApiKeyAsync(target);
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
          claimedDisplayName: target.claimedDisplayName || "",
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
        let res = await runDetectionImpl(detectCfg, {
          signal: ctrl.signal,
          minProbability,
          offlineBankDir: latestState.offlineBankDir || "",
          checkBankBeforeDetect: latestState.checkBankBeforeDetect !== false,
          drainGraceMs: latestState.drainGraceMs,
          gatewayUrl: getGatewayUrl(),
          onSample: (idx, sample) => {
            if (batchState.currentTarget?.targetId === target.id) {
              batchState.currentTarget.samples[idx] = sample;
              jobs.broadcast("sample", {
                jobId: batchId,
                source: "auto",
                targetId: target.id,
                accountKey: item.accountKey,
                index: idx,
                sample,
              });
            }
          },
        });

        let adaptiveStage = null;
        if (!ctrl.signal.aborted && sampleStrategy === "adaptive_1_to_3") {
          const firstSample = Array.isArray(res?.samples) ? res.samples[0] : null;
          const firstAccepted = isAcceptedSample(firstSample);
          const fastMatch =
            firstAccepted &&
            isPredictionMatchingClaimed(detectCfg.claimedModel, detectCfg.claimedDisplayName, res?.analysis);
          if (fastMatch) {
            adaptiveStage = "fast_pass";
          } else if (firstAccepted) {
            // Escalate to full 3-round calibrated verification before alerting
            adaptiveStage = "escalated_3";
            const mergedSamples = [
              { ...firstSample, index: 0 },
              { index: 1, state: "queued", count: 0, expected_count: 0 },
              { index: 2, state: "queued", count: 0, expected_count: 0 },
            ];
            if (batchState.currentTarget) {
              batchState.currentTarget.samples = mergedSamples.map((s) => ({ ...s }));
            }
            const fullCfg = { ...detectCfg, count: 3, parallel: 1 };
            for (const extraIdx of [1, 2]) {
              if (ctrl.signal.aborted) break;
              try {
                const extraRes = await runSingleSampleImpl(fullCfg, {
                  index: extraIdx,
                  signal: ctrl.signal,
                  offlineBankDir: latestState.offlineBankDir || "",
                  checkBankBeforeDetect: false,
                  drainGraceMs: latestState.drainGraceMs,
                  gatewayUrl: getGatewayUrl(),
                  onSample: (sample) => {
                    if (batchState.currentTarget?.targetId === target.id) {
                      batchState.currentTarget.samples[extraIdx] = sample;
                      jobs.broadcast("sample", {
                        jobId: batchId,
                        source: "auto",
                        targetId: target.id,
                        accountKey: item.accountKey,
                        index: extraIdx,
                        sample,
                      });
                    }
                  },
                });
                if (extraRes?.sample) {
                  mergedSamples[extraIdx] = extraRes.sample;
                }
              } catch (extraErr) {
                mergedSamples[extraIdx] = {
                  index: extraIdx,
                  state: "failed",
                  count: 0,
                  expected_count: 0,
                  error: extraErr?.message || String(extraErr),
                };
              }
            }
            if (!ctrl.signal.aborted) {
              res = await scoreSamplesImpl(fullCfg, mergedSamples, {
                minProbability,
                offlineBankDir: latestState.offlineBankDir || "",
                gatewayUrl: getGatewayUrl(),
                durationMs: Math.max(res.durationMs || 0, Date.now() - detectStartMs),
              });
            }
          }
        }

        // Auto-retry failed/interrupted samples once (only for partial failures, not 3/3 hard failures)
        const allowAutoRetry =
          latestState.autoRetryFailedSample !== false && target.autoRetryFailedSample !== false;
        if (!ctrl.signal.aborted && allowAutoRetry && Array.isArray(res?.samples) && res.samples.length > 1) {
          const failedIndices = res.samples
            .map((s, idx) => (!isAcceptedSample(s) ? idx : -1))
            .filter((idx) => idx >= 0);
          if (failedIndices.length > 0 && failedIndices.length < res.samples.length) {
            const mergedSamples = res.samples.map((s) => ({ ...s }));
            const retryCfg = { ...detectCfg, count: res.samples.length };
            for (const idx of failedIndices) {
              if (ctrl.signal.aborted) break;
              try {
                const retryRes = await runSingleSampleImpl(retryCfg, {
                  index: idx,
                  signal: ctrl.signal,
                  offlineBankDir: latestState.offlineBankDir || "",
                  checkBankBeforeDetect: false,
                  drainGraceMs: latestState.drainGraceMs,
                  gatewayUrl: getGatewayUrl(),
                  onSample: (sample) => {
                    if (batchState.currentTarget?.targetId === target.id) {
                      batchState.currentTarget.samples[idx] = sample;
                      jobs.broadcast("sample", {
                        jobId: batchId,
                        source: "auto",
                        targetId: target.id,
                        accountKey: item.accountKey,
                        index: idx,
                        sample,
                      });
                    }
                  },
                });
                if (retryRes?.sample) {
                  mergedSamples[idx] = retryRes.sample;
                }
              } catch {
                // keep original failed sample if retry also throws
              }
            }
            if (!ctrl.signal.aborted) {
              res = await scoreSamplesImpl(retryCfg, mergedSamples, {
                minProbability,
                offlineBankDir: latestState.offlineBankDir || "",
                gatewayUrl: getGatewayUrl(),
                durationMs: Math.max(res.durationMs || 0, Date.now() - detectStartMs),
              });
            }
          }
        }

        const cancelled = ctrl.signal.aborted && !res.analysis;
        if (!cancelled) {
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
          jobs.recordAnomalyIfNeeded?.(saved, {
            source: "auto",
            trigger,
            dedup: trigger === "scheduled",
          });
          store.recordTargetRun(
            target.id,
            {
              lastRunAt: runTimeIso,
              lastStatus: res.error && !res.analysis ? "error" : "done",
              lastVerdict: res.verdict?.code ?? null,
              lastPrediction: res.analysis?.prediction_name ?? res.analysis?.prediction ?? null,
              lastProbability: res.analysis?.probability ?? null,
              lastAdaptiveStage: adaptiveStage,
              lastError: res.error ?? null,
            },
            item.accountKey,
          );
          batchState.items[i] = {
            ...batchState.items[i],
            status: res.error && !res.analysis ? "error" : "done",
            verdictCode: res.verdict?.code ?? null,
            prediction: res.analysis?.prediction_name ?? res.analysis?.prediction ?? null,
            probability: res.analysis?.probability ?? null,
            adaptiveStage,
            error: res.error ?? null,
          };
        } else {
          batchState.items[i].status = "cancelled";
        }
      } catch (err) {
        const msg = err?.message || String(err);
        const cancelled = ctrl.signal.aborted;
        batchState.items[i] = {
          ...batchState.items[i],
          status: cancelled ? "cancelled" : "error",
          error: msg,
        };
        if (!cancelled) {
          const savedErr = store.appendResult({
            source: "auto",
            sourceMode,
            providerId: target.providerId || "",
            providerName: target.providerName || "",
            magpieModelId: target.magpieModelId || "",
            accountPin: item.accountPin,
            accountLabel: item.accountLabel,
            credentialId: item.credentialId,
            credentialLabel: item.credentialLabel,
            routedAccount: null,
            targetId: target.id,
            targetAlias: item.displayAlias,
            baseUrl: target.baseUrl,
            claimedModel: target.model,
            claimedDisplayName: target.claimedDisplayName || "",
            api: target.api || "chat_completions",
            effort: target.effort || "",
            serviceTier: target.serviceTier || "",
            durationMs: 0,
            usage: null,
            verdict: { code: "error", severity: "error", reason: "execution_error" },
            analysis: null,
            samples: [],
            error: msg,
          });
          jobs.recordAnomalyIfNeeded?.(savedErr, {
            source: "auto",
            trigger,
            dedup: trigger === "scheduled",
          });
          store.recordTargetRun(
            target.id,
            {
              lastRunAt: runTimeIso,
              lastStatus: "error",
              lastVerdict: "error",
              lastError: msg,
            },
            item.accountKey,
          );
        }
      }

      batchState.completed = i + 1;
      jobs.setAutoJobState(structuredClone(batchState));
    }

    batchState.currentTarget = null;
    batchState.status = ctrl.signal.aborted ? "cancelled" : "done";
    batchState.finishedAt = new Date(nowFn()).toISOString();
    jobs.setAutoJobState(structuredClone(batchState), null);
    return { started: true, batchId };
  }

  function tick() {
    if (jobs.isAutoRunning() || startingAutoRun) return;
    startingAutoRun = true;
    (async () => {
      try {
        const due = await dueRunItems();
        if (due.length === 0) return;
        await runBatch(due, "scheduled");
      } catch (err) {
        console.error(`[magpie-fingerprint] scheduled check failed: ${err?.message || err}`);
      } finally {
        startingAutoRun = false;
      }
    })();
  }

  function runAllNow(onlyTargetId = "", onlyAccountKey = "") {
    const all = store.listTargets();
    const list = onlyTargetId
      ? all.filter((t) => t.id === onlyTargetId)
      : all.filter((t) => t.enabled);
    if (list.length === 0) {
      return { started: false, reason: "no_enabled_targets" };
    }
    if (jobs.isAutoRunning() || startingAutoRun) {
      return { started: false, reason: "already_running" };
    }
    startingAutoRun = true;
    const trigger = onlyTargetId
      ? onlyAccountKey
        ? "manual_account"
        : "manual_target"
      : "manual_all";
    (async () => {
      try {
        const needsCatalog = list.some(
          (t) =>
            (t.sourceMode === "magpie" || t.auth?.type === "magpie") &&
            (Boolean(onlyAccountKey) || t.accountMode === "all_enabled" || t.accountMode === "specific"),
        );
        let catalog = null;
        if (needsCatalog) {
          try {
            catalog = await fetchCatalogImpl({ gatewayUrl: getGatewayUrl() });
          } catch {
            catalog = null;
          }
        }
        const items = [];
        for (const t of list) {
          items.push(...expandTargetToRunItems(t, { catalog, onlyAccountKey }));
        }
        if (items.length > 0) {
          await runBatch(items, trigger);
        }
      } catch (err) {
        console.error(`[magpie-fingerprint] manual batch failed: ${err?.message || err}`);
      } finally {
        startingAutoRun = false;
      }
    })();
    return { started: true, count: list.length };
  }

  function start() {
    if (started) return;
    started = true;
    timer = setInterval(tick, tickMs);
    timer.unref?.();
  }

  function stop() {
    started = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    jobs.cancelAutoJob();
  }

  return {
    start,
    stop,
    tick,
    dueTargets,
    dueRunItems,
    expandTargetToRunItems,
    runAllNow,
    runBatch,
  };
}
