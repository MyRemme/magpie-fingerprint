import { afterEach, expect, test } from "bun:test";
import { generateChallenges, requestSample } from "lmfpd-sdk";
import { attachMetricsToSamples, withCleanStreamDrain } from "../lib/stream-drain.mjs";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const post = { method: "POST", body: "{}" };
const url = "https://mock.invalid";

test("JSON and streamed output limits are based on provider finish reasons, never on usage alone", async () => {
  const cases = [
    [{ choices: [{ finish_reason: "length" }] }, "length"],
    [{ type: "message_delta", delta: { stop_reason: "max_tokens" } }, "max_tokens"],
    [{ stop_reason: "max_tokens" }, "max_tokens"],
    [{ candidates: [{ finishReason: "MAX_TOKENS" }] }, "MAX_TOKENS"],
    [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }, "max_output_tokens"],
    [{ incomplete_details: { reason: "max_output_tokens" } }, "max_output_tokens"],
    [{ choices: [{ finish_reason: "stop" }], usage: { completion_tokens: 2048 } }, null],
    [{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }, null],
  ];
  for (const [payload, reason] of cases) {
    for (const stream of [true, false]) {
      globalThis.fetch = async () => stream
        ? new Response("data: " + JSON.stringify(payload) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
        : Response.json(payload);
      const records = await withCleanStreamDrain({}, async ctx => {
        await (await fetch(url, post)).text();
        await ctx.waitForDrains();
        return ctx.records;
      });
      const [sample] = attachMetricsToSamples([{ state: "failed", count: 90, expected_count: 300 }], records);
      expect(sample.output_limited).toBe(Boolean(reason));
      expect(sample.output_limit_reason).toBe(reason);
      expect(sample.state).toBe("failed");
    }
  }
});

function installStalledResponse() {
  let ready;
  const opened = new Promise(resolve => { ready = resolve; });
  globalThis.fetch = async (_, { signal }) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial error"));
        ready(signal);
      },
    });
    return new Response(stream, { status: 503 });
  };
  return opened;
}

test("an incomplete 503 body remains cancellable after headers, including through the SDK", async () => {
  const opened = installStalledResponse();
  const mockFetch = globalThis.fetch;
  const user = new AbortController();
  const pending = withCleanStreamDrain({ userSignal: user.signal }, () =>
    requestSample(
      { baseUrl: url, model: "mock", api: "chat_completions", apiKey: "dummy", stream: true, timeout: 10 },
      generateChallenges(1)[0],
    ),
  );
  const upstream = await opened;
  await Bun.sleep(10);
  user.abort(new Error("user cancelled"));
  const sample = await pending;
  expect(upstream.aborted).toBe(true);
  expect(sample.state).toBe("failed");
  expect(globalThis.fetch).toBe(mockFetch);
}, 1500);

test("SDK or round timeout aborts a stalled error response even when the stream ignores fetch abort", async () => {
  for (const source of ["sdk", "round"]) {
    const opened = installStalledResponse();
    const controller = new AbortController();
    const signal = controller.signal;
    const pending = withCleanStreamDrain({ userSignal: source === "round" ? signal : undefined }, async () => {
      const response = await fetch(url, { ...post, signal: source === "sdk" ? signal : undefined });
      return response.text();
    });
    const upstream = await opened;
    await Bun.sleep(10);
    controller.abort(new Error(source + "_timeout"));
    await expect(pending).rejects.toThrow(source + "_timeout");
    expect(upstream.aborted).toBe(true);
  }
}, 1500);

test("error responses preserve status and small details, bound large errors, and restore fetch", async () => {
  const mock = async () => new Response("quota", { status: 429, headers: { "retry-after": "10" } });
  globalThis.fetch = mock;
  await withCleanStreamDrain({}, async () => {
    const response = await fetch(url, post);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("10");
    expect(await response.text()).toBe("quota");
  });
  expect(globalThis.fetch).toBe(mock);

  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(80_000)); },
    cancel() { cancelled = true; },
  }), { status: 500 });
  const data = await withCleanStreamDrain({}, async () => (await fetch(url, post)).arrayBuffer());
  expect(data.byteLength).toBe(16 * 1024);
  expect(cancelled).toBe(true);
}, 1500);
