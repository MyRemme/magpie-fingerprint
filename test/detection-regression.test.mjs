import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDetector } from "lmfpd-sdk";
import {
  evaluateVerdict, findClaimedInBank, getBankModels, getDetector, getDetectorStatus,
  isPredictionMatchingClaimed, probeProtocol, refreshDetector, resetDetectorCache, runDetection,
  validateDetectInput,
} from "../lib/detect.mjs";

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
});

describe("protocol probe responses", () => {
  const stream = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const probe = (fetchImpl) => probeProtocol(external, { fetchImpl });

  test("rejects empty responses, HTML, keepalives, protocol errors and arbitrary JSON", async () => {
    for (const makeResponse of [
      () => new Response(null, { status: 204 }),
      () => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
      () => Response.json({ ok: true }),
      () => stream(": keepalive\n\ndata: [DONE]\n\n"),
      () => stream('event: error\ndata: {"error":"failed"}\n\n'),
      () => stream('data: {"choices":[{"delta":{"content":"1"}}]}\n\nevent: error\ndata: {}\n\n'),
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
    ]) {
      expect((await probe(async () => Response.json(payload))).detectedApi).toBe(api);
    }
  });

  test("authentication or rate limiting stops protocol retries", async () => {
    for (const [status, reason] of [[401, "authentication"], [403, "authentication"], [429, "rate_limited"]]) {
      const result = await probe(async () => new Response("no", { status }));
      expect(result.reason).toBe(reason);
      expect(result.attempts).toHaveLength(1);
    }
    const sseError = await probe(async () => stream('event: error\ndata: {"error":{"type":"rate_limit_error"}}\n\n'));
    expect(sseError.reason).toBe("rate_limited");
    expect(sseError.attempts).toHaveLength(1);
  });
});
