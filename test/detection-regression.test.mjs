import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequest, loadDetector } from "lmfpd-sdk";
import {
  evaluateVerdict, findClaimedInBank, getBankModels, getDetector, getDetectorStatus,
  isPredictionMatchingClaimed, probeProtocol, refreshDetector, resetDetectorCache, runDetection,
  runSingleSample, validateDetectInput,
} from "../lib/detect.mjs";
import {
  getMagpieConfigDir, normalizeServiceTiers, parseMagpieCatalog, resolveProviderIcon, updateProviderIcons, updateProviderNames,
} from "../lib/magpie.mjs";

const external = { model: "model-b", baseUrl: "https://example.invalid/v1", apiKey: "fixture-only" };
const a = { model: "model-a", display_name: "Shared Name", family: "a" };
const b = { model: "model-b", display_name: "Shared Name", family: "b" };
const scored = {
  decision: "scored", probability: 0.98, prediction: a.model,
  prediction_name: a.display_name, family_prediction: a.family, results: [a, b],
};

describe("model identity and sample metadata", () => {
  test("an exact model ID beats a stale or shared display name in both scoring modes", () => {
    expect(validateDetectInput({ ...external, claimedDisplayName: a.model }).claimedDisplayName).toBe("");
    for (const alias of [a.model, a.display_name]) {
      const verdict = evaluateVerdict(b.model, scored, [{ response_model: a.model }], { claimedDisplayName: alias });
      expect(verdict.code).toBe("mismatch");
      expect(verdict.responseModelMismatch).toBe(true);
      expect(isPredictionMatchingClaimed(b.model, alias, { ...scored, decision: "partial" })).toBe(false);
    }
    expect(findClaimedInBank("unknown", [a, b], a.display_name)).toBeNull();
    expect(findClaimedInBank("unknown", [a, b], a.model)).toBe(a);
    expect(findClaimedInBank(b.model, [{ ...a, display_name: b.model }, b])).toBe(b);
    const alias = evaluateVerdict("vendor-alias", scored, [{ response_model: "vendor-alias" }], {
      claimedDisplayName: a.model,
    });
    expect(alias.code).toBe("match");
    expect(alias.responseModelMismatch).toBe(false);
  });

  test("adaptive matching keeps the full-bank comparison when a claim ranks outside the top ten", async () => {
    const fillers = Array.from({ length: 10 }, (_, i) => ({ model: `other-${i}` }));
    const result = await runDetection({
      sourceMode: "magpie", magpieModelId: "demo/model-b", claimedDisplayName: a.model,
    }, { detector: { detect: async () => ({
      samples: [], analysis: { ...scored, decision: "partial", probability: null, results: [a, ...fillers, b] },
    }) } });
    expect(result.analysis.topResults).toHaveLength(10);
    expect(isPredictionMatchingClaimed(b.model, a.model, result.analysis)).toBe(false);
  });

  test("a mixed default route is visible without changing the statistical verdict", async () => {
    const result = await runDetection({ sourceMode: "magpie", magpieModelId: "demo/model-a" }, {
      detector: { detect: async () => ({
        analysis: scored,
        samples: [
          { state: "complete", response_model: "demo/model-a", routed_account: "demo/1" },
          { state: "complete", response_model: "MODEL.B", routed_account: "demo/2" },
          { state: "truncated", response_model: "model-b", routed_account: "demo/2" },
        ],
      }) },
    });
    const v = result.verdict;
    expect(v.code).toBe("match");
    expect(v.responseModelMismatch).toBe(true);
    expect(v.responseModelStatus).toBe("partial_mismatch");
    expect(v.responseModelCounts).toEqual({ "model-a": 1, "model-b": 2 });
    expect(v.routedAccountMismatch).toBe(true);
    expect(v.routedAccountCounts).toEqual({ "demo/1": 1, "demo/2": 2 });
    expect(result.routedAccount).toBeNull();
  });

  test("missing metadata, failed samples and pin deviations are distinct", () => {
    const v = evaluateVerdict(a.model, scored, [
      { state: "complete", response_model: b.model, routed_account: "demo/other" },
      { state: "failed", response_model: a.model, routed_account: "demo/pin" },
      { state: "complete" },
    ], { accountPin: "demo/pin" });
    expect(v.responseModelStatus).toBe("mismatch");
    expect(v.responseModelMissing).toBe(1);
    expect(v.routedAccountMismatch).toBe(true);
    expect(v.routedAccounts).toEqual(["demo/other"]);
    expect(v.routedAccountMissing).toBe(1);
    const unknown = evaluateVerdict(a.model, null, [{}], { accountPin: "demo/pin" });
    expect(unknown.responseModelStatus).toBe("unknown");
    expect(unknown.routedAccountMismatch).toBe(false);
  });
});

