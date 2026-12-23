const MAX_PROBE_BYTES = 128 * 1024;
const hasText = (value) => typeof value === "string" && Boolean(value.trim());
const containsText = (parts) => Array.isArray(parts) && parts.some((p) => hasText(p?.text));

function hasOutput(api, data) {
  switch (api) {
    case "chat_completions":
      return Array.isArray(data.choices) && data.choices.some((choice) =>
        hasText(choice?.delta?.content) || hasText(choice?.message?.content));
    case "responses": {
      if (data.type === "response.output_text.delta") return hasText(data.delta);
      if (data.type === "response.output_text.done") return hasText(data.text);
      const response = data.response || data;
      return hasText(response.output_text) || (Array.isArray(response.output) &&
        response.output.some((item) => item?.type === "message" && containsText(item.content)));
    }
    case "messages":
      return containsText(data.content) ||
        (data.type === "content_block_delta" && data.delta?.type === "text_delta" && hasText(data.delta.text)) ||
        (data.type === "content_block_start" && data.content_block?.type === "text" && hasText(data.content_block.text));
    case "gemini":
      return Array.isArray(data.candidates) && data.candidates.some((c) => containsText(c?.content?.parts));
    default:
      return false;
  }
}

function failureReason(code) {
  const value = String(code || "").toLowerCase();
  if (["401", "403", "authentication_error", "invalid_api_key", "permission_error", "unauthenticated"].includes(value)) {
    return "authentication";
  }
  if (["429", "rate_limit_error", "rate_limit_exceeded", "resource_exhausted"].includes(value)) {
    return "rate_limited";
  }
  return "";
}

function parseProbe(text, api, sse) {
  let output = false;
  for (const frame of sse ? text.split(/\r\n\r\n|\n\n|\r\r/) : [text]) {
    const eventError = sse && /^event:\s*(?:error|response\.failed|response\.incomplete)\s*$/m.test(frame);
    const payload = sse
      ? frame.split(/\r\n|\r|\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n").trim()
      : frame.trim();
    if (!payload || payload === "[DONE]") {
      if (eventError) return { ok: false };
      continue;
    }
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      return { ok: false };
    }
    if (!data || typeof data !== "object") return { ok: false };
    const error = data.error || data.response?.error;
    if (error || eventError || ["error", "response.failed", "response.incomplete"].includes(data.type) ||
        ["failed", "incomplete"].includes(data.status)) {
      const reason = failureReason(error?.code) || failureReason(error?.type) ||
        failureReason(error?.status) || failureReason(data.code);
      return { ok: false, reason };
    }
    output ||= hasOutput(api, data);
  }
  return { ok: output };
}

// Read to EOF even after a valid token. A later error invalidates the probe.
// Never echo an upstream body into attempt logs.
export async function readProbeResponse(response, api, signal) {
  if (!response.ok || !response.body) {
    response.body?.cancel().catch(() => {});
    return { ok: false, reason: failureReason(response.status) };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_PROBE_BYTES) {
        cancel();
        return { ok: false };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const type = (response.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html")) return { ok: false };
    return parseProbe(text, api, type.includes("text/event-stream"));
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
