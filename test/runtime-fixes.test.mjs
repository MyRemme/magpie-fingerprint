import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pluginEntry, { _internal as pluginInternal } from "../index.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { createLoopbackServer, PLUGIN_SIGNATURE, TOKEN_HEADER } from "../lib/server.mjs";
import { createStore } from "../lib/store.mjs";

const tempDirs = [];
const activeServers = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-fp-runtime-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  pluginInternal.stop();
  while (activeServers.length) {
    const srv = activeServers.pop();
    try {
      srv.stop(true);
    } catch {
      // ignore
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("manual job baseUrl validation and store credential redaction", () => {
  test("startManualJob rejects credential-bearing baseUrl before creating job or broadcasting SSE", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    let detectCalled = false;
    const jobs = createJobManager({
      store,
      runDetectionImpl: async () => {
        detectCalled = true;
        return {};
      },
    });

    const stream = jobs.subscribe();
    const reader = stream.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain("event: snapshot");

    expect(() =>
      jobs.startManualJob({
        sourceMode: "external",
        baseUrl: "https://alice:topsecret@api.example.com/v1",
        apiKey: "sk-test",
        model: "gpt-5",
      }),
    ).toThrow(/embedded credentials/i);

    expect(detectCalled).toBe(false);
    expect(jobs.snapshot().manualJob).toBeNull();

    // Closing stopAll should end the stream without any manual_started event having been emitted.
    jobs.stopAll();
    const tail = await reader.read();
    expect(tail.done).toBe(true);
  });

  test("startManualBatchJob rejects credential-bearing baseUrl before creating job, SSE, or persisting batch errors", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    let detectCalled = false;
    const jobs = createJobManager({
      store,
      runDetectionImpl: async () => {
        detectCalled = true;
        throw new Error("should not run");
      },
    });

    const stream = jobs.subscribe();
    const reader = stream.getReader();
    await reader.read(); // initial snapshot

    expect(() =>
      jobs.startManualBatchJob({
        sourceMode: "external",
        baseUrl: "https://user:s3cr3t@relay.example.com/v1/",
        model: "gpt-5",
        keys: [
          { apiKey: "sk-one", label: "K1" },
          { apiKey: "sk-two", label: "K2" },
        ],
        _batchJitterMs: 0,
      }),
    ).toThrow(/embedded credentials/i);

    expect(detectCalled).toBe(false);
    expect(jobs.snapshot().manualJob).toBeNull();
    expect(store.listHistory().total).toBe(0);

    jobs.stopAll();
    const tail = await reader.read();
    expect(tail.done).toBe(true);
  });

  test("store.appendResult and store.exportHistory defensively redact user:pass@ in baseUrl", () => {
    const store = createStore({ dataDir: makeTempDir() });
    const saved = store.appendResult({
      source: "manual",
      sourceMode: "external",
      baseUrl: "https://bob:super-secret@api.example.com/v1",
      claimedModel: "demo",
      verdict: { code: "error" },
      nested: { base_url: "http://tok-only@internal.example.test:8080/v1" },
    });

    expect(saved.baseUrl).toBe("https://api.example.com/v1");
    expect(saved.nested.base_url).toBe("http://internal.example.test:8080/v1");

    const diskText = readFileSync(store.resultsPath, "utf8");
    expect(diskText).not.toContain("super-secret");
    expect(diskText).not.toContain("bob:");
    expect(diskText).not.toContain("tok-only@");

    const exported = JSON.stringify(store.exportHistory());
    expect(exported).not.toContain("super-secret");
    expect(exported).not.toContain("tok-only@");

    // Preserve legitimate URLs containing @ in the path segment.
    const clean = store.appendResult({
      source: "manual",
      sourceMode: "external",
      baseUrl: "https://api.example.com/v1/@org/models",
      claimedModel: "demo",
      verdict: { code: "match" },
    });
    expect(clean.baseUrl).toBe("https://api.example.com/v1/@org/models");
  });
});

