import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequest } from "lmfpd-sdk";
import {
  checkModelInBank,
  detectChallengeLanguage,
  evaluateVerdict,
  getDetector,
  getDetectorStatus,
  normalizeModelName,
  probeProtocol,
  readBankModelsFromDataBin,
  readBankModelsFromOfflineDir,
  resetDetectorCache,
  SUPPORTED_APIS,
  validateDetectInput,
} from "../lib/detect.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import {
  fetchMagpieCatalog,
  parseMagpieCatalog,
  pickRecommendedApi,
  resolveProviderIcon,
  updateProviderIcons,
  updateProviderNames,
} from "../lib/magpie.mjs";
import {
  buildLinuxNotificationArgs,
  buildMacOsNotificationArgs,
  buildWebhookPayload,
  buildWindowsToastPayload,
  isAnomalyVerdict,
  notifyIfAnomaly,
  sendWebhookNotification,
  TOAST_APP_ID,
  TOAST_APP_NAME,
  validateWebhookUrl,
} from "../lib/notify.mjs";
import { createScheduler } from "../lib/schedule.mjs";
import {
  buildCredentialsAsync,
  isDpapiSupported,
  protectSecretDpapi,
  protectSecretDpapiAsync,
  sanitizeTargetForClient,
  stripSecrets,
  unprotectSecretDpapi,
  unprotectSecretDpapiAsync,
  validateBaseUrl,
} from "../lib/secrets.mjs";
import { createLoopbackServer, defaultOpenExternalUrl, PLUGIN_SIGNATURE, TOKEN_HEADER } from "../lib/server.mjs";
import { createStore } from "../lib/store.mjs";
import {
  aggregateUsage,
  applyOutputTokenCap,
  attachMetricsToSamples,
  extractUsageFromPayload,
  withCleanStreamDrain,
} from "../lib/stream-drain.mjs";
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
  test("validates base URLs and rejects embedded credentials, fragments, and disallowed queries", () => {
    expect(validateBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(() => validateBaseUrl("ftp://example.com")).toThrow();
    expect(() => validateBaseUrl("https://user:pass@example.com/v1")).toThrow();
    expect(() => validateBaseUrl("https://api.example.com/v1#section")).toThrow(/fragment/i);
    expect(() => validateBaseUrl("https://api.example.com/v1#")).toThrow(/fragment/i);
    expect(() => validateBaseUrl("https://api.example.com/v1?key=secret")).toThrow(/query/i);
    expect(() => validateBaseUrl("https://api.example.com/v1?")).toThrow(/query/i);
    expect(() => validateBaseUrl("https://api.example.com/v1?alt=sse")).toThrow(/query/i);
    expect(() =>
      validateBaseUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?alt=sse"),
    ).toThrow(/query/i);
    expect(() =>
      validateBaseUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=AIza"),
    ).toThrow(/query/i);
    const geminiStream =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse";
    expect(validateBaseUrl(geminiStream)).toBe(geminiStream);
  });

  test("buildCredentialsAsync rejects duplicate IDs, :: delimiter, and control characters", async () => {
    await expect(
      buildCredentialsAsync([
        { id: "dup-1", label: "A", auth: { type: "env", envVar: "TEST_A" } },
        { id: "dup-1", label: "B", auth: { type: "env", envVar: "TEST_B" } },
      ]),
    ).rejects.toThrow(/Duplicate credential ID/);
    await expect(
      buildCredentialsAsync([{ id: "bad::id", label: "A", auth: { type: "env", envVar: "TEST_A" } }]),
    ).rejects.toThrow(/::/);
    await expect(
      buildCredentialsAsync([{ id: "bad\nid", label: "A", auth: { type: "env", envVar: "TEST_A" } }]),
    ).rejects.toThrow(/invalid characters/i);
    await expect(
      buildCredentialsAsync([{ id: "bad\u0000id", label: "A", auth: { type: "env", envVar: "TEST_A" } }]),
    ).rejects.toThrow(/invalid characters/i);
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
    test("Windows DPAPI encrypt/decrypt round-trip works via stdin (ASCII and non-ASCII UTF-8)", async () => {
      const secret = "sk-test-dpapi-roundtrip-9876543210";
      const cipher = protectSecretDpapi(secret);
      expect(cipher).not.toContain(secret);
      expect(unprotectSecretDpapi(cipher)).toBe(secret);

      const unicodeSecret = "sk-测试-日本語-한국어-123";
      const unicodeCipher = protectSecretDpapi(unicodeSecret);
      expect(unicodeCipher).not.toContain(unicodeSecret);
      expect(unprotectSecretDpapi(unicodeCipher)).toBe(unicodeSecret);

      const asyncCipher = await protectSecretDpapiAsync(unicodeSecret);
      expect(asyncCipher).not.toContain(unicodeSecret);
      expect(await unprotectSecretDpapiAsync(asyncCipher)).toBe(unicodeSecret);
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

  test("triggers desktop toast callback only for anomaly verdicts", async () => {
    const sent = [];
    const mockNotify = (args) => {
      if (args.enabled) sent.push(args);
      return { sent: Boolean(args.enabled) };
    };
    expect(isAnomalyVerdict({ code: "match" })).toBe(false);
    expect(isAnomalyVerdict({ code: "family_mismatch" })).toBe(true);
    expect(isAnomalyVerdict({ code: "mismatch" })).toBe(true);
    expect(isAnomalyVerdict({ code: "not_model" })).toBe(true);

    const r1 = await notifyIfAnomaly(
      { claimedModel: "deepseek-v4-pro", verdict: { code: "match" } },
      { toastEnabled: true, notifyImpl: mockNotify },
    );
    expect(r1.anomaly).toBe(false);
    expect(sent.length).toBe(0);

    const r2 = await notifyIfAnomaly(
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

  test("includes active group-only (unlisted) providers from /v1/magpie/accounts without flooding listed providers", async () => {
    const modelsPayload = [
      {
        id: "group/deepseek",
        display_name: "DeepSeek路由组",
        magpie_label: "DeepSeek路由组",
        owned_by: "relay-hidden",
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "listed-p/picked-only",
        display_name: "Picked Only",
        magpie_label: "Picked Only · Listed P",
        owned_by: "listed-p",
        native_endpoints: ["/v1/chat/completions"],
      },
    ];
    const accountsPayload = [
      {
        provider: "listed-p",
        providerName: "Listed P",
        id: "k1",
        on: true,
        models: [
          { id: "listed-p/picked-only", display_name: "Picked Only", owned_by: "listed-p" },
          { id: "listed-p/unpicked-noise", display_name: "Unpicked Noise", owned_by: "listed-p" },
        ],
      },
      {
        provider: "relay-hidden",
        providerName: "仅路由中转",
        id: "k2",
        on: true,
        models: [
          {
            id: "relay-hidden/deepseek-v4",
            display_name: "DeepSeek V4",
            magpie_label: "DeepSeek V4 · 仅路由中转",
            owned_by: "relay-hidden",
            native_endpoints: ["/v1/chat/completions"],
            reasoning: true,
            reasoning_levels: ["low", "high"],
          },
          {
            id: "relay-hidden/text-embedding-3",
            display_name: "Embedding",
            kind: "embedding",
            owned_by: "relay-hidden",
            native_endpoints: ["/v1/embeddings"],
          },
        ],
      },
      {
        provider: "relay-hidden",
        providerName: "仅路由中转",
        id: "k3",
        on: true,
        models: [
          {
            id: "relay-hidden/deepseek-v4",
            display_name: "DeepSeek V4",
            owned_by: "relay-hidden",
          },
          {
            id: "relay-hidden/claude-sonnet-4-6",
            display_name: "Claude Sonnet 4.6",
            owned_by: "relay-hidden",
            native_endpoints: ["/v1/messages"],
          },
        ],
      },
      {
        provider: "turned-off",
        providerName: "已关闭提供商",
        id: "k4",
        on: false,
        models: [{ id: "turned-off/gpt-5", display_name: "GPT-5", owned_by: "turned-off" }],
      },
    ];

    const cat = await fetchMagpieCatalog({
      gatewayUrl: "http://127.0.0.1:3425",
      fetchImpl: async (url) => {
        if (String(url).includes("/v1/magpie/accounts")) {
          return Response.json({ object: "list", data: accountsPayload });
        }
        return Response.json({ object: "list", data: modelsPayload });
      },
    });

    // Listed provider keeps ONLY its picked model from /v1/models
    const listed = cat.providers.find((p) => p.id === "listed-p");
    expect(listed).toBeTruthy();
    expect(listed.unlisted).toBe(false);
    expect(listed.models.map((m) => m.id)).toEqual(["listed-p/picked-only"]);

    // Active group-only (unlisted) provider is recovered, deduplicated across accounts, and non-chat filtered
    const hidden = cat.providers.find((p) => p.id === "relay-hidden");
    expect(hidden).toBeTruthy();
    expect(hidden.unlisted).toBe(true);
    expect(hidden.name).toBe("仅路由中转");
    expect(hidden.models.map((m) => m.id)).toEqual([
      "relay-hidden/deepseek-v4",
      "relay-hidden/claude-sonnet-4-6",
    ]);
    expect(hidden.models[1].recommendedApi).toBe("messages");

    // Disabled/off provider is NOT included
    expect(cat.providers.find((p) => p.id === "turned-off")).toBeUndefined();

    // Older Magpie without /v1/magpie/accounts (404) still succeeds cleanly
    const legacy = await fetchMagpieCatalog({
      gatewayUrl: "http://127.0.0.1:3425",
      fetchImpl: async (url) => {
        if (String(url).includes("/v1/magpie/accounts")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({ object: "list", data: modelsPayload });
      },
    });
    expect(legacy.providers.map((p) => p.id).sort()).toEqual(["group", "listed-p"]);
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
      await pluginEntry.server({}, { port: busyPort, dataDir: dir, _retryDelaysMs: [10], _retryPollMs: 5000 });
      expect(pluginInternal.getPort()).toBeNull();
      expect(pluginInternal.isWaitingForPort()).toBe(true);
      expect(pluginInternal.getLastError()).toContain("already in use");
    } finally {
      pluginInternal.stop();
      blocker.stop(true);
    }
  });

  test("plugin index.mjs returns promptly during host handover and takes over configured port once released", async () => {
    const dir = makeTempDir();
    const outgoingHost = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/identity") {
          return Response.json({
            ok: true,
            plugin: "magpie-fingerprint",
            signature: PLUGIN_SIGNATURE,
            version: "0.4.0",
          });
        }
        return new Response("old host");
      },
    });
    try {
      const targetPort = outgoingHost.port;
      await pluginEntry.server(
        {},
        { port: targetPort, dataDir: dir, _retryDelaysMs: [10], _retryPollMs: 25 },
      );
      expect(pluginInternal.getPort()).toBeNull();
      expect(pluginInternal.isWaitingForPort()).toBe(true);
      expect(pluginInternal.getLastError()).toContain("another magpie-fingerprint host");

      // Simulate the outgoing Magpie Bun host exiting after the new host's server() answered.
      outgoingHost.stop(true);

      const deadline = Date.now() + 2000;
      while (pluginInternal.getPort() !== targetPort && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pluginInternal.getPort()).toBe(targetPort);
      expect(pluginInternal.isWaitingForPort()).toBe(false);
      expect(pluginInternal.getLastError()).toBeNull();

      const pageRes = await localFetch(`http://127.0.0.1:${targetPort}/`);
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    } finally {
      pluginInternal.stop();
      outgoingHost.stop(true);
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

    // Verify single-sample retry saved a distinct history record ID so `previous` links cleanly
    const histAfterRetry = store.listHistory();
    expect(histAfterRetry.total).toBe(2);
    expect(histAfterRetry.items[0].id).not.toBe(histAfterRetry.items[1].id);
    expect(histAfterRetry.items[0].previous?.id).toBe(histAfterRetry.items[1].id);
    expect(histAfterRetry.items[0].previous?.verdictCode).toBe("insufficient");
    expect(histAfterRetry.items[0].verdict.code).toBe("match");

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

describe("stream drain, usage extraction & 499 prevention", () => {
  test("drains SSE stream cleanly after SDK early cancel/abort so gateway sees 200 and usage is captured", async () => {
    let serverCompleted = false;
    let serverCancelled = false;
    const mockGateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            try {
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ id: "chatcmpl-drain-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "1, 2, 3" } }] })}\n\n`,
                ),
              );
              await new Promise((r) => setTimeout(r, 120));
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ id: "chatcmpl-drain-1", model: "deepseek-v4.1-flash", choices: [], usage: { prompt_tokens: 92, completion_tokens: 345, total_tokens: 437 } })}\n\n`,
                ),
              );
              controller.enqueue(enc.encode("data: [DONE]\n\n"));
              controller.close();
              serverCompleted = true;
            } catch {
              serverCancelled = true;
            }
          },
          cancel() {
            serverCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      },
    });
    activeServers.push(mockGateway);

    const userCtrl = new AbortController();
    const { records } = await withCleanStreamDrain(
      { userSignal: userCtrl.signal, drainGraceMs: 5_000 },
      async (ctx) => {
        const sdkCtrl = new AbortController();
        const res = await fetch(`http://127.0.0.1:${mockGateway.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash",
            messages: [{ role: "user", content: "Generate 300 integers." }],
            stream: true,
          }),
          signal: AbortSignal.any([userCtrl.signal, sdkCtrl.signal]),
        });
        const reader = res.body.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        // Simulate lmfpd-sdk early truncation: abort its internal controller & cancel reader!
        sdkCtrl.abort();
        await reader.cancel();
        reader.releaseLock();
        await ctx.waitForDrains();
        return { records: ctx.records };
      },
    );

    expect(serverCompleted).toBe(true);
    expect(serverCancelled).toBe(false);
    expect(records.length).toBe(1);
    expect(records[0].streamDrained).toBe(true);
    expect(records[0].usage).toEqual({
      inputTokens: 92,
      outputTokens: 345,
      reasoningTokens: null,
      totalTokens: 437,
    });
    expect(records[0].tokensPerSecond).toBeGreaterThan(0);

    const attached = attachMetricsToSamples(
      [{ index: 0, state: "truncated", response_id: "chatcmpl-drain-1", challengePrompt: "Generate 300 integers." }],
      records,
    );
    expect(attached[0].usage.inputTokens).toBe(92);
    expect(attached[0].usage.outputTokens).toBe(345);
    const agg = aggregateUsage(attached);
    expect(agg.inputTokens).toBe(92);
    expect(agg.outputTokens).toBe(345);
    expect(agg.totalTokens).toBe(437);
  });

  test("caps runaway stream with drainGraceMs and aborts immediately on user cancel", async () => {
    let streamTimer = null;
    const mockInfinite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "1," } }] })}\n\n`));
            streamTimer = setInterval(() => {
              try {
                controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "2," } }] })}\n\n`));
              } catch {
                clearInterval(streamTimer);
              }
            }, 30);
          },
          cancel() {
            if (streamTimer) clearInterval(streamTimer);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    activeServers.push(mockInfinite);

    // 1. Bounded drainGraceMs caps infinite stream
    const started = Date.now();
    const { records } = await withCleanStreamDrain({ drainGraceMs: 120 }, async (ctx) => {
      const sdkCtrl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${mockInfinite.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
        signal: sdkCtrl.signal,
      });
      const reader = res.body.getReader();
      await reader.read();
      sdkCtrl.abort();
      await reader.cancel();
      await ctx.waitForDrains();
      return { records: ctx.records };
    });
    const elapsed = Date.now() - started;
    expect(records[0].drainTimedOut).toBe(true);
    expect(elapsed).toBeLessThan(1500);
    if (streamTimer) clearInterval(streamTimer);

    // 2. User cancel aborts immediately without waiting for 10s drainGraceMs
    const userCtrl = new AbortController();
    const t0 = Date.now();
    await withCleanStreamDrain({ userSignal: userCtrl.signal, drainGraceMs: 10_000 }, async (ctx) => {
      const res = await fetch(`http://127.0.0.1:${mockInfinite.port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
        signal: userCtrl.signal,
      });
      const reader = res.body.getReader();
      await reader.read();
      userCtrl.abort(new Error("user_cancel"));
      await reader.cancel().catch(() => {});
      await ctx.waitForDrains();
    });
    expect(Date.now() - t0).toBeLessThan(1500);
    if (streamTimer) clearInterval(streamTimer);
  });

  test("probeProtocol drains tiny response cleanly to EOF without aborting upstream", async () => {
    let probeStreamFinished = false;
    let probeStreamCancelled = false;
    const mockProbe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "1" } }] })}\n\n`));
            await new Promise((r) => setTimeout(r, 30));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 } })}\n\n`));
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
            probeStreamFinished = true;
          },
          cancel() {
            probeStreamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    activeServers.push(mockProbe);

    const res = await probeProtocol({
      sourceMode: "external",
      baseUrl: `http://127.0.0.1:${mockProbe.port}/v1`,
      apiKey: "sk-probe-test",
      model: "deepseek-v4.1-flash",
      serviceTier: "fast",
    });
    expect(res.detectedApi).toBe("chat_completions");
    expect(probeStreamFinished).toBe(true);
    expect(probeStreamCancelled).toBe(false);
  });

  test("extractUsageFromPayload normalizes all 4 API protocols", () => {
    const oai = extractUsageFromPayload({
      usage: { prompt_tokens: 50, completion_tokens: 200, total_tokens: 250, completion_tokens_details: { reasoning_tokens: 40 } },
    });
    expect(oai).toEqual({ inputTokens: 50, outputTokens: 200, reasoningTokens: 40, totalTokens: 250 });

    const resp = extractUsageFromPayload({
      response: { usage: { input_tokens: 60, output_tokens: 180, total_tokens: 240, output_tokens_details: { reasoning_tokens: 30 } } },
    });
    expect(resp).toEqual({ inputTokens: 60, outputTokens: 180, reasoningTokens: 30, totalTokens: 240 });

    const anthStart = extractUsageFromPayload({
      type: "message_start",
      message: { usage: { input_tokens: 70, cache_read_input_tokens: 10, output_tokens: 1 } },
    });
    const anthEnd = extractUsageFromPayload({ type: "message_delta", usage: { output_tokens: 310 } }, anthStart);
    expect(anthEnd).toEqual({ inputTokens: 80, outputTokens: 310, reasoningTokens: null, totalTokens: 390 });

    const gem = extractUsageFromPayload({
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 280, thoughtsTokenCount: 60, totalTokenCount: 380 },
    });
    expect(gem).toEqual({ inputTokens: 40, outputTokens: 340, reasoningTokens: 60, totalTokens: 380 });

    const cappedOai = JSON.parse(
      applyOutputTokenCap(JSON.stringify({ model: "deepseek", messages: [{ role: "user", content: "hi" }] }), 2048),
    );
    expect(cappedOai.max_tokens).toBe(2048);
    const keepExisting = JSON.parse(
      applyOutputTokenCap(JSON.stringify({ model: "deepseek", messages: [], max_tokens: 512 }), 2048),
    );
    expect(keepExisting.max_tokens).toBe(512);
    const cappedResp = JSON.parse(applyOutputTokenCap(JSON.stringify({ model: "gpt-5", input: [] }), 2048));
    expect(cappedResp.max_output_tokens).toBe(2048);
  });
});