// A minimal, structurally valid SDK cache. No scoring weights or downloads needed.
function makeBank(version) {
  const bundle = Buffer.from(JSON.stringify({
    built_at: version, models: [{ id: version, response_count: 1 }],
    files: { "shared_detector.bin": { sha256: version } },
  }));
  const header = Buffer.from(JSON.stringify({
    schema: "shared-detector-v2", bank_built_at: version, model_ids: [version], response_counts: [1],
  }));
  const binary = Buffer.alloc(Math.ceil((4 + header.length) / 4) * 4);
  binary.writeUInt32LE(header.length);
  header.copy(binary, 4);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bundle.length);
  return { bundle, binary, cache: Buffer.concat([len, bundle, binary]) };
}

describe("SDK reference bank loading", () => {
  let dir;
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    resetDetectorCache();
    globalThis.fetch = originalFetch;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function fixture() {
    resetDetectorCache();
    dir = mkdtempSync(join(tmpdir(), "magpie-bank-test-"));
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error("offline fixture"); };
    return { cachePath: join(dir, "data.bin"), requests: () => requests };
  }

  test("disabled online checks never call fetch with an empty, corrupt or valid SDK cache", async () => {
    const { cachePath, requests } = fixture();
    const local = () => getDetector({ cachePath, checkOnline: false });
    await expect(local()).rejects.toThrow(/offline directory/);
    writeFileSync(cachePath, "corrupt");
    await expect(local()).rejects.toThrow(/offline directory/);
    writeFileSync(cachePath, makeBank("cached").cache);
    expect((await local()).builtAt).toBe("cached");
    expect(getDetectorStatus().sourceKind).toBe("cache");
    const { bundle, binary } = makeBank("local");
    writeFileSync(join(dir, "unified_bank.json"), bundle);
    writeFileSync(join(dir, "shared_detector.bin"), binary);
    expect((await getDetector({ cachePath, checkOnline: false, offlineDir: dir })).builtAt).toBe("local");
    expect(getBankModels({ reload: true }).models[0].model).toBe("local");
    expect(requests()).toBe(0);
  });

  test("explicit refresh reports fallback on failure and activates only the downloaded version", async () => {
    const { cachePath, requests } = fixture();
    writeFileSync(cachePath, makeBank("old").cache);
    const fallback = await refreshDetector({ cachePath });
    expect(requests()).toBeGreaterThan(0);
    expect(fallback.sourceKind).toBe("cache");
    expect(fallback.builtAt).toBe("old");
    expect(fallback.lastError).toContain("offline fixture");
    const status = await refreshDetector({
      cachePath,
      loadDetectorImpl: async ({ cache }) => {
        expect(cache).not.toBe(cachePath);
        writeFileSync(cache, makeBank("fresh").cache);
        return loadDetector({ cache, source: [] });
      },
    });
    expect(status.builtAt).toBe("fresh");
    expect(status.sourceKind).toBe("online");
    expect(status.lastError).toBeNull();
    expect((await loadDetector({ cache: cachePath, source: [] })).builtAt).toBe("fresh");
    writeFileSync(cachePath, makeBank("background").cache);
    expect(getBankModels({ reload: true }).models[0].model).toBe("fresh");
  });

  test("reloading an offline directory bypasses memory and older requests cannot restore old settings", async () => {
    const { cachePath, requests } = fixture();
    let finish;
    const pending = getDetector({ cachePath, loadDetectorImpl: () => new Promise((resolve) => { finish = resolve; }) });
    resetDetectorCache();
    for (const version of ["v1", "v2"]) {
      const { bundle, binary } = makeBank(version);
      writeFileSync(join(dir, "unified_bank.json"), bundle);
      writeFileSync(join(dir, "shared_detector.bin"), binary);
      const status = await refreshDetector({ cachePath, offlineDir: dir, preferOfflineDir: true });
      expect(status.builtAt).toBe(version);
      expect(status.sourceKind).toBe("offline_dir");
    }
    finish({ builtAt: "late" });
    await pending;
    expect(getDetectorStatus().builtAt).toBe("v2");
    expect(requests()).toBe(0);
  });

  test("uncached online first-load uses 30s default timeout while cached uses 8s, force uses 60s, and explicit option wins", async () => {
    const { cachePath } = fixture();
    const seenTimeouts = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      seenTimeouts.push(ms);
      return origSetTimeout(fn, ms, ...args);
    };
    try {
      // 1. Uncached (!data.bin) -> 30_000 ms
      await getDetector({
        cachePath,
        loadDetectorImpl: async () => ({ builtAt: "online-first" }),
      });
      expect(seenTimeouts.at(-1)).toBe(30_000);
      resetDetectorCache();

      // 2. Cached (valid data.bin) -> 8_000 ms
      writeFileSync(cachePath, makeBank("cached-v1").cache);
      await getDetector({
        cachePath,
        loadDetectorImpl: async () => ({ builtAt: "cached-v1" }),
      });
      expect(seenTimeouts.at(-1)).toBe(8_000);
      resetDetectorCache();

      // 3. Explicit forceRefresh -> 60_000 ms
      await getDetector({
        cachePath,
        forceRefresh: true,
        loadDetectorImpl: async ({ cache }) => {
          writeFileSync(cache, makeBank("forced-v2").cache);
          return { builtAt: "forced-v2" };
        },
      });
      expect(seenTimeouts.at(-1)).toBe(60_000);
      resetDetectorCache();

      // 4. Explicit onlineTimeoutMs overrides default
      await getDetector({
        cachePath,
        onlineTimeoutMs: 4321,
        loadDetectorImpl: async () => ({ builtAt: "explicit-v3" }),
      });
      expect(seenTimeouts.at(-1)).toBe(4321);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe("streaming sample deadlines", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  async function offlineDetector() {
    const dir = mkdtempSync(join(tmpdir(), "magpie-timeout-"));
    try {
      const cache = join(dir, "data.bin");
      writeFileSync(cache, makeBank("offline").cache);
      return await loadDetector({ cache, source: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const delta = text => `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`;
  const headers = { "content-type": "text/event-stream" };
  const config = { ...external, api: "responses", timeout: 5 };

  test("keep-alives cannot satisfy the first-number deadline or cancel sibling samples", async () => {
    const detector = await offlineDetector();
    const signals = [];
    globalThis.fetch = async (_, { signal }) => {
      signals.push(signal);
      if (signals.length !== 2) {
        return new Response(delta("12, ".repeat(400)) + "data: [DONE]\n\n", { headers });
      }
      // No abort handler on this stream: the wrapper must cancel its reader.
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(": ping\n\n" + delta("waiting"))); },
      }), { headers });
    };
    const result = await runDetection(config, { detector, totalTimeoutMs: 7000 });
    expect(result.samples.map(s => s.state)).toEqual(["truncated", "failed", "truncated"]);
    expect(result.samples[1].error).toContain("first number");
    expect(signals.map(s => s.aborted)).toEqual([false, true, false]);
  }, 9000);

  test("a retry uses its own stream slot and ignores repeated counts", async () => {
    const detector = await offlineDetector();
    let ticks = 0;
    let timer;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(c) {
        const emit = text => c.enqueue(new TextEncoder().encode(delta(text)));
        emit("1, ");
        timer = setInterval(() => emit(++ticks === 1 ? "2, " : " "), 20);
      },
      cancel() { clearInterval(timer); },
    }), { headers });
    try {
      const { sample } = await runSingleSample(config, { detector, index: 2, stallTimeoutMs: 100, totalTimeoutMs: 1500 });
      expect(sample.index).toBe(2);
      expect(sample.count).toBe(2);
      expect(sample.error).toContain("without another number");
      expect(sample.state).toBe("failed");
    } finally {
      clearInterval(timer);
    }
  });

  test("a round deadline scores only completed samples, respecting strict mode", async () => {
    const detector = {
      async detect(_, { signal }) {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return { samples: [
          { state: "complete", text: "1,2" },
          { state: "cancelled", text: "unfinished" },
          { state: "truncated", text: "3,4" },
        ] };
      },
      analyze(outputs) {
        expect(outputs.map(o => o.text)).toEqual(["1,2", "", "3,4"]);
        return { ...scored, decision: "partial", probability: null, used_outputs: 2 };
      },
    };
    const options = { detector, totalTimeoutMs: 20 };
    const res = await runDetection(config, options);
    expect(res.analysis.used_outputs).toBe(2);
    expect(res.verdict.decision).toBe("partial");
    expect(res.samples[1].error).toContain("Total round timeout");
    expect((await runDetection({ ...config, strict: true }, options)).analysis).toBeNull();
  });
});

