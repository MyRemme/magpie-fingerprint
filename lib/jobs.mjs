import { randomUUID } from "node:crypto";
import { isAcceptedSample, runDetection, runSingleSample, scoreSamples } from "./detect.mjs";
import { DEFAULT_GATEWAY_URL } from "./magpie.mjs";
import { notifyIfAnomaly, sendDesktopNotificationAsync, sendWebhookNotification } from "./notify.mjs";
import { validateBaseUrl } from "./secrets.mjs";

const encoder = new TextEncoder();

function sleepWithSignal(ms, signal) {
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

function makeQueuedSamples(count) {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    state: "queued",
    count: 0,
    expected_count: 0,
    first_byte_ms: null,
    response_model: null,
    response_id: null,
    error: null,
    language: null,
  }));
}

function formatManualTargetAlias(res) {
  const accSuffix = res.accountLabel || res.credentialLabel || res.accountPin || "";
  const modelText = res.claimedDisplayName || res.claimedModel;
  if (res.providerName) {
    return accSuffix
      ? `${res.providerName} [${accSuffix}] · ${modelText}`
      : `${res.providerName} · ${modelText}`;
  }
  return accSuffix ? `[${accSuffix}] · ${modelText}` : null;
}

export function createJobManager({
  store,
  runDetectionImpl = runDetection,
  runSingleSampleImpl = runSingleSample,
  scoreSamplesImpl = scoreSamples,
  notifyImpl = sendDesktopNotificationAsync,
  webhookImpl = sendWebhookNotification,
  nowFn = () => Date.now(),
  getGatewayUrl = () => DEFAULT_GATEWAY_URL,
}) {
  let manualJob = null;
  let manualConfig = null;
  let manualCtrl = null;
  let manualMainRunning = false;
  let manualCancelled = false;
  let manualStartedMs = 0;
  let sampleGen = [];
  const sampleRetryCtrls = new Map();
  let autoJob = null;
  let autoCtrl = null;
  const subscribers = new Map();
  const deliveryBackoff = new Map();

  function formatSse(event, data) {
    return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event, data) {
    const chunk = formatSse(event, data);
    for (const [controller, cleanup] of Array.from(subscribers.entries())) {
      try {
        controller.enqueue(chunk);
      } catch {
        cleanup();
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

  async function recordAnomalyIfNeeded(record, options = {}) {
    if (record?.accountPin && record.verdict?.routedAccountMismatch) return;
    try {
      const st = store.getState();
      const isAuto = record?.source === "auto" || options.source === "auto";
      const dedupEnabled = options.dedup !== undefined ? Boolean(options.dedup) : isAuto;
      const remember = (key, info) => {
        if (dedupEnabled) store.recordAlertSent?.(key, info);
      };
      const res = await notifyIfAnomaly(record, {
        toastEnabled: st.toastEnabled !== false,
        notifyOnError: Boolean(st.notifyOnError),
        webhookEnabled: Boolean(st.webhookEnabled),
        webhookUrl: st.webhookUrl || "",
        dedupEnabled,
        nowMs: nowFn(),
        deliveryBackoff: dedupEnabled ? deliveryBackoff : null,
        alertCooldownMinutes: Number.isFinite(st.alertCooldownMinutes) ? st.alertCooldownMinutes : 60,
        alertDedup: st.alertDedup || {},
        onAnomaly: (key, info) => {
          const count = store.incrementUnreadAnomalies();
          broadcast("anomaly_update", { unreadAnomalies: count });
          remember(key, info);
        },
        onAlertSent: remember,
        notifyImpl,
        webhookImpl,
      });
      for (const [channel, status] of Object.entries(res.channels || {})) {
        if (status === "failed") console.warn(`[magpie-fingerprint] ${channel} notification failed`);
      }
      return res;
    } catch (err) {
      // A notification or state write failure must not invalidate a completed detection.
      console.warn("[magpie-fingerprint] alert processing failed", err?.code || "");
    }
  }

  function subscribe() {
    let cleanup = null;
    const stream = new ReadableStream({
      start(controller) {
        let heartbeat = null;
        let cleaned = false;
        cleanup = ({ close = false } = {}) => {
          if (cleaned) return;
          cleaned = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          subscribers.delete(controller);
          if (close) {
            try {
              controller.close();
            } catch {
              // ignore
            }
          }
        };
        subscribers.set(controller, cleanup);
        try {
          controller.enqueue(formatSse("snapshot", snapshot()));
        } catch {
          cleanup();
          return;
        }
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup();
          }
        }, 15_000);
        heartbeat.unref?.();
      },
      cancel() {
        cleanup?.();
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
      preview: null,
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
        accountPin: res.accountPin || "",
        accountLabel: res.accountLabel || "",
        credentialId: res.credentialId || "",
        credentialLabel: res.credentialLabel || "",
        routedAccount: res.routedAccount ?? null,
        targetId: null,
        targetAlias: formatManualTargetAlias(res),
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
        result: null,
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
        result: null,
        error: err?.message || String(err),
      };
      broadcast("manual_error", manualJob);
    }
  }

  function startManualJob(rawConfig) {
    if (manualJob && (manualJob.status === "running" || manualMainRunning || sampleRetryCtrls.size > 0)) {
      throw new Error("A manual detection is already running");
    }

    const sourceMode = rawConfig?.sourceMode === "magpie" ? "magpie" : "external";
    const validatedExternalBaseUrl =
      sourceMode === "external" ? validateBaseUrl(rawConfig?.baseUrl) : null;

    abortAllSampleRetries(new Error("superseded_by_new_job"));
    sampleRetryCtrls.clear();

    const count = rawConfig?.count === undefined ? 3 : Number(rawConfig.count);
    const sampleCount = Number.isInteger(count) ? count : 3;
    const id = randomUUID();
    const ctrl = new AbortController();
    const effectiveConfig =
      sourceMode === "external" ? { ...rawConfig, baseUrl: validatedExternalBaseUrl } : { ...rawConfig };
    manualCtrl = ctrl;
    manualConfig = effectiveConfig;
    manualMainRunning = true;
    manualCancelled = false;
    manualStartedMs = Date.now();
    sampleGen = Array(sampleCount).fill(0);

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
      batchMode: false,
      sourceMode,
      providerId: String(rawConfig?.providerId || "").trim(),
      providerName: String(rawConfig?.providerName || "").trim(),
      magpieModelId,
      accountPin: sourceMode === "magpie" ? String(rawConfig?.accountPin || "").trim() : "",
      accountLabel: sourceMode === "magpie" ? String(rawConfig?.accountLabel || "").trim() : "",
      credentialId: sourceMode === "external" ? String(rawConfig?.credentialId || "").trim() : "",
      credentialLabel: sourceMode === "external" ? String(rawConfig?.credentialLabel || "").trim() : "",
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      baseUrl:
        sourceMode === "magpie"
          ? `${getGatewayUrl()}/v1`
          : validatedExternalBaseUrl,
      claimedModel,
      claimedDisplayName: String(rawConfig?.claimedDisplayName || "").trim(),
      api: rawConfig.api || "chat_completions",
      effort: rawConfig.effort || "",
      serviceTier: rawConfig.serviceTier || "",
      count: sampleCount,
      samples: makeQueuedSamples(sampleCount),
      result: null,
      error: null,
    };

    broadcast("manual_started", manualJob);

    const state = store.getState();

    (async () => {
      try {
        const res = await runDetectionImpl(effectiveConfig, {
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
            // Show an uncalibrated ranking while the last sample is pending.
            // Never send a preview to history, notifications or the scheduler.
            if (!effectiveConfig.strict && isAcceptedSample(sample) && sampleCount === 3 &&
                manualJob.samples.filter(isAcceptedSample).length === 2 &&
                manualJob.samples.some(s => ["queued", "waiting", "streaming"].includes(s.state))) {
              scoreSamplesImpl(effectiveConfig, [...manualJob.samples], {
                minProbability: state.minProbability ?? 0.5,
                offlineBankDir: state.offlineBankDir || "",
                gatewayUrl: getGatewayUrl(),
                durationMs: Date.now() - manualStartedMs,
              }).then((preview) => {
                if (preview.analysis?.decision !== "partial" || manualJob?.id !== id ||
                    !manualMainRunning || ctrl.signal.aborted || sampleGen.some(g => g > 0)) return;
                manualJob.preview = preview;
                broadcast("manual_preview", manualJob);
              }).catch(() => {}); // A preview must never interrupt the actual detection.
            }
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
          await scoreAndFinalizeManualJob(id, { wasCancelled: ctrl.signal.aborted || manualCancelled });
          return;
        }

        const cancelled = ctrl.signal.aborted;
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

  function startManualBatchJob(rawConfig) {
    if (manualJob && (manualJob.status === "running" || manualMainRunning || sampleRetryCtrls.size > 0)) {
      throw new Error("A manual detection is already running");
    }

    const sourceMode = rawConfig?.sourceMode === "magpie" ? "magpie" : "external";
    const validatedExternalBaseUrl =
      sourceMode === "external" ? validateBaseUrl(rawConfig?.baseUrl) : null;
    const entries = [];
    if (sourceMode === "magpie") {
      const list = Array.isArray(rawConfig?.accounts) ? rawConfig.accounts : [];
      for (let i = 0; i < list.length; i++) {
        const acc = list[i];
        const pin = String(acc?.pin || acc?.accountPin || "").trim();
        if (!pin) continue;
        const label = String(acc?.label || acc?.accountLabel || pin).trim().slice(0, 160);
        entries.push({
          accountPin: pin,
          accountLabel: label,
          credentialId: "",
          credentialLabel: "",
          label,
          apiKey: rawConfig.apiKey,
        });
      }
    } else {
      const list = Array.isArray(rawConfig?.keys) ? rawConfig.keys : [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const apiKey = String(item?.apiKey || "").trim();
        if (!apiKey) continue;
        const label = String(item?.label || "").trim().slice(0, 80) || `Key #${i + 1}`;
        // Pasted credentials have no persistent identity. Position is not an account ID.
        const credentialId = randomUUID();
        entries.push({
          accountPin: "",
          accountLabel: "",
          credentialId,
          credentialLabel: label,
          label,
          apiKey,
        });
      }
    }

    if (entries.length === 0) {
      throw new Error(
        sourceMode === "magpie"
          ? "At least one Magpie account is required for batch detection"
          : "At least one valid API key is required for batch detection",
      );
    }
    if (entries.length > 50) {
      throw new Error("Too many batch entries (max 50)");
    }

    abortAllSampleRetries(new Error("superseded_by_new_job"));
    sampleRetryCtrls.clear();

    const count = rawConfig?.count === undefined ? 3 : Number(rawConfig.count);
    const sampleCount = Number.isInteger(count) && count >= 1 && count <= 3 ? count : 3;
    const id = randomUUID();
    const ctrl = new AbortController();
    manualCtrl = ctrl;
    manualConfig = null;
    manualMainRunning = true;
    manualCancelled = false;
    manualStartedMs = Date.now();
    sampleGen = Array(sampleCount).fill(0);

    const magpieModelId = String(rawConfig?.magpieModelId || "").trim();
    const claimedModel = String(
      rawConfig?.claimedModel ||
        (sourceMode === "magpie" && magpieModelId.includes("/")
          ? magpieModelId.slice(magpieModelId.indexOf("/") + 1)
          : rawConfig?.model || magpieModelId),
    ).trim();
    const jitterMs =
      Number.isFinite(Number(rawConfig?._batchJitterMs)) && Number(rawConfig._batchJitterMs) >= 0
        ? Number(rawConfig._batchJitterMs)
        : 1500;

    manualJob = {
      id,
      source: "manual",
      batchMode: true,
      sourceMode,
      providerId: String(rawConfig?.providerId || "").trim(),
      providerName: String(rawConfig?.providerName || "").trim(),
      magpieModelId,
      accountPin: entries[0].accountPin,
      accountLabel: entries[0].accountLabel,
      credentialId: entries[0].credentialId,
      credentialLabel: entries[0].credentialLabel,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      baseUrl:
        sourceMode === "magpie"
          ? `${getGatewayUrl()}/v1`
          : validatedExternalBaseUrl,
      claimedModel,
      claimedDisplayName: String(rawConfig?.claimedDisplayName || "").trim(),
      api: rawConfig.api || "chat_completions",
      effort: rawConfig.effort || "",
      serviceTier: rawConfig.serviceTier || "",
      count: sampleCount,
      total: entries.length,
      completed: 0,
      currentIndex: 0,
      currentEntryLabel: entries[0].label,
      samples: makeQueuedSamples(sampleCount),
      batchItems: entries.map((e, idx) => ({
        index: idx,
        accountPin: e.accountPin,
        accountLabel: e.accountLabel,
        credentialId: e.credentialId,
        credentialLabel: e.credentialLabel,
        label: e.label,
        status: "queued",
        verdict: null,
        analysis: null,
        result: null,
        error: null,
      })),
      result: null,
      error: null,
    };

    broadcast("manual_started", manualJob);

    (async () => {
      try {
        for (let i = 0; i < entries.length; i++) {
          if (ctrl.signal.aborted) {
            for (let j = i; j < manualJob.batchItems.length; j++) {
              if (manualJob.batchItems[j].status === "queued") {
                manualJob.batchItems[j].status = "cancelled";
              }
            }
            break;
          }
          if (i > 0 && jitterMs > 0) {
            await sleepWithSignal(jitterMs, ctrl.signal);
            if (ctrl.signal.aborted) {
              for (let j = i; j < manualJob.batchItems.length; j++) {
                if (manualJob.batchItems[j].status === "queued") {
                  manualJob.batchItems[j].status = "cancelled";
                }
              }
              break;
            }
          }

          const entry = entries[i];
          manualJob.currentIndex = i;
          manualJob.currentEntryLabel = entry.label;
          manualJob.accountPin = entry.accountPin;
          manualJob.accountLabel = entry.accountLabel;
          manualJob.credentialId = entry.credentialId;
          manualJob.credentialLabel = entry.credentialLabel;
          manualJob.samples = makeQueuedSamples(sampleCount);
          manualJob.batchItems[i].status = "running";
          broadcast("manual_batch_update", manualJob);

          const state = store.getState();
          const entryCfg = {
            sourceMode,
            providerId: rawConfig.providerId || "",
            providerName: rawConfig.providerName || "",
            magpieModelId,
            claimedDisplayName: rawConfig.claimedDisplayName || "",
            claimedModel,
            baseUrl: sourceMode === "external" ? validatedExternalBaseUrl : rawConfig.baseUrl,
            apiKey: entry.apiKey,
            model: rawConfig.model,
            api: rawConfig.api || "chat_completions",
            effort: rawConfig.effort || "",
            serviceTier: rawConfig.serviceTier || "",
            modelReasoning: rawConfig.modelReasoning,
            count: sampleCount,
            parallel: rawConfig.parallel ?? sampleCount,
            timeout: rawConfig.timeout ?? 120,
            stream: rawConfig.stream !== false,
            strict: Boolean(rawConfig.strict),
            accountPin: entry.accountPin,
            accountLabel: entry.accountLabel,
            credentialId: entry.credentialId,
            credentialLabel: entry.credentialLabel,
          };

          try {
            const res = await runDetectionImpl(entryCfg, {
              signal: ctrl.signal,
              minProbability: state.minProbability ?? 0.5,
              offlineBankDir: state.offlineBankDir || "",
              checkBankBeforeDetect: state.checkBankBeforeDetect !== false,
              drainGraceMs: state.drainGraceMs,
              gatewayUrl: getGatewayUrl(),
              onSample: (index, sample) => {
                if (!manualJob || manualJob.id !== id || manualJob.currentIndex !== i) return;
                manualJob.samples[index] = sample;
                broadcast("sample", { jobId: id, source: "manual", batchIndex: i, index, sample });
              },
            });

            if (!manualJob || manualJob.id !== id) return;
            const cancelled = ctrl.signal.aborted;
            if (!cancelled) {
              const saved = store.appendResult({
                id: randomUUID(),
                jobId: id,
                source: "manual",
                sourceMode: res.sourceMode,
                providerId: res.providerId,
                providerName: res.providerName,
                magpieModelId: res.magpieModelId,
                accountPin: res.accountPin || entry.accountPin,
                accountLabel: res.accountLabel || entry.accountLabel,
                credentialId: res.credentialId || entry.credentialId,
                credentialLabel: res.credentialLabel || entry.credentialLabel,
                routedAccount: res.routedAccount ?? null,
                targetId: null,
                targetAlias: formatManualTargetAlias(res),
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
              manualJob.samples = res.samples?.length ? res.samples : manualJob.samples;
              manualJob.result = res;
              manualJob.batchItems[i] = {
                ...manualJob.batchItems[i],
                status: res.error && !res.analysis ? "error" : "done",
                verdict: res.verdict,
                analysis: res.analysis,
                result: res,
                error: res.error,
              };
            } else {
              manualJob.batchItems[i].status = "cancelled";
            }
          } catch (err) {
            if (!manualJob || manualJob.id !== id) return;
            const msg = err?.message || String(err);
            const cancelled = ctrl.signal.aborted;
            manualJob.batchItems[i] = {
              ...manualJob.batchItems[i],
              status: cancelled ? "cancelled" : "error",
              verdict: cancelled ? null : { code: "error", severity: "error", reason: "execution_error" },
              error: msg,
            };
            if (!cancelled) {
              const savedErr = store.appendResult({
                id: randomUUID(),
                jobId: id,
                source: "manual",
                sourceMode,
                providerId: rawConfig.providerId || "",
                providerName: rawConfig.providerName || "",
                magpieModelId,
                accountPin: entry.accountPin,
                accountLabel: entry.accountLabel,
                credentialId: entry.credentialId,
                credentialLabel: entry.credentialLabel,
                routedAccount: null,
                targetId: null,
                targetAlias: formatManualTargetAlias({
                  providerName: rawConfig.providerName || "",
                  accountPin: entry.accountPin,
                  accountLabel: entry.accountLabel,
                  credentialLabel: entry.credentialLabel,
                  claimedDisplayName: rawConfig.claimedDisplayName || "",
                  claimedModel,
                }),
                baseUrl: manualJob.baseUrl,
                claimedModel,
                claimedDisplayName: rawConfig.claimedDisplayName || "",
                api: rawConfig.api || "chat_completions",
                effort: rawConfig.effort || "",
                serviceTier: rawConfig.serviceTier || "",
                durationMs: 0,
                usage: null,
                verdict: { code: "error", severity: "error", reason: "execution_error" },
                analysis: null,
                samples: [],
                error: msg,
              });
              recordAnomalyIfNeeded(savedErr);
            }
          }

          const itemStatus = manualJob.batchItems[i]?.status;
          if (!ctrl.signal.aborted && (itemStatus === "done" || itemStatus === "error")) {
            manualJob.completed += 1;
          }
          broadcast("manual_batch_update", manualJob);
        }

        manualMainRunning = false;
        if (!manualJob || manualJob.id !== id) return;
        const wasCancelled = ctrl.signal.aborted;
        manualJob = {
          ...manualJob,
          status: wasCancelled ? "cancelled" : "done",
          finishedAt: new Date().toISOString(),
        };
        broadcast(wasCancelled ? "manual_cancelled" : "manual_done", manualJob);
      } catch (err) {
        manualMainRunning = false;
        if (!manualJob || manualJob.id !== id) return;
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
    if (manualJob?.batchMode) {
      throw new Error("Single-sample retry is only available for single-account detections");
    }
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
    manualCancelled = false;
    manualJob = {
      ...manualJob,
      status: "running",
      finishedAt: null,
      result: null,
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
        await scoreAndFinalizeManualJob(id, { wasCancelled: abortedByUser || manualCancelled });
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
    if (didCancel) {
      manualCancelled = true;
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
    for (const cleanup of Array.from(subscribers.values())) {
      cleanup({ close: true });
    }
    subscribers.clear();
  }

  return {
    snapshot,
    subscribe,
    startManualJob,
    startManualBatchJob,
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