describe("reference bank coverage, serviceTier, async DPAPI, scheduler & webhook alerts", () => {
  test("reads models from data.bin and offline unified_bank.json and checks in-bank coverage", () => {
    resetDetectorCache();
    const dir = makeTempDir();
    const bundle = {
      built_at: "2026-12-15T00:00:00Z",
      models: [
        { id: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", family: "deepseek", family_name: "DeepSeek" },
        { id: "claude-opus-4-6", display_name: "Claude Opus 4.6", family: "claude", family_name: "Claude" },
      ],
    };

    // 1. Write synthetic data.bin (4-byte uint32LE length + JSON + dummy detector bytes)
    const jsonBytes = Buffer.from(JSON.stringify(bundle), "utf8");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(jsonBytes.length, 0);
    const dataBinPath = join(dir, "data.bin");
    writeFileSync(dataBinPath, Buffer.concat([lenBuf, jsonBytes, Buffer.from([1, 2, 3, 4])]));

    const fromBin = readBankModelsFromDataBin(dataBinPath);
    expect(fromBin.builtAt).toBe("2026-12-15T00:00:00Z");
    expect(fromBin.models.length).toBe(2);

    // 2. Write synthetic offlineDir
    writeFileSync(join(dir, "unified_bank.json"), JSON.stringify(bundle));
    writeFileSync(join(dir, "shared_detector.bin"), "bin");
    const fromDir = readBankModelsFromOfflineDir(dir);
    expect(fromDir.models.length).toBe(2);

    const hit = checkModelInBank("global:deepseek-v4.1-flash-sg", "", { cachePath: dataBinPath, reload: true });
    expect(hit.loaded).toBe(true);
    expect(hit.inBank).toBe(true);
    expect(hit.matched.model).toBe("deepseek-v4.1-flash");

    const miss = checkModelInBank("custom-local-llama-9b", "", { cachePath: dataBinPath });
    expect(miss.loaded).toBe(true);
    expect(miss.inBank).toBe(false);
    resetDetectorCache();
  });

  test("validates serviceTier passthrough and rejects unsupported tier", () => {
    const ok = validateDetectInput({
      sourceMode: "magpie",
      magpieModelId: "openai/gpt-5",
      serviceTier: "fast",
    });
    expect(ok.serviceTier).toBe("fast");

    const omitted = validateDetectInput({
      sourceMode: "magpie",
      magpieModelId: "openai/gpt-5",
      serviceTier: "default",
    });
    expect(omitted.serviceTier).toBeUndefined();

    expect(() =>
      validateDetectInput({
        sourceMode: "magpie",
        magpieModelId: "openai/gpt-5",
        serviceTier: "turbo-invalid",
      }),
    ).toThrow(/serviceTier/i);
  });

  test("async Windows DPAPI encrypt/decrypt works without blocking and stripSecrets strips webhookUrl", async () => {
    const cleaned = stripSecrets({
      ok: true,
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-123",
      nested: { webhook_url: "https://hooks.slack.com/services/T/B/X", safe: 1 },
    });
    expect(cleaned.webhookUrl).toBeUndefined();
    expect(cleaned.nested.webhook_url).toBeUndefined();
    expect(cleaned.nested.safe).toBe(1);

    if (!isDpapiSupported()) return;
    const secret = "sk-async-dpapi-test-key";
    const cipher = await protectSecretDpapiAsync(secret);
    expect(cipher).not.toContain(secret);
    expect(await unprotectSecretDpapiAsync(cipher)).toBe(secret);
  });

  test("scheduler passes per-target parallel/timeout/serviceTier and auto-retries 1 failed sample", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const target = store.upsertTarget({
      alias: "WorkBuddy DeepSeek",
      sourceMode: "magpie",
      providerId: "workbuddy",
      providerName: "WorkBuddy AI",
      magpieModelId: "workbuddy/deepseek-v4-flash",
      model: "deepseek-v4-flash",
      api: "chat_completions",
      serviceTier: "fast",
      parallel: 1,
      timeout: 45,
      intervalHours: 12,
      enabled: true,
      auth: { type: "magpie" },
    });

    const seenConfigs = [];
    const retriedSlots = [];
    const jobs = createJobManager({ store, notifyImpl: () => ({ sent: false }) });
    const scheduler = createScheduler({
      store,
      jobs,
      jitterRangeMs: [0, 0],
      runDetectionImpl: async (cfg) => {
        seenConfigs.push(cfg);
        const s0 = { index: 0, state: "complete", count: 300, expected_count: 300, parsedText: "1, 2, 3" };
        const s1 = { index: 1, state: "failed", count: 0, expected_count: 300, error: "HTTP 429", parsedText: null };
        const s2 = { index: 2, state: "complete", count: 300, expected_count: 300, parsedText: "4, 5, 6" };
        const partial = makeAnalysis({ decision: "partial", probability: null, used_outputs: 2 });
        return {
          sourceMode: "magpie",
          baseUrl: "http://127.0.0.1:3425/v1",
          claimedModel: cfg.claimedModel,
          api: cfg.api,
          effort: "",
          serviceTier: cfg.serviceTier,
          durationMs: 200,
          samples: [s0, s1, s2],
          analysis: { ...partial, topResults: partial.results },
          verdict: evaluateVerdict(cfg.claimedModel, partial, [s0, s1, s2]),
          error: null,
        };
      },
      runSingleSampleImpl: async (_cfg, opts) => {
        retriedSlots.push(opts.index);
        return {
          sample: { index: opts.index, state: "complete", count: 300, expected_count: 300, parsedText: "7, 8, 9" },
          durationMs: 90,
          error: null,
        };
      },
      scoreSamplesImpl: async (cfg, samples) => {
        const full = makeAnalysis({ decision: "scored", probability: 0.96, used_outputs: 3 });
        return {
          sourceMode: "magpie",
          baseUrl: "http://127.0.0.1:3425/v1",
          claimedModel: cfg.claimedModel,
          api: cfg.api,
          effort: "",
          serviceTier: cfg.serviceTier,
          durationMs: 310,
          samples,
          analysis: { ...full, topResults: full.results },
          verdict: evaluateVerdict(cfg.claimedModel, full, samples),
          error: null,
        };
      },
    });

    await scheduler.runBatch([target], "manual_target");
    expect(seenConfigs.length).toBe(1);
    expect(seenConfigs[0].parallel).toBe(1);
    expect(seenConfigs[0].timeout).toBe(45);
    expect(seenConfigs[0].serviceTier).toBe("fast");
    expect(retriedSlots).toEqual([1]);

    const hist = store.listHistory();
    expect(hist.total).toBe(1);
    expect(hist.items[0].verdict.code).toBe("match");
    expect(hist.items[0].serviceTier).toBe("fast");
    jobs.stopAll();
    scheduler.stop();
  });

  test("cross-platform alert builders, webhook formatting, cooldown dedup, and error alerts work", async () => {
    const macArgs = buildMacOsNotificationArgs({ title: '测试 "引号"', body: "降级告警" });
    expect(macArgs.includes("--")).toBe(true);
    expect(macArgs[macArgs.length - 2]).toBe('测试 "引号"');

    const linuxArgs = buildLinuxNotificationArgs({ title: "模型指纹检测", body: "疑似替换", iconPath: "" });
    expect(linuxArgs[0]).toBe("-a");
    expect(linuxArgs[linuxArgs.length - 1]).toBe("疑似替换");

    expect(validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc")).toContain("feishu.cn");
    expect(() => validateWebhookUrl("ftp://bad.example.com")).toThrow();
    expect(() => validateWebhookUrl("https://user:pass@example.com/hook")).toThrow();

    expect(buildWebhookPayload("https://open.feishu.cn/open-apis/bot/v2/hook/x", { title: "T", body: "B" }).msg_type).toBe("text");
    expect(buildWebhookPayload("https://oapi.dingtalk.com/robot/send?access_token=x", { title: "T", body: "B" }).msgtype).toBe("text");
    expect(buildWebhookPayload("https://discord.com/api/webhooks/1/2", { title: "T", body: "B" }).content).toContain("T");
    expect(buildWebhookPayload("https://hooks.slack.com/services/1/2/3", { title: "T", body: "B" }).text).toContain("T");

    // Cooldown dedup + error alert
    const dedupState = {};
    const sentDesktop = [];
    const sentHooks = [];
    const anomalyRec = {
      targetId: "tgt-1",
      providerName: "TestProv",
      claimedModel: "deepseek-v4-pro",
      verdict: { code: "mismatch", topModel: "gpt-4o-mini", topModelName: "GPT-4o mini", probability: 0.91 },
    };
    const r1 = await notifyIfAnomaly(anomalyRec, {
      toastEnabled: true,
      webhookEnabled: true,
      webhookUrl: "https://example.com/hook",
      dedupEnabled: true,
      alertCooldownMinutes: 60,
      alertDedup: dedupState,
      nowMs: 1_000_000,
      onAlertSent: (k, info) => {
        dedupState[k] = info;
      },
      notifyImpl: (p) => {
        sentDesktop.push(p);
        return { sent: true };
      },
      webhookImpl: async (p) => {
        sentHooks.push(p);
        return { sent: true };
      },
    });
    expect(r1.notified).toBe(true);
    expect(r1.webhookSent).toBe(true);
    expect(r1.suppressed).toBe(false);

    // Same anomaly 5 minutes later -> suppressed
    const r2 = await notifyIfAnomaly(anomalyRec, {
      toastEnabled: true,
      webhookEnabled: true,
      webhookUrl: "https://example.com/hook",
      dedupEnabled: true,
      alertCooldownMinutes: 60,
      alertDedup: dedupState,
      nowMs: 1_000_000 + 5 * 60_000,
      notifyImpl: (p) => {
        sentDesktop.push(p);
        return { sent: true };
      },
      webhookImpl: async (p) => {
        sentHooks.push(p);
        return { sent: true };
      },
    });
    expect(r2.suppressed).toBe(true);
    expect(sentDesktop.length).toBe(1);
    expect(sentHooks.length).toBe(1);

    // Channel error alert when notifyOnError is enabled
    const errRes = await notifyIfAnomaly(
      { targetId: "tgt-2", claimedModel: "gpt-5", verdict: { code: "error" }, error: "HTTP 502 Bad Gateway" },
      {
        toastEnabled: true,
        notifyOnError: true,
        notifyImpl: (p) => {
          sentDesktop.push(p);
          return { sent: true };
        },
      },
    );
    expect(errRes.anomaly).toBe(true);
    expect(errRes.notified).toBe(true);
    expect(sentDesktop[1].body).toContain("HTTP 502");

    // Live webhook POST test against mock server + /api/notify/test-webhook
    let receivedWebhookBody = null;
    const hookSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        receivedWebhookBody = await req.json();
        return Response.json({ ok: true });
      },
    });
    activeServers.push(hookSrv);

    const hookResult = await sendWebhookNotification({
      url: `http://127.0.0.1:${hookSrv.port}/webhook`,
      title: "Test Alert",
      body: "Hello Webhook",
    });
    expect(hookResult.sent).toBe(true);
    expect(receivedWebhookBody.event).toBe("magpie_fingerprint_alert");
    expect(receivedWebhookBody.title).toBe("Test Alert");

    // Verify /api/notify/test-webhook and /api/bank/models endpoints
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const jobs = createJobManager({ store, notifyImpl: () => ({ sent: false }) });
    const scheduler = createScheduler({ store, jobs });
    const server = createLoopbackServer({ port: 0, store, jobs, scheduler });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const testHookRes = await localFetch(`${base}/api/notify/test-webhook`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: server.token, "content-type": "application/json" },
      body: JSON.stringify({ webhookUrl: `http://127.0.0.1:${hookSrv.port}/webhook` }),
    });
    expect(testHookRes.status).toBe(200);
    const bankModelsRes = await localFetch(`${base}/api/bank/models`, {
      headers: { [TOKEN_HEADER]: server.token },
    });
    expect(bankModelsRes.status).toBe(200);
    const bankModelsJson = await bankModelsRes.json();
    expect(bankModelsJson.ok).toBe(true);
    expect(Array.isArray(bankModelsJson.models)).toBe(true);
    jobs.stopAll();
    scheduler.stop();
  });

  test("declares provider context-menu action, serves no-store icon probes, and filters non-chat unlisted models", async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    const providerAction = pkg.magpie?.actions?.find((a) => a.menu === "provider");
    expect(providerAction).toBeTruthy();
    expect(providerAction.id).toBe("fingerprint");
    expect(providerAction.titles?.zh).toBeTruthy();

    // Verify /icon.svg?probe= returns no-store for shell readiness probing
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const jobs = createJobManager({ store, notifyImpl: () => ({ sent: false }) });
    const scheduler = createScheduler({ store, jobs });
    const server = createLoopbackServer({ port: 0, store, jobs, scheduler });
    server.start();
    activeServers.push(server);

    const probeIcon = await localFetch(`http://127.0.0.1:${server.port}/icon.svg?probe=1`);
    expect(probeIcon.status).toBe(200);
    expect(probeIcon.headers.get("cache-control")).toBe("no-store");

    const normalIcon = await localFetch(`http://127.0.0.1:${server.port}/icon.svg`);
    expect(normalIcon.status).toBe(200);
    expect(normalIcon.headers.get("content-type")).toContain("image/svg+xml");
    expect(normalIcon.headers.get("cache-control")).toContain("max-age");
    expect(normalIcon.headers.get("x-content-type-options")).toBe("nosniff");

    const faviconRes = await localFetch(`http://127.0.0.1:${server.port}/favicon.ico`);
    expect(faviconRes.status).toBe(204);
    expect(faviconRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Verify unlisted account catalog filters obvious non-chat models by ID while keeping chat models
    const parsed = parseMagpieCatalog([], "http://127.0.0.1:3425", {
      accounts: [
        {
          provider: "relay-hidden",
          providerName: "Hidden Relay",
          on: true,
          models: [
            { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
            { id: "text-embedding-3-large", display_name: "Embedding 3 Large" },
            { id: "whisper-1", display_name: "Whisper" },
            { id: "dall-e-3", display_name: "DALL-E 3" },
            { id: "bge-reranker-v2-m3", display_name: "BGE Reranker" },
          ],
        },
      ],
    });
    const prov = parsed.providers.find((p) => p.id === "relay-hidden");
    expect(prov).toBeTruthy();
    expect(prov.unlisted).toBe(true);
    expect(prov.models.map((m) => m.rawModel)).toEqual(["claude-sonnet-4-5"]);

    // Verify shell & workbench client scripts parse cleanly without syntax errors
    const appJs = readFileSync(join(import.meta.dir, "..", "page", "app.js"), "utf8");
    const workbenchJs = readFileSync(join(import.meta.dir, "..", "ui", "workbench.js"), "utf8");
    expect(() => new Function(appJs)).not.toThrow();
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(workbenchJs)).not.toThrow();
    expect(appJs).toContain("onAction");
    expect(appJs).toContain("probePluginImage");
    expect(workbenchJs).toContain("connectMagpieParentBridge");
    expect(workbenchJs).toContain("providerMonogramSvg");

    jobs.stopAll();
    scheduler.stop();
  });
});

