import { describe, expect, test } from "bun:test";
import { evaluateVerdict } from "../lib/detect.mjs";
import { createJobManager } from "../lib/jobs.mjs";
import { fetchMagpieCatalog } from "../lib/magpie.mjs";
import { createScheduler } from "../lib/schedule.mjs";
import { buildRunKey } from "../lib/store.mjs";

const target = {
  id: "t",
  alias: "Demo",
  enabled: true,
  sourceMode: "magpie",
  providerId: "p",
  magpieModelId: "p/alpha",
  model: "alpha",
};
const all = { ...target, accountMode: "all_enabled" };
const adaptive = { ...target, sampleStrategy: "adaptive_1_to_3" };
const catalog = {
  accountsAvailable: true,
  providers: [{
    id: "p",
    accounts: [
      { pin: "p/a", on: true },
      { pin: "p/b", on: true },
      { pin: "p/off", on: false },
    ],
  }],
};
const good = { state: "complete", parsedText: "23,7,17" };
const result = {
  sourceMode: "magpie",
  claimedModel: "alpha",
  analysis: { decision: "partial", prediction: "alpha", probability: null, results: [{ model: "alpha" }] },
  samples: [good],
  verdict: { code: "insufficient" },
};

function fixture(targets, options = {}) {
  const state = { schedulerEnabled: true, lastRuns: {} };
  const history = [];
  const anomalies = [];
  const calls = [];
  const store = {
    getState: () => structuredClone(state),
    saveState: (patch) => Object.assign(state, patch),
    listTargets: () => structuredClone(targets),
    appendResult(record) {
      history.push(record);
      return record;
    },
    recordTargetRun(id, info, key) {
      state.lastRuns[buildRunKey(id, key)] = info;
    },
  };
  const jobs = createJobManager({ store });
  jobs.recordAnomalyIfNeeded = async (record) => anomalies.push(record);
  const scheduler = createScheduler({
    jobs,
    store,
    jitterRangeMs: [0, 0],
    sameProviderJitterRangeMs: [0, 0],
    fetchCatalogImpl: async () => catalog,
    runDetectionImpl: async (cfg) => {
      calls.push(cfg.accountPin);
      return result;
    },
    runSingleSampleImpl: async () => ({ sample: good }),
    scoreSamplesImpl: async (_cfg, samples) => ({ ...result, samples }),
    ...options,
  });
  return { scheduler, jobs, store, state, history, anomalies, calls };
}

describe("scheduled cancellation and storage recovery", () => {
  for (const stage of ["second", "third", "retry", "scoring"]) {
    test(`cancelling during ${stage} discards the pending analysis`, async () => {
      const f = fixture([adaptive], {
        runDetectionImpl: async () => stage === "retry"
          ? { ...result, samples: [good, { state: "failed" }, good] }
          : { ...result, analysis: { decision: "not_model" }, verdict: { code: "not_model" } },
        runSingleSampleImpl: async (_cfg, { index }) => {
          if (stage === "retry" || (stage === "second" && index === 1) || (stage === "third" && index === 2)) {
            f.jobs.cancelAutoJob();
            throw new Error("cancelled");
          }
          return { sample: good };
        },
        scoreSamplesImpl: async () => {
          if (stage === "scoring") f.scheduler.cancel();
          return result;
        },
      });
      await f.scheduler.tick();
      const batch = f.jobs.snapshot().autoJob;
      expect(batch.status).toBe("cancelled");
      expect(batch.items[0].status).toBe("cancelled");
      expect(f.history).toHaveLength(0);
      expect(f.anomalies).toHaveLength(0);
      expect(f.state.lastRuns).toEqual({});
    });
  }

  for (const operation of ["appendResult", "recordTargetRun"]) {
    test(`a failed ${operation} releases the batch without writing another result`, async () => {
      const f = fixture([all]);
      const original = f.store[operation];
      let writes = 0;
      f.store[operation] = () => {
        writes++;
        throw new Error("disk full");
      };
      await f.scheduler.tick();
      const batch = f.jobs.snapshot().autoJob;
      expect(writes).toBe(1);
      expect(f.history.length).toBe(operation === "appendResult" ? 0 : 1);
      expect(batch.status).toBe("error");
      expect(batch.error).toBe("disk full");
      expect(batch.items.map((item) => item.status)).toEqual(["error", "cancelled"]);
      expect(f.jobs.isAutoRunning()).toBe(false);
      expect(f.scheduler.cancel()).toBe(false);
      f.store[operation] = original;
      await f.scheduler.tick();
      expect(f.jobs.snapshot().autoJob.completed).toBe(2);
    });
  }

  test("a single detection error is recorded once and does not block the next account", async () => {
    const f = fixture([all], {
      runDetectionImpl: async ({ accountPin }) => {
        if (accountPin === "p/a") throw new Error("quota");
        return result;
      },
    });
    await f.scheduler.tick();
    expect(f.history.map((row) => row.verdict.code)).toEqual(["error", "insufficient"]);
    expect(f.history[0].error).toBe("quota");
    expect(f.history[1].accountPin).toBe("p/b");
  });
});

