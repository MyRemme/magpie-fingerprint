import { randomUUID } from "node:crypto";
import { runDetection, runSingleSample, scoreSamples } from "./detect.mjs";
import { DEFAULT_GATEWAY_URL } from "./magpie.mjs";
import { notifyIfAnomaly, sendDesktopNotification, sendWebhookNotification } from "./notify.mjs";

const encoder = new TextEncoder();

export function createJobManager({
  store,
  runDetectionImpl = runDetection,
  runSingleSampleImpl = runSingleSample,
  scoreSamplesImpl = scoreSamples,
  notifyImpl = sendDesktopNotification,
  webhookImpl = sendWebhookNotification,
  getGatewayUrl = () => DEFAULT_GATEWAY_URL,
}) {
  let manualJob = null;
  let manualConfig = null;
  let manualCtrl = null;
  let manualMainRunning = false;
  let manualStartedMs = 0;
  let sampleGen = [];
  const sampleRetryCtrls = new Map();
  let autoJob = null;
  let autoCtrl = null;
  const subscribers = new Set();

  function formatSse(event, data) {
    return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event, data) {
    const chunk = formatSse(event, data);
    for (const sub of subscribers) {
      try {
        sub.enqueue(chunk);
      } catch {
        subscribers.delete(sub);
      }
    }
  }

  function snapshot() {
    const st = store.getState();
    return {
      manualJob,
      autoJob,
      unreadAnomalies: st.unreadAnomalies || 0,
    };
  }

  function recordAnomalyIfNeeded(record, options = {}) {
    const st = store.getState();
    const isAuto = record?.source === "auto" || options.source === "auto";
    const res = notifyIfAnomaly(record, {
      toastEnabled: st.toastEnabled !== false,
      notifyOnError: Boolean(st.notifyOnError),
      webhookEnabled: Boolean(st.webhookEnabled),
      webhookUrl: st.webhookUrl || "",
      dedupEnabled: isAuto,
      alertCooldownMinutes: Number.isFinite(st.alertCooldownMinutes) ? st.alertCooldownMinutes : 60,
      alertDedup: st.alertDedup || {},
      onAlertSent: (dedupKey, info) => {
        if (isAuto && dedupKey) {
          store.recordAlertSent?.(dedupKey, info);
        }
      },
      notifyImpl,
      webhookImpl,
    });
    if (res.anomaly && !res.suppressed) {
      const count = store.incrementUnreadAnomalies();
      broadcast("anomaly_update", { unreadAnomalies: count });
    }
    return res;
  }

  function subscribe() {
    let controllerRef = null;
    let heartbeat = null;
    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller;
        subscribers.add(controller);
        controller.enqueue(formatSse("snapshot", snapshot()));
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            clearInterval(heartbeat);
            subscribers.delete(controller);
          }
        }, 15_000);
      },
      cancel() {
        if (heartbeat) clearInterval(heartbeat);
        if (controllerRef) subscribers.delete(controllerRef);
      },
    });
    return stream;
  }

  function abortAllSampleRetries(reason = new Error("cancelled_by_user")) {
    for (const ctrl of sampleRetryCtrls.values()) {
      try {
        ctrl.abort(reason);
      } catch {
        // ignore
      }
    }
  }

  function finalizeManualJobWithResult(id, res, cancelled) {
    if (!manualJob || manualJob.id !== id) return;
    manualJob = {
      ...manualJob,
      status: cancelled ? "cancelled" : res.error && !res.analysis ? "error" : "done",
      finishedAt: new Date().toISOString(),
      samples: res.samples?.length ? res.samples : manualJob.samples,
      result: res,
      error: res.error,
    };

    if (!cancelled) {
      const saved = store.appendResult({
        id: randomUUID(),
        jobId: id,
        source: "manual",
        sourceMode: res.sourceMode,
        providerId: res.providerId,
        providerName: res.providerName,
        magpieModelId: res.magpieModelId,
        targetId: null,
        targetAlias: res.providerName
          ? `${res.providerName} · ${res.claimedDisplayName || res.claimedModel}`
          : null,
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
      recordAnomalyIfNeeded(saved);
    }
    broadcast(cancelled ? "manual_cancelled" : "manual_done", manualJob);
  }

  async function scoreAndFinalizeManualJob(id, { wasCancelled = false } = {}) {
    if (!manualJob || manualJob.id !== id) return;
    if (manualMainRunning || sampleRetryCtrls.size > 0) return;

    if (wasCancelled) {
      manualJob = {
        ...manualJob,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
      };
      broadcast("manual_cancelled", manualJob);
      return;
    }

    const state = store.getState();
    const durationMs = manualStartedMs ? Math.max(0, Date.now() - manualStartedMs) : 0;
    try {
      const res = await scoreSamplesImpl(manualConfig, manualJob.samples, {
        minProbability: state.minProbability ?? 0.5,
        offlineBankDir: state.offlineBankDir || "",
        gatewayUrl: getGatewayUrl(),
        durationMs,
      });
      if (!manualJob || manualJob.id !== id || manualMainRunning || sampleRetryCtrls.size > 0) {
        return;
      }
      finalizeManualJobWithResult(id, res, false);
    } catch (err) {
      if (!manualJob || manualJob.id !== id || manualMainRunning || sampleRetryCtrls.size > 0) {
        return;
      }
      manualJob = {
        ...manualJob,
        status: "error",
        finishedAt: new Date().toISOString(),
        error: err?.message || String(err),
      };
      broadcast("manual_error", manualJob);
    }
  }

  function startManualJob(rawConfig) {
    if (manualJob && (manualJob.status === "running" || manualMainRunning || sampleRetryCtrls.size > 0)) {
      throw new Error("A manual detection is already running");
    }
    abortAllSampleRetries(new Error("superseded_by_new_job"));
    sampleRetryCtrls.clear();

    const count = rawConfig?.count === undefined ? 3 : Number(rawConfig.count);
    const sampleCount = Number.isInteger(count) ? count : 3;
    const id = randomUUID();
    const ctrl = new AbortController();
    manualCtrl = ctrl;
    manualConfig = { ...rawConfig };
    manualMainRunning = true;
    manualStartedMs = Date.now();
    sampleGen = Array(sampleCount).fill(0);

    const sourceMode = rawConfig?.sourceMode === "magpie" ? "magpie" : "external";
    const magpieModelId = String(rawConfig?.magpieModelId || "").trim();
    const claimedModel = String(
      rawConfig?.claimedModel ||
        (sourceMode === "magpie" && magpieModelId.includes("/")
          ? magpieModelId.slice(magpieModelId.indexOf("/") + 1)
          : rawConfig?.model || magpieModelId),
    ).trim();

    manualJob = {
      id,
      source: "manual",
      sourceMode,
      providerId: String(rawConfig?.providerId || "").trim(),
      providerName: String(rawConfig?.providerName || "").trim(),
      magpieModelId,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      baseUrl:
        sourceMode === "magpie"
          ? `${getGatewayUrl()}/v1`
          : String(rawConfig.baseUrl || "").trim().replace(/\/+$/, ""),
      claimedModel,
      claimedDisplayName: String(rawConfig?.claimedDisplayName || "").trim(),
      api: rawConfig.api || "chat_completions",
      effort: rawConfig.effort || "",
      serviceTier: rawConfig.serviceTier || "",
      count: sampleCount,
      samples: Array.from({ length: sampleCount }, (_, i) => ({
        index: i,
        state: "queued",
        count: 0,
        expected_count: 0,
        first_byte_ms: null,
        response_model: null,
        response_id: null,
        error: null,
        language: null,
      })),
      result: null,
      error: null,
    };

    broadcast("manual_started", manualJob);

    const state = store.getState();

    (async () => {
      try {
        const res = await runDetectionImpl(rawConfig, {
          signal: ctrl.signal,
          minProbability: state.minProbability ?? 0.5,
          offlineBankDir: state.offlineBankDir || "",
          checkBankBeforeDetect: state.checkBankBeforeDetect !== false,
          drainGraceMs: state.drainGraceMs,
          gatewayUrl: getGatewayUrl(),
          onSample: (index, sample) => {
            if (!manualJob || manualJob.id !== id) return;
            if (sampleGen[index] !== 0) return;
            manualJob.samples[index] = sample;
            broadcast("sample", { jobId: id, source: "manual", index, sample });
          },
        });

        manualMainRunning = false;
        if (!manualJob || manualJob.id !== id) return;

        if (Array.isArray(res.samples) && res.samples.length) {
          manualJob.samples = manualJob.samples.map((existing, idx) =>
            sampleGen[idx] === 0 && res.samples[idx] ? res.samples[idx] : existing,
          );
        }

        const anyRetried = sampleGen.some((g) => g > 0);
        if (sampleRetryCtrls.size > 0) {
          for (let idx = 0; idx < manualJob.samples.length; idx++) {
            if (sampleGen[idx] === 0) {
              broadcast("sample", {
                jobId: id,
                source: "manual",
                index: idx,
                sample: manualJob.samples[idx],
              });
            }
          }
          return;
        }

        if (anyRetried) {
          await scoreAndFinalizeManualJob(id, { wasCancelled: ctrl.signal.aborted });
          return;
        }

        const cancelled = ctrl.signal.aborted && !res.analysis;
        finalizeManualJobWithResult(id, res, cancelled);
      } catch (err) {
        manualMainRunning = false;
        if (!manualJob || manualJob.id !== id) return;
        if (sampleRetryCtrls.size > 0) return;
        const cancelled = ctrl.signal.aborted;
        manualJob = {
          ...manualJob,
          status: cancelled ? "cancelled" : "error",
          finishedAt: new Date().toISOString(),
          error: err?.message || String(err),
        };
        broadcast(cancelled ? "manual_cancelled" : "manual_error", manualJob);
      } finally {
        if (manualCtrl === ctrl) manualCtrl = null;
      }
    })();

    return manualJob;
  }

  function retryManualSample(index, { jobId } = {}) {
    if (!manualJob || !manualConfig) {
      throw new Error("No active manual detection job available to retry");
    }
    if (jobId && manualJob.id !== jobId) {
      throw new Error("Detection job has changed; please start a new detection");
    }
    if (!Number.isInteger(index) || index < 0 || index >= manualJob.samples.length) {
      throw new Error(`Invalid sample index: ${index}`);
    }
    const existing = manualJob.samples[index];
    if (
      sampleRetryCtrls.has(index) ||
      ["queued", "waiting", "streaming"].includes(existing?.state)
    ) {
      throw new Error(`Sample #${index + 1} is already running`);
    }

    const id = manualJob.id;
    const ctrl = new AbortController();
    sampleRetryCtrls.set(index, ctrl);
    sampleGen[index] = (sampleGen[index] || 0) + 1;
    const myGen = sampleGen[index];

    const queuedSample = {
      index,
      state: "queued",
      count: 0,
      expected_count: 0,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: null,
      language: null,
      challengePrompt: null,
      parsedText: null,
    };
    manualJob = {
      ...manualJob,
      status: "running",
      finishedAt: null,
      error: null,
      samples: manualJob.samples.map((s, idx) => (idx === index ? queuedSample : s)),
    };

    broadcast("sample", { jobId: id, source: "manual", index, sample: queuedSample });
    broadcast("manual_started", manualJob);

    const state = store.getState();

    (async () => {
      let abortedByUser = false;
      try {
        const retryRes = await runSingleSampleImpl(manualConfig, {
          index,
          signal: ctrl.signal,
          offlineBankDir: state.offlineBankDir || "",
          checkBankBeforeDetect: state.checkBankBeforeDetect !== false,
          drainGraceMs: state.drainGraceMs,
          gatewayUrl: getGatewayUrl(),
          onSample: (sample) => {
            if (!manualJob || manualJob.id !== id || sampleGen[index] !== myGen) return;
            manualJob.samples[index] = sample;
            broadcast("sample", { jobId: id, source: "manual", index, sample });
          },
        });
        abortedByUser = ctrl.signal.aborted;
        if (manualJob && manualJob.id === id && sampleGen[index] === myGen && retryRes?.sample) {
          manualJob.samples[index] = retryRes.sample;
          broadcast("sample", { jobId: id, source: "manual", index, sample: retryRes.sample });
        }
      } catch (err) {
        abortedByUser = ctrl.signal.aborted;
        if (manualJob && manualJob.id === id && sampleGen[index] === myGen) {
          const failedSample = {
            ...manualJob.samples[index],
            index,
            state: abortedByUser ? "cancelled" : "failed",
            error: abortedByUser ? "Cancelled." : err?.message || String(err),
          };
          manualJob.samples[index] = failedSample;
          broadcast("sample", { jobId: id, source: "manual", index, sample: failedSample });
        }
      } finally {
        if (sampleRetryCtrls.get(index) === ctrl) {
          sampleRetryCtrls.delete(index);
        }
      }

      if (!manualJob || manualJob.id !== id) return;
      if (!manualMainRunning && sampleRetryCtrls.size === 0) {
        await scoreAndFinalizeManualJob(id, { wasCancelled: abortedByUser });
      }
    })();

    return manualJob;
  }

  function cancelManualJob() {
    if (!manualJob || (manualJob.status !== "running" && !manualMainRunning && sampleRetryCtrls.size === 0)) {
      return false;
    }
    const reason = new Error("cancelled_by_user");
    let didCancel = false;
    if (manualCtrl) {
      manualCtrl.abort(reason);
      didCancel = true;
    }
    if (sampleRetryCtrls.size > 0) {
      abortAllSampleRetries(reason);
      didCancel = true;
    }
    return didCancel;
  }

  function setAutoJobState(nextState, ctrl = undefined) {
    autoJob = nextState;
    if (ctrl !== undefined) autoCtrl = ctrl;
    broadcast("auto_update", autoJob);
  }

  function cancelAutoJob() {
    if (!autoCtrl || !autoJob || autoJob.status !== "running") {
      return false;
    }
    autoCtrl.abort(new Error("cancelled_by_user"));
    return true;
  }

  function isAutoRunning() {
    return Boolean(autoJob && autoJob.status === "running");
  }

  function stopAll() {
    cancelManualJob();
    cancelAutoJob();
    for (const sub of subscribers) {
      try {
        sub.close();
      } catch {
        // ignore
      }
    }
    subscribers.clear();
  }

  return {
    snapshot,
    subscribe,
    startManualJob,
    retryManualSample,
    cancelManualJob,
    setAutoJobState,
    cancelAutoJob,
    isAutoRunning,
    recordAnomalyIfNeeded,
    broadcast,
    stopAll,
  };
}
