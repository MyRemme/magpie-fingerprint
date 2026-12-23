import { describe, expect, test } from "bun:test";
import { evaluateVerdict, isPredictionMatchingClaimed, modelsMatch, runDetection } from "../lib/detect.mjs";
import { isAnomalyVerdict, notifyIfAnomaly } from "../lib/notify.mjs";
import * as ui from "../ui/workbench-helpers.js";

const base = "deepseek-v4.1-flash";
const oct = base + "-1017";
const dec = base + "-1214";
const entry = (model, family = "deepseek") => ({ model, display_name: model, family });
function analysis(prediction, ids = [base, oct, dec]) {
  return {
    prediction, prediction_name: prediction, family_prediction: "deepseek",
    probability: 0.722, decision: "scored", results: ids.map(id => entry(id)),
  };
}

describe("dated fingerprints", () => {
  for (const version of [oct, dec]) {
    test("a generic Flash ID accepts " + version + " even when the generic entry ranks outside the top ten", async () => {
      const ranking = analysis(version, [version, ...Array.from({ length: 26 }, (_, i) => "other-" + i), base]);
      const result = await runDetection({
        sourceMode: "magpie", magpieModelId: "workbuddy-ai/" + base, claimedDisplayName: "DeepSeek V4.1 Flash",
      }, { detector: { detect: async () => ({
        analysis: ranking, samples: [302, 292, 299].map(n => ({
          state: "truncated", expected_count: n, count: n, response_model: "workbuddy-ai/" + base,
        })),
      }) } });
      expect(result.verdict).toMatchObject({
        code: "match", reason: "version_match", severity: "ok", topModel: version,
        matchedEntry: { model: base }, responseModelMismatch: false,
      });
      expect(result.analysis.predictionMatchesClaimed).toBe(true);
      expect(isAnomalyVerdict(result.verdict)).toBe(false);
      expect(isPredictionMatchingClaimed(base, "", { ...ranking, decision: "partial" })).toBe(true);
    });
  }

  test("two different explicit dates produce a distinct warning even with the same display name", () => {
    const a = analysis(dec);
    const v = evaluateVerdict(oct, a, [{ response_model: dec }], { claimedDisplayName: dec });
    expect(v).toMatchObject({ code: "version_mismatch", severity: "warn", topModel: dec, responseModelMismatch: true });
    expect(isPredictionMatchingClaimed(oct, dec, { ...a, decision: "partial" })).toBe(false);
    expect(modelsMatch(oct, dec)).toBe(false);
    expect(evaluateVerdict(dec, a).code).toBe("match");
    expect(evaluateVerdict(oct, analysis(base)).code).toBe("insufficient");
    expect(evaluateVerdict(oct, { ...a, probability: 0.2 }).code).toBe("insufficient");
    expect(evaluateVerdict(base, { ...a, decision: "partial" }).code).toBe("insufficient");
  });

  test("missing dated IDs do not silently adopt the closest version", () => {
    expect(evaluateVerdict(oct, analysis(dec, [base, dec])).code).toBe("version_mismatch");
    expect(evaluateVerdict(base, analysis(dec, [oct, dec])).code).toBe("match");
    const group = evaluateVerdict(base, analysis(dec, [oct, dec]), [{ response_model: "workbuddy-ai/" + base }]);
    expect(group.matchedEntry.versionGroup).toBe(true);
    expect(group.responseModelMismatch).toBe(false);
    expect(evaluateVerdict(base, analysis(oct, [oct])).reason).toBe("version_match");
    expect(evaluateVerdict(oct, analysis(dec, [dec])).code).toBe("version_mismatch");
    expect(evaluateVerdict("private-alias", analysis(dec), [], { claimedDisplayName: base }).code).toBe("match");
  });

  test("a date difference cannot override conflicting providers or ambiguous reference families", () => {
    const a = analysis(dec);
    a.results = [entry("vendor-a/" + base), entry("vendor-b/" + base)];
    a.prediction = "vendor-b/" + base;
    expect(isPredictionMatchingClaimed("vendor-a/" + base, "", a)).toBe(false);
    a.results = [entry(oct), entry(dec, "other")];
    a.prediction = oct;
    expect(evaluateVerdict(base, a).code).toBe("out_of_set");
  });

  test("date normalization keeps distinct model sizes, families, years and calendar days separate", () => {
    expect(modelsMatch("vendor/" + base, oct)).toBe(true);
    expect(modelsMatch(base + "-2026-10-17", base + "-20261017")).toBe(true);
    expect(modelsMatch(base + "-2025-10-17", base + "-2026-10-17")).toBe(false);
    for (const suffix of ["4096", "2024", "0230", "20250229", "1309", "flash-1017"]) {
      expect(modelsMatch(base, base + "-" + suffix)).toBe(false);
    }
    const pro = "deepseek-v4.1-pro";
    expect(evaluateVerdict(pro, analysis(dec, [pro, base, dec])).code).toBe("family_mismatch");
    const cross = analysis(dec);
    cross.results.find(x => x.model === base).family = "other";
    expect(evaluateVerdict(base, cross).code).toBe("mismatch");
    expect(isPredictionMatchingClaimed(base, "", cross)).toBe(false);
  });

  test("response metadata retains distinct dated IDs and still flags unrelated models", () => {
    const samples = [oct, dec, base].map(response_model => ({ response_model }));
    const a = analysis(oct);
    const v = evaluateVerdict(base, a, samples);
    expect(v.responseModelCounts).toEqual({ [oct]: 1, [dec]: 1, [base]: 1 });
    expect(v.responseModelMismatch).toBe(false);
    expect(evaluateVerdict(base, a, [...samples, { response_model: "other" }]).responseModelStatus).toBe("partial_mismatch");
    expect(evaluateVerdict(oct, a, samples).responseModelStatus).toBe("partial_mismatch");
  });

  test("version alerts use their own title, include both IDs and never fire for a generic match", async () => {
    const desktop = [], hooks = [];
    const opts = {
      webhookEnabled: true, webhookUrl: "https://demo.invalid",
      notifyImpl: p => { desktop.push(p); return { sent: true }; },
      webhookImpl: p => { hooks.push(p); return { sent: true }; },
    };
    const alert = model => notifyIfAnomaly({
      targetId: "x", claimedDisplayName: "DeepSeek Flash", claimedModel: model,
      verdict: evaluateVerdict(model, analysis(dec)),
    }, opts);
    expect((await alert(base)).anomaly).toBe(false);
    expect((await alert(oct)).notified).toBe(true);
    for (const sent of [desktop, hooks]) {
      expect(sent).toHaveLength(1);
      expect(sent[0].title).toContain("版本差异");
      expect(sent[0].title).not.toContain("降级");
      expect(sent[0].body).toContain(oct);
      expect(sent[0].body).toContain(dec);
    }
  });

  test("model and version warnings do not reset one another's cooldown", async () => {
    const alertDedup = {};
    const titles = [];
    const opts = {
      dedupEnabled: true, alertDedup, nowMs: 100000,
      onAlertSent: (key, value) => { alertDedup[key] = value; },
      notifyImpl: payload => { titles.push(payload.title); return { sent: true }; },
    };
    const pro = "deepseek-v4.1-pro";
    const send = model => notifyIfAnomaly({
      targetId: "t", claimedModel: model, verdict: evaluateVerdict(model, analysis(dec, [pro, oct, dec])),
    }, opts);
    expect((await send(oct)).notified).toBe(true);
    expect((await send(pro)).notified).toBe(true);
    expect((await send(oct)).suppressed).toBe(true);
    expect((await send(pro)).suppressed).toBe(true);
    expect(titles).toHaveLength(2);
    expect(titles[0]).toContain("版本差异");
    expect(titles[1]).toContain("同家族异型号");
  });
});

