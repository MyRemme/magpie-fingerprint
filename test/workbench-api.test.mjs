import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLoopbackServer, TOKEN_HEADER } from "../lib/server.mjs";
import { createStore } from "../lib/store.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { evaluateVerdict } from "../lib/detect.mjs";
import { parseBatchExternalKeys } from "../ui/workbench-helpers.js";

const temp = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "magpie-fp-review-"));
  temp.push(dataDir);
  const store = createStore({ dataDir });
  const server = createLoopbackServer({ store, ...options });
  const call = (path, method = "GET", body) => server.handle(new Request("http://127.0.0.1:43881" + path, {
    method,
    headers: { host: "127.0.0.1:43881", [TOKEN_HEADER]: server.token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }));
  return { store, call, server };
}

test("the workbench and all of its static JS imports are served as modules", async () => {
  const { call, server } = fixture();
  const html = await (await call("/workbench")).text();
  expect(html).toContain('type="module"');
  const entry = await (await call("/workbench.js")).text();
  const imports = [...entry.matchAll(/from\s+["']\.\/(.+?)["']/g)].map(m => m[1]);
  expect(imports).toContain("workbench-helpers.js");
  expect(imports).toContain("models.mjs");
  for (const name of ["workbench.js", ...imports]) {
    const res = await call("/" + name);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect((await res.text()).length).toBeGreaterThan(0);
    const framed = await server.handle(new Request("http://127.0.0.1:43881/" + name, {
      headers: { host: "127.0.0.1:43881", origin: "null" },
    }));
    expect(framed.headers.get("access-control-allow-origin")).toBe("null");
  }
});

test("converting a target to external removes prior Magpie model and routing metadata", async () => {
  const { store, call } = fixture();
  const t = store.upsertTarget({
    sourceMode: "magpie", model: "model-a", claimedDisplayName: "Model A", api: "responses",
    magpieModelId: "demo/model-a", providerId: "demo", providerName: "Demo", auth: { type: "magpie" },
    accountMode: "specific", accountPins: ["demo/1"], accountLabels: { "demo/1": "Account" },
  });
  const res = await call("/api/targets/" + t.id, "PUT", {
    sourceMode: "external", model: "model-b", baseUrl: "https://relay.invalid",
    auth: { type: "env", envVar: "MAGPIE_TEST_DUMMY" },
  });
  expect(res.status).toBe(200);
  const saved = store.getTarget(t.id);
  expect(saved.claimedDisplayName).toBe("");
  expect(saved.magpieModelId).toBe("");
  expect(saved.providerName).toBe("");
  expect(saved.accountPins).toEqual([]);
  expect(saved.accountLabels).toEqual({});
  const scored = { decision: "scored", probability: 0.98, prediction: "model-a", family_prediction: "a",
    results: [{ model: "model-a", family: "a" }, { model: "model-b", family: "b" }] };
  expect(evaluateVerdict(saved.model, scored, [], saved).code).toBe("mismatch");
  store.upsertTarget({ ...saved, claimedDisplayName: "Legacy Alias" });
  expect(store.getTarget(saved.id).claimedDisplayName).toBe("");
});

test("stored keys cannot silently follow a cross-origin edit or probe", async () => {
  const { store, call } = fixture();
  const t = store.upsertTarget({
    sourceMode: "external", model: "demo", baseUrl: "https://a.invalid/v1",
    api: "chat_completions", auth: { type: "dpapi", cipher: "unused-test-blob" },
  });
  const url = "/api/targets/" + t.id;
  const other = "https://b.invalid/v1";
  for (const route of ["/api/probe", "/api/detect"]) {
    const res = await call(route, "POST", { targetId: t.id, baseUrl: other, model: "demo" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("different origin");
  }
  expect((await call(url, "PUT", { baseUrl: other, auth: { type: "dpapi" } })).status).toBe(400);
  expect((await call(url, "PUT", { baseUrl: "https://a.invalid:443/v2" })).status).toBe(200);
  expect(store.getTarget(t.id).auth).toEqual(t.auth);
  store.upsertTarget({ ...t, credentialMode: "multi", credentials: [{ id: "c", auth: t.auth }] });
  expect((await call(url, "PUT", {
    baseUrl: other, credentials: [{ id: "c", auth: { type: "dpapi" } }],
  })).status).toBe(400);
  expect(store.getTarget(t.id).baseUrl).toBe(t.baseUrl);
});

test("probe and detection reject a source change before resolving saved credentials", async () => {
  const { store, call } = fixture();
  const baseUrl = "https://a.invalid/v1";
  for (const sourceMode of ["magpie", "external"]) {
    const target = store.upsertTarget({
      sourceMode, baseUrl, model: "demo",
      auth: sourceMode === "magpie" ? { type: "magpie" } : { type: "env", envVar: "UNUSED_TEST_VAR" },
    });
    for (const route of ["/api/probe", "/api/detect"]) {
      const res = await call(route, "POST", {
        targetId: target.id, baseUrl, model: "demo", sourceMode: sourceMode === "magpie" ? "external" : "magpie",
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain("different source mode");
    }
  }
});

test("history list, export and deletion share exact filters without the page limit", async () => {
  const { store, call } = fixture();
  const item = { source: "auto", targetId: "t1", accountPin: "demo/a", claimedModel: "a" };
  store.appendResult({ ...item, source: "manual" });
  store.appendResult({ ...item, targetId: "t2" });
  store.appendResult({ ...item, accountPin: "demo/b" });
  store.appendResult(item);
  store.appendResult(item);
  const qs = "?source=auto&targetId=t1&accountKey=demo%2Fa&limit=1";
  const listed = await (await call("/api/history" + qs)).json();
  expect(listed.total).toBe(2);
  expect(listed.items).toHaveLength(1);
  const exported = await (await call("/api/history/export" + qs)).json();
  expect(exported.records).toHaveLength(2);
  expect(exported.records.every(r => r.source === "auto" && r.targetId === "t1" && r.accountPin === "demo/a")).toBe(true);
  store.appendResult(item);
  expect((await call("/api/history" + qs + "&expectedCount=2", "DELETE")).status).toBe(409);
  expect(store.listHistory().total).toBe(6);
  const removed = await (await call("/api/history" + qs + "&expectedCount=3", "DELETE")).json();
  expect(removed.deleted).toBe(3);
  expect(store.listHistory().total).toBe(3);
  expect(store.listHistory({ source: "manual" }).total).toBe(1);
  expect(store.listHistory({ targetId: "t2" }).total).toBe(1);
  expect(store.listHistory({ accountKey: "demo/b" }).total).toBe(1);
  expect((await call("/api/history?source=bad", "DELETE")).status).toBe(400);
  expect(store.clearHistory()).toBe(3);
  expect(store.listHistory().total).toBe(0);
});

test("a routed-account mismatch never becomes a comparison baseline", () => {
  const { store } = fixture();
  const record = { source: "auto", targetId: "t", accountPin: "demo/a", claimedModel: "demo" };
  const prior = store.appendResult(record);
  store.appendResult({ ...record, verdict: { routedAccountMismatch: true } });
  store.appendResult(record);
  const { items } = store.listHistory();
  expect(items[0].previous.id).toBe(prior.id);
  expect(items[1].previous).toBeNull();
});

test("a batch with one credential ignores old single-mode values and assigns a fresh ID", async () => {
  const seen = [];
  const { call } = fixture({ jobs: { startManualJob: cfg => { seen.push(cfg); return {}; } } });
  for (const key of ["demo-1", "demo-2"]) {
    const res = await call("/api/detect", "POST", {
      sourceMode: "external", baseUrl: "https://b.invalid", model: "demo", apiKey: "obsolete",
      keys: [{ apiKey: key, label: "Primary", id: "manual-key-1" }],
    });
    expect(res.status).toBe(202);
  }
  expect(seen.map(c => c.apiKey)).toEqual(["demo-1", "demo-2"]);
  expect(seen[0].credentialLabel).toBe("Primary");
  expect(seen[0].credentialId).toBeTruthy();
  expect(seen[0].credentialId).not.toBe(seen[1].credentialId);
});

test("manual key labels never expose padded credentials, even on failure and reordered retries", async () => {
  const { store } = fixture();
  const keys = parseBatchExternalKeys("dGVzdA==\nYWJjZA=");
  const seen = [];
  const jobs = createJobManager({
    store,
    runDetectionImpl: async cfg => {
      seen.push(cfg.apiKey);
      if (cfg.apiKey.endsWith("==")) throw Error("mock failure");
      const { credentialId, credentialLabel, sourceMode, model, baseUrl } = cfg;
      return { credentialId, credentialLabel, sourceMode, claimedModel: model, baseUrl, verdict: { code: "match" } };
    },
  });
  for (const list of [keys, [...keys].reverse()]) {
    jobs.startManualBatchJob({
      sourceMode: "external", model: "demo", baseUrl: "https://example.invalid",
      keys: list.map((k, i) => ({ ...k, id: "manual-key-" + (i + 1) })), _batchJitterMs: 0,
    });
    for (let i = 0; i < 100 && jobs.snapshot().manualJob.status === "running"; i++) await Bun.sleep(5);
    expect(jobs.snapshot().manualJob.status).toBe("done");
  }
  expect(seen).toEqual(["dGVzdA==", "YWJjZA=", "YWJjZA=", "dGVzdA=="]);
  const { items } = store.listHistory();
  expect(items).toHaveLength(4);
  expect(new Set(items.map(r => r.credentialId)).size).toBe(4);
  expect(items.every(r => r.previous === null)).toBe(true);
  for (const text of [readFileSync(store.resultsPath, "utf8"), JSON.stringify(store.exportHistory()), JSON.stringify(jobs.snapshot())]) {
    expect(text).not.toContain("dGVzdA");
    expect(text).not.toContain("YWJjZA");
  }
  jobs.stopAll();
});
