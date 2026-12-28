import { AsyncLocalStorage } from "node:async_hooks";

export const DEFAULT_DRAIN_GRACE_MS = 25_000;
export const DEFAULT_NO_THINK_MAX_TOKENS = 2048;

const streamDrainAls = new AsyncLocalStorage();
let activeScopes = 0;
let savedGlobalFetch = null;
let installedFetchWrapper = null;

function asObj(val) {
  return val && typeof val === "object" && !Array.isArray(val) ? val : null;
}

function asNonNegInt(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
}

/**
 * Best-effort extraction of user prompt text from an LLM API request body
 * so parallel sample requests can be deterministically matched to challenges.
 */
export function extractPromptFromRequestBody(body) {
  if (!body) return "";
  let parsed = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      return "";
    }
  }
  const obj = asObj(parsed);
  if (!obj) return "";

  const extractContent = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          const p = asObj(part);
          return typeof p?.text === "string" ? p.text : "";
        })
        .filter(Boolean)
        .join("\n");
    }
    return "";
  };

  // OpenAI chat_completions / Anthropic messages
  if (Array.isArray(obj.messages) && obj.messages.length > 0) {
    const lastUser =
      [...obj.messages].reverse().find((m) => m?.role === "user") ||
      obj.messages[obj.messages.length - 1];
    return extractContent(lastUser?.content);
  }
  // OpenAI responses
  if (Array.isArray(obj.input) && obj.input.length > 0) {
    const lastUser =
      [...obj.input].reverse().find((m) => m?.role === "user") ||
      obj.input[obj.input.length - 1];
    return extractContent(lastUser?.content);
  }
  if (typeof obj.input === "string") {
    return obj.input;
  }
  // Google Gemini
  if (Array.isArray(obj.contents) && obj.contents.length > 0) {
    const last = obj.contents[obj.contents.length - 1];
    if (Array.isArray(last?.parts)) {
      return last.parts
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

/**
 * Extract normalized token usage from any of the 4 supported API protocols:
 * - OpenAI Chat Completions (`prompt_tokens`, `completion_tokens`, `total_tokens`)
 * - OpenAI Responses (`input_tokens`, `output_tokens`, `total_tokens`)
 * - Anthropic Messages (`input_tokens`, `output_tokens`, cache tokens)
 * - Google Gemini (`promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`, `totalTokenCount`)
 */
export function extractUsageFromPayload(data, prev = null) {
  const obj = asObj(data);
  if (!obj) return prev;

  const base = prev
    ? { ...prev }
    : {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
      };

  let touched = false;
  let explicitTotal = false;

  const applyUsageObj = (u) => {
    const rec = asObj(u);
    if (!rec) return;

    // OpenAI chat_completions
    const promptTok = asNonNegInt(rec.prompt_tokens);
    const compTok = asNonNegInt(rec.completion_tokens);
    const totalTok = asNonNegInt(rec.total_tokens);
    const compReasoning = asNonNegInt(rec.completion_tokens_details?.reasoning_tokens);

    if (promptTok !== null) {
      base.inputTokens = promptTok;
      touched = true;
    }
    if (compTok !== null) {
      base.outputTokens = compTok;
      touched = true;
    }
    if (compReasoning !== null) {
      base.reasoningTokens = compReasoning;
      touched = true;
    }
    if (totalTok !== null) {
      base.totalTokens = totalTok;
      explicitTotal = true;
      touched = true;
    }

    // OpenAI responses / Anthropic messages
    const inTok = asNonNegInt(rec.input_tokens);
    const outTok = asNonNegInt(rec.output_tokens);
    const outReasoning = asNonNegInt(rec.output_tokens_details?.reasoning_tokens);
    const cacheCreate = asNonNegInt(rec.cache_creation_input_tokens) ?? 0;
    const cacheRead = asNonNegInt(rec.cache_read_input_tokens) ?? 0;

    if (inTok !== null) {
      base.inputTokens = inTok + cacheCreate + cacheRead;
      touched = true;
    }
    if (outTok !== null) {
      base.outputTokens = outTok;
      touched = true;
    }
    if (outReasoning !== null) {
      base.reasoningTokens = outReasoning;
      touched = true;
    }

    // Google Gemini usageMetadata
    const gPrompt = asNonNegInt(rec.promptTokenCount);
    const gCand = asNonNegInt(rec.candidatesTokenCount);
    const gThought = asNonNegInt(rec.thoughtsTokenCount);
    const gTotal = asNonNegInt(rec.totalTokenCount);

    if (gPrompt !== null) {
      base.inputTokens = gPrompt;
      touched = true;
    }
    if (gCand !== null || gThought !== null) {
      base.outputTokens = (gCand ?? 0) + (gThought ?? 0);
      if (gThought !== null) base.reasoningTokens = gThought;
      touched = true;
    }
    if (gTotal !== null) {
      base.totalTokens = gTotal;
      explicitTotal = true;
      touched = true;
    }
  };

  if (obj.usage) applyUsageObj(obj.usage);
  if (obj.usageMetadata) applyUsageObj(obj.usageMetadata);
  if (obj.message?.usage) applyUsageObj(obj.message.usage);
  if (obj.response?.usage) applyUsageObj(obj.response.usage);

  if (!touched) return prev;

  if (!explicitTotal && base.inputTokens !== null && base.outputTokens !== null) {
    base.totalTokens = base.inputTokens + base.outputTokens;
  }
  return base;
}

/**
 * Inject a safe upper output token cap for non-thinking requests when the SDK omitted
 * max_tokens/max_output_tokens, preventing runaway models from looping past 300 numbers
 * and hitting client abort (499) while preserving exact usage reporting.
 */
export function applyOutputTokenCap(body, maxTokensCap) {
  if (!body || typeof body !== "string") return body;
  if (typeof maxTokensCap !== "number" || !Number.isFinite(maxTokensCap) || maxTokensCap <= 0) {
    return body;
  }
  const cap = Math.round(maxTokensCap);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  const obj = asObj(parsed);
  if (!obj) return body;

  if (Array.isArray(obj.messages) && !Array.isArray(obj.input) && !Array.isArray(obj.contents)) {
    if (obj.reasoning_effort !== undefined || obj.reasoning !== undefined || obj.thinking !== undefined) {
      return body;
    }
    if (obj.max_tokens === undefined && obj.max_completion_tokens === undefined) {
      obj.max_tokens = cap;
      return JSON.stringify(obj);
    }
    return body;
  }
  if (obj.input !== undefined && !Array.isArray(obj.messages)) {
    if (obj.max_output_tokens === undefined) {
      obj.max_output_tokens = cap;
      return JSON.stringify(obj);
    }
    return body;
  }
  if (Array.isArray(obj.contents)) {
    const gc = asObj(obj.generationConfig) ? { ...obj.generationConfig } : {};
    if (gc.maxOutputTokens === undefined) {
      gc.maxOutputTokens = cap;
      obj.generationConfig = gc;
      return JSON.stringify(obj);
    }
    return body;
  }
  return body;
}

// SDK "truncated" means it took the requested prefix. Only an upstream
// finish reason establishes that generation hit an output limit.
function outputLimitReason(payload) {
  const choices = Array.isArray(payload?.choices) ? payload.choices : [];
  const choice = choices.find(c => c?.index === 0) ?? choices[0];
  if (choice?.finish_reason === "length") return "length";
  if (payload?.delta?.stop_reason === "max_tokens" || payload?.stop_reason === "max_tokens") return "max_tokens";
  if (payload?.candidates?.[0]?.finishReason === "MAX_TOKENS") return "MAX_TOKENS";
  if ((payload?.response ?? payload)?.incomplete_details?.reason === "max_output_tokens") return "max_output_tokens";
  return null;
}

function createSseMetricsTracker(startedAt) {
  const decoder = new TextDecoder();
  let buffer = "";
  const state = {
    responseId: null,
    responseModel: null,
    usage: null,
    firstContentAt: null,
    lastEventAt: null,
    sawDone: false,
    outputLimitReason: null,
    sawUpstreamError: false,
  };

  const inspectFrame = (frame) => {
    const payload = frame
      .split(/\r\n|\r|\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
      .trim();
    if (!payload) return;
    const now = performance.now();
    state.lastEventAt = now;
    if (payload === "[DONE]") {
      state.sawDone = true;
      return;
    }
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      return;
    }
    const obj = asObj(data);
    if (!obj) return;

    if (obj.error || obj.type === "error") {
      state.sawUpstreamError = true;
      return;
    }

    const id =
      (typeof obj.id === "string" && obj.id) ||
      (typeof obj.responseId === "string" && obj.responseId) ||
      (typeof obj.message?.id === "string" && obj.message.id) ||
      (typeof obj.response?.id === "string" && obj.response.id) ||
      null;
    if (id) state.responseId = id;

    const model =
      (typeof obj.model === "string" && obj.model) ||
      (typeof obj.modelVersion === "string" && obj.modelVersion) ||
      (typeof obj.message?.model === "string" && obj.message.model) ||
      (typeof obj.response?.model === "string" && obj.response.model) ||
      null;
    if (model) state.responseModel = model;

    state.usage = extractUsageFromPayload(obj, state.usage);
    state.outputLimitReason ||= outputLimitReason(obj);

    if (state.firstContentAt === null) {
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      const hasOpenAiDelta =
        Boolean(choice?.delta?.content) ||
        Boolean(choice?.delta?.reasoning_content) ||
        Boolean(choice?.delta?.reasoning);
      const hasAnthropicDelta =
        obj.type === "content_block_delta" ||
        (obj.type === "content_block_start" && Boolean(obj.content_block?.text));
      const hasResponsesDelta =
        obj.type === "response.output_text.delta" ||
        (typeof obj.type === "string" && obj.type.startsWith("response.reasoning"));
      const hasGeminiPart =
        Array.isArray(obj.candidates) &&
        obj.candidates.some((c) => Array.isArray(c?.content?.parts) && c.content.parts.some((p) => p?.text));

      if (hasOpenAiDelta || hasAnthropicDelta || hasResponsesDelta || hasGeminiPart) {
        state.firstContentAt = now;
      }
    }

    if (obj.type === "message_stop" || obj.type === "response.completed") {
      state.sawDone = true;
    }
  };

  return {
    state,
    push(chunk) {
      if (!chunk || !chunk.byteLength) return;
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(buffer))) {
        inspectFrame(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
      }
    },
    finish(firstByteAt = null) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        inspectFrame(buffer);
        buffer = "";
      }
      const endAt = state.lastEventAt ?? performance.now();
      const genStart = firstByteAt ?? state.firstContentAt ?? startedAt;
      const genSeconds = Math.max(0.05, (endAt - genStart) / 1000);
      const outTok = state.usage?.outputTokens ?? null;
      const tokensPerSecond =
        typeof outTok === "number" && outTok > 0
          ? Number((outTok / genSeconds).toFixed(1))
          : null;
      return {
        responseId: state.responseId,
        responseModel: state.responseModel,
        usage: state.usage,
        tokensPerSecond,
        sawDone: state.sawDone,
        outputLimitReason: state.outputLimitReason,
      };
    },
  };
}

