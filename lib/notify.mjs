import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const TOAST_APP_ID = "Magpie.ModelFingerprint";
export const TOAST_APP_NAME = "模型指纹检测";
const PLUGIN_ICON_PATH = join(__dirname, "..", "page", "icon.png");

const ANOMALY_CODES = new Set(["version_mismatch", "family_mismatch", "mismatch", "not_model"]);
const DELIVERY_BACKOFF_MS = 30_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isAnomalyVerdict(verdict) {
  return Boolean(verdict && ANOMALY_CODES.has(verdict.code));
}

export function isDesktopNotifySupported(platform = process.platform) {
  return platform === "win32" || platform === "darwin" || platform === "linux";
}

export function validateWebhookUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("Webhook URL contains invalid characters or is too long");
  }
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error("Invalid Webhook URL format");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Webhook URL must use http or https");
  }
  if (u.username || u.password) {
    throw new Error("Webhook URL must not include embedded credentials");
  }
  return trimmed;
}

export function buildMacOsNotificationArgs({ title, body }) {
  const safeTitle = String(title || TOAST_APP_NAME).replace(/[\r\n]+/g, " ").slice(0, 120);
  const safeBody = String(body || "").replace(/[\r\n]+/g, " ").slice(0, 240);
  return [
    "-e",
    "on run argv",
    "-e",
    "display notification (item 2 of argv) with title (item 1 of argv)",
    "-e",
    "end run",
    "--",
    safeTitle,
    safeBody,
  ];
}

function escapePangoMarkup(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildLinuxNotificationArgs({ title, body, iconPath = PLUGIN_ICON_PATH }) {
  const safeTitle = String(title || TOAST_APP_NAME).replace(/[\r\n]+/g, " ").slice(0, 120);
  const safeBody = escapePangoMarkup(String(body || "").slice(0, 240));
  const args = ["-a", TOAST_APP_NAME];
  if (iconPath && existsSync(iconPath)) {
    args.push("-i", iconPath);
  }
  args.push("--", safeTitle, safeBody);
  return args;
}

function escapeXml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildWindowsToastPayload({ title, body, iconPath = PLUGIN_ICON_PATH }) {
  const safeTitle = escapeXml(String(title || TOAST_APP_NAME).slice(0, 120));
  const safeBody = escapeXml(String(body || "").slice(0, 240));
  const resolvedIconPath = iconPath && existsSync(iconPath) ? iconPath : "";
  const logoTag = resolvedIconPath
    ? `<image placement="appLogoOverride" src="${escapeXml(pathToFileURL(resolvedIconPath).href)}"/>`
    : "";
  const xml =
    `<toast><visual><binding template="ToastGeneric">` +
    `${logoTag}` +
    `<text>${safeTitle}</text>` +
    `<text>${safeBody}</text>` +
    `</binding></visual></toast>`;
  return {
    appId: TOAST_APP_ID,
    displayName: TOAST_APP_NAME,
    iconPath: resolvedIconPath,
    xml,
  };
}

function buildToastPowerShellScript() {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    "$b64 = ([Console]::In.ReadToEnd()).Trim()",
    "$data = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) | ConvertFrom-Json",
    "$regPath = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $data.appId",
    "if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }",
    "Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value $data.displayName -Type String",
    "Set-ItemProperty -Path $regPath -Name 'ShowInSettings' -Value 1 -Type DWord",
    "if ($data.iconPath -and (Test-Path $data.iconPath)) { Set-ItemProperty -Path $regPath -Name 'IconUri' -Value $data.iconPath -Type String; Set-ItemProperty -Path $regPath -Name 'IconBackgroundColor' -Value '0' -Type String }",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$doc.LoadXml($data.xml)",
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
    "$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($data.appId)",
    "$setting = [string]$notifier.Setting",
    "if ($setting -and $setting -ne 'Enabled') { Write-Error ('TOAST_SETTING:' + $setting); exit 2 }",
    "$notifier.Show($toast)",
    "Write-Output 'TOAST_OK'",
  ].join("; ");
}

// Both entry points wait for the OS command. Starting the process alone does
// not establish that the notification was accepted.
export { sendWindowsToastAsync as sendWindowsToast, sendDesktopNotificationAsync as sendDesktopNotification };

export function sendWindowsToastAsync({
  title,
  body,
  enabled = true,
  iconPath = PLUGIN_ICON_PATH,
  timeoutMs = 8_000,
}) {
  if (!enabled || process.platform !== "win32") {
    return Promise.resolve({ sent: false, reason: !enabled ? "disabled" : "unsupported_platform" });
  }

  const payload = buildWindowsToastPayload({ title, body, iconPath });
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const encoded = Buffer.from(buildToastPowerShellScript(), "utf16le").toString("base64");

  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } catch (err) {
      finish({ sent: false, reason: err?.message || String(err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ sent: false, reason: "Windows 桌面通知发送超时" });
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ sent: false, reason: err?.message || String(err) });
    });
    child.on("close", (code) => {
      if (code === 0 && stdout.includes("TOAST_OK")) {
        finish({ sent: true });
        return;
      }
      const settingMatch = stderr.match(/TOAST_SETTING:([A-Za-z0-9_]+)/);
      if (settingMatch) {
        finish({
          sent: false,
          reason: `Windows 系统通知已禁用（${settingMatch[1]}），请在系统「通知」设置中开启。`,
        });
        return;
      }
      const detail = stderr.replace(/#< CLIXML[\s\S]*$/m, "").trim() || `PowerShell exit code ${code}`;
      finish({ sent: false, reason: detail });
    });

    try {
      child.stdin?.on("error", () => {});
      child.stdin.write(payloadB64);
      child.stdin.end();
    } catch (err) {
      finish({ sent: false, reason: err?.message || String(err) });
    }
  });
}

