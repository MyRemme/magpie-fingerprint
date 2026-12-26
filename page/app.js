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
      waitingService: "正在等待本地检测服务就绪，请稍候…",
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
      waitingService: "Waiting for local workbench service to become ready…",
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
  let requestedProvider = { id: "", name: "" };
  let navRunId = 0;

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
      // Only URLs routed through Magpie's /_magpie/service proxy provide Magpie's
      // built-in host startup wait & auto-retry splash. Direct loopback URLs such as
      // http://127.0.0.1:43881/ must go through our own readiness check first so a
      // cold-start or hot-reload race never lands on Chromium's "refused to connect" page.
      if (!u.pathname.includes("_magpie/service")) {
        return "";
      }
      if (!u.pathname.endsWith("/")) u.pathname += "/";
      return u.href;
    } catch {
      return "";
    }
  }

  function resolveDirectServiceBaseUrl() {
    const savedPort = (() => {
      const p = Number(savedOptions?.port);
      return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : null;
    })();
    const injected = window.magpie?.service;
    if (typeof injected === "string" && injected.trim()) {
      try {
        const u = new URL(injected.trim(), location.href);
        if (
          (u.protocol === "http:" || u.protocol === "https:") &&
          !u.pathname.includes("_magpie/service") &&
          u.hostname !== "wails.localhost" &&
          !u.hostname.endsWith(".wails.localhost") &&
          isLoopbackHost(u.hostname)
        ) {
          if (savedPort !== null) {
            u.port = String(savedPort);
          }
          return u.origin;
        }
      } catch {
        // fall through to configured port
      }
    }
    const fallbackPort = savedPort ?? DEFAULT_PORT;
    return `http://127.0.0.1:${fallbackPort}`;
  }

  function serviceBaseUrl() {
    const proxyUrl = resolveProxyServiceUrl();
    if (proxyUrl) return proxyUrl.replace(/\/+$/, "");
    return resolveDirectServiceBaseUrl();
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

  function probePluginImage(baseUrl, timeoutMs = 1500) {
    return new Promise((resolve) => {
      let settled = false;
      let cspBlocked = false;
      const img = new Image();
      const finish = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("securitypolicyviolation", onViolation, true);
        document.removeEventListener("securitypolicyviolation", onViolation, true);
        img.onload = null;
        img.onerror = null;
        resolve({ status });
      };
      const onViolation = (ev) => {
        const dir = String(ev.effectiveDirective || ev.violatedDirective || "").toLowerCase();
        if (dir.includes("img-src") || dir.includes("default-src")) {
          cspBlocked = true;
          finish("csp_blocked");
        }
      };
      window.addEventListener("securitypolicyviolation", onViolation, true);
      document.addEventListener("securitypolicyviolation", onViolation, true);
      const timer = setTimeout(() => finish(cspBlocked ? "csp_blocked" : "unreachable"), timeoutMs);
      img.onload = () => finish("ok");
      img.onerror = () => {
        // Yield briefly so any queued securitypolicyviolation fires first.
        setTimeout(() => finish(cspBlocked ? "csp_blocked" : "unreachable"), 80);
      };
      img.src = `${baseUrl}/icon.svg?probe=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForLocalService(baseUrl, runId, { maxWaitMs = 12_000, intervalMs = 250 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    let useImgOnly = false;
    while (runId === navRunId) {
      let probe;
      if (!useImgOnly) {
        probe = await verifyPluginService(baseUrl);
        if (probe.status === "csp_blocked") {
          useImgOnly = true;
          probe = await probePluginImage(baseUrl);
        }
      } else {
        probe = await probePluginImage(baseUrl);
      }

      if (runId !== navRunId) return { status: "cancelled" };
      if (probe.status === "ok" || probe.status === "other" || probe.status === "csp_blocked") {
        return probe;
      }
      if (Date.now() >= deadline) {
        return probe;
      }
      setStatus("waitingService", false);
      await sleep(intervalMs);
    }
    return { status: "cancelled" };
  }

  let navFallbackTimer = null;

  function armNavigationFallback() {
    if (navFallbackTimer) clearTimeout(navFallbackTimer);
    navFallbackTimer = setTimeout(() => {
      setStatus("serviceNotRunning", true);
    }, 4500);
  }

  function setRequestedProvider(provider) {
    const id = String(provider?.id || "").trim();
    if (!id) return false;
    requestedProvider = {
      id,
      name: String(provider?.name || "").trim(),
    };
    return true;
  }

  async function navigateToWorkbench() {
    const runId = ++navRunId;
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
      const base = resolveDirectServiceBaseUrl();
      setStatus("checkingService", false);
      const probe = await waitForLocalService(base, runId);
      if (runId !== navRunId || probe.status === "cancelled") return;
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
    if (requestedProvider.id) {
      target.searchParams.set("provider", requestedProvider.id);
    }
    target.hash = "ctx=" + encodeThemeHash();
    // Pass non-credential provider names, icon references & action provider via in-memory window.name
    // (never placed in the URL hash; cleared immediately by the workbench on bootstrap).
    try {
      const hasContext =
        Object.keys(providerMap).length ||
        Object.keys(providerIconMap).length ||
        Boolean(requestedProvider.id);
      if (hasContext) {
        window.name = JSON.stringify({
          __magpieFpCtx: 1,
          providers: providerMap,
          providerIcons: providerIconMap,
          ...(requestedProvider.id ? { actionProvider: requestedProvider } : {}),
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
      const updated = await magpie.options.set({ ...current, port, gatewayUrl: gw });
      savedOptions = {
        ...current,
        ...(updated && typeof updated === "object" ? updated : {}),
        port,
        gatewayUrl: gw,
      };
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
      if (window.magpie?.context?.provider) {
        setRequestedProvider(window.magpie.context.provider);
      }
      window.magpie?.onAction?.((action) => {
        if (setRequestedProvider(action?.provider)) {
          navigateToWorkbench();
        }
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
    // Auto-open the workbench directly when clicked from Magpie's sidebar or provider menu,
    // unless the user intentionally returned via Back / ?settings=1 (without a provider action).
    if ((!stayOnShell && navType !== "back_forward" && window.magpie) || (requestedProvider.id && window.magpie)) {
      navigateToWorkbench();
    }
  })();
})();