describe("protocol probe responses", () => {
  const stream = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const probe = (fetchImpl, overrides = {}) => probeProtocol({ ...external, ...overrides }, { fetchImpl });

  test("rejects empty responses, HTML, keepalives, protocol errors and arbitrary JSON", async () => {
    for (const makeResponse of [
      () => new Response(null, { status: 204 }),
      () => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
      () => Response.json({ ok: true }),
      () => stream(": keepalive\n\ndata: [DONE]\n\n"),
      () => stream('event: error\ndata: {"error":"failed"}\n\n'),
      () => stream('data: {"choices":[{"delta":{"content":"1"}}]}\n\nevent: error\ndata: {}\n\n'),
      () => Response.json([]),
      () => stream('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n'),
      () => Response.json({ status: "incomplete", output: [] }),
      () => stream('data: {"type":"response.output_text.delta","delta":"1"}\n\nevent: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","error":{"code":"server_error"}}}\n\n'),
    ]) {
      expect((await probe(async () => makeResponse())).detectedApi).toBeNull();
    }
  });

  test("skips an HTML first response and recognizes only the matching protocol", async () => {
    const result = await probe(async (url) => url.endsWith("/responses")
      ? stream('data: {"type":"response.output_text.delta","delta":"1"}\n\n')
      : new Response("<html>login</html>"));
    expect(result.detectedApi).toBe("responses");
    expect(result.attempts).toHaveLength(2);
    for (const [api, payload] of [
      ["chat_completions", { choices: [{ message: { content: "1" } }] }],
      ["responses", { output: [{ type: "message", content: [{ type: "output_text", text: "1" }] }] }],
      ["messages", { content: [{ type: "text", text: "1" }] }],
      ["gemini", { candidates: [{ content: { parts: [{ text: "1" }] } }] }],
      ["gemini", [{ candidates: [{ content: { parts: [{ text: "1" }] } }] }]],
    ]) {
      expect((await probe(async () => Response.json(payload))).detectedApi).toBe(api);
    }
  });

  test("authentication skips only same auth scheme while rate limiting stops immediately", async () => {
    for (const status of [401, 403]) {
      const result = await probe(async () => new Response("no", { status }));
      expect(result.detectedApi).toBeNull();
      expect(result.reason).toBe("authentication");
      // chat_completions & responses share Bearer auth -> responses is skipped; messages (x-api-key) & gemini (x-goog-api-key) are tried
      expect(result.attempts.map((a) => a.api)).toEqual(["chat_completions", "messages", "gemini"]);
    }
    const rateLimited = await probe(async () => new Response("no", { status: 429 }));
    expect(rateLimited.reason).toBe("rate_limited");
    expect(rateLimited.attempts).toHaveLength(1);

    const sseError = await probe(async () => stream('event: error\ndata: {"error":{"type":"rate_limit_error"}}\n\n'));
    expect(sseError.reason).toBe("rate_limited");
    expect(sseError.attempts).toHaveLength(1);

    // 401 on Bearer (chat_completions) skips responses and succeeds on x-api-key (messages)
    const fallbackMessages = await probe(async (url, init) => {
      const headers = new Headers(init.headers);
      if (headers.get("x-api-key")) {
        return Response.json({ content: [{ type: "text", text: "1" }] });
      }
      return new Response("unauthorized", { status: 401 });
    });
    expect(fallbackMessages.detectedApi).toBe("messages");
    expect(fallbackMessages.reason).toBe("");
    expect(fallbackMessages.attempts.map((a) => a.api)).toEqual(["chat_completions", "messages"]);

    // 401 on Bearer & x-api-key succeeds on x-goog-api-key (gemini) with JSON array payload
    const fallbackGemini = await probe(async (_url, init) => {
      const headers = new Headers(init.headers);
      if (headers.get("x-goog-api-key")) {
        return Response.json([{ candidates: [{ content: { parts: [{ text: "1" }] } }] }]);
      }
      return new Response("unauthorized", { status: 401 });
    });
    expect(fallbackGemini.detectedApi).toBe("gemini");
    expect(fallbackGemini.reason).toBe("");
    expect(fallbackGemini.attempts.map((a) => a.api)).toEqual(["chat_completions", "messages", "gemini"]);

    // Gemini array error reports rate_limited
    const geminiArrayRateLimit = await probe(
      async () => Response.json([
        { candidates: [{ content: { parts: [{ text: "1" }] } }] },
        { error: { code: 429, status: "RESOURCE_EXHAUSTED" } },
      ]),
      { model: "gemini-2.5-pro" },
    );
    expect(geminiArrayRateLimit.detectedApi).toBeNull();
    expect(geminiArrayRateLimit.reason).toBe("rate_limited");
  });

  test("probe accepts response.incomplete after valid output text and builds reasoning-safe probe bodies", async () => {
    // SSE response.incomplete after output_text delta succeeds
    const sseIncomplete = await probe(async (url) => url.endsWith("/responses")
      ? stream(
          'data: {"type":"response.output_text.delta","delta":"1"}\n\n' +
          'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
        )
      : new Response("not found", { status: 404 }));
    expect(sseIncomplete.detectedApi).toBe("responses");

    // Non-SSE JSON with status: "incomplete" and valid output text succeeds
    const jsonIncomplete = await probe(async (url) => url.endsWith("/responses")
      ? Response.json({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", content: [{ type: "output_text", text: "1" }] }],
        })
      : new Response("not found", { status: 404 }));
    expect(jsonIncomplete.detectedApi).toBe("responses");

    // Check probe bodies without effort: chat_completions omits max_tokens; responses/messages/gemini use >= 64
    const seenBodiesNoEffort = {};
    await probe(async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/chat/completions")) seenBodiesNoEffort.chat_completions = body;
      else if (url.endsWith("/responses")) seenBodiesNoEffort.responses = body;
      else if (url.endsWith("/messages")) seenBodiesNoEffort.messages = body;
      else seenBodiesNoEffort.gemini = body;
      return new Response("not found", { status: 404 });
    });
    expect(seenBodiesNoEffort.chat_completions.max_tokens).toBeUndefined();
    expect(seenBodiesNoEffort.responses.max_output_tokens).toBeGreaterThanOrEqual(64);
    expect(seenBodiesNoEffort.messages.max_tokens).toBeGreaterThanOrEqual(64);
    expect(seenBodiesNoEffort.gemini.generationConfig.maxOutputTokens).toBeGreaterThanOrEqual(64);

    // Check probe bodies WITH reasoning effort: no conflicting tiny caps
    const seenBodiesWithEffort = {};
    await probe(async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/chat/completions")) seenBodiesWithEffort.chat_completions = body;
      else if (url.endsWith("/responses")) seenBodiesWithEffort.responses = body;
      else if (url.endsWith("/messages")) seenBodiesWithEffort.messages = body;
      else seenBodiesWithEffort.gemini = body;
      return new Response("not found", { status: 404 });
    }, { effort: "high" });
    expect(seenBodiesWithEffort.chat_completions.max_tokens).toBeUndefined();
    expect(seenBodiesWithEffort.responses.max_output_tokens).toBeUndefined();
    expect(seenBodiesWithEffort.messages.max_tokens).toBeGreaterThanOrEqual(1024);
    expect(seenBodiesWithEffort.gemini.generationConfig?.maxOutputTokens).toBeUndefined();
  });
});