function cloneDecodedHeaders(rawHeaders) {
  const headers = new Headers(rawHeaders);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return headers;
}

// The SDK reads response.text() even on failure. Keep both abort signals live
// until that body is bounded and buffered, including for a stalled error page.
async function readErrorResponse(response, ctrl) {
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel(ctrl.signal.reason).catch(() => {}); };
  const timer = setTimeout(() => ctrl.abort(new Error("error_body_timeout")), 5_000);
  const bytes = new Uint8Array(16 * 1024);
  let length = 0;
  ctrl.signal.addEventListener("abort", cancel, { once: true });
  try {
    ctrl.signal.throwIfAborted();
    while (length < bytes.length) {
      const { done, value } = await reader.read();
      ctrl.signal.throwIfAborted();
      if (done) break;
      const part = value.subarray(0, bytes.length - length);
      bytes.set(part, length);
      length += part.length;
    }
    return new Response(bytes.subarray(0, length), {
      status: response.status, statusText: response.statusText, headers: cloneDecodedHeaders(response.headers),
    });
  } finally {
    clearTimeout(timer);
    ctrl.signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function makeDrainFetchWrapper(baseFetch) {
  return async function streamDrainFetch(input, init) {
    const ctx = streamDrainAls.getStore();
    const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!ctx || method !== "POST") {
      return baseFetch(input, init);
    }

    const startedAt = performance.now();
    const promptText = extractPromptFromRequestBody(init?.body);
    const sdkSignal = init?.signal ?? null;
    const userSignal = ctx.userSignal ?? null;
    const drainGraceMs = ctx.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS;

    const upstreamCtrl = new AbortController();
    let gotFirstByte = false;
    let firstByteAt = null;
    let downstreamClosed = false;
    let drainStartedAt = null;
    let drainTimer = null;

    const record = {
      order: ctx.records.length,
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "",
      promptText,
      responseId: null,
      responseModel: null,
      routedAccount: null,
      usage: null,
      firstByteMs: null,
      durationMs: null,
      tokensPerSecond: null,
      streamDrained: false,
      drainTimedOut: false,
      drainMs: 0,
    };
    ctx.records.push(record);

    const startDrainGraceTimer = () => {
      if (drainTimer || upstreamCtrl.signal.aborted) return;
      drainStartedAt = performance.now();
      if (drainGraceMs <= 0) {
        record.drainTimedOut = true;
        upstreamCtrl.abort(new Error("stream_drain_disabled"));
        return;
      }
      drainTimer = setTimeout(() => {
        record.drainTimedOut = true;
        upstreamCtrl.abort(new Error("stream_drain_timeout"));
      }, drainGraceMs);
    };

    const onUserAbort = () => {
      upstreamCtrl.abort(userSignal?.reason || new Error("cancelled"));
    };

    const onSdkAbort = () => {
      if (userSignal?.aborted) {
        onUserAbort();
        return;
      }
      // If SDK aborted BEFORE receiving any response bytes (e.g. first-byte timeout), propagate immediately.
      if (!gotFirstByte) {
        upstreamCtrl.abort(sdkSignal?.reason || new Error("sdk_aborted_before_first_byte"));
        return;
      }
      // Otherwise SDK finished early (e.g. truncated at 300 numbers or finished reading [DONE]);
      // keep draining upstream cleanly up to drainGraceMs so Magpie records 200 + full usage!
      downstreamClosed = true;
      startDrainGraceTimer();
    };

    if (userSignal) {
      if (userSignal.aborted) {
        onUserAbort();
      } else {
        userSignal.addEventListener("abort", onUserAbort, { once: true });
      }
    }
    if (sdkSignal) {
      if (sdkSignal.aborted) {
        onSdkAbort();
      } else {
        sdkSignal.addEventListener("abort", onSdkAbort, { once: true });
      }
    }

    const cleanupListeners = () => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      if (userSignal) userSignal.removeEventListener("abort", onUserAbort);
      if (sdkSignal) sdkSignal.removeEventListener("abort", onSdkAbort);
    };

    let upstreamRes;
    try {
      const nextBody =
        typeof init?.body === "string" && ctx.maxTokensCap
          ? applyOutputTokenCap(init.body, ctx.maxTokensCap)
          : init?.body;
      let nextHeaders = init?.headers;
      if (ctx.extraHeaders && Object.keys(ctx.extraHeaders).length > 0) {
        let shouldInject = !ctx.extraHeadersOrigin;
        if (!shouldInject && record.url) {
          try {
            shouldInject = new URL(record.url).origin === ctx.extraHeadersOrigin;
          } catch {
            shouldInject = false;
          }
        }
        if (shouldInject) {
          const merged = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          for (const [hk, hv] of Object.entries(ctx.extraHeaders)) {
            if (hk && typeof hv === "string" && hv) {
              merged.set(hk, hv);
            }
          }
          nextHeaders = merged;
        }
      }
      const nextInit = {
        ...(init || {}),
        ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
        body: nextBody,
        signal: upstreamCtrl.signal,
      };
      upstreamRes = await baseFetch(input, nextInit);
      const routed = upstreamRes?.headers?.get?.("x-magpie-account");
      if (typeof routed === "string" && routed.trim()) {
        record.routedAccount = routed.trim();
      }
    } catch (err) {
      cleanupListeners();
      record.durationMs = Math.round(performance.now() - startedAt);
      throw err;
    }

    const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
    if (!upstreamRes.body) {
      cleanupListeners();
      record.durationMs = Math.round(performance.now() - startedAt);
      return upstreamRes;
    }
    if (!upstreamRes.ok) {
      try {
        return await readErrorResponse(upstreamRes, upstreamCtrl);
      } finally {
        cleanupListeners();
        record.durationMs = Math.round(performance.now() - startedAt);
      }
    }

    // Non-SSE JSON response: read once to extract usage & speed cleanly without breaking SDK parsing
    if (!contentType.includes("text/event-stream")) {
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      const cancel = () => { reader.cancel(upstreamCtrl.signal.reason).catch(() => {}); };
      if (upstreamCtrl.signal.aborted) {
        cancel();
      } else {
        upstreamCtrl.signal.addEventListener("abort", cancel, { once: true });
      }
      let rawText = "";
      try {
        upstreamCtrl.signal.throwIfAborted();
        while (true) {
          const { done, value } = await reader.read();
          upstreamCtrl.signal.throwIfAborted();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (!gotFirstByte) {
              gotFirstByte = true;
              firstByteAt = performance.now();
              record.firstByteMs = Math.round(firstByteAt - startedAt);
            }
            rawText += decoder.decode(value, { stream: true });
          }
        }
        rawText += decoder.decode();
        const finishedAt = performance.now();
        record.durationMs = Math.round(finishedAt - startedAt);
        record.streamDrained = true;
        try {
          const parsed = JSON.parse(rawText);
          record.usage = extractUsageFromPayload(parsed, null);
          record.outputLimitReason = outputLimitReason(parsed);
          record.responseId =
            parsed?.id || parsed?.responseId || parsed?.response?.id || null;
          record.responseModel =
            parsed?.model || parsed?.modelVersion || parsed?.response?.model || null;
          const outTok = record.usage?.outputTokens;
          if (typeof outTok === "number" && outTok > 0 && record.durationMs >= 50) {
            record.tokensPerSecond = Number((outTok / (record.durationMs / 1000)).toFixed(1));
          }
        } catch {
          // non-JSON body; leave usage null
        }
        return new Response(rawText, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: cloneDecodedHeaders(upstreamRes.headers),
        });
      } finally {
        upstreamCtrl.signal.removeEventListener("abort", cancel);
        cleanupListeners();
        try {
          if (!record.streamDrained) {
            await reader.cancel().catch(() => {});
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
        if (record.durationMs === null) {
          record.durationMs = Math.round(performance.now() - startedAt);
        }
      }
    }

    // SSE response: single upstream reader feeds both SDK downstream and complete background drain
    const tracker = createSseMetricsTracker(startedAt);
    const upstreamReader = upstreamRes.body.getReader();
    let downstreamCtrl = null;

    const downstreamStream = new ReadableStream({
      start(controller) {
        downstreamCtrl = controller;
      },
      cancel() {
        downstreamClosed = true;
        if (userSignal?.aborted) {
          upstreamCtrl.abort(userSignal.reason || new Error("cancelled"));
        } else {
          startDrainGraceTimer();
        }
      },
    });

    // Some readers ignore fetch abort once headers have arrived. Wake both
    // ends, preserving any explicit SSE error frame already sent to the SDK.
    const onStreamAbort = () => {
      const reason = upstreamCtrl.signal.reason;
      if (!downstreamClosed && !tracker.state.sawUpstreamError) {
        downstreamClosed = true;
        downstreamCtrl.error(reason);
      }
      upstreamReader.cancel(reason).catch(() => {});
    };
    if (upstreamCtrl.signal.aborted) onStreamAbort();
    else upstreamCtrl.signal.addEventListener("abort", onStreamAbort, { once: true });

    // The SDK stops its first-byte timer on any SSE chunk, even a keep-alive.
    // Only its parsed number count is evidence of progress on this challenge.
    let progressTimer;
    let count = 0;
    const armProgressTimer = (delay) => {
      clearTimeout(progressTimer);
      progressTimer = setTimeout(() => {
        if (downstreamClosed || upstreamCtrl.signal.aborted) return;
        const error = new Error(count
          ? `Timed out after ${ctx.stallTimeoutMs / 1000}s without another number.`
          : `Timed out after ${ctx.firstNumberTimeoutMs / 1000}s waiting for the first number.`);
        upstreamCtrl.abort(error);
      }, Math.max(0, delay));
    };

    const drainPromise = (async () => {
      try {
        while (true) {
          const { done, value } = await upstreamReader.read();
          if (done) {
            record.streamDrained = !upstreamCtrl.signal.aborted;
            if (!downstreamClosed && downstreamCtrl) {
              try {
                downstreamCtrl.close();
              } catch {
                // already closed
              }
              downstreamClosed = true;
            }
            break;
          }
          if (value && value.byteLength > 0) {
            if (!gotFirstByte) {
              gotFirstByte = true;
              firstByteAt = performance.now();
              record.firstByteMs = Math.round(firstByteAt - startedAt);
              if (ctx.firstNumberTimeoutMs > 0) {
                armProgressTimer(ctx.firstNumberTimeoutMs - (firstByteAt - startedAt));
                // lmfpd-sdk dispatches requests in sample index order, even
                // when responses arrive out of order. Retries start at slot 0.
                ctx.progress[record.order] = (next) => {
                  if (next <= count || downstreamClosed) return;
                  count = next;
                  armProgressTimer(ctx.stallTimeoutMs);
                };
              }
            }
            tracker.push(value);
            if (!downstreamClosed && downstreamCtrl) {
              try {
                downstreamCtrl.enqueue(value);
              } catch {
                downstreamClosed = true;
                startDrainGraceTimer();
              }
            }
            if (tracker.state.sawUpstreamError) {
              upstreamCtrl.abort(new Error("upstream_sse_error"));
              if (!downstreamClosed) downstreamCtrl.close();
              downstreamClosed = true;
              break;
            }
          }
        }
      } catch (err) {
        if (!downstreamClosed && downstreamCtrl) {
          try {
            downstreamCtrl.error(err);
          } catch {
            // ignore
          }
          downstreamClosed = true;
        }
      } finally {
        upstreamCtrl.signal.removeEventListener("abort", onStreamAbort);
        clearTimeout(progressTimer);
        delete ctx.progress[record.order];
        cleanupListeners();
        try {
          if (!record.streamDrained) {
            await upstreamReader.cancel().catch(() => {});
          }
        } finally {
          try {
            upstreamReader.releaseLock();
          } catch {
            // ignore
          }
        }
        const finishedAt = performance.now();
        const summary = tracker.finish(firstByteAt);
        record.responseId = summary.responseId;
        record.responseModel = summary.responseModel;
        record.usage = summary.usage;
        record.outputLimitReason = summary.outputLimitReason;
        record.tokensPerSecond = summary.tokensPerSecond;
        record.durationMs = Math.round(finishedAt - startedAt);
        record.drainMs = drainStartedAt !== null ? Math.max(0, Math.round(finishedAt - drainStartedAt)) : 0;
      }
    })();

    ctx.drainPromises.push(drainPromise);

    return new Response(downstreamStream, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: cloneDecodedHeaders(upstreamRes.headers),
    });
  };
}

