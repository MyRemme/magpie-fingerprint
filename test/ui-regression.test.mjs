import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { evaluateVerdict } from "../lib/detect.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { createStore } from "../lib/store.mjs";
import {
  SUPPORTED_SERVICE_TIERS,
  candidateExplanation,
  classify403Response,
  endpointOrigin,
  enabledAccountPins,
  externalCredentials,
  filterSupportedServiceTiers,
  fmtPct,
  formatHistoryDiff,
  historyPath,
  parseBatchExternalKeys,
  planFreshTokenReload,
  refreshMessage,
  resolveEffectiveEffort,
  resolveSpecificTargetAccounts,
  resolveTargetDialogApi,
  sampleExplanation,
  sampleRoutingSummary,
  shouldApplyHelloProviderAction,
  syncCredentialOrigin,
  verdictExplanation,
} from "../ui/workbench-helpers.js";

describe("verdict and ranking explanations", () => {
  const base = "deepseek-v4.1-flash";
  const newest = base + "-1214";
  const older = base + "-1017";
  const results = [newest, older, base, "deepseek-pro", "other"].map(model => ({
    model, family: model === "other" ? "different" : "deepseek",
  }));
  function explain(claim, overrides = {}, cutoff, lang = "zh") {
    const analysis = {
      decision: "scored", prediction: newest, family_prediction: "deepseek",
      probability: 0.722, results, ...overrides,
    };
    const v = evaluateVerdict(claim, analysis, [], { minProbability: cutoff });
    return verdictExplanation(v, lang).join("\n");
  }

  test("uses the actual model relationship and separates a date from a change in model", () => {
    const dated = explain(base);
    for (const part of ["未指定日期", newest, "72.2% ≥ 50.0%", "相对匹配概率", "库外模型", "降级概率", "样本通过率"]) {
      expect(dated).toContain(part);
    }
    expect(explain(newest)).toContain("别名");
    expect(explain(older)).toContain("日期不同");
    expect(explain(older, { prediction: base })).toContain("无法确认具体版本");
    expect(explain("deepseek-pro")).toContain("同一家族");
    expect(explain("other")).toContain("不同家族");
    expect(explain("missing")).toContain("无法唯一匹配");
  });

  test("uses the saved cutoff, even for zero, exact ties and rounded percentages", () => {
    expect(explain(base, {}, 0.8)).toContain("72.2% < 80.0%");
    expect(explain(base, {}, 0.8)).toContain("低于本次判定门槛");
    expect(explain(base, {}, 0.722)).toContain("72.2% ≥ 72.2%");
    expect(explain(base, { probability: 0 }, 0)).toContain("0.0% ≥ 0.0%");
    expect(explain(base, { probability: 0.49999 })).toContain("实际值低于");
    const old = verdictExplanation({ code: "match", probability: 0.722 }, "zh").join(" ");
    expect(old).toContain("门槛未记录");
    expect(old).not.toContain("50.0%");
  });

  test("distinguishes a preliminary ranking, no ranking, and a missing calibration", () => {
    const missing = { probability: null };
    const partial = explain(base, { ...missing, decision: "partial" });
    expect(partial).toContain("需要 3 个有效样本");
    expect(partial).toContain("不等于 0%");
    expect(explain(base, { ...missing, decision: "unscorable" })).toContain("无法生成排名");
    expect(explain(base, missing)).toContain("本次有候选排名");
    expect(explain(base, { evidence: { insufficient: true } })).toContain("其他必要证据");
    expect(fmtPct(null)).toBe("—");
  });

  test("explains abnormal sequences, failures, and account routing errors independently", () => {
    const abnormal = explain(base, { decision: "not_model", probability: null });
    expect(abnormal).toContain("相邻数字");
    expect(abnormal).not.toContain("排名第一");
    expect(verdictExplanation(evaluateVerdict(base, null), "zh")[0]).toContain("错误信息");
    expect(verdictExplanation({ code: "error", reason: "routing_mismatch" }, "zh")[0]).toContain("指定账号");
  });

  test("explains ranking scores without treating them as probabilities", () => {
    const row = { probability: 0.722, score: 2.3334 };
    const [probability, score] = candidateExplanation(row, "zh");
    expect(probability).toContain("72.2%");
    expect(probability).toContain("小于 100%");
    expect(score).toContain("2.333 是原始排名分数");
    expect(candidateExplanation({ score: 0 }, "zh")[0]).toContain("没有可用的校准概率");
    expect(candidateExplanation(row, "en")[1]).toContain("raw ranking score");
    expect(explain(base, {}, 0.65, "en")).toContain("72.2% ≥ 65.0% (run cutoff)");
    expect(verdictExplanation({ code: "insufficient", reason: "decision_partial", usedOutputs: 1 }, "en").join(" ")).toContain("Valid samples 1");
  });
});

