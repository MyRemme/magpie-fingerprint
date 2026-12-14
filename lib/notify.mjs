import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const TOAST_APP_ID = "Magpie.ModelFingerprint";
export const TOAST_APP_NAME = "模型指纹检测";
const PLUGIN_ICON_PATH = join(__dirname, "..", "page", "icon.png");

const ANOMALY_CODES = new Set(["family_mismatch", "mismatch", "not_model"]);

export function isAnomalyVerdict(verdict) {
  return Boolean(verdict && ANOMALY_CODES.has(verdict.code));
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

/**
 * Send a native Windows 10/11 desktop Toast notification (non-blocking, best-effort).
 * Uses UTF-8 Base64 over stdin so Chinese/Unicode text is immune to Windows CP936/GBK console codepages,
 * and registers a per-user HKCU AUMID so the notification shows the plugin icon and 「模型指纹检测」 name.
 */
export function sendWindowsToast({ title, body, enabled = true, iconPath = PLUGIN_ICON_PATH }) {
  if (!enabled || process.platform !== "win32") {
    return { sent: false, reason: !enabled ? "disabled" : "unsupported_platform" };
  }

  const payload = buildWindowsToastPayload({ title, body, iconPath });
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const encoded = Buffer.from(buildToastPowerShellScript(), "utf16le").toString("base64");

  try {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
        detached: true,
      },
    );
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin.write(payloadB64);
    child.stdin.end();
    child.unref();
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err?.message || String(err) };
  }
}

/**
 * Send a native Windows 10/11 desktop Toast and await delivery verification.
 * Used by the manual "Test Toast" button so errors or disabled OS settings are surfaced accurately.
 */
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
    const timer = setTimeout(() => {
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

export function notifyIfAnomaly(record, { toastEnabled = true, notifyImpl = sendWindowsToast } = {}) {
  if (!isAnomalyVerdict(record?.verdict)) {
    return { anomaly: false, notified: false };
  }
  const v = record.verdict;
  const targetName =
    record.providerName
      ? `${record.providerName} · ${record.claimedDisplayName || record.claimedModel}`
      : record.targetAlias || record.claimedDisplayName || record.claimedModel;
  const topLabel = v.topModelName || v.topModel || "未知";
  const pct = typeof v.probability === "number" ? `${(v.probability * 100).toFixed(1)}%` : "—";
  const label =
    v.code === "family_mismatch"
      ? "疑似同家族降级/变体"
      : v.code === "mismatch"
        ? "疑似跨家族替换"
        : "疑似非大模型输出";
  const res = notifyImpl({
    enabled: toastEnabled,
    title: `${TOAST_APP_NAME} · ${label}`,
    body: `${targetName} → 实测最像 ${topLabel} (${pct})`,
  });
  return { anomaly: true, notified: Boolean(res?.sent) };
}