describe("account discovery and shutdown", () => {
  test("an explicit cancellation reaches both HTTP requests during account discovery", async () => {
    const controller = new AbortController();
    const aborted = [];
    const pending = fetchMagpieCatalog({
      signal: controller.signal,
      fetchImpl: (url, { signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted.push(new URL(url).pathname);
          reject(signal.reason);
        }, { once: true });
      }),
    });
    controller.abort(new Error("stop discovery"));
    await expect(pending).rejects.toThrow("stop discovery");
    expect(aborted.sort()).toEqual(["/v1/magpie/accounts", "/v1/models"]);
  });

  for (const [status, expected] of [[404, "unsupported"], [403, "forbidden"], [500, "unavailable"], [200, "ok"]]) {
    test(`account endpoint HTTP ${status} without accounts never spends default-route quota`, async () => {
      const data = await fetchMagpieCatalog({
        fetchImpl: async (url) => String(url).endsWith("/models")
          ? Response.json({ data: [{ id: "p/alpha", owned_by: "p" }] })
          : Response.json({ data: [] }, { status }),
      });
      expect(data.accountsStatus).toBe(expected);
      const f = fixture([all], { fetchCatalogImpl: async () => data });
      await f.scheduler.tick();
      expect(f.calls).toEqual([]);
      expect(f.jobs.snapshot().autoJob.warnings).toEqual([
        { alias: "Demo", reason: status === 200 ? "no_accounts" : expected },
      ]);
    });
  }

  test("timeouts skip only account discovery, back off, then recover both enabled accounts", async () => {
    let now = Date.now();
    let attempts = 0;
    const f = fixture([all, { ...target, id: "default" }], {
      nowFn: () => now,
      fetchCatalogImpl: async () => {
        if (++attempts === 1) throw new Error("timeout");
        return catalog;
      },
    });
    await f.scheduler.tick();
    expect(f.calls).toEqual([""]);
    expect(f.history[0].targetId).toBe("default");
    expect(f.jobs.snapshot().autoJob.warnings[0].reason).toBe("unavailable");
    await f.scheduler.tick();
    expect(attempts).toBe(1);
    now += 60_000;
    await f.scheduler.tick();
    expect(f.calls).toEqual(["", "p/a", "p/b"]);
  });

  for (const change of ["stop", "cancel", "disabled", "deleted", "paused", "edited"]) {
    test(`${change} while loading the catalog prevents a late start`, async () => {
      const pending = Promise.withResolvers();
      let signal;
      const targets = [{ ...all }];
      const f = fixture(targets, {
        fetchCatalogImpl: (opts) => {
          signal = opts.signal;
          return pending.promise; // Deliberately ignore abort.
        },
      });
      const run = f.scheduler.tick();
      if (change === "stop") f.scheduler.stop();
      if (change === "cancel") expect(f.scheduler.cancelScheduled()).toBe(true);
      if (change === "stop" || change === "cancel") expect(signal.aborted).toBe(true);
      if (change === "disabled") f.state.schedulerEnabled = false;
      if (change === "deleted") targets.pop();
      if (change === "paused") targets[0].enabled = false;
      if (change === "edited") targets[0].updatedAt = new Date().toISOString();
      pending.resolve(catalog);
      await run;
      expect(f.calls).toHaveLength(0);
      expect(f.jobs.isAutoRunning()).toBe(false);
    });
  }

  test("cancelling an earlier lookup cannot unlock a replacement run", async () => {
    const a = Promise.withResolvers();
    const b = Promise.withResolvers();
    let n = 0;
    const f = fixture([all], { fetchCatalogImpl: () => (++n === 1 ? a : b).promise });
    const first = f.scheduler.tick();
    f.scheduler.stop();
    expect(f.scheduler.tick()).toBeUndefined();
    expect(f.scheduler.runAllNow().started).toBe(false);
    f.scheduler.start();
    const second = f.scheduler.tick();
    a.resolve(catalog);
    await first;
    expect(f.scheduler.runAllNow().reason).toBe("already_running");
    b.resolve(catalog);
    await second;
    f.scheduler.stop();
    expect(f.calls).toEqual(["p/a", "p/b"]);
  });

  test("disabling background checks does not cancel manual discovery, explicit cancel does", async () => {
    const pending = Promise.withResolvers();
    let signal;
    const f = fixture([all], {
      fetchCatalogImpl: (options) => {
        signal = options.signal;
        return pending.promise;
      },
    });
    expect(f.scheduler.runAllNow().started).toBe(true);
    expect(f.scheduler.cancelScheduled()).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(f.scheduler.cancel()).toBe(true);
    expect(signal.aborted).toBe(true);
    pending.resolve(catalog);
    await Bun.sleep(0);
    expect(f.calls).toHaveLength(0);
  });

  test("a queued target disabled while the first one runs is skipped", async () => {
    const targets = [target, { ...target, id: "second" }];
    const f = fixture(targets, {
      runDetectionImpl: async () => {
        targets[1].enabled = false;
        return result;
      },
    });
    await f.scheduler.tick();
    expect(f.history.map((row) => row.targetId)).toEqual(["t"]);
    expect(f.jobs.snapshot().autoJob.items[1].status).toBe("cancelled");
  });
});