/**
 * Execute an async function with clean SSE draining enabled for POST inference requests.
 * Reference-counted & AsyncLocalStorage-scoped so concurrent detections remain isolated
 * and globalThis.fetch is restored cleanly once all active detections complete.
 */
export async function withCleanStreamDrain(options = {}, fn) {
  const userSignal = options.userSignal ?? null;
  const drainGraceMs =
    typeof options.drainGraceMs === "number" && Number.isFinite(options.drainGraceMs)
      ? Math.max(0, options.drainGraceMs)
      : DEFAULT_DRAIN_GRACE_MS;
  const maxTokensCap =
    typeof options.maxTokensCap === "number" && Number.isFinite(options.maxTokensCap) && options.maxTokensCap > 0
      ? Math.round(options.maxTokensCap)
      : null;
  const extraHeaders =
    options.extraHeaders && typeof options.extraHeaders === "object" && !Array.isArray(options.extraHeaders)
      ? Object.fromEntries(
          Object.entries(options.extraHeaders)
            .map(([k, v]) => [String(k || "").trim(), String(v ?? "").trim()])
            .filter(([k, v]) => k && v && !/[\u0000-\u001f\u007f]/.test(k) && !/[\u0000-\u001f\u007f]/.test(v)),
        )
      : null;
  let extraHeadersOrigin = "";
  if (typeof options.extraHeadersOrigin === "string" && options.extraHeadersOrigin.trim()) {
    try {
      extraHeadersOrigin = new URL(options.extraHeadersOrigin.trim()).origin;
    } catch {
      extraHeadersOrigin = "";
    }
  }

  if (activeScopes === 0) {
    savedGlobalFetch = globalThis.fetch;
    installedFetchWrapper = makeDrainFetchWrapper(savedGlobalFetch);
    globalThis.fetch = installedFetchWrapper;
  }
  activeScopes += 1;

  const ctx = {
    userSignal,
    drainGraceMs,
    maxTokensCap,
    extraHeaders,
    extraHeadersOrigin,
    firstNumberTimeoutMs: options.firstNumberTimeoutMs,
    stallTimeoutMs: options.stallTimeoutMs ?? 30_000,
    progress: [],
    records: [],
    drainPromises: [],
    async waitForDrains() {
      if (this.drainPromises.length > 0) {
        await Promise.allSettled(this.drainPromises);
      }
    },
  };

  try {
    return await streamDrainAls.run(ctx, () => fn(ctx));
  } finally {
    await ctx.waitForDrains().catch(() => {});
    activeScopes = Math.max(0, activeScopes - 1);
    if (activeScopes === 0) {
      if (globalThis.fetch === installedFetchWrapper && savedGlobalFetch) {
        globalThis.fetch = savedGlobalFetch;
      }
      savedGlobalFetch = null;
      installedFetchWrapper = null;
    }
  }
}