describe("SSE heartbeat lifecycle and clean shutdown", () => {
  test("subscribe() unrefs heartbeat and stopAll() explicitly clears every interval", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    const jobs = createJobManager({ store });

    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const createdTimers = [];
    const clearedTimers = new Set();
    let unrefCalls = 0;

    globalThis.setInterval = (...args) => {
      const handle = origSetInterval(...args);
      createdTimers.push(handle);
      if (handle && typeof handle.unref === "function") {
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefCalls += 1;
          return origUnref();
        };
      }
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      clearedTimers.add(handle);
      return origClearInterval(handle);
    };

    try {
      const s1 = jobs.subscribe();
      const s2 = jobs.subscribe();
      const r1 = s1.getReader();
      const r2 = s2.getReader();
      expect((await r1.read()).done).toBe(false);
      expect((await r2.read()).done).toBe(false);
      expect(createdTimers).toHaveLength(2);
      expect(unrefCalls).toBe(2);

      // Explicit stream cancel cleans up its own interval.
      await r1.cancel();
      expect(clearedTimers.has(createdTimers[0])).toBe(true);
      expect(clearedTimers.has(createdTimers[1])).toBe(false);

      // stopAll() clears remaining subscriber intervals and closes their streams.
      jobs.stopAll();
      expect(clearedTimers.has(createdTimers[1])).toBe(true);
      expect((await r2.read()).done).toBe(true);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      jobs.stopAll();
    }

    // Spawn a real Bun subprocess that subscribes to SSE and calls stopAll();
    // without .unref() + interval cleanup, the 15s heartbeat would hold exit open.
    const started = Date.now();
    const proc = spawnSync(
      process.execPath,
      [
        "-e",
        [
          'import { createJobManager } from "./lib/jobs.mjs";',
          'const store = { getState: () => ({ unreadAnomalies: 0 }) };',
          'const jobs = createJobManager({ store });',
          'jobs.subscribe();',
          'jobs.subscribe();',
          'jobs.stopAll();',
        ].join(" "),
      ],
      {
        cwd: process.cwd(),
        timeout: 10_000,
        encoding: "utf8",
      },
    );
    const elapsedMs = Date.now() - started;
    expect(proc.status).toBe(0);
    expect(elapsedMs).toBeLessThan(8_000);
  });
});

describe("index.mjs bootGeneration start/stop/takeover race safety", () => {
  test("stop() during retry sleep aborts start without binding or scheduling takeover", async () => {
    const dir = makeTempDir();
    const blocker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("busy");
      },
    });
    activeServers.push(blocker);

    const startPromise = pluginEntry.server(
      {},
      { port: blocker.port, dataDir: dir, _retryDelaysMs: [80, 80], _retryPollMs: 25 },
    );
    await Bun.sleep(20);
    pluginInternal.stop();
    await startPromise;

    expect(pluginInternal.getPort()).toBeNull();
    expect(pluginInternal.isWaitingForPort()).toBe(false);
  });

  test("stop() while probeOwnServiceOnPort is awaiting leaves no dangling takeover timer", async () => {
    const dir = makeTempDir();
    let probeEntered;
    const probeReady = new Promise((r) => {
      probeEntered = r;
    });
    const slowOutgoing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/api/identity") {
          probeEntered?.();
          await Bun.sleep(150);
          return Response.json({
            ok: true,
            plugin: "magpie-fingerprint",
            signature: PLUGIN_SIGNATURE,
          });
        }
        return new Response("old");
      },
    });
    activeServers.push(slowOutgoing);

    const startPromise = pluginEntry.server(
      {},
      { port: slowOutgoing.port, dataDir: dir, _retryDelaysMs: [], _retryPollMs: 25 },
    );
    await probeReady;
    pluginInternal.stop();
    await startPromise;

    expect(pluginInternal.getPort()).toBeNull();
    expect(pluginInternal.isWaitingForPort()).toBe(false);

    // Release the port and confirm no stale takeover timer binds it later.
    slowOutgoing.stop(true);
    await Bun.sleep(100);
    expect(pluginInternal.getPort()).toBeNull();
    expect(pluginInternal.isWaitingForPort()).toBe(false);
  });

  test("concurrent server() start on a new port supersedes an in-flight probe without split-brain", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    let probeEntered;
    const probeReady = new Promise((r) => {
      probeEntered = r;
    });
    const slowBlocker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/api/identity") {
          probeEntered?.();
          await Bun.sleep(150);
          return Response.json({
            ok: true,
            plugin: "magpie-fingerprint",
            signature: PLUGIN_SIGNATURE,
          });
        }
        return new Response("busy");
      },
    });
    activeServers.push(slowBlocker);

    // Reserve a free ephemeral port, then release it for start B.
    const probeFree = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const freePort = probeFree.port;
    probeFree.stop(true);

    const startA = pluginEntry.server(
      {},
      { port: slowBlocker.port, dataDir: dirA, _retryDelaysMs: [], _retryPollMs: 25 },
    );
    await probeReady;

    const startB = pluginEntry.server(
      {},
      { port: freePort, dataDir: dirB, _retryDelaysMs: [10], _retryPollMs: 25 },
    );
    await Promise.all([startA, startB]);

    expect(pluginInternal.getPort()).toBe(freePort);
    expect(pluginInternal.isWaitingForPort()).toBe(false);
    expect(pluginInternal.getLastError()).toBeNull();
  });
});