describe("sample status explanations", () => {
  test("the screenshot's 300/301 explains the single missing number and the SDK minimum", () => {
    const s = { state: "complete", count: 300, expected_count: 301, usage: { outputTokens: 2048 } };
    const why = sampleExplanation(s, "zh");
    for (const text of ["301", "300", "还差 1 个", "166", "未报告输出受限", "可参与评分"]) expect(why).toContain(text);
    expect(sampleExplanation(s, "en")).toContain("minimum of 166");
    expect(sampleExplanation({ ...s, count: 87, expected_count: 90 }, "zh")).toContain("80 个");
  });

  test("reaching the target takes precedence over a later limit", () => {
    const s = { state: "truncated", count: 294, expected_count: 294, output_limited: true, output_limit_reason: "length" };
    const why = sampleExplanation(s, "zh");
    expect(why).toContain("收齐");
    expect(why).toContain("294");
    expect(why).toContain("truncated");
    expect(why).toContain("仍有效");
    expect(sampleExplanation({ ...s, state: "complete" }, "zh")).not.toContain("truncated");
  });

  test("only confirmed limits show the upstream reason, retries depend on availability", () => {
    const s = { state: "failed", count: 90, expected_count: 300, output_limited: true };
    for (const reason of ["max_output_tokens", "MAX_TOKENS", "max_tokens", "length"]) {
      const limited = { ...s, output_limit_reason: reason };
      const why = sampleExplanation(limited, "zh", true);
      expect(why).toContain(reason);
      expect(why).toContain("不能参与评分");
      expect(why).toContain("重新尝试");
      expect(sampleExplanation(limited, "en")).toContain(reason);
      expect(sampleExplanation(limited, "zh")).not.toContain("重新尝试");
    }
    expect(sampleExplanation({ ...s, state: "complete", count: 200 }, "zh")).toContain("仍接受");
  });

  test("errors, cancellation and active states are not mistaken for short usable samples", () => {
    const s = { state: "failed", expected_count: 300, count: 112 };
    expect(sampleExplanation(s, "zh")).toContain("165 个");
    expect(sampleExplanation({ ...s, error: "Request timed out" }, "zh")).toContain("超时");
    expect(sampleExplanation({ ...s, error: "HTTP 503 private details" }, "en")).not.toContain("private details");
    const cancelled = { ...s, state: "cancelled", output_limited: true };
    expect(sampleExplanation(cancelled, "zh")).toContain("已取消");
    expect(sampleExplanation(cancelled, "en")).toContain("cancelled");
    for (const state of ["queued", "waiting", "streaming"]) expect(sampleExplanation({ ...s, state }, "zh")).toBe("");
  });
});

function batchForm(text, selected = "") {
  const controls = {
    "e-apikeys-batch": { value: text },
    "e-use-labels": { checked: false },
    "e-probe-key": { value: selected },
  };
  return (name) => {
    if (!(name in controls)) throw new Error("Read a hidden control " + name);
    return controls[name];
  };
}