describe("adaptive sampling and route attribution", () => {
  test("dated snapshots pass a generic first round but trigger verification for a pinned version", async () => {
    const base = "deepseek-v4.1-flash";
    const newest = base + "-1214";
    for (const model of [base, base + "-1017"]) {
      const t = { ...adaptive, model, magpieModelId: "p/" + model };
      const sample = { ...good, state: "truncated", response_model: newest };
      const evaluate = samples => {
        const analysis = {
          decision: samples.length === 1 ? "partial" : "scored",
          prediction: newest, prediction_name: "Flash", family_prediction: "deepseek",
          probability: samples.length === 1 ? null : 0.72, used_outputs: samples.length,
          results: [newest, model].map(id => ({ model: id, family: "deepseek" })),
        };
        return { ...result, claimedModel: model, samples, analysis, verdict: evaluateVerdict(model, analysis, samples, { minProbability: 0.65 }) };
      };
      const f = fixture([t], {
        runDetectionImpl: async () => evaluate([sample]),
        runSingleSampleImpl: async () => ({ sample }),
        scoreSamplesImpl: async (_cfg, samples) => evaluate(samples),
      });
      await f.scheduler.tick();
      expect(f.history[0].adaptiveStage).toBe(model === base ? "fast_pass" : "escalated_3");
      expect(f.history[0].samples.length).toBe(model === base ? 1 : 3);
      if (model !== base) {
        expect(f.state.lastRuns.t).toMatchObject({
          lastVerdict: "version_mismatch", lastVerdictReason: "version_mismatch", lastPrediction: newest,
          lastVerdictContext: { claimedModel: model, topModel: newest, minProbability: 0.65, usedOutputs: 3, decision: "scored" },
        });
      }
    }
  });

  test("a matching partial ranking avoids extra samples without claiming calibrated confidence", async () => {
    const f = fixture([adaptive]);
    await f.scheduler.tick();
    expect(f.history[0].adaptiveStage).toBe("fast_pass");
    expect(f.history[0].verdict.code).toBe("insufficient");
    expect(f.history[0].analysis.probability).toBeNull();
  });

  for (const mismatch of ["model", "account"]) {
    test(`a mismatch in the ${mismatch} overrides the first partial ranking`, async () => {
      const selected = { ...adaptive, accountMode: "specific", accountPins: ["p/a"] };
      const sample = {
        ...good,
        response_model: mismatch === "model" ? "beta" : "alpha",
        routed_account: mismatch === "account" ? "p/b" : "p/a",
      };
      const evaluate = (samples) => ({
        ...result,
        samples,
        verdict: evaluateVerdict("alpha", result.analysis, samples, { accountPin: "p/a" }),
      });
      const f = fixture([selected], {
        runDetectionImpl: async () => evaluate([sample]),
        runSingleSampleImpl: async () => ({ sample: { ...good, routed_account: "p/a" } }),
        scoreSamplesImpl: async (_cfg, samples) => evaluate(samples),
      });
      const key = buildRunKey("t", "p/a");
      const baseline = { lastRunAt: "2020-01-01T00:00:00Z", lastVerdict: "match" };
      f.state.lastRuns[key] = baseline;
      await f.scheduler.tick();
      expect(f.history[0].adaptiveStage).toBe("escalated_3");
      expect(f.history[0].samples.length).toBe(3);
      if (mismatch === "account") {
        expect(f.history[0].verdict.routedAccountMismatch).toBe(true);
        expect(f.state.lastRuns[key]).toMatchObject(baseline);
        expect(f.state.lastRuns[key].lastAttemptAt).toBeTruthy();
        expect(f.jobs.snapshot().autoJob.items[0].error).toContain("routing mismatch");
        expect(f.anomalies).toHaveLength(0);
        expect(await f.scheduler.dueRunItems()).toHaveLength(0);
      }
    });
  }
});