test("manual 2/3 preview stays out of history and yields to the final result", async () => {
  const store = createStore({ dataDir: makeTempDir() });
  const { promise, resolve } = Promise.withResolvers();
  const ok = { state: "complete", parsedText: "1, 2" };
  const jobs = createJobManager({
    store,
    runDetectionImpl: async (_, { onSample }) => {
      onSample(0, ok);
      onSample(2, ok);
      await promise;
      return { samples: [ok, ok, ok], analysis: { decision: "scored" }, verdict: { code: "match" } };
    },
    scoreSamplesImpl: async () => ({ analysis: { decision: "partial", used_outputs: 2 } }),
  });
  jobs.startManualJob({ sourceMode: "magpie", magpieModelId: "demo/model" });
  await Bun.sleep(0);
  expect(jobs.snapshot().manualJob.preview.analysis.used_outputs).toBe(2);
  expect(store.listHistory().total).toBe(0);
  resolve();
  await Bun.sleep(0);
  expect(jobs.snapshot().manualJob.preview).toBeNull();
  expect(jobs.snapshot().manualJob.result.analysis.decision).toBe("scored");
  expect(store.listHistory().total).toBe(1);
  jobs.stopAll();
});

describe("manual sample retry cancel and batch cancel completion counts", () => {
  test("cancelling a manual sample retry clears stale result instead of leaving contradictory result", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    const sampleOk = { index: 0, state: "complete", count: 100, expected_count: 100, parsedText: "1,2,3" };
    const sampleFailed = { index: 1, state: "failed", count: 0, expected_count: 100, error: "timeout" };
    const sampleOk2 = { index: 2, state: "complete", count: 100, expected_count: 100, parsedText: "4,5,6" };

    let retryAborted = false;
    const jobs = createJobManager({
      store,
      runDetectionImpl: async (cfg) => ({
        sourceMode: "external",
        baseUrl: cfg.baseUrl,
        claimedModel: cfg.model,
        claimedDisplayName: "",
        api: cfg.api,
        effort: "",
        durationMs: 100,
        samples: [sampleOk, sampleFailed, sampleOk2],
        analysis: { decision: "partial", prediction: "demo", probability: null, used_outputs: 2 },
        verdict: { code: "insufficient", severity: "warn" },
        error: null,
      }),
      runSingleSampleImpl: async (_cfg, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              retryAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    });

    const job = jobs.startManualJob({
      sourceMode: "external",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "demo",
      count: 3,
    });
    for (let i = 0; i < 50 && jobs.snapshot().manualJob.status === "running"; i++) {
      await Bun.sleep(5);
    }
    expect(jobs.snapshot().manualJob.status).toBe("done");
    expect(jobs.snapshot().manualJob.result?.verdict?.code).toBe("insufficient");

    // Starting retry clears stale result immediately.
    const retrying = jobs.retryManualSample(1, { jobId: job.id });
    expect(retrying.status).toBe("running");
    expect(retrying.result).toBeNull();

    // Cancelling the retry leaves status="cancelled", sample[1]="cancelled", and result=null.
    expect(jobs.cancelManualJob()).toBe(true);
    for (let i = 0; i < 50 && jobs.snapshot().manualJob.status === "running"; i++) {
      await Bun.sleep(5);
    }
    const finalJob = jobs.snapshot().manualJob;
    expect(retryAborted).toBe(true);
    expect(finalJob.status).toBe("cancelled");
    expect(finalJob.samples[1].state).toBe("cancelled");
    expect(finalJob.result).toBeNull();

    jobs.stopAll();
  });

  test("cancelling a manual batch job does not count cancelled entries in completed", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    let secondStarted;
    const secondReady = new Promise((r) => {
      secondStarted = r;
    });

    let callIdx = 0;
    const jobs = createJobManager({
      store,
      runDetectionImpl: async (cfg, { signal }) => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            sourceMode: "external",
            baseUrl: cfg.baseUrl,
            claimedModel: cfg.model,
            claimedDisplayName: "",
            api: cfg.api,
            effort: "",
            durationMs: 20,
            samples: [{ index: 0, state: "complete" }],
            analysis: { decision: "scored", prediction: "demo", probability: 0.9 },
            verdict: { code: "match" },
            error: null,
          };
        }
        if (callIdx === 2) {
          throw new Error("upstream_500");
        }
        secondStarted?.();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
    });

    jobs.startManualBatchJob({
      sourceMode: "external",
      baseUrl: "https://api.example.com/v1",
      model: "demo",
      keys: [
        { apiKey: "sk-1", label: "K1" },
        { apiKey: "sk-2", label: "K2" },
        { apiKey: "sk-3", label: "K3" },
        { apiKey: "sk-4", label: "K4" },
      ],
      _batchJitterMs: 0,
    });

    await secondReady;
    expect(jobs.cancelManualJob()).toBe(true);
    for (let i = 0; i < 100 && jobs.snapshot().manualJob.status === "running"; i++) {
      await Bun.sleep(5);
    }

    const snap = jobs.snapshot().manualJob;
    expect(snap.status).toBe("cancelled");
    expect(snap.batchItems.map((b) => b.status)).toEqual(["done", "error", "cancelled", "cancelled"]);
    // Only entries that finished with "done" or "error" count toward completed.
    expect(snap.completed).toBe(2);
    expect(snap.total).toBe(4);

    jobs.stopAll();
  });
});