export function sendDesktopNotificationAsync({
  title,
  body,
  enabled = true,
  iconPath = PLUGIN_ICON_PATH,
  timeoutMs = 8_000,
  platform = process.platform,
}) {
  if (!enabled) {
    return Promise.resolve({ sent: false, reason: "disabled" });
  }
  if (platform === "win32") {
    return sendWindowsToastAsync({ title, body, enabled, iconPath, timeoutMs });
  }
  if (platform !== "darwin" && platform !== "linux") {
    return Promise.resolve({ sent: false, reason: "unsupported_platform" });
  }
  const cmd = platform === "darwin" ? "osascript" : "notify-send";
  const args =
    platform === "darwin"
      ? buildMacOsNotificationArgs({ title, body })
      : buildLinuxNotificationArgs({ title, body, iconPath });

  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish({ sent: false, reason: err?.message || String(err) });
      return;
    }
    let stderr = "";
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ sent: false, reason: "桌面通知发送超时" });
    }, timeoutMs);
    child.stderr?.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ sent: false, reason: err?.message || String(err) });
    });
    child.on("close", (code) => {
      if (code === 0) finish({ sent: true, platform });
      else finish({ sent: false, reason: stderr.trim() || `${cmd} exited ${code}` });
    });
  });
}

export function buildWebhookPayload(url, { title, body, record = null }) {
  const text = `${title}\n${body}`.trim();
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (host.includes("feishu.cn") || host.includes("larksuite.com")) {
    return { msg_type: "text", content: { text } };
  }
  if (host.includes("dingtalk.com") || host.includes("weixin.qq.com")) {
    return { msgtype: "text", text: { content: text } };
  }
  if (host.includes("discord.com") || host.includes("discordapp.com")) {
    return { content: text };
  }
  if (host.includes("hooks.slack.com")) {
    return { text };
  }
  return {
    event: "magpie_fingerprint_alert",
    title,
    body,
    text,
    timestamp: new Date().toISOString(),
    target: record
      ? {
          id: record.targetId || null,
          alias: record.targetAlias || null,
          providerName: record.providerName || "",
          accountPin: record.accountPin || "",
          accountLabel: record.accountLabel || "",
          credentialId: record.credentialId || "",
          credentialLabel: record.credentialLabel || "",
          claimedModel: record.claimedDisplayName || record.claimedModel || "",
          api: record.api || "",
          source: record.source || "",
        }
      : null,
    verdict: record?.verdict || null,
    usage: record?.usage || null,
  };
}

async function readWebhookReply(res) {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > 64 * 1024) throw new Error("Webhook response too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return (text + decoder.decode()).trim();
}

