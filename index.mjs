import { createJobManager } from "./lib/jobs.mjs";
import { DEFAULT_GATEWAY_URL, ensureLoopbackNoProxy, normalizeGatewayUrl } from "./lib/magpie.mjs";
import { createScheduler } from "./lib/schedule.mjs";
import { createLoopbackServer, DEFAULT_PORT, hostOK, originOK, PLUGIN_SIGNATURE } from "./lib/server.mjs";
import { createStore } from "./lib/store.mjs";

ensureLoopbackNoProxy();

let activeServer = null;
let activeScheduler = null;
let activeJobs = null;
let activeStore = null;
let activePort = null;
let pendingPort = null;
let takeoverTimer = null;
let reconciling = false;
let lastStartError = null;
let pluginOptions = {};
let exitHooksBound = false;

const RETRY_DELAYS_MS = [100, 150, 250];
const DEFAULT_TAKEOVER_FAST_POLL_MS = 150;
const DEFAULT_TAKEOVER_FAST_WINDOW_MS = 10_000;
const DEFAULT_TAKEOVER_POLL_MS = 1000;
const EXPECTED_PLUGIN_ID = "magpie-fingerprint";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePort(value) {
  const port = Number(value ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return null;
  }
  return port;
}

function isPortBindError(err) {
  const code = String(err?.code || err?.errno || "").toUpperCase();
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "EADDRINUSE" ||
    code === "EACCES" ||
    msg.includes("in use") ||
    msg.includes("address already") ||
    msg.includes("failed to start server") ||
    msg.includes("port")
  );
}

function getGatewayUrl() {
  const saved = activeStore?.getState?.()?.gatewayUrl;
  return normalizeGatewayUrl(saved || pluginOptions.gatewayUrl || DEFAULT_GATEWAY_URL);
}

function bindExitHooksOnce() {
  if (exitHooksBound) return;
  exitHooksBound = true;
  const cleanup = () => {
    stopRunning();
  };
  try {
    process.once("SIGTERM", cleanup);
    process.once("SIGINT", cleanup);
    process.once("beforeExit", cleanup);
  } catch {
    // ignore
  }
}

function clearTakeoverTimer() {
  if (takeoverTimer) {
    clearTimeout(takeoverTimer);
    takeoverTimer = null;
  }
  pendingPort = null;
  reconciling = false;
}

function stopRunning() {
  clearTakeoverTimer();
  try {
    activeScheduler?.stop();
  } catch {
    // ignore
  }
  try {
    activeJobs?.stopAll();
  } catch {
    // ignore
  }
  try {
    activeServer?.stop();
  } catch {
    // ignore
  }
  activeScheduler = null;
  activeJobs = null;
  activeServer = null;
  activePort = null;
}