describe("history API edge cases in store.mjs", () => {
  test("listHistory falls back to 50 when limit is NaN or non-positive", () => {
    const store = createStore({ dataDir: makeTempDir() });
    for (let i = 0; i < 60; i++) {
      store.appendResult({
        source: "manual",
        sourceMode: "external",
        baseUrl: "https://api.example.com/v1",
        claimedModel: `model-${i}`,
        verdict: { code: "match" },
      });
    }

    expect(store.listHistory({ limit: NaN }).items).toHaveLength(50);
    expect(store.listHistory({ limit: "abc" }).items).toHaveLength(50);
    expect(store.listHistory({ limit: 0 }).items).toHaveLength(50);
    expect(store.listHistory({ limit: -10 }).items).toHaveLength(50);
    expect(store.listHistory({ limit: Infinity }).items).toHaveLength(50);
    expect(store.listHistory().items).toHaveLength(60);
    expect(store.listHistory({ limit: 12 }).items).toHaveLength(12);
  });

  test("clearHistory enforces expectedCount when results.jsonl does not exist yet (409 via HTTP)", async () => {
    const store = createStore({ dataDir: makeTempDir() });
    expect(store.clearHistory({ expectedCount: 5 })).toBeNull();
    expect(store.clearHistory({ expectedCount: 0 })).toBe(0);
    expect(store.clearHistory()).toBe(0);

    const jobs = createJobManager({ store });
    const server = createLoopbackServer({ store, jobs, token: "test-tok" });
    const res409 = await server.handle(
      new Request("http://127.0.0.1:43881/api/history?expectedCount=5", {
        method: "DELETE",
        headers: { host: "127.0.0.1:43881", [TOKEN_HEADER]: "test-tok" },
      }),
    );
    expect(res409.status).toBe(409);

    const res200 = await server.handle(
      new Request("http://127.0.0.1:43881/api/history?expectedCount=0", {
        method: "DELETE",
        headers: { host: "127.0.0.1:43881", [TOKEN_HEADER]: "test-tok" },
      }),
    );
    expect(res200.status).toBe(200);
    expect(await res200.json()).toEqual({ ok: true, deleted: 0 });
    jobs.stopAll();
  });
});
