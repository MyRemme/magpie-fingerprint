import { afterEach, expect, test } from "bun:test";
import { generateChallenges, requestSample } from "lmfpd-sdk";
import { applyOutputTokenCap, attachMetricsToSamples, withCleanStreamDrain } from "../lib/stream-drain.mjs";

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

test("applyOutputTokenCap skips chat_completions carrying reasoning_effort/thinking while capping plain chat, responses, and gemini", () => {
  const gpt5None = JSON.parse(
    applyOutputTokenCap(
      JSON.stringify({ model: "gpt-5.2", messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" }),
      2048,
    ),
  );
  expect(gpt5None.max_tokens).toBeUndefined();
  expect(gpt5None.reasoning_effort).toBe("none");

  const gpt5High = JSON.parse(
    applyOutputTokenCap(
      JSON.stringify({ model: "gpt-5.2", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" }),
      2048,
    ),
  );
  expect(gpt5High.max_tokens).toBeUndefined();

  const plainChat = JSON.parse(
    applyOutputTokenCap(
      JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }),
      2048,
    ),
  );
  expect(plainChat.max_tokens).toBe(2048);

  const keepCompletionCap = JSON.parse(
    applyOutputTokenCap(
      JSON.stringify({ model: "gpt-5.2", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 1024 }),
      2048,
    ),
  );
  expect(keepCompletionCap.max_tokens).toBeUndefined();
  expect(keepCompletionCap.max_completion_tokens).toBe(1024);

  const responsesReq = JSON.parse(
    applyOutputTokenCap(JSON.stringify({ model: "gpt-5.2", input: [{ role: "user", content: "hi" }] }), 2048),
  );
  expect(responsesReq.max_output_tokens).toBe(2048);

  const geminiReq = JSON.parse(
    applyOutputTokenCap(
      JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }),
      2048,
    ),
  );
  expect(geminiReq.generationConfig.maxOutputTokens).toBe(2048);
  expect(geminiReq.generationConfig.thinkingConfig.thinkingBudget).toBe(0);
});

test("adds a non-invoking tool marker for provider paths that reject tool-free inference", async () => {
  let requestBody;
  globalThis.fetch = async (_, init) => {
    requestBody = JSON.parse(init.body);
    return new Response("data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };

  await withCleanStreamDrain({ toolPresenceApi: "responses" }, async () => {
    await (await fetch(url, {
      method: "POST",
      body: JSON.stringify({
        model: "demo-provider/demo-model-astra-tool-required",
        input: [{ role: "user", content: "Reply with one number." }],
        stream: true,
      }),
    })).text();
  });

  expect(requestBody.tools).toEqual([{
    type: "function",
    name: "magpie_fingerprint_noop",
    description: "Compatibility marker. Do not invoke this function.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }]);
  expect(requestBody.tool_choice).toBe("none");
});

test("non-SSE does not mark gotFirstByte before first body chunk and records accurate firstByteMs", async () => {
  // 1. Stalled 200 JSON body with no chunks yet: SDK abort must propagate immediately without waiting drainGraceMs
  let upstreamSignal;
  let streamCancelled = false;
  globalThis.fetch = async (_, { signal }) => {
    upstreamSignal = signal;
    return new Response(
      new ReadableStream({
        start() {},
        cancel() { streamCancelled = true; },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const sdkCtrl = new AbortController();
  const t0 = performance.now();
  const stalled = withCleanStreamDrain({ drainGraceMs: 5_000 }, async () =>
    fetch(url, { ...post, signal: sdkCtrl.signal }),
  );
  await Bun.sleep(20);
  sdkCtrl.abort(new Error("sdk_first_byte_timeout"));
  await expect(stalled).rejects.toThrow("sdk_first_byte_timeout");
  expect(performance.now() - t0).toBeLessThan(1_000);
  expect(upstreamSignal.aborted).toBe(true);
  expect(streamCancelled).toBe(true);

  // 2. Multi-chunk non-SSE body records firstByteMs on chunk 1 rather than EOF
  const enc = new TextEncoder();
  const payload = JSON.stringify({
    id: "resp-non-sse-1",
    model: "demo-model",
    choices: [{ message: { content: "1, 2, 3" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  });
  const half = Math.floor(payload.length / 2);
  globalThis.fetch = async () => new Response(
    new ReadableStream({
      async start(controller) {
        await Bun.sleep(20);
        controller.enqueue(enc.encode(payload.slice(0, half)));
        await Bun.sleep(100);
        controller.enqueue(enc.encode(payload.slice(half)));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
  const { bodyText, records } = await withCleanStreamDrain({}, async (ctx) => {
    const res = await fetch(url, post);
    const text = await res.text();
    await ctx.waitForDrains();
    return { bodyText: text, records: ctx.records };
  });
  expect(bodyText).toBe(payload);
  expect(records[0].responseId).toBe("resp-non-sse-1");
  expect(records[0].usage).toEqual({ inputTokens: 10, outputTokens: 20, reasoningTokens: null, totalTokens: 30 });
  expect(records[0].firstByteMs).toBeGreaterThanOrEqual(10);
  expect(records[0].durationMs - records[0].firstByteMs).toBeGreaterThanOrEqual(70);
}, 2000);

test("non-SSE and SSE responses strip content-encoding and content-length while preserving other headers", async () => {
  for (const isSse of [false, true]) {
    globalThis.fetch = async () => new Response(
      isSse
        ? 'data: {"id":"sse-1","choices":[{"delta":{"content":"1"}}]}\n\ndata: [DONE]\n\n'
        : JSON.stringify({ id: "json-1", choices: [{ message: { content: "1" } }] }),
      {
        status: 200,
        headers: {
          "content-type": isSse ? "text/event-stream" : "application/json",
          "content-encoding": "gzip",
          "content-length": "9999",
          "x-custom-trace": "trace-abc",
          "x-magpie-account": "demo/acc-1",
        },
      },
    );
    await withCleanStreamDrain({}, async (ctx) => {
      const res = await fetch(url, post);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("content-length")).toBeNull();
      expect(res.headers.get("x-custom-trace")).toBe("trace-abc");
      expect(res.headers.get("x-magpie-account")).toBe("demo/acc-1");
      await res.text();
      await ctx.waitForDrains();
    });
  }
});