async function probeOwnServiceOnPort(port) {
  try {
    ensureLoopbackNoProxy();
    const res = await fetch(`http://127.0.0.1:${port}/api/identity`, {
      method: "GET",
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && data.plugin === EXPECTED_PLUGIN_ID && data.signature === PLUGIN_SIGNATURE);
  } catch {
    return false;
  }
}

function scheduleBackgroundTakeover(port, pollMs) {
  clearTakeoverTimer();
  pendingPort = port;
  const startedAt = Date.now();
  const fastPollMs = Math.min(pollMs, DEFAULT_TAKEOVER_FAST_POLL_MS);

  const scheduleNext = () => {
    if (!activeServer || activePort === port || pendingPort !== port) return;
    const elapsed = Date.now() - startedAt;
    const delay = elapsed < DEFAULT_TAKEOVER_FAST_WINDOW_MS ? fastPollMs : pollMs;
    takeoverTimer = setTimeout(() => {
      takeoverTimer = null;
      if (reconciling || !activeServer || activePort === port || pendingPort !== port) return;
      reconciling = true;
      try {
        activeServer.start(port);
        activePort = activeServer.port;
        lastStartError = null;
        clearTakeoverTimer();
        activeScheduler?.start();
        console.log(`[magpie-fingerprint] workbench listening on http://127.0.0.1:${activePort}`);
      } catch (err) {
        if (!isPortBindError(err)) {
          lastStartError = err?.message ?? String(err);
          console.error(`[magpie-fingerprint] ${lastStartError}`);
          stopRunning();
        } else {
          scheduleNext();
        }
      } finally {
        reconciling = false;
      }
    }, delay);
    takeoverTimer.unref?.();
  };

  scheduleNext();
}

async function startOnConfiguredPort(server, port, { retryDelays = RETRY_DELAYS_MS } = {}) {
  // Retry briefly on the exact configured port to smooth over Magpie hot-reload handoff.
  // Never silently bind an undeclared fallback port.
  let lastErr = null;
  for (let i = 0; i <= retryDelays.length; i++) {
    try {
      server.start(port);
      return server.port;
    } catch (err) {
      lastErr = err;
      if (!isPortBindError(err)) throw err;
      if (i < retryDelays.length) {
        await sleep(retryDelays[i]);
      }
    }
  }
  const wrapped = new Error(
    `Port ${port} is already in use or unavailable (${lastErr?.message || "bind failed"}). Pick another port in plugin settings and reload.`,
  );
  wrapped.isPortBind = true;
  throw wrapped;
}

export default {
  id: "magpie-fingerprint",
  async server(_input, options) {
    ensureLoopbackNoProxy();
    bindExitHooksOnce();
    pluginOptions = options ?? {};
    const port = parsePort(pluginOptions.port);
    if (port === null) {
      lastStartError = `Invalid port option: ${pluginOptions.port}`;
      console.error(`[magpie-fingerprint] ${lastStartError}`);
      return {};
    }

    if (activeServer && (activePort === port || pendingPort === port)) {
      return {};
    }
    if (activeServer) {
      stopRunning();
    }
    lastStartError = null;

    try {
      activeStore = createStore({ dataDir: pluginOptions.dataDir });
      activeJobs = createJobManager({ store: activeStore, getGatewayUrl });
      activeScheduler = createScheduler({ store: activeStore, jobs: activeJobs, getGatewayUrl });
      activeServer = createLoopbackServer({
        port,
        store: activeStore,
        jobs: activeJobs,
        scheduler: activeScheduler,
        getGatewayUrl,
      });
      const retryDelays = Array.isArray(pluginOptions._retryDelaysMs) ? pluginOptions._retryDelaysMs : RETRY_DELAYS_MS;
      activePort = await startOnConfiguredPort(activeServer, port, { retryDelays });
      activeScheduler.start();
      console.log(`[magpie-fingerprint] workbench listening on http://127.0.0.1:${activePort}`);
    } catch (err) {
      if (err?.isPortBind || isPortBindError(err)) {
        // Never deadlock Magpie host handover or give up permanently on a busy port:
        // return promptly so the outgoing host can exit, and take over the exact
        // configured port automatically as soon as it becomes free.
        const ownHolder = await probeOwnServiceOnPort(port);
        lastStartError = ownHolder
          ? `Port ${port} is currently held by another magpie-fingerprint host; waiting in background to take over when it frees.`
          : err?.message ?? String(err);
        if (ownHolder) {
          console.log(`[magpie-fingerprint] ${lastStartError}`);
        } else {
          console.error(`[magpie-fingerprint] ${lastStartError}`);
        }
        const pollMs =
          Number.isFinite(Number(pluginOptions._retryPollMs)) && Number(pluginOptions._retryPollMs) >= 10
            ? Number(pluginOptions._retryPollMs)
            : DEFAULT_TAKEOVER_POLL_MS;
        scheduleBackgroundTakeover(port, pollMs);
        return {};
      }
      lastStartError = err?.message ?? String(err);
      console.error(`[magpie-fingerprint] ${lastStartError}`);
      stopRunning();
    }
    return {};
  },
};

export const _internal = {
  hostOK,
  originOK,
  getPort: () => activePort,
  isWaitingForPort: () => pendingPort !== null,
  getLastError: () => lastStartError,
  getToken: () => activeServer?.token ?? null,
  stop: stopRunning,
};
