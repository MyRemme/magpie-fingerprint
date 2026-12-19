(() => {
  const DEFAULT_PORT = 43881;
  const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
  const $ = (id) => document.getElementById(id);
  const stayOnShell = new URLSearchParams(location.search).has("settings");

  const I18N = {
    zh: {
      title: "模型指纹检测",
      subtitle: "直接检测 Magpie 已接入的提供商与模型，或检测任意外部接口",
      openWorkbench: "进入检测工作台",
      connHeading: "服务与连接",
      serviceAddr: "回环工作台地址",
      gatewayAddr: "Magpie 网关地址",
      settingsHeading: "插件端口与网关设置",
      portLabel: "回环端口（1024–65535，默认 43881）",
      gatewayLabel: "Magpie 网关地址（默认 http://127.0.0.1:3425）",
      saveOptions: "保存设置",
      randomPort: "端口被占？随机换一个",
      sourceCode: "源码",
      noticeHeading: "说明",
      noticeText: "结果是基于 Dubias 参考库的封闭集合统计排序，不是模型身份证明。仅支持桌面端 / 本机浏览器回环访问，不拦截 Agent 日常流量。",
      invalidPort: "端口必须是 1024–65535 的整数。",
      invalidGateway: "网关地址必须是合法的 http/https URL。",
      saving: "正在保存…",
      saved: "已保存设置。",
      saveFailed: "保存失败，请稍后重试（选项限频每秒一次）。",
      providersReady: "已读取 Magpie 提供商：",
      checkingService: "正在核验本地检测服务…",
      portInUseOther: "当前端口已被其他程序占用，请在下方更换端口并保存设置后重载插件。",
      serviceNotRunning: "未检测到模型指纹检测服务（端口被占用或服务未启动），请稍候重试、更换端口或在 Magpie 插件页重新启用本插件。",
      remoteUnsupported: "当前通过远程浏览器访问且 Magpie 未提供服务转发地址，请升级 Magpie 或通过 SSH 转发插件端口到本机。",
    },
    en: {
      title: "Model Fingerprint",
      subtitle: "Test connected Magpie providers & models directly, or probe external APIs",
      openWorkbench: "Open Workbench",
      connHeading: "Service & Connection",
      serviceAddr: "Loopback Workbench",
      gatewayAddr: "Magpie Gateway",
      settingsHeading: "Plugin Port & Gateway Options",
      portLabel: "Loopback port (1024–65535, default 43881)",
      gatewayLabel: "Magpie gateway URL (default http://127.0.0.1:3425)",
      saveOptions: "Save Settings",
      randomPort: "Port busy? Pick random",
      sourceCode: "Source",
      noticeHeading: "Note",
      noticeText: "Results are closed-set rankings within the Dubias reference bank, not identity proof. Loopback access works on desktop/local browser only.",
      invalidPort: "Port must be an integer between 1024 and 65535.",
      invalidGateway: "Gateway URL must be a valid http/https address.",
      saving: "Saving…",
      saved: "Settings saved.",
      saveFailed: "Failed to save (options are throttled to once per second).",
      providersReady: "Magpie providers read: ",
      checkingService: "Verifying local workbench service…",
      portInUseOther: "This port is occupied by another program. Pick a different port below, save, and reload the plugin.",
      serviceNotRunning: "Workbench service did not answer on this port (port in use or service stopped). Retry in a moment, pick another port below, or toggle the plugin in Magpie.",
      remoteUnsupported: "Upgrade Magpie for remote plugin service proxying, or forward the plugin port to this computer over SSH.",
    },
  };

  const EXPECTED_PLUGIN = "magpie-fingerprint";
  const EXPECTED_SIGNATURE = "magpie-fingerprint-workbench-v1";

  let lang = "zh";
  let dark = false;
  let savedOptions = {};
  let providerCount = 0;
  let providerMap = {};
  let providerIconMap = {};

  function normalizeProviderIcon(raw) {
    const icon = String(raw || "").trim();
    if (!icon) return "";
    if (/^data:image\/(svg\+xml|png|webp|jpeg|gif|x-icon);/i.test(icon) && icon.length <= 512 * 1024) {
      return icon;
    }
    if (/^https:\/\//i.test(icon) && icon.length <= 2048) {
      return icon;
    }
    if (/^file:[a-zA-Z0-9._-]+$/.test(icon) && !icon.includes("..")) {
      return icon;
    }
    const localMatch = icon.match(
      /^(?:(?:https?:\/\/(?:127\.0\.0\.1|localhost|wails\.localhost)(?::\d+)?|wails:\/\/localhost)?\/)?icons\/([a-zA-Z0-9._-]+)$/i,
    );
    if (localMatch && !localMatch[1].includes("..")) {
      return `file:${localMatch[1]}`;
    }
    if (/^[a-zA-Z0-9._-]{1,64}$/.test(icon)) {
      return `slug:${icon}`;
    }
    return "";
  }

  function pickLang(raw) {
    return String(raw || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  function isLoopbackHost(host) {
    const h = String(host || "")
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    return !h || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
  }

  function resolveProxyServiceUrl() {
    const injected = window.magpie?.service;
    if (typeof injected !== "string" || !injected.trim()) return "";
    try {
      const u = new URL(injected.trim(), location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      // Legacy Wails desktop URL without proxy path has no TCP listener on custom ports.
      if (
        (u.hostname === "wails.localhost" || u.hostname.endsWith(".wails.localhost")) &&
        !u.pathname.includes("_magpie/service")
      ) {
        return "";
      }
      if (!u.pathname.endsWith("/")) u.pathname += "/";
      return u.href;
    } catch {
      return "";
    }
  }

  function serviceBaseUrl() {
    const proxyUrl = resolveProxyServiceUrl();
    if (proxyUrl) return proxyUrl.replace(/\/+$/, "");
    const savedPort = (() => {
      const p = Number(savedOptions?.port);
      return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : null;
    })();
    const fallbackPort = savedPort ?? DEFAULT_PORT;
    return `http://127.0.0.1:${fallbackPort}`;
  }

  function gatewayUrl() {
    return String(savedOptions?.gatewayUrl || DEFAULT_GATEWAY).replace(/\/+$/, "");
  }

  function collectThemeTokens() {
    const cs = getComputedStyle(document.documentElement);
    const names = [
      "--magpie-bg",
      "--magpie-card",
      "--magpie-fg",
      "--magpie-muted",
      "--magpie-line",
      "--magpie-accent",
      "--magpie-accent-soft",
      "--magpie-accent-fg",
      "--magpie-red",
      "--magpie-green",
      "--magpie-font",
      "--magpie-code",
    ];
    const tokens = {};
    for (const name of names) {
      const val = cs.getPropertyValue(name).trim();
      if (val) tokens[name] = val;
    }
    return tokens;
  }

  function encodeThemeHash() {
    // Only non-sensitive theme tokens & language; never put provider lists or user data in URL hash.
    const payload = {
      lang,
      dark,
      tokens: collectThemeTokens(),
    };
    const json = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /**
   * Verify that the configured loopback port is actually answered by magpie-fingerprint
   * before navigating. Distinguishes:
   *  - "ok": confirmed magpie-fingerprint identity
   *  - "other": port responded, but NOT with magpie-fingerprint's plugin id + signature
   *  - "unreachable": connection refused / timed out
   *  - "csp_blocked": sandbox connect-src 'none' prevented preflight fetch
   */
  async function verifyPluginService(baseUrl) {
    let cspBlocked = false;
    let resolveViolation = null;
    const violationSeen = new Promise((resolve) => {
      resolveViolation = resolve;
    });
    const onViolation = (ev) => {
      const dir = String(ev.effectiveDirective || ev.violatedDirective || "").toLowerCase();
      if (dir.includes("connect-src") || dir.includes("default-src")) {
        cspBlocked = true;
        resolveViolation?.(true);
      }
    };
    window.addEventListener("securitypolicyviolation", onViolation, true);
    document.addEventListener("securitypolicyviolation", onViolation, true);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    let cspWaitTimer = null;
    try {
      const res = await fetch(`${baseUrl}/api/identity`, {
        method: "GET",
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) return { status: "other" };
      const data = await res.json().catch(() => null);
      if (data && data.plugin === EXPECTED_PLUGIN && data.signature === EXPECTED_SIGNATURE) {
        return { status: "ok" };
      }
      return { status: "other" };
    } catch {
      // Per W3C CSP3, fetch() rejects on the microtask queue before the queued
      // securitypolicyviolation task fires. Yield briefly so CSP connect-src 'none'
      // in Magpie's sandbox iframe is reliably detected before removing listeners.
      if (!cspBlocked) {
        await Promise.race([
          violationSeen,
          new Promise((resolve) => {
            cspWaitTimer = setTimeout(resolve, 150);
          }),
        ]);
      }
      return { status: cspBlocked ? "csp_blocked" : "unreachable" };
    } finally {
      clearTimeout(timer);
      if (cspWaitTimer) clearTimeout(cspWaitTimer);
      window.removeEventListener("securitypolicyviolation", onViolation, true);
      document.removeEventListener("securitypolicyviolation", onViolation, true);
    }
  }

  let navFallbackTimer = null;

  function armNavigationFallback() {
    if (navFallbackTimer) clearTimeout(navFallbackTimer);
    navFallbackTimer = setTimeout(() => {
      setStatus("serviceNotRunning", true);
    }, 4500);
  }

  async function navigateToWorkbench() {
    const proxyUrl = resolveProxyServiceUrl();
    let target;
    if (proxyUrl) {
      // Navigate to the service root ("/") so Magpie's reverse proxy waits for the
      // plugin host (pageHost) and serves its auto-retry splash while booting.
      target = new URL(proxyUrl);
    } else {
      if (!isLoopbackHost(location.hostname)) {
        setStatus("remoteUnsupported", true);
        return;
      }
      const base = serviceBaseUrl();
      setStatus("checkingService", false);
      const probe = await verifyPluginService(base);
      if (probe.status === "other") {
        setStatus("portInUseOther", true);
        return;
      }
      if (probe.status === "unreachable") {
        setStatus("serviceNotRunning", true);
        return;
      }
      target = new URL("/", base);
    }
    target.searchParams.set("lang", lang);
    target.searchParams.set("theme", dark ? "dark" : "light");
    target.hash = "ctx=" + encodeThemeHash();
    // Pass non-credential provider names & icon references via in-memory window.name
    // (never placed in the URL hash; cleared immediately by the workbench on bootstrap).
    try {
      if (Object.keys(providerMap).length || Object.keys(providerIconMap).length) {
        window.name = JSON.stringify({
          __magpieFpCtx: 1,
          providers: providerMap,
          providerIcons: providerIconMap,
        });
      }
    } catch {
      // ignore window.name quota errors
    }
    armNavigationFallback();
    location.assign(target.href);
  }

  function applyTexts() {
    const dict = I18N[lang] || I18N.en;
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-t]").forEach((el) => {
      if (dict[el.dataset.t]) el.textContent = dict[el.dataset.t];
    });
    $("service-url").textContent = serviceBaseUrl();
    $("gateway-url").textContent = gatewayUrl();
    $("provider-summary").textContent = providerCount > 0 ? `${dict.providersReady}${providerCount}` : "";
  }

  function setStatus(key, isError = false) {
    const dict = I18N[lang] || I18N.en;
    const el = $("status");
    el.textContent = dict[key] || key;
    el.dataset.error = String(isError);
    el.hidden = false;
  }

  $("open-workbench").addEventListener("click", navigateToWorkbench);

  async function saveOptions() {
    const rawPort = $("port-input").value.trim();
    const port = rawPort === "" ? DEFAULT_PORT : Number(rawPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setStatus("invalidPort", true);
      return;
    }
    const rawGw = $("gateway-input").value.trim() || DEFAULT_GATEWAY;
    let gw;
    try {
      const u = new URL(rawGw);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
      gw = `${u.protocol}//${u.host}`;
    } catch {
      setStatus("invalidGateway", true);
      return;
    }
    $("save-options").disabled = true;
    setStatus("saving", false);
    try {
      const current = (await magpie.options.get()) || {};
      savedOptions = await magpie.options.set({ ...current, port, gatewayUrl: gw });
      applyTexts();
      setStatus("saved", false);
    } catch {
      setStatus("saveFailed", true);
    } finally {
      $("save-options").disabled = false;
    }
  }

  $("settings-form").addEventListener("submit", (e) => e.preventDefault());
  $("save-options").addEventListener("click", saveOptions);
  $("random-port")?.addEventListener("click", async () => {
    const nextPort = 34000 + Math.floor(Math.random() * 15000);
    $("port-input").value = String(nextPort);
    await saveOptions();
  });

  (async () => {
    try {
      const theme = await magpie.ready;
      lang = pickLang(theme?.lang || navigator.language);
      dark = Boolean(theme?.dark);
      magpie.onTheme?.((t) => {
        lang = pickLang(t?.lang || navigator.language);
        dark = Boolean(t?.dark);
        applyTexts();
      });
      savedOptions = (await magpie.options.get()) || {};
      $("port-input").value = String(savedOptions.port ?? DEFAULT_PORT);
      $("gateway-input").value = String(savedOptions.gatewayUrl ?? DEFAULT_GATEWAY);

      try {
        const provs = await magpie.read("providers:list");
        const list = Array.isArray(provs) ? provs : Array.isArray(provs?.providers) ? provs.providers : [];
        providerCount = list.length;
        providerMap = {};
        providerIconMap = {};
        for (const p of list) {
          const id = String(p?.id || p?.key || "").trim();
          if (!id) continue;
          const name = String(p?.name || p?.label || p?.title || "").trim();
          if (name) providerMap[id] = name;
          const icon = normalizeProviderIcon(
            p?.icon || p?.iconUrl || p?.icon_url || p?.iconData || p?.logo || p?.avatar,
          );
          if (icon) providerIconMap[id] = icon;
        }
      } catch {
        // providers:list optional; workbench still fetches /v1/models directly
      }
    } catch {
      lang = pickLang(navigator.language);
      $("port-input").value = String(DEFAULT_PORT);
      $("gateway-input").value = DEFAULT_GATEWAY;
    }

    applyTexts();
    const navType = performance.getEntriesByType?.("navigation")?.[0]?.type;
    // Auto-open the workbench directly when clicked from Magpie's sidebar,
    // unless the user intentionally returned via Back / ?settings=1.
    if (!stayOnShell && navType !== "back_forward" && window.magpie) {
      navigateToWorkbench();
    }
  })();
})();