/**
 * Match captured HTTP stream records back to sanitized samples using response_id,
 * challenge prompt text, and fallback arrival order.
 */
export function attachMetricsToSamples(samples = [], records = []) {
  if (!Array.isArray(samples) || samples.length === 0 || !Array.isArray(records) || records.length === 0) {
    return samples;
  }
  const used = new Set();

  const pickRecord = (sample) => {
    // 1. Exact response_id match
    if (sample?.response_id) {
      const idx = records.findIndex((r, i) => !used.has(i) && r.responseId && r.responseId === sample.response_id);
      if (idx >= 0) {
        used.add(idx);
        return records[idx];
      }
    }
    // 2. Exact challenge prompt match
    if (sample?.challengePrompt) {
      const idx = records.findIndex(
        (r, i) => !used.has(i) && r.promptText && r.promptText === sample.challengePrompt,
      );
      if (idx >= 0) {
        used.add(idx);
        return records[idx];
      }
    }
    // 3. Fallback: next unmatched record in order
    const idx = records.findIndex((_, i) => !used.has(i));
    if (idx >= 0) {
      used.add(idx);
      return records[idx];
    }
    return null;
  };

  return samples.map((sample) => {
    const rec = pickRecord(sample);
    if (!rec) return sample;
    const usage = rec.usage
      ? {
          inputTokens: rec.usage.inputTokens,
          outputTokens: rec.usage.outputTokens,
          reasoningTokens: rec.usage.reasoningTokens,
          totalTokens: rec.usage.totalTokens,
        }
      : sample.usage ?? null;
    return {
      ...sample,
      usage,
      tokens_per_second: rec.tokensPerSecond ?? sample.tokens_per_second ?? null,
      duration_ms: rec.durationMs ?? sample.duration_ms ?? null,
      stream_drained: Boolean(rec.streamDrained),
      output_limited: Boolean(rec.outputLimitReason),
      output_limit_reason: rec.outputLimitReason ?? null,
      routed_account: rec.routedAccount ?? sample.routed_account ?? null,
    };
  });
}