describe("sample progress in the workbench", () => {
  test("completed quotas stay green even when the SDK clipped at the target and upstream hit its cap", () => {
    for (const count of [303, 302, 292, 299]) {
      const s = { state: "truncated", count, expected_count: count, usage: { outputTokens: 2048 }, output_limited: true };
      expect(ui.samplePresentation(s)).toMatchObject({ state: "complete", tone: "ok" });
      expect(s.state).toBe("truncated");
    }
  });

  test("valid short samples, true output limits, cancellations and failed samples are distinct", () => {
    for (const [count, expected_count] of [[238, 330], [180, 304]]) {
      const s = { state: "complete", count, expected_count };
      expect(ui.samplePresentation(s)).toMatchObject({ state: "valid", tone: "warn" });
      expect(ui.samplePresentation({ ...s, usage: { outputTokens: 2048 } }).state).toBe("valid");
      expect(ui.samplePresentation({ ...s, state: "failed", output_limited: true })).toMatchObject({ state: "limited", tone: "warn" });
      expect(ui.samplePresentation({ ...s, state: "failed" })).toMatchObject({ state: "failed", tone: "danger" });
      expect(ui.samplePresentation({ ...s, state: "cancelled", output_limited: true }).state).toBe("cancelled");
      expect(ui.samplePresentation({ ...s, state: "streaming" }).state).toBe("streaming");
    }
  });
});