export async function sendWebhookNotification({
  url,
  title,
  body,
  record = null,
  timeoutMs = 8_000,
  fetchImpl = globalThis.fetch,
}) {
  let cleanUrl;
  try {
    cleanUrl = validateWebhookUrl(url);
  } catch (err) {
    return { sent: false, reason: err?.message || "Invalid Webhook URL" };
  }
  if (!cleanUrl) {
    return { sent: false, reason: "Webhook URL is empty" };
  }
  const payload = buildWebhookPayload(cleanUrl, { title, body, record });
  try {
    const res = await fetchImpl(cleanUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "magpie-fingerprint",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return { sent: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    // Robot endpoints can report an application error inside HTTP 200.
    const robot = Boolean(payload.msg_type || payload.msgtype);
    const type = (res.headers.get("content-type") || "").toLowerCase();
    let host = "";
    try {
      host = new URL(cleanUrl).hostname.toLowerCase();
    } catch {
      host = "";
    }
    const isSlack = host === "hooks.slack.com" || host.endsWith(".hooks.slack.com");
    if (robot || type.includes("json")) {
      const text = await readWebhookReply(res);
      const reply = text ? JSON.parse(text) : null;
      const code = reply?.errcode ?? (robot ? reply?.code ?? reply?.StatusCode : undefined);
      if (reply?.ok === false || reply?.success === false ||
          ((robot || code != null) && code !== 0 && code !== "0")) {
        return { sent: false, status: res.status, reason: "Webhook rejected the notification" };
      }
    } else if (type.includes("text/html")) {
      const text = await readWebhookReply(res);
      if (isSlack && text.trim().toLowerCase() === "ok") {
        return { sent: true, status: res.status };
      }
      return { sent: false, status: res.status, reason: "Unexpected HTML response from Webhook" };
    } else {
      res.body?.cancel().catch(() => {});
    }
    return { sent: true, status: res.status };
  } catch (err) {
    return { sent: false, reason: err?.message || String(err) };
  }
}

export async function notifyIfAnomaly(
  record,
  {
    toastEnabled = true,
    notifyOnError = false,
    webhookEnabled = false,
    webhookUrl = "",
    dedupEnabled = false,
    alertCooldownMinutes = 60,
    alertDedup = {},
    deliveryBackoff = null,
    nowMs = Date.now(),
    onAnomaly = null,
    onAlertSent = null,
    notifyImpl = sendDesktopNotificationAsync,
    webhookImpl = sendWebhookNotification,
  } = {},
) {
  const v = record?.verdict;
  const isErrorAlert = Boolean(notifyOnError && v?.code === "error");
  if (!isAnomalyVerdict(v) && !isErrorAlert) {
    return { anomaly: false, notified: false, webhookSent: false, suppressed: false };
  }

  const baseDedupKey =
    record.targetId ||
    record.magpieModelId ||
    `${record.baseUrl || ""}::${String(record.claimedModel || "").toLowerCase()}`;
  const accountKey = String(record.accountPin || record.credentialId || "").trim();
  const scopedKey = accountKey ? `${baseDedupKey}::${accountKey}` : baseDedupKey;
  const dedupKey = v.code === "version_mismatch" ? `${scopedKey}::version` : scopedKey;
  const signature = `${v.code}:${v.topModel || ""}:${isErrorAlert ? String(record.error || v.reason || "").slice(0, 80) : ""}`;

  function cooling(key) {
    const prev = alertDedup?.[key];
    const age = nowMs - Date.parse(prev?.sentAt);
    return dedupEnabled && alertCooldownMinutes > 0 && prev?.signature === signature &&
      age >= 0 && age < alertCooldownMinutes * 60_000;
  }
  const info = { signature, verdictCode: v.code, sentAt: new Date(nowMs).toISOString() };
  const inboxKey = `${dedupKey}::inbox`;
  if (!cooling(inboxKey)) onAnomaly?.(inboxKey, info);

  if (deliveryBackoff) {
    for (const [key, retry] of deliveryBackoff) {
      if (retry.until <= nowMs) deliveryBackoff.delete(key);
    }
  }
  async function deliver(channel, enabled, send) {
    if (!enabled) return "disabled";
    const key = `${dedupKey}::${channel}`;
    if (cooling(key)) return "suppressed";
    if (deliveryBackoff?.get(key)?.signature === signature) return "backoff";
    let result;
    try {
      result = await send();
    } catch {
      result = null;
    }
    if (!result?.sent) {
      deliveryBackoff?.set(key, { signature, until: nowMs + DELIVERY_BACKOFF_MS });
      return "failed";
    }
    deliveryBackoff?.delete(key);
    onAlertSent?.(key, info);
    return "sent";
  }

  const accountDisplay = String(
    record.accountLabel || record.credentialLabel || record.accountPin || "",
  ).trim();
  const targetName =
    record.providerName
      ? accountDisplay
        ? `${record.providerName} [${accountDisplay}] · ${record.claimedDisplayName || record.claimedModel}`
        : `${record.providerName} · ${record.claimedDisplayName || record.claimedModel}`
      : record.targetAlias ||
        (accountDisplay
          ? `[${accountDisplay}] · ${record.claimedDisplayName || record.claimedModel}`
          : record.claimedDisplayName || record.claimedModel);
  const topLabel = v.topModelName || v.topModel || "未知";
  const pct = typeof v.probability === "number" ? `${(v.probability * 100).toFixed(1)}%` : "—";
  const label = {
    version_mismatch: "版本差异",
    family_mismatch: "同家族异型号",
    mismatch: "疑似跨家族替换",
    error: "渠道检测报错",
    not_model: "疑似非大模型输出",
  }[v.code];
  const title = `${TOAST_APP_NAME} · ${label}`;
  const body =
    v.code === "error"
      ? `${targetName} → ${String(record.error || v.reason || "请求失败").slice(0, 160)}`
      : v.code === "version_mismatch"
        ? `${targetName} · 指定 ${v.matchedEntry?.model || record.claimedModel} → 指纹最像 ${v.topModel || topLabel} (${pct})`
        : `${targetName} → 实测最像 ${topLabel} (${pct})`;

  const cleanHook = typeof webhookUrl === "string" ? webhookUrl.trim() : "";
  const [desktop, webhook] = await Promise.all([
    deliver("desktop", toastEnabled, () => notifyImpl({ enabled: true, title, body })),
    deliver("webhook", webhookEnabled && cleanHook, () => webhookImpl({ url: cleanHook, title, body, record })),
  ]);
  const enabledChannels = [desktop, webhook].filter(status => status !== "disabled");
  const suppressed = enabledChannels.length > 0 && enabledChannels.every(status => status === "suppressed");
  return {
    anomaly: true,
    notified: desktop === "sent",
    webhookSent: webhook === "sent",
    channels: { desktop, webhook },
    suppressed,
    ...(suppressed ? { reason: "cooldown_dedup" } : {}),
  };
}