describe("all_enabled empty-accounts warning backoff and autoJob preservation", () => {
  const emptyCatalog = {
    accountsAvailable: true,
    accountsStatus: "ok",
    providers: [{ id: "p", accounts: [] }],
  };

  test("scheduled ticks with no available accounts apply cooldown and never overwrite an existing completed autoJob", async () => {
    let now = Date.parse("2026-12-25T00:00:00Z");
    const otherTarget = { ...target, id: "other", alias: "Other", intervalHours: 12 };
    const allTarget = { ...all, id: "all-empty", alias: "AllEmpty", intervalHours: 1 };
    let currentCatalog = emptyCatalog;
    const targets = [otherTarget];
    const autoEvents = [];
    const warnLogs = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnLogs.push(args.join(" "));

    try {
      const f = fixture(targets, {
        nowFn: () => now,
        fetchCatalogImpl: async () => currentCatalog,
      });
      const origSet = f.jobs.setAutoJobState;
      f.jobs.setAutoJobState = (nextState, ctrl) => {
        autoEvents.push(nextState);
        return origSet(nextState, ctrl);
      };

      // 1. Complete a real scheduled batch first.
      await f.scheduler.tick();
      const completedJob = f.jobs.snapshot().autoJob;
      expect(completedJob.status).toBe("done");
      expect(completedJob.completed).toBe(1);
      const eventsAfterCompleted = autoEvents.length;

      // 2. Add an enabled all_enabled target that expands to 0 accounts.
      targets.push(allTarget);
      now += 60_000;
      await f.scheduler.tick();

      // Completed autoJob must NOT be overwritten with a synthetic empty error batch.
      expect(f.jobs.snapshot().autoJob.id).toBe(completedJob.id);
      expect(f.jobs.snapshot().autoJob.status).toBe("done");
      expect(autoEvents.length).toBe(eventsAfterCompleted);
      expect(warnLogs.filter((l) => l.includes("AllEmpty"))).toHaveLength(1);
      expect(f.scheduler.dueTargets(now).map((t) => t.id)).toEqual([]);

      // 3. Repeated 60s ticks inside the target's interval emit no extra warnings or SSE updates.
      for (let i = 0; i < 5; i++) {
        now += 60_000;
        await f.scheduler.tick();
      }
      expect(f.jobs.snapshot().autoJob.id).toBe(completedJob.id);
      expect(autoEvents.length).toBe(eventsAfterCompleted);
      expect(warnLogs.filter((l) => l.includes("AllEmpty"))).toHaveLength(1);

      // 4. After the configured interval elapses, log one throttled warning without overwriting autoJob.
      now += 60 * 60_000;
      await f.scheduler.tick();
      expect(warnLogs.filter((l) => l.includes("AllEmpty"))).toHaveLength(2);
      expect(f.jobs.snapshot().autoJob.id).toBe(completedJob.id);
      expect(autoEvents.length).toBe(eventsAfterCompleted);

      // 5. Manual trigger still provides immediate warning feedback.
      const manualRes = f.scheduler.runAllNow("all-empty");
      expect(manualRes.started).toBe(true);
      for (let i = 0; i < 50 && f.jobs.snapshot().autoJob.id === completedJob.id; i++) {
        await Bun.sleep(5);
      }
      const manualJob = f.jobs.snapshot().autoJob;
      expect(manualJob.trigger).toBe("manual_target");
      expect(manualJob.warnings).toEqual([{ alias: "AllEmpty", reason: "no_accounts" }]);

      // 6. Once accounts become available again, scheduled tick recovers immediately.
      currentCatalog = catalog;
      now += 60_000;
      await f.scheduler.tick();
      expect(f.calls).toEqual(["", "p/a", "p/b"]);
      expect(f.jobs.snapshot().autoJob.status).toBe("done");
      expect(f.jobs.snapshot().autoJob.completed).toBe(2);
    } finally {
      console.warn = origWarn;
    }
  });

  test("dueTargets stays aligned with dueRunItems for per-account runs and lastAttemptAt", async () => {
    let now = Date.parse("2026-12-25T12:00:00Z");
    const t = { ...all, id: "multi", intervalHours: 6 };
    const f = fixture([t], { nowFn: () => now });

    // Record p/a ran 1h ago and p/b ran 8h ago; aggregate lastRunAt is 1h ago.
    f.state.lastRuns["multi::p/a"] = { lastRunAt: new Date(now - 1 * 3600_000).toISOString() };
    f.state.lastRuns["multi::p/b"] = { lastRunAt: new Date(now - 8 * 3600_000).toISOString() };
    f.state.lastRuns["multi"] = { lastRunAt: new Date(now - 1 * 3600_000).toISOString() };

    expect(f.scheduler.dueTargets(now).map((x) => x.id)).toEqual(["multi"]);
    expect((await f.scheduler.dueRunItems(now)).map((x) => x.accountKey)).toEqual(["p/b"]);

    // When p/b has a recent lastAttemptAt (e.g. routing mismatch), neither considers it due.
    f.state.lastRuns["multi::p/b"].lastAttemptAt = new Date(now - 30 * 60_000).toISOString();
    expect(f.scheduler.dueTargets(now)).toEqual([]);
    expect(await f.scheduler.dueRunItems(now)).toEqual([]);
  });
});
