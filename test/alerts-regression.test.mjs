import { expect, test } from "bun:test";
import { createJobManager } from "../lib/jobs.mjs";
import { buildLinuxNotificationArgs, notifyIfAnomaly, sendWebhookNotification } from "../lib/notify.mjs";

const alert = {
  source: "auto", targetId: "target", accountPin: "provider/account",
  claimedModel: "model-a", verdict: { code: "mismatch", topModel: "model-b" },
};

function options() {
  const alertDedup = {};
  return {
    toastEnabled: false, webhookEnabled: true, webhookUrl: "https://mock.invalid",
    dedupEnabled: true, alertDedup, onAlertSent: (key, value) => { alertDedup[key] = value; },
  };
}

test("HTTP 200 with a rejected notification never counts as successful delivery", async () => {
  const send = (host, reply) => sendWebhookNotification({
    url: `https://${host}/hook`, title: "demo", body: "test", fetchImpl: async () => reply,
  });
  for (const [host, field] of [
    ["open.feishu.cn", "code"], ["oapi.dingtalk.com", "errcode"], ["qyapi.weixin.qq.com", "errcode"],
  ]) {
    expect((await send(host, Response.json({ [field]: 120 }))).sent).toBe(false);
    expect((await send(host, Response.json({ [field]: 0 }))).sent).toBe(true);
  }
  expect((await send("mock.invalid", Response.json({ ok: false }))).sent).toBe(false);
  expect((await send("mock.invalid", new Response("Login", { headers: { "content-type": "text/html" } }))).sent).toBe(false);
  expect((await send("mock.invalid", new Response("ok", { headers: { "content-type": "text/html" } }))).sent).toBe(false);
  expect((await send("mock.invalid", new Response(null, { status: 204 }))).sent).toBe(true);
  expect((await send("hooks.slack.com", new Response("ok"))).sent).toBe(true);
  expect((await send("hooks.slack.com", new Response("ok", { headers: { "content-type": "text/html" } }))).sent).toBe(true);
  expect((await send("hooks.slack.com", new Response("OK\n", { headers: { "content-type": "text/html; charset=utf-8" } }))).sent).toBe(true);
  expect((await send("hooks.slack.com", new Response("<html>Error</html>", { headers: { "content-type": "text/html" } }))).sent).toBe(false);
});

test("Linux notify-send args guard flag injection with -- and escape Pango markup in body", () => {
  const args = buildLinuxNotificationArgs({
    title: "--expire-time=0",
    body: "A & B -> <script>alert(1)</script>",
    iconPath: "",
  });
  const sepIdx = args.indexOf("--");
  expect(sepIdx).toBeGreaterThan(0);
  expect(args[sepIdx + 1]).toBe("--expire-time=0");
  expect(args[sepIdx + 2]).toBe("A &amp; B -&gt; &lt;script&gt;alert(1)&lt;/script&gt;");
});

test("a failing webhook does not claim delivery or block a later successful alert", async () => {
  const opts = options();
  const first = await notifyIfAnomaly(alert, { ...opts, webhookImpl: async () => ({ sent: false, status: 503 }) });
  expect(first.webhookSent).toBe(false);
  expect(first.channels.webhook).toBe("failed");
  expect(opts.alertDedup).toEqual({});
  const rejected = await notifyIfAnomaly(alert, { ...opts, webhookImpl: () => Promise.reject(Error("timeout")) });
  expect(rejected.suppressed).toBe(false);
  expect(opts.alertDedup).toEqual({});
  const working = { ...opts, webhookImpl: async () => ({ sent: true }) };
  expect((await notifyIfAnomaly(alert, working)).webhookSent).toBe(true);
  expect((await notifyIfAnomaly(alert, working)).suppressed).toBe(true);
});

test("cooldowns apply only to channels with confirmed success", async () => {
  for (const failed of ["desktop", "webhook"]) {
    const counts = { desktop: 0, webhook: 0 };
    const send = async channel => {
      counts[channel]++;
      return { sent: channel !== failed || counts[channel] > 1 };
    };
    const opts = {
      ...options(), toastEnabled: true, notifyImpl: () => send("desktop"), webhookImpl: () => send("webhook"),
    };
    const other = failed === "desktop" ? "webhook" : "desktop";
    const first = await notifyIfAnomaly(alert, opts);
    expect(first.channels).toEqual({ [failed]: "failed", [other]: "sent" });
    const retry = await notifyIfAnomaly(alert, opts);
    expect(retry.channels).toEqual({ [failed]: "sent", [other]: "suppressed" });
    expect(retry.suppressed).toBe(false);
    expect((await notifyIfAnomaly(alert, opts)).suppressed).toBe(true);
    expect(counts).toEqual({ [failed]: 2, [other]: 1 });
  }
});

test("unread alerts update independently of delivery and skip unverified pinned routes", async () => {
  const state = { toastEnabled: false, webhookEnabled: true, webhookUrl: "https://mock.invalid", alertDedup: {} };
  let unread = 0;
  let calls = 0;
  const store = {
    getState: () => state,
    recordAlertSent: (key, info) => { state.alertDedup[key] = info; },
    incrementUnreadAnomalies: () => ++unread,
  };
  let now = 1_000_000;
  const jobs = createJobManager({ store, nowFn: () => now, webhookImpl: async () => ({ sent: ++calls > 1 }) });
  await jobs.recordAnomalyIfNeeded({ ...alert, verdict: { ...alert.verdict, routedAccountMismatch: true } });
  expect(unread).toBe(0);
  expect(calls).toBe(0);
  const initial = await jobs.recordAnomalyIfNeeded(alert);
  expect(initial.webhookSent).toBe(false);
  expect(unread).toBe(1);
  now += 29_999;
  const pending = await jobs.recordAnomalyIfNeeded(alert);
  expect(pending.channels.webhook).toBe("backoff");
  expect(pending.suppressed).toBe(false);
  expect(calls).toBe(1);
  now++;
  expect((await jobs.recordAnomalyIfNeeded(alert)).webhookSent).toBe(true);
  expect(unread).toBe(1);
  expect(calls).toBe(2);
  expect((await jobs.recordAnomalyIfNeeded(alert)).suppressed).toBe(true);
  expect(calls).toBe(2);
  await jobs.recordAnomalyIfNeeded(alert, { dedup: false });
  expect(calls).toBe(3);
  expect(unread).toBe(2);
});