describe("validation, reasoning output caps, and Magpie catalog", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("validateDetectInput enforces strict integer parallel in 1..3 and clamps to count", () => {
    expect(validateDetectInput({ ...external, count: 3, parallel: 2 }).parallel).toBe(2);
    expect(validateDetectInput({ ...external, count: 1, parallel: 3 }).parallel).toBe(1);
    expect(validateDetectInput({ ...external, count: 2 }).parallel).toBe(2);
    for (const bad of [NaN, "abc", 1.5, 0, -1, 4, null, "", true, false, Infinity]) {
      expect(() => validateDetectInput({ ...external, parallel: bad })).toThrow(/parallel/i);
    }
  });

  test("runDetection and runSingleSample never inject max_tokens for chat_completions with effort:none while capping non-reasoning and responses/gemini", async () => {
    const captured = [];
    globalThis.fetch = async (_url, init) => {
      captured.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: "1, 2, 3" } }] });
    };
    const makeDetector = () => ({
      builtAt: "test",
      detect: async (cfg) => {
        const req = buildRequest(cfg, "Reply with numbers");
        await fetch(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body) });
        return { challenges: [], samples: [{ state: "complete", text: "1, 2, 3" }], analysis: null };
      },
    });

    // GPT-5.x chat_completions with effort: "none" -> NO max_tokens!
    await runDetection(
      { ...external, model: "gpt-5.2", api: "chat_completions", effort: "none" },
      { detector: makeDetector() },
    );
    await runSingleSample(
      { ...external, model: "gpt-5.2", api: "chat_completions", effort: "none" },
      { detector: makeDetector() },
    );
    expect(captured[0].reasoning_effort).toBe("none");
    expect(captured[0].max_tokens).toBeUndefined();
    expect(captured[1].reasoning_effort).toBe("none");
    expect(captured[1].max_tokens).toBeUndefined();

    // Non-reasoning chat_completions (modelReasoning: false, no effort) -> max_tokens: 2048
    await runDetection(
      { ...external, model: "deepseek-chat", api: "chat_completions", modelReasoning: false },
      { detector: makeDetector() },
    );
    expect(captured[2].max_tokens).toBe(2048);

    // Responses API with effort: "none" -> max_output_tokens: 2048
    await runDetection(
      { ...external, model: "gpt-5.2", api: "responses", effort: "none" },
      { detector: makeDetector() },
    );
    expect(captured[3].max_output_tokens).toBe(2048);

    // Gemini API with effort: "none" -> generationConfig.maxOutputTokens: 2048
    await runDetection(
      { ...external, model: "gemini-2.5-flash", api: "gemini", effort: "none" },
      { detector: makeDetector() },
    );
    expect(captured[4].generationConfig.maxOutputTokens).toBe(2048);
  });

  test("parseMagpieCatalog excludes non-chat models from main /v1/models loop", () => {
    const cat = parseMagpieCatalog([
      { id: "openai/gpt-4o", owned_by: "openai", native_endpoints: ["/v1/chat/completions"] },
      { id: "openai/text-embedding-3-large", owned_by: "openai", kind: "embedding", native_endpoints: ["/v1/embeddings"] },
      { id: "openai/whisper-1", owned_by: "openai" },
      { id: "openai/dall-e-3", owned_by: "openai", type: "image_generation" },
      { id: "openai/tts-1", owned_by: "openai", modalities: { output: ["audio"] } },
      { id: "embed-only/bge-reranker-v2-m3", owned_by: "embed-only" },
    ]);
    expect(cat.totalModels).toBe(1);
    expect(cat.providers.map((p) => p.id)).toEqual(["openai"]);
    expect(cat.providers[0].models.map((m) => m.id)).toEqual(["openai/gpt-4o"]);
  });

  test("getMagpieConfigDir checks XDG_CONFIG_HOME and syncMagpiePluginProviders refreshes updated/removed entries on mtime change", () => {
    const prevConfigDir = process.env.MAGPIE_CONFIG_DIR;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const tmpBase = mkdtempSync(join(tmpdir(), "magpie-cfg-test-"));
    try {
      const xdgRoot = join(tmpBase, "xdg");
      const xdgMagpie = join(xdgRoot, "magpie");
      const explicitMagpie = join(tmpBase, "explicit-magpie");
      mkdirSync(xdgMagpie, { recursive: true });
      mkdirSync(explicitMagpie, { recursive: true });

      delete process.env.MAGPIE_CONFIG_DIR;
      process.env.XDG_CONFIG_HOME = xdgRoot;
      expect(getMagpieConfigDir()).toBe(xdgMagpie);

      process.env.MAGPIE_CONFIG_DIR = explicitMagpie;
      expect(getMagpieConfigDir()).toBe(explicitMagpie);

      // Test syncMagpiePluginProviders mtime refresh & stale cleanup
      const ppPath = join(explicitMagpie, "plugin-providers.json");
      const p1 = "sync-prov-refresh-1";
      const p2 = "sync-prov-removed-2";
      const pExplicit = "sync-prov-explicit-3";

      updateProviderNames([{ id: pExplicit, name: "Explicit UI Name" }]);
      updateProviderIcons({ [pExplicit]: "https://example.com/explicit.png" });

      writeFileSync(ppPath, JSON.stringify([
        { id: p1, name: "Old Name", icon: "https://example.com/old.png" },
        { id: p2, name: "Removed Soon", icon: "https://example.com/removed.png" },
        { id: pExplicit, name: "File Name", icon: "https://example.com/file.png" },
      ]));
      utimesSync(ppPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

      let cat = parseMagpieCatalog([
        { id: `${p1}/m1`, owned_by: p1 },
        { id: `${p2}/m2`, owned_by: p2 },
        { id: `${pExplicit}/m3`, owned_by: pExplicit },
      ]);
      expect(cat.providers.find((p) => p.id === p1).name).toBe("Old Name");
      expect(resolveProviderIcon(p1)).toBe("https://example.com/old.png");
      expect(cat.providers.find((p) => p.id === p2).name).toBe("Removed Soon");
      expect(resolveProviderIcon(p2)).toBe("https://example.com/removed.png");
      // Explicit UI overrides must NOT be clobbered by plugin-providers.json
      expect(cat.providers.find((p) => p.id === pExplicit).name).toBe("Explicit UI Name");
      expect(resolveProviderIcon(pExplicit)).toBe("https://example.com/explicit.png");

      // Update plugin-providers.json with new mtime: rename/re-icon p1, remove p2
      writeFileSync(ppPath, JSON.stringify([
        { id: p1, name: "Updated Name", icon: "https://example.com/new.png" },
      ]));
      utimesSync(ppPath, new Date(1_700_000_060_000), new Date(1_700_000_060_000));

      cat = parseMagpieCatalog([
        { id: `${p1}/m1`, owned_by: p1 },
        { id: `${p2}/m2`, owned_by: p2 },
      ]);
      expect(cat.providers.find((p) => p.id === p1).name).toBe("Updated Name");
      expect(resolveProviderIcon(p1)).toBe("https://example.com/new.png");
      // Stale p2 entry cleared
      expect(cat.providers.find((p) => p.id === p2).name).toBe(p2);
      expect(resolveProviderIcon(p2)).toBe("");
    } finally {
      if (prevConfigDir === undefined) delete process.env.MAGPIE_CONFIG_DIR;
      else process.env.MAGPIE_CONFIG_DIR = prevConfigDir;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("parseMagpieCatalog normalizes object-shaped and string service_tiers across /v1/models and unlisted accounts", () => {
    expect(
      normalizeServiceTiers([
        { id: "priority", name: "Fast", description: "2x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "" },
        { id: "PRIORITY", name: "Duplicate" },
        { id: "", tier: "flex" },
        { value: "FAST" },
        { id: "auto" },
        { id: {} },
        {},
        null,
        "  UltraFast  ",
      ]),
    ).toEqual(["priority", "ultrafast", "flex", "fast", "auto"]);

    const cat = parseMagpieCatalog(
      [
        {
          id: "pixel/gpt-6.2-sol",
          owned_by: "pixel",
          native_endpoints: ["/v1/responses"],
          service_tiers: [
            { id: "priority", name: "Fast", description: "2x speed, increased usage" },
            { id: "ultrafast", name: "Ultrafast", description: "" },
          ],
        },
        {
          id: "codex/gpt-6.3-astra",
          owned_by: "codex",
          native_endpoints: ["/v1/responses"],
          service_tiers: [{ id: "priority", name: "Fast", description: "2x speed" }, { id: "auto" }],
        },
      ],
      "http://127.0.0.1:3425",
      {
        accounts: [
          {
            provider: "unlisted-relay",
            providerName: "Unlisted Relay",
            on: true,
            models: [
              {
                id: "gpt-6.2-sol",
                display_name: "GPT 6.2 Sol",
                service_tiers: [
                  { id: "priority", name: "Fast", description: "2x speed" },
                  { id: "ultrafast", name: "Ultrafast", description: "" },
                ],
              },
            ],
          },
        ],
      },
    );

    const pixelModel = cat.providers.find((p) => p.id === "pixel").models[0];
    expect(pixelModel.serviceTiers).toEqual(["priority", "ultrafast"]);
    const codexModel = cat.providers.find((p) => p.id === "codex").models[0];
    expect(codexModel.serviceTiers).toEqual(["priority", "auto"]);
    const unlistedModel = cat.providers.find((p) => p.id === "unlisted-relay").models[0];
    expect(unlistedModel.serviceTiers).toEqual(["priority", "ultrafast"]);
    for (const m of [pixelModel, codexModel, unlistedModel]) {
      expect(m.serviceTiers.every((t) => typeof t === "string" && !t.includes("[object"))).toBe(true);
    }

    // Confirm lmfpd-sdk@0.2.2 serviceTier contract: accepts flex/default/fast/ultrafast, rejects priority,
    // and maps fast->priority only on Gemini (OpenAI responses/chat_completions pass service_tier verbatim).
    expect(buildRequest({ ...external, api: "responses", serviceTier: "fast" }, "hi").body.service_tier).toBe("fast");
    expect(buildRequest({ ...external, api: "gemini", serviceTier: "fast" }, "hi").body.service_tier).toBe("priority");
    expect(buildRequest({ ...external, api: "responses", serviceTier: "priority" }, "hi").error).toMatch(/service_tier/i);
  });
});
