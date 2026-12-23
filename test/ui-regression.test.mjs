import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateVerdict } from "../lib/detect.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { createStore } from "../lib/store.mjs";
import {
  endpointOrigin, externalCredentials, historyPath, parseBatchExternalKeys, refreshMessage, sampleRoutingSummary,
  sampleExplanation, syncCredentialOrigin, verdictExplanation, candidateExplanation, fmtPct,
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
