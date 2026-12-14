import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequest } from "lmfpd-sdk";
import {
  detectChallengeLanguage,
  evaluateVerdict,
  getDetector,
  getDetectorStatus,
  normalizeModelName,
  resetDetectorCache,
  SUPPORTED_APIS,
  validateDetectInput,
} from "../lib/detect.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import {
  parseMagpieCatalog,
  pickRecommendedApi,
  resolveProviderIcon,
  updateProviderIcons,
  updateProviderNames,
} from "../lib/magpie.mjs";
import {
  buildWindowsToastPayload,
  isAnomalyVerdict,
  notifyIfAnomaly,
  TOAST_APP_ID,
  TOAST_APP_NAME,
} from "../lib/notify.mjs";
import { createScheduler } from "../lib/schedule.mjs";
import {
  isDpapiSupported,
  protectSecretDpapi,
  sanitizeTargetForClient,
  stripSecrets,
  unprotectSecretDpapi,
  validateBaseUrl,
} from "../lib/secrets.mjs";
import { createLoopbackServer, TOKEN_HEADER } from "../lib/server.mjs";
import { createStore } from "../lib/store.mjs";
import pluginEntry, { _internal as pluginInternal } from "../index.mjs";

process.env.NO_PROXY = [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(",");
const localFetch = (url, init = {}) => fetch(url, init);

const tempDirs = [];
const activeServers = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-fp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeServers.length) {
    try {
      activeServers.pop().stop();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const MOCK_RESULTS = [
  { model: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash", family: "deepseek", family_name: "DeepSeek", score: 0.91, probability: 0.82 },
  { model: "deepseek-v4-pro", display_name: "DeepSeek V4 Pro", family: "deepseek", family_name: "DeepSeek", score: 0.72, probability: 0.11 },
  { model: "claude-opus-4-5", display_name: "Claude Opus 4.5", family: "claude", family_name: "Claude", score: 0.35, probability: 0.04 },
  { model: "gpt-5", display_name: "GPT-5", family: "gpt", family_name: "GPT", score: 0.2, probability: 0.03 },
];

function makeAnalysis(overrides = {}) {
  return {
    decision: "scored",
    prediction: "deepseek-v4-flash",
    prediction_name: "DeepSeek V4 Flash",
    family_prediction: "deepseek",
    family_prediction_name: "DeepSeek",
    results: MOCK_RESULTS,
    ranking_score: 0.91,
    probability: 0.82,
    probability_status: "reference_calibrated",
    used_outputs: 3,
    diagnostics: [],
    sequence: { autocorrelation: 0.1, small_step_share: 0.1, model_like: true },
    evidence: { insufficient: false, label: "ok", reason: "", threshold: null, method: "test" },
    ...overrides,
  };
}

describe("verdict & normalization", () => {
  test("normalizes prefixes, region namespaces, dots, and date tags", () => {
    expect(normalizeModelName("anthropic/claude-opus-4.5")).toBe("claude-opus-4-5");
    expect(normalizeModelName("DeepSeek_V4.Pro:thinking")).toBe("deepseek-v4-pro");
    expect(normalizeModelName("custom/global:deepseek-v4.1-flash-sg")).toBe("deepseek-v4-1-flash-sg");
  });

  test("matches Magpie model via claimedDisplayName fallback", () => {
    const v = evaluateVerdict("global:deepseek-v4-flash-sg", makeAnalysis(), [], {
      claimedDisplayName: "DeepSeek V4 Flash",
    });
    expect(v.code).toBe("match");
    expect(v.severity).toBe("ok");
  });

  test("classifies exact/alias match", () => {
    const v = evaluateVerdict("deepseek/deepseek-v4.flash", makeAnalysis(), [
      { response_model: "deepseek-v4-flash" },
    ]);
    expect(v.code).toBe("match");
    expect(v.severity).toBe("ok");
    expect(v.responseModelMismatch).toBe(false);
  });

  test("flags same-family downgrade (pro claimed, flash predicted)", () => {
    const v = evaluateVerdict("deepseek-v4-pro", makeAnalysis(), [
      { response_model: "deepseek-v4-flash" },
    ]);
    expect(v.code).toBe("family_mismatch");
    expect(v.severity).toBe("warn");
    expect(v.responseModelMismatch).toBe(true);
  });

  test("flags cross-family mismatch", () => {
    const v = evaluateVerdict("claude-opus-4.5", makeAnalysis());
    expect(v.code).toBe("mismatch");
    expect(v.severity).toBe("danger");
  });

  test("marks out-of-set models without false substitution alarm", () => {
    const v = evaluateVerdict("my-private-finetune-70b", makeAnalysis());
    expect(v.code).toBe("out_of_set");
    expect(v.severity).toBe("info");
    expect(v.claimedInBank).toBe(false);
  });

  test("respects low probability & evidence.insufficient", () => {
    const vLow = evaluateVerdict("deepseek-v4-flash", makeAnalysis({ probability: 0.35 }));
    expect(vLow.code).toBe("insufficient");

    const vInsuf = evaluateVerdict(
      "deepseek-v4-flash",
      makeAnalysis({ evidence: { insufficient: true, label: "low", reason: "gap", threshold: null, method: "x" } }),
    );
    expect(vInsuf.code).toBe("insufficient");
  });

  test("distinguishes not_model from unscorable", () => {
    const vNotModel = evaluateVerdict("deepseek-v4-flash", makeAnalysis({ decision: "not_model" }));
    expect(vNotModel.code).toBe("not_model");
    expect(vNotModel.severity).toBe("danger");

    const vPartial = evaluateVerdict("deepseek-v4-flash", makeAnalysis({ decision: "partial", probability: null }));
    expect(vPartial.code).toBe("insufficient");
  });

  test("does not treat lmfpd-sdk reference-calibrated-ranking disclaimer as insufficient evidence", () => {
    const calibratedDisclaimer = {
      insufficient: true,
      label: "Calibrated ranking",
      reason: "Confidence is a closed-set probability within the reference bank.",
      threshold: null,
      method: "reference-calibrated-ranking",
    };

    const vMatch = evaluateVerdict(
      "deepseek-v4-flash",
      makeAnalysis({ probability: 0.986, evidence: calibratedDisclaimer }),
    );
    expect(vMatch.code).toBe("match");
    expect(vMatch.severity).toBe("ok");

    const vFam = evaluateVerdict(
      "deepseek-v4-pro",
      makeAnalysis({ probability: 0.986, evidence: calibratedDisclaimer }),
    );
    expect(vFam.code).toBe("family_mismatch");
    expect(vFam.severity).toBe("warn");

    const vMis = evaluateVerdict(
      "claude-opus-4.5",
      makeAnalysis({ probability: 0.986, evidence: calibratedDisclaimer }),
    );
    expect(vMis.code).toBe("mismatch");
    expect(vMis.severity).toBe("danger");

    const vLowProb = evaluateVerdict(
      "deepseek-v4-flash",
      makeAnalysis({ probability: 0.35, evidence: calibratedDisclaimer }),
    );
    expect(vLowProb.code).toBe("insufficient");

    const vUncal = evaluateVerdict(
      "deepseek-v4-flash",
      makeAnalysis({
        probability: null,
        probability_status: "uncalibrated",
        evidence: {
          insufficient: true,
          label: "Uncalibrated ranking",
          reason: "The confidence calibration does not match this detector.",
          threshold: null,
          method: "uncalibrated-ranking",
        },
      }),
    );
    expect(vUncal.code).toBe("insufficient");
  });
});

describe("secrets & url validation", () => {
  test("validates base URLs and rejects embedded credentials", () => {
    expect(validateBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(() => validateBaseUrl("ftp://example.com")).toThrow();
    expect(() => validateBaseUrl("https://user:pass@example.com/v1")).toThrow();
  });

  test("strips secret fields recursively", () => {
    const out = stripSecrets({
      model: "gpt-5",
      apiKey: "sk-secret",
      nested: { cipher: "abc", authorization: "Bearer xyz", keep: 1 },
    });
    expect(out.apiKey).toBeUndefined();
    expect(out.nested.cipher).toBeUndefined();
    expect(out.nested.authorization).toBeUndefined();
    expect(out.nested.keep).toBe(1);
  });

  test("sanitizes target for client without leaking cipher", () => {
    const safe = sanitizeTargetForClient({
      id: "1",
      alias: "Test",
      baseUrl: "https://api.example.com/v1",
      model: "gpt-5",
      api: "responses",
      enabled: true,
      intervalHours: 12,
      auth: { type: "dpapi", cipher: "SUPER_SECRET_BLOB" },
    });
    expect(JSON.stringify(safe)).not.toContain("SUPER_SECRET_BLOB");
    expect(safe.auth.configured).toBe(true);
  });

  if (isDpapiSupported()) {
    test("Windows DPAPI encrypt/decrypt round-trip works via stdin", () => {
      const secret = "sk-test-dpapi-roundtrip-9876543210";
      const cipher = protectSecretDpapi(secret);
      expect(cipher).not.toContain(secret);
      expect(unprotectSecretDpapi(cipher)).toBe(secret);
    });
  }
});

describe("multilingual detection, resilient bank fallback & anomaly alerts", () => {
  test("identifies all 5 Dubias challenge languages accurately", () => {
    expect(detectChallengeLanguage("请直接从第一个取值开始输出，选择 300 个整数。")).toBe("zh");
    expect(detectChallengeLanguage("Choose 300 integers from 1 to 355, inclusive.")).toBe("en");
    expect(detectChallengeLanguage("1 から 355 までの整数を 300 個選んでください。")).toBe("ja");
    expect(detectChallengeLanguage("1부터 355까지의 정수 300개를 고르세요.")).toBe("ko");
    expect(detectChallengeLanguage("Choisissez 300 entiers compris entre 1 et 355.")).toBe("fr");
  });

  test("falls back automatically to cache or offline directory when online fails", async () => {
    resetDetectorCache();
    let calls = 0;
    const mockLoad = async (opts = {}) => {
      calls++;
      if (opts.ttl === 0 || opts.ttl === 3600) {
        throw new Error("network_unreachable");
      }
      return { builtAt: "2026-12-11T00:00:00Z" };
    };
    const det = await getDetector({ loadDetectorImpl: mockLoad, checkOnline: true });
    expect(det.builtAt).toBe("2026-12-11T00:00:00Z");
    expect(calls).toBe(2);
    const status = getDetectorStatus();
    expect(status.sourceKind).toBe("cache");
    expect(status.lastError).toContain("network_unreachable");
    resetDetectorCache();
  });

  test("triggers desktop toast callback only for anomaly verdicts", () => {
    const sent = [];
    const mockNotify = (args) => {
      if (args.enabled) sent.push(args);
      return { sent: Boolean(args.enabled) };
    };
    expect(isAnomalyVerdict({ code: "match" })).toBe(false);
    expect(isAnomalyVerdict({ code: "family_mismatch" })).toBe(true);
    expect(isAnomalyVerdict({ code: "mismatch" })).toBe(true);
    expect(isAnomalyVerdict({ code: "not_model" })).toBe(true);

    const r1 = notifyIfAnomaly(
      { claimedModel: "deepseek-v4-pro", verdict: { code: "match" } },
      { toastEnabled: true, notifyImpl: mockNotify },
    );
    expect(r1.anomaly).toBe(false);
    expect(sent.length).toBe(0);

    const r2 = notifyIfAnomaly(
      {
        providerName: "Pixel",
        claimedDisplayName: "DeepSeek V4 Pro",
        verdict: { code: "family_mismatch", topModelName: "DeepSeek V4 Flash", probability: 0.88 },
      },
      { toastEnabled: true, notifyImpl: mockNotify },
    );
    expect(r2.anomaly).toBe(true);
    expect(r2.notified).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0].body).toContain("Pixel");
  });
});

describe("magpie provider catalog & routing adaptation", () => {
  test("groups providers, separates routing groups, and resolves friendly names", () => {
    updateProviderNames([{ id: "custom", name: "反代理" }, { id: "marvis", name: "腾讯 Marvis TENCENT" }]);
    const cat = parseMagpieCatalog([
      {
        id: "group/deepseek",
        display_name: "DeepSeek路由组",
        magpie_label: "DeepSeek路由组",
        owned_by: "trae-cn",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "custom/global:deepseek-v4.1-flash-sg",
        display_name: "Deepseek-V4.1-Flash",
        magpie_label: "Deepseek-V4.1-Flash · 反代理",
        owned_by: "custom",
        native_endpoints: ["/v1/chat/completions"],
        reasoning: true,
        reasoning_levels: ["low", "high"],
      },
      {
        id: "pixel/gpt-6.2-sol",
        display_name: "GPT-6.2 Sol",
        magpie_label: "GPT-6.2 Sol · Pixel",
        owned_by: "pixel",
        native_endpoints: ["/v1/responses", "/v1/messages"],
        reasoning: true,
        reasoning_levels: ["none", "low", "high"],
      },
    ]);
    expect(cat.totalModels).toBe(3);
    expect(cat.providers.at(-1).isGroup).toBe(true);
    const customProv = cat.providers.find((p) => p.id === "custom");
    expect(customProv.name).toBe("反代理");
    const pixelProv = cat.providers.find((p) => p.id === "pixel");
    expect(pixelProv.name).toBe("Pixel");
    expect(pixelProv.models[0].recommendedApi).toBe("responses");
    expect(pickRecommendedApi(["/v1/messages"])).toBe("messages");
  });

  test("validates magpie sourceMode input without requiring manual URL or API key", () => {
    const cfg = validateDetectInput({
      sourceMode: "magpie",
      providerId: "pixel",
      providerName: "Pixel",
      magpieModelId: "pixel/gpt-6.2-sol",
      claimedDisplayName: "GPT-6.2 Sol",
      api: "chat_completions",
    });
    expect(cfg.baseUrl).toBe("http://127.0.0.1:3425/v1");
    expect(cfg.requestModel).toBe("pixel/gpt-6.2-sol");
    expect(cfg.claimedModel).toBe("gpt-6.2-sol");
    expect(cfg.apiKey).toBe("magpie-fingerprint");
  });

  test("deduplicates bareModelIDs aliases and avoids fake providers from slashes in bare IDs", () => {
    const cat = parseMagpieCatalog([
      {
        id: "group/deepseek-v4.1-flash",
        display_name: "DeepSeek V4.1 Flash",
        magpie_label: "DeepSeek V4.1 Flash",
        owned_by: "bailian-token-plan",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "codex/gpt-6.3-astra",
        display_name: "GPT-6.3 Astra",
        magpie_label: "GPT-6.3 Astra",
        owned_by: "codex",
        native_endpoints: ["/v1/responses"],
      },
      {
        id: "magnitude/hf:ISTA-DASLab/Qwen4-35B.gguf",
        display_name: "Qwen 4 35B",
        magpie_label: "Qwen 4 35B",
        owned_by: "magnitude",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "gpt-6.3-astra",
        display_name: "GPT-6.3 Astra",
        magpie_label: "GPT-6.3 Astra",
        owned_by: "codex",
        native_endpoints: ["/v1/responses"],
      },
      {
        id: "hf:ISTA-DASLab/Qwen4-35B.gguf",
        display_name: "Qwen 4 35B",
        magpie_label: "Qwen 4 35B",
        owned_by: "magnitude",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "deepseek-v4.1-flash",
        display_name: "DeepSeek V4.1 Flash",
        magpie_label: "DeepSeek V4.1 Flash",
        owned_by: "bailian-token-plan",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "openrouter/anthropic/claude-3.5-sonnet",
        display_name: "Claude 3.5 Sonnet",
        magpie_label: "Claude 3.5 Sonnet",
        owned_by: "anthropic",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "standalone-bare-model",
        display_name: "Standalone Bare",
        magpie_label: "Standalone Bare",
        owned_by: "custom-bare",
        native_endpoints: ["/v1/chat/completions"],
      },
    ]);

    expect(cat.totalModels).toBe(5);
    expect(cat.providers.map((p) => p.id).sort()).toEqual([
      "codex",
      "custom-bare",
      "group",
      "magnitude",
      "openrouter",
    ]);
    const codexProv = cat.providers.find((p) => p.id === "codex");
    expect(codexProv.models.map((m) => m.id)).toEqual(["codex/gpt-6.3-astra"]);
    const magProv = cat.providers.find((p) => p.id === "magnitude");
    expect(magProv.models.map((m) => m.id)).toEqual(["magnitude/hf:ISTA-DASLab/Qwen4-35B.gguf"]);
    const orProv = cat.providers.find((p) => p.id === "openrouter");
    expect(orProv.models.map((m) => m.id)).toEqual(["openrouter/anthropic/claude-3.5-sonnet"]);
    const bareProv = cat.providers.find((p) => p.id === "custom-bare");
    expect(bareProv.models.map((m) => m.id)).toEqual(["standalone-bare-model"]);
  });
});

describe("lmfpd-sdk 4-protocol buildRequest sanity", () => {
  test("builds valid requests for all 4 protocols including gemini", () => {
    for (const api of SUPPORTED_APIS) {
      const built = buildRequest(
        { baseUrl: "https://api.example.com/v1", apiKey: "sk-dummy", model: "test-model", api },
        "Output 10 random numbers",
      );
      expect("error" in built).toBe(false);
      expect(built.url).toContain("https://api.example.com");
    }
  });
});

describe("store persistence & rotation", () => {
  test("rotates results.jsonl and links previous runs", () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir, maxLines: 3, maxArchives: 2 });
    store.appendResult({ source: "manual", baseUrl: "https://a.test", claimedModel: "gpt-5", apiKey: "sk-leak", verdict: { code: "match" } });
    store.appendResult({ source: "manual", baseUrl: "https://a.test", claimedModel: "gpt-5", verdict: { code: "mismatch" } });
    const hist = store.listHistory();
    expect(hist.items.length).toBe(2);
    expect(hist.items[0].previous?.verdictCode).toBe("match");
    expect(JSON.stringify(store.exportHistory())).not.toContain("sk-leak");

    // Trigger rotation
    store.appendResult({ source: "auto", baseUrl: "https://a.test", claimedModel: "gpt-5", verdict: { code: "match" } });
    store.appendResult({ source: "auto", baseUrl: "https://a.test", claimedModel: "gpt-5", verdict: { code: "match" } });
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith(".bak.jsonl"))).toBe(true);
  });
});