describe("external credentials", () => {
  test("probe requires an explicit batch row and never reads the hidden single-key control", () => {
    const form = batchForm("demo-1\ndemo-2");
    expect(() => externalCredentials("batch", form, true)).toThrow("chooseProbeKey");
    form("e-probe-key").value = "1";
    expect(externalCredentials("batch", form, true)).toEqual({ apiKey: "demo-2" });
    expect(externalCredentials("batch", form).keys.map(k => k.apiKey)).toEqual(["demo-1", "demo-2"]);
    form("e-apikeys-batch").value = "demo-3";
    expect(() => externalCredentials("batch", form, true)).toThrow("chooseProbeKey");
    expect(externalCredentials("batch", form)).toEqual({ keys: [{ label: "Key #1", apiKey: "demo-3" }] });
    expect(externalCredentials("single", id => ({ value: id === "e-apikey" ? "demo-single" : "" }), true))
      .toEqual({ apiKey: "demo-single" });
  });

  test("changing origin clears existing keys and selection before a new probe", () => {
    const origin = endpointOrigin("https://test.invalid:443/v1");
    expect(origin).toBe(endpointOrigin("https://TEST.invalid/v2"));
    for (const value of ["https://b.invalid", "https://test.invalid:444", "http://test.invalid", ""]) {
      const fields = {
        "e-baseurl": { value }, "e-apikey": { value: "old-single" }, "e-apikeys-batch": { value: "old-batch" },
        "e-probe-key": { value: "0" }, "e-use-labels": { checked: true },
      };
      const form = name => fields[name];
      expect(syncCredentialOrigin(origin, form).cleared).toBe(true);
      expect(() => externalCredentials("single", form, true)).toThrow("needExternalKeys");
      expect(() => externalCredentials("batch", form, true)).toThrow("needExternalKeys");
      expect(form("e-use-labels").checked).toBe(false);
      form("e-apikeys-batch").value = "new-service-demo";
      expect(() => externalCredentials("batch", form, true)).toThrow("chooseProbeKey");
      form("e-probe-key").value = "0";
      expect(externalCredentials("batch", form, true)).toEqual({ apiKey: "new-service-demo" });
    }
  });

  test("keeps raw padding, permits explicit legacy labels and rejects ambiguous rows without echoing input", () => {
    expect(parseBatchExternalKeys("dGVzdA==\r\nYWJjZGU=\n\nBearer raw=token\nsk-demo==")).toEqual([
      { apiKey: "dGVzdA==", label: "Key #1" },
      { apiKey: "YWJjZGU=", label: "Key #2" },
      { apiKey: "raw=token", label: "Key #3" },
      { apiKey: "sk-demo==", label: "Key #4" },
    ]);
    expect(parseBatchExternalKeys("测试 = sk-demo==\ndGVzdA==", true)).toEqual([
      { apiKey: "sk-demo==", label: "测试" }, { apiKey: "dGVzdA==", label: "Key #2" },
    ]);
    expect(() => parseBatchExternalKeys("a=sk-demo")).toThrow(/^ambiguousKey$/);
    expect(() => parseBatchExternalKeys("test\nraw=token", true)).toThrow(/^ambiguousKey$/);
    expect(() => parseBatchExternalKeys("Bearer ")).toThrow(/^invalidKey$/);
  });

  test("padded keys stay out of results, export and alerts for successes and failures, even after reordering", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "magpie-ui-"));
    const store = createStore({ dataDir });
    const alerts = [];
    const capture = (msg) => { alerts.push(msg); return { sent: true }; };
    const jobs = createJobManager({
      store, notifyImpl: capture, webhookImpl: capture,
      runDetectionImpl: async ({ apiKey, sourceMode, credentialId, credentialLabel, claimedModel, baseUrl }) => {
        if (apiKey === "YWJjZGU=") throw new Error("mock upstream failure");
        return {
          sourceMode, credentialId, credentialLabel, claimedModel, baseUrl,
          analysis: { prediction: "other" }, verdict: { code: "mismatch" }, samples: [],
        };
      },
    });
    try {
      store.saveState({ notifyOnError: true, webhookEnabled: true, webhookUrl: "https://mock.invalid" });
      for (const list of ["dGVzdA==\nYWJjZGU=", "YWJjZGU=\ndGVzdA=="]) {
        jobs.startManualBatchJob({
          ...externalCredentials("batch", batchForm(list)), sourceMode: "external",
          baseUrl: "https://mock.invalid/v1", model: "demo", _batchJitterMs: 0,
        });
        for (let i = 0; i < 50 && jobs.snapshot().manualJob.status === "running"; i++) await Bun.sleep(5);
        expect(jobs.snapshot().manualJob.status).toBe("done");
      }
      const rows = store.listHistory().items;
      expect(rows.map(r => r.verdict.code)).toEqual(["mismatch", "error", "error", "mismatch"]);
      expect(new Set(rows.map(r => r.credentialId)).size).toBe(4);
      expect(rows.every(r => r.previous === null)).toBe(true);
      expect(alerts).toHaveLength(8);
      const outputs = [alerts, store.exportHistory(), readFileSync(store.resultsPath, "utf8"), jobs.snapshot()];
      expect(JSON.stringify(outputs)).not.toMatch(/dGVzdA|YWJjZGU/);
    } finally {
      jobs.stopAll();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("workbench views", () => {
  test("list, export, count and confirmed deletion share scoped filters, with no pagination on write", () => {
    const filters = { source: "auto", targetId: "demo", accountKey: "A+B & C" };
    for (const action of ["list", "export", "count", "delete"]) {
      const url = new URL(historyPath(filters, action, 115), "http://localhost");
      expect(url.pathname).toBe(action === "export" ? "/api/history/export" : "/api/history");
      for (const [key, value] of Object.entries(filters)) expect(url.searchParams.get(key)).toBe(value);
      expect(url.searchParams.get("limit")).toBe(action === "list" ? "100" : action === "count" ? "1" : null);
      expect(url.searchParams.get("expectedCount")).toBe(action === "delete" ? "115" : null);
    }
    expect(() => historyPath({}, "delete")).toThrow();
  });

  test("reports partial mismatch, missing values and mixed routes separately from the verdict", () => {
    const verdict = {
      code: "match", responseModelMismatch: true, responseModelStatus: "partial_mismatch",
      responseModels: ["A", "B"], responseModelCounts: { A: 1, B: 2 }, routedAccountMismatch: true,
      routedAccounts: ["a1", "a2"], routedAccountCounts: { a1: 1, a2: 1 }, routedAccountMissing: 1,
    };
    const { details, warnings } = sampleRoutingSummary(verdict, "zh", { pinned: true, magpie: true });
    expect(details[0]).toContain("A ×1 · B ×2");
    expect(details[1]).toContain("a1 ×1 · a2 ×1 · 未返回 ×1");
    expect(warnings[0]).toContain("部分样本");
    expect(warnings[1]).toContain("指定账号");
    expect(sampleRoutingSummary(verdict, "en").warnings[1]).toContain("different accounts");
    expect(sampleRoutingSummary({ routedAccountMissing: 3 }, "en").details).toEqual([]);
  });

  test("a failed refresh must not claim online success when reusing the previous bank", () => {
    const online = { builtAt: "2026-12-22T00:00:00Z", sourceKind: "online" };
    expect(refreshMessage(online, "zh").text).toContain("已联网加载参考库 2026-12-22");
    for (const sourceKind of ["online", "cache", "offline_dir"]) {
      const status = refreshMessage({ ...online, sourceKind, lastError: "offline" }, "zh");
      expect(status.tone).toBe("warn");
      expect(status.text).toContain("联网更新失败");
      expect(status.text).toContain("2026-12-22");
    }
  });
});

describe("workbench P0/P1/P2 regressions", () => {
  const workbenchJs = readFileSync(join(import.meta.dir, "..", "ui", "workbench.js"), "utf8");
  const workbenchHtml = readFileSync(join(import.meta.dir, "..", "ui", "workbench.html"), "utf8");
  const pageJs = readFileSync(join(import.meta.dir, "..", "page", "app.js"), "utf8");
  const pageHtml = readFileSync(join(import.meta.dir, "..", "page", "index.html"), "utf8");

  test("per-account checks select only enabled pins, even when all are disabled", () => {
    const accounts = [
      { pin: "p/first", on: true },
      { pin: "p/off", on: false },
      { pin: "p/last", on: true },
    ];
    expect([...enabledAccountPins(accounts)]).toEqual(["p/first", "p/last"]);
    expect(enabledAccountPins(accounts.map((a) => ({ ...a, on: false }))).size).toBe(0);
  });

  test("external mode never injects default effort:low unless explicitly overridden", () => {
    expect(resolveEffectiveEffort({ sourceMode: "external", quickThink: "low", overrideEffort: "", model: null })).toBeUndefined();
    expect(resolveEffectiveEffort({ sourceMode: "external", quickThink: "default", overrideEffort: "", model: null })).toBeUndefined();
    expect(resolveEffectiveEffort({ sourceMode: "external", quickThink: "low", overrideEffort: "high", model: null })).toBe("high");
    expect(resolveEffectiveEffort({ sourceMode: "magpie", quickThink: "low", overrideEffort: "", model: { reasoning: false } })).toBeUndefined();
    expect(
      resolveEffectiveEffort({
        sourceMode: "magpie",
        quickThink: "low",
        overrideEffort: "",
        model: { reasoning: true, reasoningLevels: ["none", "low", "high"] },
      }),
    ).toBe("none");
    expect(
      resolveEffectiveEffort({
        sourceMode: "magpie",
        quickThink: "low",
        overrideEffort: "",
        model: { reasoning: true, reasoningLevels: ["low", "medium", "high"] },
      }),
    ).toBe("low");
    expect(
      resolveEffectiveEffort({
        sourceMode: "magpie",
        quickThink: "default",
        overrideEffort: "",
        model: { reasoning: true, reasoningLevels: ["low", "high"] },
      }),
    ).toBeUndefined();
    expect(workbenchJs).toContain("renderAdvancedOverrideSelects(null, { resetValue: modeChanged })");
  });

  test("403 origin_forbidden never reloads and invalid_token enforces a per-session reload guard", () => {
    expect(classify403Response({ error: "Origin not allowed", code: "origin_forbidden" })).toEqual({
      code: "origin_forbidden",
      shouldReload: false,
      message: "Origin not allowed",
    });
    expect(classify403Response({ code: "origin_forbidden" })).toEqual({
      code: "origin_forbidden",
      shouldReload: false,
      message: "Forbidden (origin)",
    });
    expect(classify403Response({ error: "Invalid token", code: "invalid_token" })).toEqual({
      code: "invalid_token",
      shouldReload: true,
      message: "Invalid token",
    });
    expect(classify403Response({})).toEqual({
      code: "invalid_token",
      shouldReload: true,
      message: "Forbidden (403)",
    });

    const mem = new Map();
    const storage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
    };

    const first = planFreshTokenReload({
      href: "http://127.0.0.1:43881/workbench",
      tokenAccepted: true,
      storage,
      now: 100_000,
    });
    expect(first.reload).toBe(true);
    expect(first.nextHref).toContain("reauth=100000");

    // Even when GET /api/health flips tokenAccepted=true right after reload, a second 403 within 10s must NOT loop.
    const secondSameUrl = planFreshTokenReload({
      href: first.nextHref,
      tokenAccepted: true,
      storage,
      now: 102_000,
    });
    expect(secondSameUrl.reload).toBe(false);

    // Even if a reverse proxy stripped ?reauth from the URL, sessionStorage guard still blocks the loop.
    const secondStripped = planFreshTokenReload({
      href: "http://127.0.0.1:43881/workbench",
      tokenAccepted: true,
      storage,
      now: 103_000,
    });
    expect(secondStripped.reload).toBe(false);
    expect(secondStripped.reason).toBe("session_guard");

    // Even if sessionStorage is unavailable, the ?reauth timestamp window still blocks the loop.
    const secondNoStorage = planFreshTokenReload({
      href: first.nextHref,
      tokenAccepted: true,
      storage: null,
      now: 104_000,
    });
    expect(secondNoStorage.reload).toBe(false);
    expect(secondNoStorage.reason).toBe("window_guard");

    // If token was never accepted after ?reauth, stay blocked even after window expires.
    const unaccepted = planFreshTokenReload({
      href: first.nextHref,
      tokenAccepted: false,
      storage,
      now: 120_000,
    });
    expect(unaccepted.reload).toBe(false);
    expect(unaccepted.reason).toBe("already_reauthed_unaccepted");

    // Genuine server restart after the 10s window with tokenAccepted=true recovers cleanly.
    const recovered = planFreshTokenReload({
      href: first.nextHref,
      tokenAccepted: true,
      storage,
      now: 115_000,
    });
    expect(recovered.reload).toBe(true);
    expect(recovered.nextHref).toContain("reauth=115000");
  });

  test("serviceTiers filter handles strings and object entries while omitting default/unsupported values", () => {
    expect(filterSupportedServiceTiers(["default", "flex", "priority", "fast", "auto", "ultrafast", "FAST"])).toEqual([
      "flex",
      "fast",
      "ultrafast",
    ]);
    expect(filterSupportedServiceTiers(["default", "priority", "auto"])).toEqual([]);
    expect(
      filterSupportedServiceTiers([
        { id: "priority", name: "Fast", description: "2x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "" },
      ]),
    ).toEqual(["ultrafast"]);
    expect(
      filterSupportedServiceTiers([
        { id: "priority", name: "Fast", description: "2x speed" },
        { id: "auto", name: "Auto" },
        { id: {} },
        {},
        null,
      ]),
    ).toEqual([]);
    expect(
      filterSupportedServiceTiers([
        { id: "FAST", name: "Fast" },
        { id: "", tier: "flex" },
        { value: "ultrafast" },
        { id: "default" },
        { id: "ultrafast" },
      ]),
    ).toEqual(["fast", "flex", "ultrafast"]);
    expect(filterSupportedServiceTiers([])).toEqual(SUPPORTED_SERVICE_TIERS);
    expect(filterSupportedServiceTiers(undefined)).toEqual(SUPPORTED_SERVICE_TIERS);

    // Ensure workbench UI wires both #a-service-tier, #t-service-tier, and metadata badge through filterSupportedServiceTiers
    expect(workbenchJs).toContain("syncTargetServiceTierOptions(");
    expect(workbenchJs).toContain("filterSupportedServiceTiers(model.serviceTiers)");
    expect(workbenchHtml).toContain('<link rel="icon" type="image/svg+xml" href="./icon.svg">');
  });

  test("Magpie target dialog hides gemini and preserves recommendedApi on add", () => {
    expect(resolveTargetDialogApi({ item: null, mode: "magpie", currentApi: "responses" })).toBe("responses");
    expect(resolveTargetDialogApi({ item: null, mode: "magpie", recommendedApi: "messages" })).toBe("messages");
    expect(resolveTargetDialogApi({ item: null, mode: "magpie", recommendedApi: "gemini" })).toBe("chat_completions");
    expect(resolveTargetDialogApi({ item: { api: "gemini" }, mode: "magpie" })).toBe("chat_completions");
    expect(resolveTargetDialogApi({ item: { api: "messages" }, mode: "magpie" })).toBe("messages");
    expect(resolveTargetDialogApi({ item: { api: "gemini" }, mode: "external" })).toBe("gemini");
    expect(resolveTargetDialogApi({ item: null, mode: "external", currentApi: "responses" })).toBe("chat_completions");
    expect(workbenchJs).toContain("syncTargetApiOptionsForMode(mode)");
  });

  test("editing specific Magpie target preserves accountPins and labels when catalog accounts are unavailable", () => {
    const emptyCatalog = resolveSpecificTargetAccounts({
      catalogAccounts: [],
      selectedPins: ["pin-a", "pin-b"],
      savedLabels: { "pin-a": "Work A", "pin-b": "Work B" },
    });
    expect(emptyCatalog).toEqual({
      accountPins: ["pin-a", "pin-b"],
      accountLabels: { "pin-a": "Work A", "pin-b": "Work B" },
    });

    const partialCatalog = resolveSpecificTargetAccounts({
      catalogAccounts: [{ pin: "pin-a", label: "Work A (Fresh)" }],
      selectedPins: new Set(["pin-a", "pin-b"]),
      savedLabels: { "pin-a": "Work A (Old)", "pin-b": "Work B" },
    });
    expect(partialCatalog).toEqual({
      accountPins: ["pin-a", "pin-b"],
      accountLabels: { "pin-a": "Work A (Fresh)", "pin-b": "Work B" },
    });

    expect(resolveSpecificTargetAccounts({ catalogAccounts: [], selectedPins: [] }).accountPins).toEqual([]);
  });

  test("typing Base URL from scratch does not clear keys mid-typing, while committed origin changes still wipe keys", () => {
    const fields = {
      "e-baseurl": { value: "https://a" },
      "e-apikey": { value: "sk-demo-key" },
      "e-apikeys-batch": { value: "" },
      "e-probe-key": { value: "" },
      "e-use-labels": { checked: false },
    };
    const form = (name) => fields[name];
    // Before an origin is committed (previous === ""), committing initial URL does not clear entered keys.
    const initialCommit = syncCredentialOrigin("", form);
    expect(initialCommit.cleared).toBe(false);
    expect(fields["e-apikey"].value).toBe("sk-demo-key");

    // Once committed, changing to a different origin must still clear keys.
    fields["e-baseurl"].value = "https://other.invalid/v1";
    const changed = syncCredentialOrigin(initialCommit.origin, form);
    expect(changed.cleared).toBe(true);
    expect(fields["e-apikey"].value).toBe("");

    // Ensure Base URL inputs bind origin sync on change/blur rather than wiping mid-typing on input.
    expect(workbenchJs).toContain('$("e-baseurl").addEventListener("input", resetProbe);');
    expect(workbenchJs).toContain('$("e-baseurl").addEventListener("change",');
    expect(workbenchJs).toContain('$("e-baseurl").addEventListener("blur",');
    expect(workbenchJs).not.toContain('$("t-baseurl").addEventListener("input", syncTargetOrigin)');
    expect(workbenchJs).toContain('$("t-baseurl").addEventListener("change", syncTargetOrigin)');
    expect(workbenchJs).toContain('$("t-baseurl").addEventListener("blur", syncTargetOrigin)');
  });

  test("history diffTag avoids identical Model X -> Model X when only verdict or raw snapshot changed", () => {
    const fmt = (code) => ({ match: "Match", insufficient: "Insufficient", error: "Failed" }[code] || code || "?");

    const unchanged = formatHistoryDiff(
      {
        verdict: { code: "match" },
        analysis: { prediction: "claude-3-7", prediction_name: "Claude 3.7" },
        previous: { verdictCode: "match", prediction: "claude-3-7", predictionName: "Claude 3.7" },
      },
      "en",
      fmt,
    );
    expect(unchanged.changed).toBe(false);

    // Same prediction, verdict changed: show verdict transition instead of Claude 3.7 -> Claude 3.7
    const verdictOnly = formatHistoryDiff(
      {
        verdict: { code: "match" },
        analysis: { prediction: "claude-3-7", prediction_name: "Claude 3.7" },
        previous: { verdictCode: "insufficient", prediction: "claude-3-7", predictionName: "Claude 3.7" },
      },
      "en",
      fmt,
    );
    expect(verdictOnly.changed).toBe(true);
    expect(verdictOnly.text).toBe("Changed: Insufficient → Match");

    // Different raw model IDs sharing the same display name: show distinct raw model IDs
    const sameDisplayName = formatHistoryDiff(
      {
        verdict: { code: "version_mismatch" },
        analysis: { prediction: "deepseek-v4-1214", prediction_name: "DeepSeek V4" },
        previous: { verdictCode: "match", prediction: "deepseek-v4-1017", predictionName: "DeepSeek V4" },
      },
      "en",
      fmt,
    );
    expect(sameDisplayName.text).toBe("Changed: deepseek-v4-1017 → deepseek-v4-1214");

    // Error -> Match transition
    const fromError = formatHistoryDiff(
      {
        verdict: { code: "match" },
        analysis: { prediction: "gpt-5", prediction_name: "GPT-5" },
        previous: { verdictCode: "error", prediction: null, predictionName: null },
      },
      "en",
      fmt,
    );
    expect(fromError.text).toBe("Changed: Failed → GPT-5");
  });

  test("late host hello does not re-trigger an already-handled provider action", () => {
    expect(
      shouldApplyHelloProviderAction({
        pendingActionProvider: null,
        actionHandled: true,
        helloProvider: { id: "openai" },
      }),
    ).toBe(false);
    expect(
      shouldApplyHelloProviderAction({
        pendingActionProvider: { id: "openai" },
        actionHandled: false,
        helloProvider: { id: "openai" },
      }),
    ).toBe(false);
    expect(
      shouldApplyHelloProviderAction({
        pendingActionProvider: null,
        actionHandled: false,
        helloProvider: { id: "anthropic" },
      }),
    ).toBe(true);
    expect(
      shouldApplyHelloProviderAction({
        pendingActionProvider: null,
        actionHandled: false,
        helloProvider: { id: "   " },
      }),
    ).toBe(false);
  });

  test("SSE auto_update preserves dirty schedule form, cred pool selects are enhanced with keyboard nav, and lang switch re-renders dynamic views", () => {
    expect(workbenchJs).toContain("loadScheduleAndTargets({ preserveDirty: true })");
    expect(workbenchJs).toContain("if (!preserveDirty || !scheduleFormDirty)");
    expect(workbenchJs).toContain('box.querySelectorAll("select").forEach(enhanceSelect);');
    expect(workbenchJs).toContain('e.key === "ArrowDown"');
    expect(workbenchJs).toContain('e.key === "ArrowUp"');
    expect(workbenchJs).toContain('e.key === "Enter"');
    expect(workbenchJs).toContain('e.key === "Escape"');
    expect(workbenchJs).toContain("updateBankStatusPill(lastDetectorState || healthState?.detector)");
    expect(workbenchJs).toContain("if (targetsLoaded) renderTargets();");
    expect(workbenchJs).toContain("if (historyLoaded) renderHistory(cachedHistoryItems);");
    expect(workbenchJs).toContain("if (currentManualJob) renderManualJob(currentManualJob);");
    expect(workbenchJs).toContain("if (currentAutoJob) renderAutoJob(currentAutoJob);");
  });

  test("shell page reflects newly saved port in #service-url even when window.magpie.service was injected with an older loopback port", async () => {
    const listeners = new Map();
    const elements = new Map();
    const makeEl = (id, init = {}) => {
      const el = {
        id,
        value: "",
        textContent: "",
        disabled: false,
        hidden: false,
        dataset: {},
        addEventListener(type, fn) {
          listeners.set(`${id}:${type}`, fn);
        },
        ...init,
      };
      elements.set(id, el);
      return el;
    };
    for (const id of [
      "open-workbench",
      "service-url",
      "gateway-url",
      "provider-summary",
      "settings-form",
      "port-input",
      "gateway-input",
      "save-options",
      "random-port",
      "status",
    ]) {
      makeEl(id);
    }
    let storedOpts = { port: 43881, gatewayUrl: "http://127.0.0.1:3425" };
    const magpie = {
      service: "http://127.0.0.1:43881/",
      ready: Promise.resolve({ lang: "en", dark: false }),
      onTheme: () => {},
      options: {
        get: async () => ({ ...storedOpts }),
        set: async (next) => {
          storedOpts = { ...next };
          return { ...storedOpts };
        },
      },
      read: async () => [],
    };
    const sandbox = {
      window: {
        magpie,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      magpie,
      document: {
        documentElement: { lang: "zh" },
        getElementById: (id) => elements.get(id) || null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      location: {
        href: "http://127.0.0.1:43881/page/?settings=1",
        search: "?settings=1",
        hostname: "127.0.0.1",
        assign: () => {},
      },
      navigator: { language: "en-US" },
      performance: { getEntriesByType: () => [] },
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
      URL,
      URLSearchParams,
      TextEncoder,
      btoa,
      setTimeout,
      clearTimeout,
      Promise,
    };
    sandbox.window.location = sandbox.location;
    vm.runInNewContext(pageJs, sandbox);
    await new Promise((r) => setTimeout(r, 20));
    expect(elements.get("service-url").textContent).toBe("http://127.0.0.1:43881");

    elements.get("port-input").value = "45123";
    await listeners.get("save-options:click")();
    expect(elements.get("service-url").textContent).toBe("http://127.0.0.1:45123");
  });

  test("i18n zh/en dictionaries stay in full parity across workbench and shell page", () => {
    const extractI18n = (src) => {
      const m = src.match(/const I18N = (\{[\s\S]*?\n  \});/);
      expect(m).toBeTruthy();
      return vm.runInNewContext(`(${m[1]})`);
    };

    const wbI18n = extractI18n(workbenchJs);
    const wbZhKeys = Object.keys(wbI18n.zh).sort();
    const wbEnKeys = Object.keys(wbI18n.en).sort();
    expect(wbZhKeys).toEqual(wbEnKeys);

    for (const m of workbenchHtml.matchAll(/data-t="([^"]+)"/g)) {
      expect(wbI18n.zh).toHaveProperty(m[1]);
      expect(wbI18n.en).toHaveProperty(m[1]);
    }
    for (const m of workbenchJs.matchAll(/\bt\("([^"]+)"\)/g)) {
      expect(wbI18n.zh).toHaveProperty(m[1]);
      expect(wbI18n.en).toHaveProperty(m[1]);
    }

    const pageI18n = extractI18n(pageJs);
    expect(Object.keys(pageI18n.zh).sort()).toEqual(Object.keys(pageI18n.en).sort());
    for (const m of pageHtml.matchAll(/data-t="([^"]+)"/g)) {
      expect(pageI18n.zh).toHaveProperty(m[1]);
      expect(pageI18n.en).toHaveProperty(m[1]);
    }
  });
});