describe("multi-account & multi-key detection, scheduling, adaptive sampling & isolation", () => {
  test("parseMagpieCatalog attaches sorted accounts/keys without leaking unknown secrets and handles 404 gracefully", async () => {
    const models = [
      {
        id: "chatgpt/gpt-6.3-astra",
        display_name: "GPT 6.3 Astra",
        magpie_label: "GPT 6.3 Astra · ChatGPT",
        owned_by: "chatgpt",
        native_endpoints: ["/v1/responses"],
      },
    ];
    const accounts = [
      {
        provider: "chatgpt",
        providerName: "ChatGPT",
        id: "free-1",
        pin: "chatgpt/free-1",
        kind: "account",
        label: "b-free@example.com",
        on: false,
        plan: "ChatGPT Free",
        secretToken: "must-never-appear",
      },
      {
        provider: "chatgpt",
        providerName: "ChatGPT",
        id: "team-2",
        kind: "account",
        label: "z-team@example.com",
        on: true,
        plan: "ChatGPT Team",
      },
      {
        provider: "chatgpt",
        providerName: "ChatGPT",
        id: "team-1",
        pin: "chatgpt/team-1",
        kind: "account",
        label: "a-primary@example.com",
        on: true,
        preferred: true,
        plan: "ChatGPT Team",
      },
    ];

    const cat = await fetchMagpieCatalog({
      gatewayUrl: "http://127.0.0.1:3425",
      fetchImpl: async (url) => {
        if (String(url).includes("/v1/magpie/accounts")) {
          return Response.json({ object: "list", data: accounts });
        }
        return Response.json({ object: "list", data: models });
      },
    });
    expect(cat.accountsAvailable).toBe(true);
    const chatgpt = cat.providers.find((p) => p.id === "chatgpt");
    expect(chatgpt.accounts.length).toBe(3);
    // Preferred first, then enabled, then disabled
    expect(chatgpt.accounts.map((a) => a.pin)).toEqual([
      "chatgpt/team-1",
      "chatgpt/team-2",
      "chatgpt/free-1",
    ]);
    expect(chatgpt.accounts[0].preferred).toBe(true);
    expect(chatgpt.accounts[1].pin).toBe("chatgpt/team-2"); // auto fallback pin
    expect(chatgpt.accounts[2].on).toBe(false);
    expect(JSON.stringify(chatgpt.accounts)).not.toContain("must-never-appear");

    // Older Magpie without /v1/magpie/accounts (404)
    const fallbackCat = await fetchMagpieCatalog({
      gatewayUrl: "http://127.0.0.1:3425",
      fetchImpl: async (url) => {
        if (String(url).includes("/v1/magpie/accounts")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({ object: "list", data: models });
      },
    });
    expect(fallbackCat.accountsAvailable).toBe(false);
    expect(fallbackCat.providers.find((p) => p.id === "chatgpt").accounts).toEqual([]);
  });

  test("withCleanStreamDrain injects X-Magpie-Account strictly per-origin & isolates concurrent contexts; probeProtocol forwards it", async () => {
    const received = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const pin = req.headers.get("x-magpie-account") || "";
        received.push({ path: new URL(req.url).pathname, pin });
        return new Response(
          `data: {"id":"r1","model":"gpt-5","choices":[{"delta":{"content":"1"}}]}\n\ndata: [DONE]\n\n`,
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-magpie-account": pin || "default-pool",
            },
          },
        );
      },
    });
    activeServers.push(upstream);

    const otherServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push({ path: "/other", pin: req.headers.get("x-magpie-account") || "" });
        return Response.json({ ok: true });
      },
    });
    activeServers.push(otherServer);

    const baseOrigin = `http://127.0.0.1:${upstream.port}`;
    const otherOrigin = `http://127.0.0.1:${otherServer.port}`;

    // Two concurrent contexts with different account pins must not bleed into each other or other origins
    const [resA, resB] = await Promise.all([
      withCleanStreamDrain(
        {
          extraHeaders: { "X-Magpie-Account": "chatgpt/acc-A" },
          extraHeadersOrigin: baseOrigin,
        },
        async (ctx) => {
          const r1 = await fetch(`${baseOrigin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ messages: [{ role: "user", content: "A" }] }),
          });
          await r1.text();
          // Request to different origin must NOT get X-Magpie-Account
          const r2 = await fetch(`${otherOrigin}/bank`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          });
          await r2.text();
          await ctx.waitForDrains();
          return ctx.records;
        },
      ),
      withCleanStreamDrain(
        {
          extraHeaders: { "X-Magpie-Account": "chatgpt/acc-B" },
          extraHeadersOrigin: baseOrigin,
        },
        async (ctx) => {
          const r1 = await fetch(`${baseOrigin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ messages: [{ role: "user", content: "B" }] }),
          });
          await r1.text();
          await ctx.waitForDrains();
          return ctx.records;
        },
      ),
    ]);

    expect(resA[0].routedAccount).toBe("chatgpt/acc-A");
    expect(resB[0].routedAccount).toBe("chatgpt/acc-B");
    const otherHit = received.find((x) => x.path === "/other");
    expect(otherHit.pin).toBe("");
    const pinsSeen = received.filter((x) => x.path === "/v1/chat/completions").map((x) => x.pin).sort();
    expect(pinsSeen).toEqual(["chatgpt/acc-A", "chatgpt/acc-B"]);

    // probeProtocol also forwards X-Magpie-Account cleanly
    const probeRes = await probeProtocol(
      {
        sourceMode: "magpie",
        magpieModelId: "chatgpt/gpt-5",
        accountPin: "chatgpt/probe-pin",
      },
      { gatewayUrl: baseOrigin, timeoutMs: 5000 },
    );
    expect(probeRes.detectedApi).toBe("chat_completions");
    expect(received.some((x) => x.pin === "chatgpt/probe-pin")).toBe(true);

    // Invalid control char in accountPin is rejected
    expect(() =>
      validateDetectInput({ sourceMode: "magpie", magpieModelId: "chatgpt/gpt-5", accountPin: "bad\r\npin" }),
    ).toThrow();
  });

  test("POST /api/detect supports single-account, multi-account Magpie batch, and external multi-key batch without leaking keys", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const seenConfigs = [];
    const fakeDetect = async (cfg) => {
      seenConfigs.push({
        sourceMode: cfg.sourceMode,
        accountPin: cfg.accountPin,
        accountLabel: cfg.accountLabel,
        credentialId: cfg.credentialId,
        credentialLabel: cfg.credentialLabel,
        apiKey: cfg.apiKey,
      });
      if (cfg.accountPin === "chatgpt/broken") {
        throw new Error("HTTP 429 quota exceeded on broken account");
      }
      const pred = cfg.accountPin === "chatgpt/downgraded" ? "gpt-4o-mini" : "gpt-6.3-astra";
      const fam = "openai";
      const analysis = makeAnalysis({
        prediction: pred,
        prediction_name: pred,
        family_prediction: fam,
        family_prediction_name: fam,
        probability: 0.94,
        results: [
          { model: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", family: "openai", score: 1.0, probability: 0.94 },
          { model: "gpt-4o-mini", display_name: "GPT-4o mini", family: "openai", score: 0.8, probability: 0.06 },
        ],
      });
      return {
        builtAt: "2026-12-20T00:00:00Z",
        bankSource: "cache",
        sourceMode: cfg.sourceMode,
        providerId: cfg.providerId || "",
        providerName: cfg.providerName || "",
        magpieModelId: cfg.magpieModelId || "",
        accountPin: cfg.accountPin || "",
        accountLabel: cfg.accountLabel || "",
        credentialId: cfg.credentialId || "",
        credentialLabel: cfg.credentialLabel || "",
        routedAccount: cfg.accountPin || null,
        baseUrl: cfg.baseUrl || "http://127.0.0.1:3425/v1",
        claimedModel: cfg.claimedModel || cfg.model,
        claimedDisplayName: cfg.claimedDisplayName || cfg.model,
        api: cfg.api,
        effort: "",
        serviceTier: "",
        durationMs: 120,
        usage: null,
        samples: [{ index: 0, state: "complete", count: 300, expected_count: 300, parsedText: "1 2 3" }],
        analysis,
        verdict: evaluateVerdict(cfg.claimedModel || cfg.model, analysis, [], {
          claimedDisplayName: cfg.claimedDisplayName || "",
        }),
        error: null,
      };
    };

    const jobs = createJobManager({ store, runDetectionImpl: fakeDetect, notifyImpl: () => ({ sent: false }) });
    const scheduler = createScheduler({ store, jobs, runDetectionImpl: fakeDetect });
    const server = createLoopbackServer({ port: 0, store, jobs, scheduler });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: server.token };

    // 1. Magpie multi-account batch with 1 ok, 1 error (isolated), 1 downgraded
    const batchRes = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "chatgpt",
        providerName: "ChatGPT",
        magpieModelId: "chatgpt/gpt-6.3-astra",
        model: "chatgpt/gpt-6.3-astra",
        claimedModel: "gpt-6.3-astra",
        claimedDisplayName: "GPT 6.3 Astra",
        accounts: [
          { pin: "chatgpt/acc-1", label: "Team #1" },
          { pin: "chatgpt/broken", label: "Team Broken" },
          { pin: "chatgpt/downgraded", label: "Team #2" },
        ],
        _batchJitterMs: 0,
      }),
    });
    expect(batchRes.status).toBe(202);
    const batchStart = await batchRes.json();
    expect(batchStart.job.batchMode).toBe(true);
    expect(batchStart.job.total).toBe(3);

    // Wait for batch completion
    let snap;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 15));
      snap = await (await localFetch(`${base}/api/jobs/current`, { headers })).json();
      if (snap.manualJob?.status !== "running") break;
    }
    expect(snap.manualJob.status).toBe("done");
    expect(snap.manualJob.completed).toBe(3);
    expect(snap.manualJob.batchItems[0].verdict.code).toBe("match");
    expect(snap.manualJob.batchItems[1].status).toBe("error");
    expect(snap.manualJob.batchItems[1].error).toContain("429");
    expect(snap.manualJob.batchItems[2].verdict.code).toBe("family_mismatch");

    // 2. External multi-key batch — verify keys used in memory and ZERO leaked to disk/export
    const extBatchRes = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourceMode: "external",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-6.3-astra",
        api: "chat_completions",
        keys: [
          { label: "Relay Primary", apiKey: "sk-secret-alpha-111" },
          { label: "Relay Backup", apiKey: "sk-secret-beta-222" },
        ],
        _batchJitterMs: 0,
      }),
    });
    expect(extBatchRes.status).toBe(202);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 15));
      snap = await (await localFetch(`${base}/api/jobs/current`, { headers })).json();
      if (snap.manualJob?.status !== "running") break;
    }
    expect(snap.manualJob.status).toBe("done");
    expect(seenConfigs.filter((c) => c.sourceMode === "external").map((c) => c.apiKey)).toEqual([
      "sk-secret-alpha-111",
      "sk-secret-beta-222",
    ]);

    const exportJson = JSON.stringify(await (await localFetch(`${base}/api/history/export`, { headers })).json());
    expect(exportJson).not.toContain("sk-secret-alpha-111");
    expect(exportJson).not.toContain("sk-secret-beta-222");
    expect(exportJson).toContain("Relay Primary");
    expect(exportJson).toContain("Team #2");

    jobs.stopAll();
    scheduler.stop();
  });

  test("multi-account & multi-key targets CRUD, dynamic all_enabled expansion, single-account run, and adaptive_1_to_3 sampling", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    process.env.TEST_MULTI_KEY_1 = "sk-env-multi-1";
    process.env.TEST_MULTI_KEY_2 = "sk-env-multi-2";

    const fakeCatalog = {
      ok: true,
      accountsAvailable: true,
      providers: [
        {
          id: "chatgpt",
          name: "ChatGPT",
          isGroup: false,
          accounts: [
            { id: "a1", pin: "chatgpt/a1", kind: "account", label: "Team Alpha", on: true, preferred: true, plan: "Team" },
            { id: "a2", pin: "chatgpt/a2", kind: "account", label: "Team Beta", on: true, preferred: false, plan: "Team" },
            { id: "a3", pin: "chatgpt/a3", kind: "account", label: "Free Off", on: false, preferred: false, plan: "Free" },
          ],
          models: [{ id: "chatgpt/gpt-6.3-astra", rawModel: "gpt-6.3-astra", displayName: "GPT 6.3 Astra" }],
        },
      ],
    };

    const detectCalls = [];
    const retryCalls = [];
    const scoredCalls = [];

    const makeResult = (cfg, pred, count, prob = 0.92) => {
      const analysis = makeAnalysis({
        decision: count >= 3 ? "scored" : "partial",
        prediction: pred,
        prediction_name: pred,
        family_prediction: "openai",
        family_prediction_name: "OpenAI",
        probability: count >= 3 ? prob : null,
        results: [
          { model: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", family: "openai", score: 1.0, probability: prob },
          { model: "gpt-4o-mini", display_name: "GPT-4o mini", family: "openai", score: 0.7, probability: 1 - prob },
        ],
      });
      const samples = Array.from({ length: count }, (_, idx) => ({
        index: idx,
        state: "complete",
        count: 300,
        expected_count: 300,
        parsedText: "10 20 30",
      }));
      return {
        builtAt: "2026-12-20T00:00:00Z",
        bankSource: "cache",
        sourceMode: cfg.sourceMode,
        providerId: cfg.providerId || "",
        providerName: cfg.providerName || "",
        magpieModelId: cfg.magpieModelId || "",
        accountPin: cfg.accountPin || "",
        accountLabel: cfg.accountLabel || "",
        credentialId: cfg.credentialId || "",
        credentialLabel: cfg.credentialLabel || "",
        routedAccount: cfg.accountPin || null,
        baseUrl: cfg.baseUrl || "http://127.0.0.1:3425/v1",
        claimedModel: cfg.claimedModel || cfg.model,
        claimedDisplayName: cfg.claimedDisplayName || cfg.model,
        api: cfg.api,
        effort: "",
        serviceTier: "",
        durationMs: 80,
        usage: null,
        samples,
        analysis,
        verdict: evaluateVerdict(cfg.claimedModel || cfg.model, analysis, samples, {
          claimedDisplayName: cfg.claimedDisplayName || "",
        }),
        error: null,
      };
    };

    const runDetectionImpl = async (cfg) => {
      detectCalls.push({
        accountPin: cfg.accountPin,
        credentialId: cfg.credentialId,
        apiKey: cfg.apiKey,
        count: cfg.count,
      });
      // a1 matches on round 1 -> fast_pass! a2 returns downgraded on round 1 -> escalates to 3 rounds!
      const pred = cfg.accountPin === "chatgpt/a2" ? "gpt-4o-mini" : "gpt-6.3-astra";
      return makeResult(cfg, pred, cfg.count);
    };

    const runSingleSampleImpl = async (cfg, { index }) => {
      retryCalls.push({ accountPin: cfg.accountPin, index });
      return {
        sample: {
          index,
          state: "complete",
          count: 300,
          expected_count: 300,
          parsedText: "10 20 30",
        },
      };
    };

    const scoreSamplesImpl = async (cfg, samples) => {
      scoredCalls.push({ accountPin: cfg.accountPin, count: samples.length });
      return makeResult(cfg, "gpt-4o-mini", samples.length, 0.91);
    };

    const toasts = [];
    const jobs = createJobManager({
      store,
      runDetectionImpl,
      notifyImpl: (n) => {
        toasts.push(n);
        return { sent: true };
      },
    });
    const scheduler = createScheduler({
      store,
      jobs,
      runDetectionImpl,
      runSingleSampleImpl,
      scoreSamplesImpl,
      fetchCatalogImpl: async () => fakeCatalog,
      jitterRangeMs: [0, 0],
      sameProviderJitterRangeMs: [0, 0],
    });
    const server = createLoopbackServer({
      port: 0,
      store,
      jobs,
      scheduler,
      fetchCatalogImpl: async () => fakeCatalog,
    });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: server.token };

    // Create Magpie all_enabled target with adaptive_1_to_3
    const createMagpie = await localFetch(`${base}/api/targets`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "chatgpt",
        providerName: "ChatGPT",
        magpieModelId: "chatgpt/gpt-6.3-astra",
        model: "gpt-6.3-astra",
        claimedDisplayName: "GPT 6.3 Astra",
        accountMode: "all_enabled",
        includeDisabledAccounts: false,
        sampleStrategy: "adaptive_1_to_3",
        intervalHours: 12,
        enabled: true,
      }),
    });
    expect(createMagpie.status).toBe(201);
    const magpieTarget = (await createMagpie.json()).target;
    expect(magpieTarget.accountMode).toBe("all_enabled");
    expect(magpieTarget.sampleStrategy).toBe("adaptive_1_to_3");

    // Create external multi-credential target (2 enabled, 1 disabled)
    const createExt = await localFetch(`${base}/api/targets`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourceMode: "external",
        alias: "Multi Relay",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-6.3-astra",
        credentialMode: "multi",
        credentials: [
          { id: "c1", label: "Key One", enabled: true, auth: { type: "env", envVar: "TEST_MULTI_KEY_1" } },
          { id: "c2", label: "Key Two", enabled: true, auth: { type: "env", envVar: "TEST_MULTI_KEY_2" } },
          { id: "c3", label: "Key Off", enabled: false, auth: { type: "env", envVar: "TEST_MULTI_KEY_1" } },
        ],
        intervalHours: 12,
        enabled: true,
      }),
    });
    expect(createExt.status).toBe(201);
    const extTarget = (await createExt.json()).target;
    expect(extTarget.credentialMode).toBe("multi");
    expect(extTarget.credentials.length).toBe(3);

    // Enable scheduler & check dueRunItems -> 2 enabled chatgpt accounts + 2 enabled external keys = 4 items
    store.saveState({ schedulerEnabled: true });
    const dueItems = await scheduler.dueRunItems();
    expect(dueItems.length).toBe(4);
    expect(dueItems.map((x) => x.accountKey)).toEqual(["chatgpt/a1", "chatgpt/a2", "c1", "c2"]);

    await scheduler.runBatch(dueItems, "scheduled");

    // a1 fast-passed in 1 round (no retry calls), a2 escalated to 3 rounds (retry indices 1 & 2 + scoreSamples)
    expect(detectCalls.find((c) => c.accountPin === "chatgpt/a1").count).toBe(1);
    expect(detectCalls.find((c) => c.accountPin === "chatgpt/a2").count).toBe(1);
    expect(retryCalls).toEqual([
      { accountPin: "chatgpt/a2", index: 1 },
      { accountPin: "chatgpt/a2", index: 2 },
    ]);
    expect(scoredCalls).toEqual([{ accountPin: "chatgpt/a2", count: 3 }]);

    // External multi-key resolved distinct API keys
    expect(detectCalls.find((c) => c.credentialId === "c1").apiKey).toBe("sk-env-multi-1");
    expect(detectCalls.find((c) => c.credentialId === "c2").apiKey).toBe("sk-env-multi-2");

    // Toast fired for chatgpt/a2 and includes account label "Team Beta"
    expect(toasts.length).toBe(1);
    expect(toasts[0].body).toContain("Team Beta");

    // GET /api/targets returns per-account accountRuns
    const tgtResp = await (await localFetch(`${base}/api/targets`, { headers })).json();
    const gotMagpie = tgtResp.targets.find((t) => t.id === magpieTarget.id);
    expect(gotMagpie.accountRuns["chatgpt/a1"].lastAdaptiveStage).toBe("fast_pass");
    expect(gotMagpie.accountRuns["chatgpt/a2"].lastAdaptiveStage).toBe("escalated_3");
    expect(gotMagpie.accountRuns["chatgpt/a2"].lastVerdict).toBe("family_mismatch");

    // Single-account manual run via POST /api/schedule/run-all with { targetId, accountKey } (even for disabled a3!)
    const prevDetectCount = detectCalls.length;
    const singleAccRes = await localFetch(`${base}/api/schedule/run-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetId: magpieTarget.id, accountKey: "chatgpt/a3" }),
    });
    expect(singleAccRes.status).toBe(202);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const cur = await (await localFetch(`${base}/api/jobs/current`, { headers })).json();
      if (!cur.autoJob || cur.autoJob.status !== "running") {
        if (detectCalls.length > prevDetectCount) break;
      }
    }
    expect(detectCalls[detectCalls.length - 1].accountPin).toBe("chatgpt/a3");

    // Deleting target cleans up all targetId::* account lastRuns
    const delRes = await localFetch(`${base}/api/targets/${magpieTarget.id}`, { method: "DELETE", headers });
    expect(delRes.status).toBe(200);
    expect(store.getTargetAccountRuns(magpieTarget.id)).toEqual({});

    delete process.env.TEST_MULTI_KEY_1;
    delete process.env.TEST_MULTI_KEY_2;
    jobs.stopAll();
    scheduler.stop();
  });

  test("history previous comparison and anomaly cooldown dedup are strictly isolated per account/key", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });

    // Interleave runs for Account A and Account B under the same target
    store.appendResult({
      source: "auto",
      targetId: "tgt-1",
      providerName: "ChatGPT",
      accountPin: "chatgpt/a1",
      accountLabel: "Team #1",
      claimedModel: "gpt-6.3-astra",
      verdict: { code: "match", severity: "ok" },
      analysis: { prediction: "gpt-6.3-astra", prediction_name: "GPT 6.3 Astra", probability: 0.96 },
    });
    store.appendResult({
      source: "auto",
      targetId: "tgt-1",
      providerName: "ChatGPT",
      accountPin: "chatgpt/a2",
      accountLabel: "Team #2",
      claimedModel: "gpt-6.3-astra",
      verdict: { code: "family_mismatch", severity: "warn" },
      analysis: { prediction: "gpt-4o-mini", prediction_name: "GPT-4o mini", probability: 0.89 },
    });
    store.appendResult({
      source: "auto",
      targetId: "tgt-1",
      providerName: "ChatGPT",
      accountPin: "chatgpt/a1",
      accountLabel: "Team #1",
      claimedModel: "gpt-6.3-astra",
      verdict: { code: "match", severity: "ok" },
      analysis: { prediction: "gpt-6.3-astra", prediction_name: "GPT 6.3 Astra", probability: 0.95 },
    });

    // Latest run for a1 must compare against a1's previous run (match), NOT a2's run (family_mismatch)
    const histA1 = store.listHistory({ accountKey: "chatgpt/a1" });
    expect(histA1.total).toBe(2);
    expect(histA1.items[0].previous.verdictCode).toBe("match");
    expect(histA1.items[0].previous.prediction).toBe("gpt-6.3-astra");

    const histA2 = store.listHistory({ accountKey: "chatgpt/a2" });
    expect(histA2.total).toBe(1);
    expect(histA2.items[0].previous).toBeNull();

    // Alert cooldown dedup: Account A alert does NOT suppress Account B alert
    const dedupStore = {};
    const sentTitles = [];
    const now = Date.parse("2026-12-21T10:00:00Z");
    const recA = {
      source: "auto",
      targetId: "tgt-1",
      providerName: "ChatGPT",
      accountPin: "chatgpt/a1",
      accountLabel: "Team #1",
      claimedModel: "gpt-6.3-astra",
      verdict: { code: "family_mismatch", severity: "warn", topModel: "gpt-4o-mini", topModelName: "GPT-4o mini", probability: 0.88 },
    };
    const recB = {
      ...recA,
      accountPin: "chatgpt/a2",
      accountLabel: "Team #2",
    };

    const r1 = await notifyIfAnomaly(recA, {
      dedupEnabled: true,
      alertCooldownMinutes: 60,
      alertDedup: dedupStore,
      nowMs: now,
      onAlertSent: (k, info) => {
        dedupStore[k] = info;
      },
      notifyImpl: (n) => {
        sentTitles.push(n.body);
        return { sent: true };
      },
    });
    expect(r1.notified).toBe(true);
    expect(r1.suppressed).toBe(false);

    // Same account A within cooldown -> suppressed
    const r2 = await notifyIfAnomaly(recA, {
      dedupEnabled: true,
      alertCooldownMinutes: 60,
      alertDedup: dedupStore,
      nowMs: now + 60_000,
      notifyImpl: (n) => {
        sentTitles.push(n.body);
        return { sent: true };
      },
    });
    expect(r2.suppressed).toBe(true);

    // Different account B within cooldown -> NOT suppressed!
    const r3 = await notifyIfAnomaly(recB, {
      dedupEnabled: true,
      alertCooldownMinutes: 60,
      alertDedup: dedupStore,
      nowMs: now + 60_000,
      onAlertSent: (k, info) => {
        dedupStore[k] = info;
      },
      notifyImpl: (n) => {
        sentTitles.push(n.body);
        return { sent: true };
      },
    });
    expect(r3.notified).toBe(true);
    expect(r3.suppressed).toBe(false);
    expect(sentTitles[0]).toContain("Team #1");
    expect(sentTitles[1]).toContain("Team #2");

    // Webhook payload includes accountPin and accountLabel
    const hookPayload = buildWebhookPayload("https://hooks.example.com/alert", {
      title: "alert",
      body: "msg",
      record: recB,
    });
    expect(hookPayload.target.accountPin).toBe("chatgpt/a2");
    expect(hookPayload.target.accountLabel).toBe("Team #2");
  });

  test("external multi-key DPAPI preserves saved cipher on blank edit, never leaks cipher, and manual batch cancels cleanly", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });

    let blockSecond;
    const secondStarted = new Promise((r) => {
      blockSecond = r;
    });
    let releaseSecond;
    const runDetectionImpl = async (cfg, opts) => {
      if (cfg.accountPin === "chatgpt/slow") {
        blockSecond();
        await new Promise((resolve) => {
          releaseSecond = resolve;
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("cancelled");
      }
      return {
        builtAt: "2026-12-20T00:00:00Z",
        bankSource: "cache",
        sourceMode: cfg.sourceMode,
        providerId: cfg.providerId || "",
        providerName: cfg.providerName || "",
        magpieModelId: cfg.magpieModelId || "",
        accountPin: cfg.accountPin || "",
        accountLabel: cfg.accountLabel || "",
        baseUrl: cfg.baseUrl || "http://127.0.0.1:3425/v1",
        claimedModel: cfg.claimedModel || cfg.model,
        claimedDisplayName: cfg.claimedDisplayName || cfg.model,
        api: cfg.api,
        effort: "",
        serviceTier: "",
        durationMs: 20,
        usage: null,
        samples: [{ index: 0, state: "complete", count: 300, expected_count: 300, parsedText: "1 2" }],
        analysis: makeAnalysis({ prediction: "gpt-5", prediction_name: "GPT-5" }),
        verdict: { code: "match", severity: "ok", probability: 0.95 },
        error: null,
      };
    };

    const jobs = createJobManager({ store, runDetectionImpl, notifyImpl: () => ({ sent: false }) });
    const scheduler = createScheduler({ store, jobs, runDetectionImpl });
    const server = createLoopbackServer({ port: 0, store, jobs, scheduler });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: server.token };

    // 1. Test DPAPI multi-credential create + blank edit preserving cipher (Windows) or env fallback
    if (isDpapiSupported()) {
      const createRes = await localFetch(`${base}/api/targets`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          sourceMode: "external",
          alias: "DPAPI Multi",
          baseUrl: "https://relay.example.com/v1",
          model: "gpt-5",
          credentialMode: "multi",
          credentials: [
            { id: "dp1", label: "Key A", enabled: true, auth: { type: "dpapi", apiKey: "sk-dpapi-secret-1" } },
          ],
          intervalHours: 12,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()).target;
      expect(JSON.stringify(created)).not.toContain("sk-dpapi-secret-1");
      expect(JSON.stringify(created)).not.toContain("cipher");
      expect(created.credentials[0].auth).toEqual({ type: "dpapi", configured: true });

      const storedBefore = store.getTarget(created.id);
      const savedCipher = storedBefore.credentials[0].auth.cipher;
      expect(savedCipher).toBeTruthy();

      // Update label while leaving apiKey blank -> cipher must be preserved!
      const editRes = await localFetch(`${base}/api/targets/${created.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          credentialMode: "multi",
          credentials: [
            { id: "dp1", label: "Key A Renamed", enabled: true, auth: { type: "dpapi" } },
          ],
        }),
      });
      expect(editRes.status).toBe(200);
      const storedAfter = store.getTarget(created.id);
      expect(storedAfter.credentials[0].label).toBe("Key A Renamed");
      expect(storedAfter.credentials[0].auth.cipher).toBe(savedCipher);
    }

    // 2. Test manual batch cancel stops remaining queued items cleanly
    const startRes = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "chatgpt",
        providerName: "ChatGPT",
        magpieModelId: "chatgpt/gpt-5",
        model: "chatgpt/gpt-5",
        accounts: [
          { pin: "chatgpt/fast", label: "Fast" },
          { pin: "chatgpt/slow", label: "Slow" },
          { pin: "chatgpt/never", label: "Never" },
        ],
        _batchJitterMs: 0,
      }),
    });
    expect(startRes.status).toBe(202);
    await secondStarted;

    const cancelRes = await localFetch(`${base}/api/detect/cancel`, { method: "POST", headers });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).cancelled).toBe(true);
    releaseSecond?.();

    let snap;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 15));
      snap = await (await localFetch(`${base}/api/jobs/current`, { headers })).json();
      if (snap.manualJob?.status !== "running") break;
    }
    expect(snap.manualJob.status).toBe("cancelled");
    expect(snap.manualJob.batchItems[0].status).toBe("done");
    expect(snap.manualJob.batchItems[1].status).toBe("cancelled");
    expect(snap.manualJob.batchItems[2].status).toBe("cancelled");

    jobs.stopAll();
    scheduler.stop();
  });

  test("supports custom polling interval hours (0.5h..720h) for default schedule and follow-default/custom targets", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const jobs = createJobManager({ store, notifyImpl: () => ({ sent: false }) });
    let fakeNow = Date.parse("2026-12-21T00:00:00Z");
    const scheduler = createScheduler({ store, jobs, nowFn: () => fakeNow });
    const server = createLoopbackServer({ port: 0, store, jobs, scheduler });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "content-type": "application/json", [TOKEN_HEADER]: server.token };

    // Out-of-range interval rejected
    const badRes = await localFetch(`${base}/api/schedule`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ defaultIntervalHours: 0.1 }),
    });
    expect(badRes.status).toBe(400);

    // Custom default interval (3h) accepted
    const okSch = await localFetch(`${base}/api/schedule`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ schedulerEnabled: true, defaultIntervalHours: 3 }),
    });
    expect(okSch.status).toBe(200);
    expect((await okSch.json()).defaultIntervalHours).toBe(3);

    // Target 1 follows default (intervalHours: null); Target 2 uses custom 1.5h
    const t1 = (
      await (
        await localFetch(`${base}/api/targets`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            sourceMode: "magpie",
            providerId: "chatgpt",
            providerName: "ChatGPT",
            magpieModelId: "chatgpt/gpt-5",
            model: "gpt-5",
            intervalHours: null,
          }),
        })
      ).json()
    ).target;
    expect(t1.intervalHours).toBeNull();

    const t2 = (
      await (
        await localFetch(`${base}/api/targets`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            sourceMode: "magpie",
            providerId: "chatgpt",
            providerName: "ChatGPT",
            magpieModelId: "chatgpt/gpt-5-mini",
            model: "gpt-5-mini",
            intervalHours: 1.5,
          }),
        })
      ).json()
    ).target;
    expect(t2.intervalHours).toBe(1.5);

    // Record both ran at t=0
    store.recordTargetRun(t1.id, { lastRunAt: new Date(fakeNow).toISOString(), lastStatus: "done" });
    store.recordTargetRun(t2.id, { lastRunAt: new Date(fakeNow).toISOString(), lastStatus: "done" });

    // At +1h: neither is due
    fakeNow += 1 * 3600_000;
    expect((await scheduler.dueRunItems()).map((x) => x.target.id)).toEqual([]);

    // At +2h: only t2 (1.5h) is due
    fakeNow += 1 * 3600_000;
    expect((await scheduler.dueRunItems()).map((x) => x.target.id)).toEqual([t2.id]);

    // At +3h: both t1 (follows default 3h) and t2 are due
    fakeNow += 1 * 3600_000;
    expect((await scheduler.dueRunItems()).map((x) => x.target.id)).toEqual([t1.id, t2.id]);

    jobs.stopAll();
    scheduler.stop();
  });

  test("manual schedule runs bypass cooldown dedup while background scheduled ticks enforce cooldown", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    const toasts = [];
    const fakeDetect = async (cfg) => {
      const analysis = makeAnalysis({
        prediction: "gpt-4o-mini",
        prediction_name: "GPT-4o mini",
        family_prediction: "openai",
        family_prediction_name: "OpenAI",
        probability: 0.95,
        results: [
          { model: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", family: "openai", score: 0.5, probability: 0.05 },
          { model: "gpt-4o-mini", display_name: "GPT-4o mini", family: "openai", score: 1.0, probability: 0.95 },
        ],
      });
      return {
        builtAt: "2026-12-20T00:00:00Z",
        bankSource: "cache",
        sourceMode: cfg.sourceMode,
        providerId: cfg.providerId || "",
        providerName: cfg.providerName || "",
        magpieModelId: cfg.magpieModelId || "",
        accountPin: cfg.accountPin || "",
        accountLabel: cfg.accountLabel || "",
        baseUrl: cfg.baseUrl || "http://127.0.0.1:3425/v1",
        claimedModel: cfg.claimedModel || cfg.model,
        claimedDisplayName: cfg.claimedDisplayName || cfg.model,
        api: cfg.api,
        effort: "",
        serviceTier: "",
        durationMs: 20,
        usage: null,
        samples: [{ index: 0, state: "complete", count: 300, expected_count: 300, parsedText: "1 2" }],
        analysis,
        verdict: evaluateVerdict(cfg.claimedModel || cfg.model, analysis, [], {
          claimedDisplayName: cfg.claimedDisplayName || "",
        }),
        error: null,
      };
    };

    const jobs = createJobManager({
      store,
      runDetectionImpl: fakeDetect,
      notifyImpl: (n) => {
        toasts.push(n);
        return { sent: true };
      },
    });
    const scheduler = createScheduler({
      store,
      jobs,
      runDetectionImpl: fakeDetect,
      jitterRangeMs: [0, 0],
      sameProviderJitterRangeMs: [0, 0],
    });
    const t = store.upsertTarget({
      alias: "ChatGPT Astra",
      sourceMode: "magpie",
      providerId: "chatgpt",
      providerName: "ChatGPT",
      magpieModelId: "chatgpt/gpt-6.3-astra",
      model: "gpt-6.3-astra",
      api: "responses",
      intervalHours: 6,
      enabled: true,
      auth: { type: "magpie" },
    });

    // 1st background scheduled run -> notifies & starts 60-min cooldown
    await scheduler.runBatch([t], "scheduled");
    expect(toasts.length).toBe(1);

    // 2nd background scheduled run within cooldown -> suppressed
    await scheduler.runBatch([t], "scheduled");
    expect(toasts.length).toBe(1);

    // Manual "Run All" / "Run Now" from schedule tab within cooldown -> MUST notify!
    await scheduler.runBatch([t], "manual_all");
    expect(toasts.length).toBe(2);

    await scheduler.runBatch([t], "manual_target");
    expect(toasts.length).toBe(3);

    jobs.stopAll();
    scheduler.stop();
  });

  test("server security & API validation regressions (403 codes, reverse proxy origin/CSP, detect baseUrl, magpie gemini, PUT transitions, multi-cred targetId, open-link error guard)", async () => {
    const dir = makeTempDir();
    const store = createStore({ dataDir: dir });
    process.env.TEST_MC_DISABLED = "sk-disabled-first";
    process.env.TEST_MC_ENABLED = "sk-enabled-second";

    const probeCalls = [];
    let manualStarts = 0;
    let manualBatchStarts = 0;
    const detectSeen = [];

    const jobs = createJobManager({
      store,
      notifyImpl: () => ({ sent: false }),
      runDetectionImpl: async (cfg) => {
        detectSeen.push(cfg);
        return {
          sourceMode: cfg.sourceMode,
          baseUrl: cfg.baseUrl,
          claimedModel: cfg.model,
          api: cfg.api,
          durationMs: 10,
          samples: [{ index: 0, state: "complete", count: 300, expected_count: 300, parsedText: "1 2 3" }],
          analysis: makeAnalysis(),
          verdict: { code: "match", severity: "ok", probability: 0.95 },
          error: null,
        };
      },
    });
    const origStart = jobs.startManualJob.bind(jobs);
    const origBatchStart = jobs.startManualBatchJob.bind(jobs);
    jobs.startManualJob = (...args) => {
      manualStarts++;
      return origStart(...args);
    };
    jobs.startManualBatchJob = (...args) => {
      manualBatchStarts++;
      return origBatchStart(...args);
    };

    const scheduler = createScheduler({ store, jobs });
    const server = createLoopbackServer({
      port: 0,
      store,
      jobs,
      scheduler,
      getGatewayUrl: () => "https://127.0.0.1:9443",
      probeProtocolImpl: async (cfg) => {
        probeCalls.push(cfg);
        return { ok: true, detectedApi: "chat_completions", attempts: [] };
      },
    });
    server.start();
    activeServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const authHeaders = { [TOKEN_HEADER]: server.token, "content-type": "application/json" };

    // 1. 403 JSON contract: invalid_token vs origin_forbidden
    const badTok = await localFetch(`${base}/api/health`, { headers: { [TOKEN_HEADER]: "wrong-token" } });
    expect(badTok.status).toBe(403);
    expect(await badTok.json()).toEqual({ error: "Forbidden", code: "invalid_token" });

    const badOrig = await localFetch(`${base}/api/health`, {
      headers: { [TOKEN_HEADER]: server.token, origin: "https://evil.example" },
    });
    expect(badOrig.status).toBe(403);
    expect(badOrig.headers.get("access-control-allow-origin")).toBeNull();
    expect(await badOrig.json()).toEqual({ error: "Origin forbidden", code: "origin_forbidden" });

    // Cross-site request with spoofed forwarded host or referer must stay blocked
    const spoofedFwd = await localFetch(`${base}/api/health`, {
      headers: {
        [TOKEN_HEADER]: server.token,
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(spoofedFwd.status).toBe(403);
    expect((await spoofedFwd.json()).code).toBe("origin_forbidden");

    const spoofedRef = await localFetch(`${base}/api/health`, {
      headers: {
        [TOKEN_HEADER]: server.token,
        origin: "https://evil.example",
        referer: "https://evil.example/_magpie/service/magpie-fingerprint/workbench",
      },
    });
    expect(spoofedRef.status).toBe(403);
    expect((await spoofedRef.json()).code).toBe("origin_forbidden");

    // Configured loopback gateway origin is allowed by originOK and included in CSP frame-ancestors without bare *
    const gwOk = await localFetch(`${base}/api/health`, {
      headers: { [TOKEN_HEADER]: server.token, origin: "https://127.0.0.1:9443" },
    });
    expect(gwOk.status).toBe(200);

    const wbRes = await localFetch(`${base}/workbench`);
    const csp = wbRes.headers.get("content-security-policy") || "";
    expect(csp).toContain("https://127.0.0.1:9443");
    expect(csp.split(/\s+/)).not.toContain("*");

    // Safe reverse-proxied same-origin requests (X-Forwarded-Host match OR Sec-Fetch-Site: same-origin + /_magpie/service/ Referer)
    const proxyFwdOk = await localFetch(`${base}/api/health`, {
      headers: {
        [TOKEN_HEADER]: server.token,
        origin: "https://magpie.remote.example",
        "x-forwarded-host": "magpie.remote.example",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(proxyFwdOk.status).toBe(200);

    const proxyRefOk = await localFetch(`${base}/api/health`, {
      headers: {
        [TOKEN_HEADER]: server.token,
        origin: "https://magpie.remote.example",
        "sec-fetch-site": "same-origin",
        referer: "https://magpie.remote.example/_magpie/service/magpie-fingerprint/workbench",
      },
    });
    expect(proxyRefOk.status).toBe(200);

    // 2. POST /api/detect synchronously pre-validates external baseUrl (single & batch) BEFORE starting jobs
    const badSingleDetect = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sourceMode: "external",
        baseUrl: "https://user:secret@relay.example.com/v1",
        apiKey: "sk-123",
        model: "gpt-5",
      }),
    });
    expect(badSingleDetect.status).toBe(400);
    expect(manualStarts).toBe(0);

    const badBatchDetect = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sourceMode: "external",
        baseUrl: "https://user:secret@relay.example.com/v1",
        keys: [
          { label: "K1", apiKey: "sk-1" },
          { label: "K2", apiKey: "sk-2" },
        ],
        model: "gpt-5",
      }),
    });
    expect(badBatchDetect.status).toBe(400);
    expect(manualBatchStarts).toBe(0);
    expect(jobs.snapshot().manualJob).toBeNull();

    // 3. Disallow gemini for Magpie targets at save time (POST & PUT)
    const badMagpiePost = await localFetch(`${base}/api/targets`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "google",
        magpieModelId: "google/gemini-2.5-pro",
        model: "gemini-2.5-pro",
        api: "gemini",
      }),
    });
    expect(badMagpiePost.status).toBe(400);
    expect((await badMagpiePost.json()).error).toBe(
      "Magpie gateway models use chat_completions, responses, or messages",
    );

    const createdMagpie = (
      await (
        await localFetch(`${base}/api/targets`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sourceMode: "magpie",
            providerId: "openai",
            providerName: "OpenAI Display",
            magpieModelId: "openai/gpt-5",
            model: "gpt-5",
            api: "responses",
          }),
        })
      ).json()
    ).target;

    const badMagpiePut = await localFetch(`${base}/api/targets/${createdMagpie.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ api: "gemini" }),
    });
    expect(badMagpiePut.status).toBe(400);
    expect((await badMagpiePut.json()).error).toBe(
      "Magpie gateway models use chat_completions, responses, or messages",
    );

    // 4a. PUT magpie -> external MUST require explicit baseUrl (never inherit gateway baseUrl)
    const switchNoUrl = await localFetch(`${base}/api/targets/${createdMagpie.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        sourceMode: "external",
        model: "gpt-5",
        auth: { type: "env", envVar: "TEST_MC_ENABLED" },
      }),
    });
    expect(switchNoUrl.status).toBe(400);

    // 4b. PUT magpie target to different providerId without providerName resets stale providerName
    const switchProviderRes = await localFetch(`${base}/api/targets/${createdMagpie.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        sourceMode: "magpie",
        providerId: "anthropic",
        magpieModelId: "anthropic/claude-opus-4-5",
        api: "messages",
      }),
    });
    expect(switchProviderRes.status).toBe(200);
    const updatedMagpie = (await switchProviderRes.json()).target;
    expect(updatedMagpie.providerId).toBe("anthropic");
    expect(updatedMagpie.providerName).toBe("anthropic");

    // 4c. Multi-credential targetId resolution in /api/probe and /api/detect
    const multiTarget = (
      await (
        await localFetch(`${base}/api/targets`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sourceMode: "external",
            alias: "Multi Pool",
            baseUrl: "https://relay.example.com/v1",
            model: "gpt-5",
            credentialMode: "multi",
            credentials: [
              { id: "c-disabled", label: "Disabled First", enabled: false, auth: { type: "env", envVar: "TEST_MC_DISABLED" } },
              { id: "c-enabled", label: "Enabled Second", enabled: true, auth: { type: "env", envVar: "TEST_MC_ENABLED" } },
            ],
          }),
        })
      ).json()
    ).target;

    // Without credentialId -> picks first ENABLED credential (c-enabled), not disabled credentials[0]
    const probeAuto = await localFetch(`${base}/api/probe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ targetId: multiTarget.id, baseUrl: "https://relay.example.com/v1", model: "gpt-5" }),
    });
    expect(probeAuto.status).toBe(200);
    expect(probeCalls[0].apiKey).toBe("sk-enabled-second");

    // With explicit credentialId -> resolves that exact credential
    const probeExplicit = await localFetch(`${base}/api/probe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        targetId: multiTarget.id,
        credentialId: "c-disabled",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-5",
      }),
    });
    expect(probeExplicit.status).toBe(200);
    expect(probeCalls[1].apiKey).toBe("sk-disabled-first");

    // Unknown credentialId -> 404
    const probeMissing = await localFetch(`${base}/api/probe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        targetId: multiTarget.id,
        credentialId: "non-existent",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-5",
      }),
    });
    expect(probeMissing.status).toBe(404);

    // POST /api/detect with multi-credential targetId picks first enabled credential by default
    const detectAuto = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ targetId: multiTarget.id, baseUrl: "https://relay.example.com/v1", model: "gpt-5" }),
    });
    expect(detectAuto.status).toBe(202);
    for (let i = 0; i < 40 && jobs.snapshot().manualJob?.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(detectSeen[0].apiKey).toBe("sk-enabled-second");
    expect(detectSeen[0].credentialId).toBe("c-enabled");

    // POST /api/detect with missing credentialId -> 404
    const detectMissing = await localFetch(`${base}/api/detect`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        targetId: multiTarget.id,
        credentialId: "does-not-exist",
        baseUrl: "https://relay.example.com/v1",
        model: "gpt-5",
      }),
    });
    expect(detectMissing.status).toBe(404);

    // All-disabled multi-credential pool without explicit credentialId -> 400
    const allDisabled = (
      await (
        await localFetch(`${base}/api/targets`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sourceMode: "external",
            alias: "All Disabled",
            baseUrl: "https://relay.example.com/v1",
            model: "gpt-5",
            credentialMode: "multi",
            credentials: [
              { id: "off-1", label: "Off", enabled: false, auth: { type: "env", envVar: "TEST_MC_DISABLED" } },
            ],
          }),
        })
      ).json()
    ).target;
    const probeAllDisabled = await localFetch(`${base}/api/probe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ targetId: allDisabled.id, baseUrl: "https://relay.example.com/v1", model: "gpt-5" }),
    });
    expect(probeAllDisabled.status).toBe(400);

    // 5. defaultOpenExternalUrl attaches an error listener before unref so spawn errors don't crash Bun
    let unrefCalled = false;
    const fakeChild = new EventEmitter();
    fakeChild.unref = () => {
      unrefCalled = true;
    };
    const opened = defaultOpenExternalUrl("https://github.com/MyRemme/magpie-fingerprint", () => fakeChild);
    expect(opened.opened).toBe(true);
    expect(unrefCalled).toBe(true);
    expect(fakeChild.listenerCount("error")).toBeGreaterThan(0);
    expect(() => fakeChild.emit("error", new Error("ENOENT"))).not.toThrow();

    // 6. registry-entry.json reflects cross-platform desktop notifications, Webhook alerts, and Windows-only DPAPI
    const reg = JSON.parse(readFileSync(join(import.meta.dir, "..", "registry-entry.json"), "utf8"));
    expect(reg.summary.en).toContain("Windows-only DPAPI");
    expect(reg.summary.en).toContain("Windows/macOS/Linux");
    expect(reg.summary.en).toContain("Webhook");
    expect(reg.summary.zh).toContain("DPAPI");
    expect(reg.summary.zh).toContain("Windows/macOS/Linux");
    expect(reg.summary.zh).toContain("Webhook");

    delete process.env.TEST_MC_DISABLED;
    delete process.env.TEST_MC_ENABLED;
    jobs.stopAll();
    scheduler.stop();
  });
});