/**
 * Aggregate input/output/total tokens and average speed across all samples of a round.
 */
export function aggregateUsage(samples = []) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let hasInput = false;
  let hasOutput = false;
  let hasReasoning = false;
  let hasTotal = false;
  const speeds = [];

  for (const s of samples) {
    const u = s?.usage;
    if (u && typeof u === "object") {
      if (typeof u.inputTokens === "number") {
        inputTokens += u.inputTokens;
        hasInput = true;
      }
      if (typeof u.outputTokens === "number") {
        outputTokens += u.outputTokens;
        hasOutput = true;
      }
      if (typeof u.reasoningTokens === "number") {
        reasoningTokens += u.reasoningTokens;
        hasReasoning = true;
      }
      if (typeof u.totalTokens === "number") {
        totalTokens += u.totalTokens;
        hasTotal = true;
      }
    }
    if (typeof s?.tokens_per_second === "number" && Number.isFinite(s.tokens_per_second)) {
      speeds.push(s.tokens_per_second);
    }
  }

  if (!hasInput && !hasOutput && !hasTotal && speeds.length === 0) return null;
  if (!hasTotal && hasInput && hasOutput) {
    totalTokens = inputTokens + outputTokens;
    hasTotal = true;
  }
  const avgTokensPerSecond =
    speeds.length > 0
      ? Number((speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(1))
      : null;

  return {
    inputTokens: hasInput ? inputTokens : null,
    outputTokens: hasOutput ? outputTokens : null,
    reasoningTokens: hasReasoning ? reasoningTokens : null,
    totalTokens: hasTotal ? totalTokens : null,
    tokensPerSecond: avgTokensPerSecond,
  };
}