describe("loopback server security, SSE & scheduler", () => {
  test("enforces Host, Origin, and Token checks and runs detection + cancel", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });

    let releaseRun;
    const mockRun = async (cfg, opts) => {
      opts.onSample?.(0, { index: 0, state: "streaming", count: 120, expected_count: 300, first_byte_ms: 210 });
      await new Promise((resolve) => {
        releaseRun = resolve;
        if (opts.signal?.aborted) resolve();
        opts.signal?.addEventListener("abort", resolve, { once: true });
      });
      if (opts.signal?.aborted) {
        return {
          baseUrl: cfg.baseUrl,
          claimedModel: cfg.model,
          api: cfg.api,
          effort: "",
          durationMs: 50,
          samples: [{ index: 0, state: "cancelled", count: 120, expected_count: 300 }],
          analysis: null,
          verdict: { code: "error", severity: "error" },
          error: "cancelled",
        };
      }
      const analysis = makeAnalysis();
      return {
        baseUrl: cfg.baseUrl,
        claimedModel: cfg.model,
        api: cfg.api,
        effort: "",
        durationMs: 420,
        samples: [{ index: 0, state: "complete", count: 300, expected_count: 300, first_byte_ms: 210 }],
        analysis: { ...analysis, topResults: analysis.results },
        verdict: evaluateVerdict(cfg.model, analysis, []),
        error: null,
      };
    };

    const notifications = [];
    const jobs = createJobManager({
      store,
      runDetectionImpl: mockRun,
      notifyImpl: (n) => {
        if (n.enabled) notifications.push(n);
        return { sent: Boolean(n.enabled) };
      },
    });
    const scheduler = createScheduler({ store, jobs, runDetectionImpl: mockRun, jitterRangeMs: [0, 0] });
    const server = createLoopbackServer({
      port: 0,
      store,
      jobs,
      scheduler,
      notifyImpl: (n) => {
        notifications.push(n);
        return { sent: true };
      },
    });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;

    // 1. HTML serves token meta and no-store
    const htmlRes = await localFetch(`${base}/workbench`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("cache-control")).toBe("no-store");
    const html = await htmlRes.text();
    expect(html).toContain(server.token);

    // 2. Rejects missing token
    const noTok = await localFetch(`${base}/api/health`);
    expect(noTok.status).toBe(403);

    // 3. Rejects external Origin (CSRF protection) & never returns wildcard CORS
    const badOrigin = await localFetch(`${base}/api/health`, {
      headers: { [TOKEN_HEADER]: server.token, origin: "https://evil.example" },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // 4. Rejects spoofed Host (DNS rebinding protection)
    const badHostRes = await server.handle(
      new Request(`${base}/api/health`, {
        headers: { host: "evil.rebind:3481", [TOKEN_HEADER]: server.token },
      }),
    );
    expect(badHostRes.status).toBe(403);

    // 5. Accepts sandboxed iframe Origin: null + valid token
    const okHealth = await localFetch(`${base}/api/health`, {
      headers: { [TOKEN_HEADER]: server.token, origin: "null" },
    });
    expect(okHealth.status).toBe(200);
    expect(okHealth.headers.get("access-control-allow-origin")).toBe("null");

    // 5b. Authenticated SSE stream yields initial snapshot
    const sseCtrl = new AbortController();
    const sseRes = await localFetch(`${base}/api/events`, {
      headers: { [TOKEN_HEADER]: server.token, origin: "null" },
      signal: sseCtrl.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("event: snapshot");
    sseCtrl.abort();

    // 6. Start manual detection, check snapshot recovery, then complete
    const startRes = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-unit-test",
        model: "deepseek-v4-pro",
        api: "chat_completions",
      }),
    });
    expect(startRes.status).toBe(202);

    // Verify in-flight snapshot is recoverable (tab switch resilience)
    const snapRunning = await (await localFetch(`${base}/api/jobs/current`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(snapRunning.manualJob.status).toBe("running");

    // Finish job and confirm history recorded without key
    releaseRun?.();
    await new Promise((r) => setTimeout(r, 60));

    const snapDone = await (await localFetch(`${base}/api/jobs/current`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(snapDone.manualJob.status).toBe("done");
    expect(snapDone.manualJob.result.verdict.code).toBe("family_mismatch");
    expect(snapDone.unreadAnomalies).toBe(1);
    expect(notifications.length).toBe(1);

    // Acknowledge anomaly badge
    const ackRes = await (await localFetch(`${base}/api/anomalies/ack`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token },
    })).json();
    expect(ackRes.unreadAnomalies).toBe(0);

    // Toggle favorite model persistence
    const fav1 = await (await localFetch(`${base}/api/favorites/toggle`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({ modelId: "pixel/gpt-6.3-astra" }),
    })).json();
    expect(fav1.favorited).toBe(true);
    expect(fav1.favorites).toContain("pixel/gpt-6.3-astra");

    const hist = await (await localFetch(`${base}/api/history/export`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(hist.records.length).toBe(1);
    expect(JSON.stringify(hist)).not.toContain("sk-unit-test");

    // 7. Scheduler defaults to OFF (dueTargets empty until enabled)
    process.env.TEST_FP_KEY = "sk-sched-key";
    store.upsertTarget({
      alias: "Channel A",
      baseUrl: "https://api.example.com/v1",
      model: "deepseek-v4-flash",
      api: "chat_completions",
      enabled: true,
      intervalHours: 6,
      auth: { type: "env", envVar: "TEST_FP_KEY" },
    });
    expect(scheduler.dueTargets().length).toBe(0);
    store.saveState({ schedulerEnabled: true });
    expect(scheduler.dueTargets().length).toBe(1);

    // 8. Cancel an in-flight manual job cleanly
    const start2 = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-unit-test-2",
        model: "gpt-5",
        api: "responses",
      }),
    });
    expect(start2.status).toBe(202);
    const cancelRes = await localFetch(`${base}/api/detect/cancel`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token },
    });
    expect((await cancelRes.json()).cancelled).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    const snapCancelled = await (await localFetch(`${base}/api/jobs/current`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(snapCancelled.manualJob.status).toBe("cancelled");

    // 9. Magpie target CRUD (zero API key) + /api/magpie/providers route
    const createMagpieTarget = await localFetch(`${base}/api/targets`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "pixel",
        providerName: "Pixel",
        magpieModelId: "pixel/gpt-6.2-sol",
        claimedDisplayName: "GPT-6.2 Sol",
        api: "chat_completions",
        intervalHours: 12,
      }),
    });
    expect(createMagpieTarget.status).toBe(201);
    const createdBody = await createMagpieTarget.json();
    expect(createdBody.target.sourceMode).toBe("magpie");
    expect(createdBody.target.auth.type).toBe("magpie");

    delete process.env.TEST_FP_KEY;
    jobs.stopAll();
    scheduler.stop();
  });

  test("plugin index.mjs server() starts idempotently, serves /api/identity, and stops cleanly", async () => {
    const dir = makeTempDir();
    const testPort = 43481;
    await pluginEntry.server({}, { port: testPort, dataDir: dir });
    expect(pluginInternal.getPort()).toBe(testPort);
    const tok = pluginInternal.getToken();

    // Public identity probe verifies plugin id & signature before navigation
    const idRes = await localFetch(`http://127.0.0.1:${testPort}/api/identity`);
    expect(idRes.status).toBe(200);
    const idJson = await idRes.json();
    expect(idJson.plugin).toBe("magpie-fingerprint");
    expect(idJson.signature).toBe("magpie-fingerprint-workbench-v1");

    // /api/identity allows Magpie host origins (wails.localhost / local gateway / null) with exact ACAO,
    // while still rejecting external origins
    const wailsId = await localFetch(`http://127.0.0.1:${testPort}/api/identity`, {
      headers: { origin: "http://wails.localhost" },
    });
    expect(wailsId.status).toBe(200);
    expect(wailsId.headers.get("access-control-allow-origin")).toBe("http://wails.localhost");

    const localGwId = await localFetch(`http://127.0.0.1:${testPort}/api/identity`, {
      headers: { origin: "http://127.0.0.1:3425" },
    });
    expect(localGwId.status).toBe(200);
    expect(localGwId.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3425");

    const evilId = await localFetch(`http://127.0.0.1:${testPort}/api/identity`, {
      headers: { origin: "https://evil.example" },
    });
    expect(evilId.status).toBe(403);
    expect(evilId.headers.get("access-control-allow-origin")).toBeNull();

    const res = await localFetch(`http://127.0.0.1:${testPort}/api/health`, {
      headers: { [TOKEN_HEADER]: tok },
    });
    expect(res.status).toBe(200);
    const health = await res.json();
    expect(health.plugin).toBe("magpie-fingerprint");
    expect(health.license).toBe("MIT");
    const iconRes = await localFetch(`http://127.0.0.1:${testPort}/icon.svg`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toContain("image/svg+xml");
    // Calling server() again with same port is idempotent
    await pluginEntry.server({}, { port: testPort, dataDir: dir });
    expect(pluginInternal.getToken()).toBe(tok);
    pluginInternal.stop();
    expect(pluginInternal.getPort()).toBeNull();
  });

  test("plugin index.mjs fails cleanly without binding undeclared fallback ports when port is occupied", async () => {
    const dir = makeTempDir();
    const blocker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("occupied");
      },
    });
    try {
      const busyPort = blocker.port;
      await pluginEntry.server({}, { port: busyPort, dataDir: dir, _retryDelaysMs: [10] });
      expect(pluginInternal.getPort()).toBeNull();
      expect(pluginInternal.getLastError()).toContain("already in use");
    } finally {
      pluginInternal.stop();
      blocker.stop(true);
    }
  });

  test("loopback /api/open-link only opens allowlisted npm/repo targets", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const jobs = createJobManager({ store, runDetectionImpl: async () => ({ ok: true }) });
    const scheduler = createScheduler({ store, jobs });
    const opened = [];
    const server = createLoopbackServer({
      port: 0,
      store,
      jobs,
      scheduler,
      openExternalImpl: async (url) => {
        opened.push(url);
        return { opened: true, url };
      },
    });
    server.start();
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const okRepo = await localFetch(`${base}/api/open-link`, {
        method: "POST",
        headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
        body: JSON.stringify({ target: "repo" }),
      });
      expect(okRepo.status).toBe(200);
      expect(opened).toEqual(["https://github.com/MyRemme/magpie-fingerprint"]);

      const okNpm = await localFetch(`${base}/api/open-link`, {
        method: "POST",
        headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
        body: JSON.stringify({ target: "npm" }),
      });
      expect(okNpm.status).toBe(200);
      expect(opened).toEqual([
        "https://github.com/MyRemme/magpie-fingerprint",
        "https://www.npmjs.com/package/magpie-fingerprint",
      ]);

      const bad = await localFetch(`${base}/api/open-link`, {
        method: "POST",
        headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
        body: JSON.stringify({ target: "https://evil.example" }),
      });
      expect(bad.status).toBe(400);
      expect(opened.length).toBe(2);
    } finally {
      scheduler.stop();
      jobs.stopAll();
      server.stop();
    }
  });

  test("retries an interrupted sample via /api/detect/retry-sample and auto-scores once all 3 complete", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });

    const mockRun = async (cfg, opts) => {
      const s0 = { index: 0, state: "complete", count: 310, expected_count: 310, first_byte_ms: 120, language: "en", parsedText: "1, 2, 3" };
      const s1 = { index: 1, state: "failed", count: 12, expected_count: 320, first_byte_ms: null, error: "Upstream 502", language: "zh", parsedText: null };
      const s2 = { index: 2, state: "complete", count: 305, expected_count: 305, first_byte_ms: 140, language: "fr", parsedText: "4, 5, 6" };
      opts.onSample?.(0, s0);
      opts.onSample?.(1, s1);
      opts.onSample?.(2, s2);
      const partial = makeAnalysis({ decision: "partial", probability: null, used_outputs: 2 });
      return {
        sourceMode: "external",
        baseUrl: cfg.baseUrl,
        claimedModel: cfg.model,
        claimedDisplayName: "",
        api: cfg.api,
        effort: "",
        durationMs: 300,
        samples: [s0, s1, s2],
        analysis: { ...partial, topResults: partial.results },
        verdict: evaluateVerdict(cfg.model, partial, [s0, s1, s2]),
        error: null,
      };
    };

    const retriedIndices = [];
    const mockSingleSample = async (_cfg, opts) => {
      retriedIndices.push(opts.index);
      opts.onSample?.({ index: opts.index, state: "streaming", count: 150, expected_count: 318, first_byte_ms: 95 });
      const doneSample = {
        index: opts.index,
        state: "complete",
        count: 318,
        expected_count: 318,
        first_byte_ms: 95,
        language: "ko",
        parsedText: "7, 8, 9",
        response_model: "deepseek-v4-flash",
      };
      return { sample: doneSample, builtAt: "2026-12-11T00:00:00Z", bankSource: "online", durationMs: 120, error: null };
    };

    const scoredCounts = [];
    const mockScoreSamples = async (cfg, samples) => {
      const completeCount = samples.filter((s) => s.state === "complete").length;
      scoredCounts.push(completeCount);
      const full = makeAnalysis({ decision: "scored", probability: 0.94, used_outputs: completeCount });
      return {
        sourceMode: "external",
        baseUrl: cfg.baseUrl,
        claimedModel: cfg.model,
        claimedDisplayName: "",
        api: cfg.api,
        effort: "",
        durationMs: 420,
        samples,
        analysis: { ...full, topResults: full.results },
        verdict: evaluateVerdict(cfg.model, full, samples),
        error: null,
      };
    };

    const jobs = createJobManager({
      store,
      runDetectionImpl: mockRun,
      runSingleSampleImpl: mockSingleSample,
      scoreSamplesImpl: mockScoreSamples,
      notifyImpl: () => ({ sent: false }),
    });
    const scheduler = createScheduler({ store, jobs });
    const server = createLoopbackServer({
      port: 0,
      store,
      jobs,
      scheduler,
      notifyImpl: async () => ({ sent: false, reason: "Windows 通知已关闭" }),
    });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;

    // 1. Initial detection finishes with sample #2 failed (partial / insufficient)
    const startRes = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-retry-test",
        model: "deepseek-v4-flash",
        api: "chat_completions",
        count: 3,
      }),
    });
    expect(startRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 40));

    const snap1 = await (await localFetch(`${base}/api/jobs/current`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(snap1.manualJob.status).toBe("done");
    expect(snap1.manualJob.samples[1].state).toBe("failed");
    expect(snap1.manualJob.result.verdict.code).toBe("insufficient");

    // 2. Retry sample index 1 -> automatically re-scores all 3 samples into a calibrated match verdict
    const retryRes = await localFetch(`${base}/api/detect/retry-sample`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({ jobId: snap1.manualJob.id, index: 1 }),
    });
    expect(retryRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));

    const snap2 = await (await localFetch(`${base}/api/jobs/current`, { headers: { [TOKEN_HEADER]: server.token } })).json();
    expect(retriedIndices).toEqual([1]);
    expect(scoredCounts).toEqual([3]);
    expect(snap2.manualJob.status).toBe("done");
    expect(snap2.manualJob.samples.every((s) => s.state === "complete")).toBe(true);
    expect(snap2.manualJob.result.analysis.decision).toBe("scored");
    expect(snap2.manualJob.result.verdict.code).toBe("match");
    // Ensure apiKey is never exposed in manualJob or exported history
    expect(JSON.stringify(snap2)).not.toContain("sk-retry-test");

    // 3. /api/notify/test surfaces real failure status when toast fails instead of faking ok:true
    const toastRes = await localFetch(`${base}/api/notify/test`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token },
    });
    expect(toastRes.status).toBe(500);
    const toastJson = await toastRes.json();
    expect(toastJson.ok).toBe(false);
    expect(toastJson.error).toContain("Windows 通知已关闭");

    jobs.stopAll();
    scheduler.stop();
  });

  test("builds Windows Toast payload with custom plugin AUMID, app name, and icon URI", () => {
    const payload = buildWindowsToastPayload({
      title: "模型指纹检测",
      body: "桌面异常通知测试成功。检出疑似降级或替换时将自动提醒。",
    });
    expect(payload.appId).toBe(TOAST_APP_ID);
    expect(payload.displayName).toBe(TOAST_APP_NAME);
    expect(payload.displayName).toBe("模型指纹检测");
    expect(payload.iconPath.endsWith("icon.png")).toBe(true);
    expect(payload.xml).toContain('placement="appLogoOverride"');
    expect(payload.xml).toContain("模型指纹检测");
    // Verify Base64 round-trip preserves Chinese XML intact
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const decoded = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    expect(decoded.xml).toBe(payload.xml);
  });

  test("resolves provider icons from file:, /icons/, slug:, and rejects path traversal", () => {
    const fakeMagpieDir = makeTempDir();
    const iconsDir = join(fakeMagpieDir, "icons");
    mkdirSync(iconsDir, { recursive: true });
    writeFileSync(join(iconsDir, "testprov.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    updateProviderIcons(
      {
        "unit-file-prov": "file:testprov.png",
        "unit-url-prov": "http://wails.localhost/icons/testprov.png",
        "unit-slug-prov": "slug:deepseek-color",
        "unit-evil-prov": "file:../../providers.json",
      },
      { magpieDir: fakeMagpieDir },
    );

    expect(resolveProviderIcon("unit-file-prov")).toMatch(/^data:image\/png;base64,/);
    expect(resolveProviderIcon("unit-url-prov")).toMatch(/^data:image\/png;base64,/);
    expect(resolveProviderIcon("unit-slug-prov")).toBe("slug:deepseek-color");
    expect(resolveProviderIcon("unit-evil-prov")).toBe("");
  });
});
