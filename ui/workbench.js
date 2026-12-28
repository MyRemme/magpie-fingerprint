import { findClaimedInBank } from "./models.mjs";
import {
  DEFAULT_EFFORT_LEVELS,
  SUPPORTED_SERVICE_TIERS,
  candidateExplanation,
  classify403Response,
  endpointOrigin,
  externalCredentials,
  filterSupportedServiceTiers,
  fmtPct,
  formatHistoryDiff,
  historyPath,
  parseBatchExternalKeys,
  planFreshTokenReload,
  refreshMessage,
  resolveEffectiveEffort as resolveEffectiveEffortHelper,
  resolveSpecificTargetAccounts,
  resolveTargetDialogApi,
  sampleExplanation,
  samplePresentation,
  sampleRoutingSummary,
  shouldApplyHelloProviderAction,
  syncCredentialOrigin,
  verdictExplanation,
} from "./workbench-helpers.js";

(() => {
  const $ = (id) => document.getElementById(id);
  const token = document.querySelector('meta[name="fp-token"]')?.content || "";
  const urlParams = new URLSearchParams(location.search);

  function parseHashContext() {
    try {
      const m = location.hash.match(/ctx=([A-Za-z0-9_-]+)/);
      if (!m) return null;
      const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
  }

  function consumeWindowNameContext() {
    try {
      const raw = window.name;
      if (!raw || !raw.startsWith("{")) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.__magpieFpCtx !== 1) return null;
      window.name = "";
      return parsed;
    } catch {
      return null;
    }
  }

  const hashCtx = parseHashContext();
  const winCtx = consumeWindowNameContext();
  const shellCtx = {
    ...(hashCtx || {}),
    ...(winCtx?.providers ? { providers: winCtx.providers } : {}),
    ...(winCtx?.providerIcons ? { providerIcons: winCtx.providerIcons } : {}),
    ...(winCtx?.actionProvider ? { actionProvider: winCtx.actionProvider } : {}),
  };
  let lang = (shellCtx?.lang || urlParams.get("lang") || navigator.language || "zh")
    .toLowerCase()
    .startsWith("zh")
    ? "zh"
    : "en";
  let theme =
    (shellCtx && typeof shellCtx.dark === "boolean" ? (shellCtx.dark ? "dark" : "light") : null) ||
    urlParams.get("theme") ||
    (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  if (shellCtx?.tokens && typeof shellCtx.tokens === "object") {
    for (const [k, v] of Object.entries(shellCtx.tokens)) {
      if (k.startsWith("--magpie-") && typeof v === "string") {
        document.documentElement.style.setProperty(k, v);
      }
    }
  }

  let tokenAccepted = false;
  let sourceMode = "magpie";
  let targetDialogMode = "magpie";
  let historySourceFilter = "all";
  let historyAccountFilter = null;
  let historyRequest = 0;
  let pendingHistoryDelete = null;
  let catalog = { providers: [], totalModels: 0, accountsAvailable: false };
  let selectedModelId = "";
  let detectAccountMode = "single"; // 'single' | 'batch'
  let selectedAccountPin = "";
  let selectedBatchAccountPins = new Set();
  let lastAccountProviderId = "";
  let extKeyMode = "single"; // 'single' | 'batch'
  let externalOrigin = "";
  let probeRevision = 0;
  let targetOrigin = "";
  let targetHasSavedDpapiKey = false;
  let selectedBatchResultIndex = -1;
  let targetAccountMode = "default"; // 'default' | 'all_enabled' | 'specific'
  let targetSelectedPins = new Set();
  let targetSavedAccountLabels = {};
  let targetCredMode = "single"; // 'single' | 'multi'
  let targetCredDrafts = [];
  let railFilter = "__all__"; // '__all__' | '__fav__' | providerId
  let popoverBankOnly = false;
  let pendingActionProvider = (() => {
    const fromQuery = String(urlParams.get("provider") || "").trim();
    const fromShell = shellCtx?.actionProvider;
    const id = fromQuery || String(fromShell?.id || "").trim();
    const name = String(fromShell?.name || "").trim();
    return id ? { id, name } : null;
  })();
  let providerActionHandled = Boolean(pendingActionProvider);
  let helloContextProcessed = false;
  let catalogLoaded = false;
  let favorites = new Set();
  let quickCount = 3;
  let quickThink = "low"; // 'low' | 'default'
  let currentManualJob = null;
  let currentAutoJob = null;
  let currentDefaultIntervalHours = 12;
  let savedScheduleSnapshot = null;
  let scheduleFormDirty = false;
  let cachedTargets = [];
  let targetsLoaded = false;
  let cachedHistoryItems = [];
  let historyLoaded = false;
  let bankModels = [];
  let bankBuiltAt = null;
  const bankMatches = new Map();
  let dpapiSupported = true;
  let healthState = null;
  let lastDetectorState = null;
  let lastExportText = "";
  let elapsedTimer = null;

  const I18N = {
    zh: {
      title: "模型指纹检测",
      tabDetect: "检测",
      tabSchedule: "定时体检",
      tabHistory: "历史",
      prefs: "参考库与通知",
      settings: "端口",
      pickTarget: "选择检测目标",
      modeMagpie: "Magpie",
      modeExternal: "外部接口",
      refreshProviders: "刷新列表",
      providerLabel: "Magpie 提供商",
      modelSelectLabel: "模型",
      baseUrl: "Base URL",
      apiKey: "API Key（仅本次内存使用，不落盘）",
      claimedModel: "声称模型名",
      protocol: "调用协议",
      autoProbe: "探测",
      advancedOptions: "高级选项（协议覆盖、精确 Effort、服务档位、超时）",
      effort: "精确 Effort 覆盖",
      serviceTier: "服务档位 (Service Tier)",
      timeoutSec: "首字节及首个数字超时（秒）",
      targetParallel: "样本并发数",
      autoRetryLabel: "失败样本自动补测 1 次",
      bankInSet: "参考库已收录",
      bankVersionGroup: "参考库有同型号版本",
      bankOutOfSet: "库外模型（仅相近参考）",
      notifyOnErrorLabel: "渠道报错（HTTP 错误/超时/断连）时也发送告警",
      alertCooldownLabel: "定时巡检相同异常冷却（分钟，0 为不去重）",
      webhookSectionTitle: "Webhook 告警推送",
      testWebhook: "测试 Webhook",
      webhookEnabledLabel: "启用 Webhook 推送（自动兼容飞书 / 钉钉 / 企业微信 / Discord / Slack / 通用 JSON）",
      webhookUrlLabel: "Webhook URL",
      webhookSending: "正在发送测试 Webhook…",
      webhookSent: "测试 Webhook 推送成功。",
      webhookFailed: "Webhook 推送失败，请检查地址与网络。",
      startDetect: "开始检测",
      startingDetect: "正在启动…",
      detectingBtn: "检测中…",
      cancel: "取消",
      quickStd3: "标准 3 轮",
      quickFast1: "快速 1 轮",
      quickLowThink: "低思考",
      quickDefThink: "默认思考",
      pinToSchedule: "加入定时体检",
      liveProgress: "样本进度",
      resultHeading: "检测结论",
      copySummary: "复制摘要",
      rankingTitle: "候选模型排序（Top 10）",
      challengesTitle: "多语种挑战题与原始数字序列",
      diagnostics: "样本诊断与序列统计 JSON",
      disclaimer:
        "结果是基于 Dubias 参考库的封闭集合统计排序，不是模型身份证明。每次检测随机使用中/英/日/韩/法 5 语种数字挑战；Magpie 模式按所选 provider/model 经本机网关发出，不拦截 Agent 日常流量。",
      scheduleHeading: "后台定时体检",
      runAllNow: "全部体检一次",
      cancelAuto: "取消",
      addTarget: "添加目标",
      enableScheduler: "启用后台定时体检（默认关闭）",
      defaultInterval: "默认周期",
      minProb: "置信度下限",
      save: "保存",
      targetsHeading: "体检清单",
      historyHeading: "历史记录与前后对比",
      filterAll: "全部",
      filterManual: "手动",
      filterAuto: "自动",
      exportJson: "导出 JSON",
      clearHistory: "删除筛选结果",
      clearHistoryTitle: "确认删除历史记录",
      confirmDelete: "确认删除",
      prefsTitle: "参考库与告警设置",
      prefsSub: "配置 Dubias 参考库更新策略、本地离线兜底目录、跨平台桌面通知与 Webhook 推送。",
      bankSectionTitle: "Dubias 指纹参考库",
      refreshBankNow: "立即联网更新",
      checkOnlineLabel: "检测前优先联网检查最新参考库（断网自动回退本地缓存/离线目录）",
      offlineDirLabel: "本地离线目录（可选，需含 unified_bank.json 与 shared_detector.bin）",
      notifySectionTitle: "异常桌面告警",
      testToast: "测试桌面通知",
      toastEnabledLabel: "指定版本不符、型号不同、疑似跨家族替换或非模型输出时发送桌面通知（Windows / macOS / Linux）",
      prefsFootNote: "关闭联网检查后仅使用本地数据。如无可用参考库，请配置离线目录或手动联网更新。",
      metaVersion: "版本",
      metaLicense: "许可证",
      metaServicePort: "服务端口",
      metaLastCheck: "上次检查",
      metaNotChecked: "未检查",
      checkUpdate: "检查",
      checkingUpdate: "检查中…",
      sourceCode: "源码",
      updateLatest: "已是最新版本",
      updateFound: "发现新版本：",
      updateNotOnNpm: "尚未发布至 npm（已核对 GitHub）",
      updateFailed: "检查更新失败",
      portDialogTitle: "服务端口与网关连接",
      portDialogSub: "查看当前工作台回环服务状态，或修改 Magpie 网关地址。",
      gatewayUrlLabel: "Magpie 网关地址",
      portCliTipLabel: "如需更换监听端口（在插件设置修改后重载插件即可生效）",
      portDialogFoot: "修改网关后将立即重新拉取 Magpie 模型列表。",
      saveAndTest: "保存并刷新模型",
      copy: "复制",
      close: "关闭",
      gatewaySavedOk: "网关地址已保存，已重新拉取模型列表。",
      targetDialogSub: "支持直接选择 Magpie 已接入提供商（免配密钥）或配置外部接口。",
      credMode: "密钥方式",
      envVarName: "环境变量名",
      dpapiKey: "API Key（当前用户 DPAPI 加密）",
      targetAlias: "显示名称（可选）",
      targetInterval: "体检周期",
      targetEnabled: "参与定时体检",
      targetFootNote: "Magpie 提供商目标无需单独存储 API Key。",
      exportTitle: "导出脱敏 JSON",
      exportSub: "不包含任何 API Key 或凭据密文。",
      copyJson: "复制 JSON",
      downloadFile: "下载文件",
      verdict_match: "型号一致",
      verdict_version_match: "型号一致，识别到日期版本",
      verdict_version_mismatch: "版本差异",
      verdict_version_unconfirmed: "证据不足，无法确认指定版本",
      verdict_family_mismatch: "同家族异型号",
      verdict_mismatch: "跨家族不一致（疑似模型替换）",
      verdict_out_of_set: "库外模型（仅展示最接近参考）",
      verdict_insufficient: "证据不足 / 不可判定",
      verdict_not_model: "输出特征异常（疑似非大模型）",
      verdict_error: "检测失败",
      lang_zh: "中文",
      lang_en: "英文",
      lang_ja: "日文",
      lang_ko: "韩文",
      lang_fr: "法文",
      viaMagpie: "经 magpie",
      viaGroup: "路由组",
      viaGroupOnly: "仅路由组",
      bankOnlyFilter: "仅参考库",
      bankOnlyFilterTitle: "仅显示 Dubias 参考库已收录的模型",
      unlistedCatalogHint:
        "因 Magpie 接口仅返回仅路由组账号的全量目录，已自动置顶收藏与参考库支持模型；可搜索或点击右上角「仅参考库」筛选。",
      actionProviderSelected: "已定位到供应商：",
      actionProviderNotFound: "未在当前已启用的 Magpie 提供商中找到：",
      noProviders: "未从 Magpie 网关读取到可用提供商，请确认 Magpie 正在运行或切换「外部接口」。",
      emptyFavs: "还没有星标收藏的模型。点击模型右侧 ☆ 即可收藏。",
      noMatchFilter: "没有匹配的提供商或模型。",
      emptyTargets: "还没有体检目标。可在「检测」页选好模型后点「加入定时体检」，或点右上角「添加目标」。",
      emptyHistory: "暂无检测历史记录。",
      pinnedOk: "已添加到定时体检清单。",
      savedSchedule: "调度设置已保存。",
      savedPrefs: "参考库与通知设置已保存。",
      bankUpdating: "正在联网加载参考库…",
      toastSending: "正在发送 Windows 桌面测试通知…",
      toastSent: "已发送 Windows 桌面测试通知。",
      toastFailed: "桌面通知发送失败，请检查 Windows 通知设置。",
      retrySample: "重新尝试",
      retryingSample: "重测中…",
      state_queued: "排队中",
      state_waiting: "等待响应",
      state_streaming: "生成中",
      state_complete: "采样完成",
      state_valid: "有效采样",
      state_limited: "输出受限",
      state_failed: "采样失败",
      state_cancelled: "已取消",
      job_running: "检测中",
      job_done: "已完成",
      job_error: "异常",
      job_cancelled: "已取消",
      copied: "已复制到剪贴板。",
      probing: "正在轻量探测可用协议…",
      probeHit: "探测成功，已切换为：",
      probeMiss: "未找到可用协议，请检查地址与密钥。",
      running: "检测中 · 总耗时",
      cancelled: "已取消检测。",
      probeAuthFailed: "鉴权失败，请检查当前密钥和访问权限。",
      probeRateLimited: "服务限流，请稍后重试。",
      magpieAuthTag: "Magpie",
      accountSelectorLabel: "账号 / 密钥",
      accountSingleMode: "单账号",
      accountBatchMode: "多账号批量",
      accountAutoRoute: "自动路由（默认）",
      selectEnabledAccounts: "全选已启用",
      selectAllAccounts: "全选",
      clearAccounts: "清空",
      singleKeyMode: "单密钥",
      batchKeyMode: "多密钥批量",
      batchKeyHelp: "每行一把密钥。密钥中间有等号时，请在行首加上 Bearer 和一个空格。",
      batchLabels: "识别「标签=sk-...」格式（标签会写入历史和通知）",
      probeKey: "用于探测协议的密钥",
      chooseProbeKey: "请选择探测用密钥",
      invalidKey: "存在格式无效的密钥，请检查各行。",
      ambiguousKey: "无法区分标签和密钥。使用「标签=sk-...」时请勾选标签选项。保留整行密钥请在行首加上 Bearer 和一个空格。",
      originChanged: "服务地址已变更，已清除旧密钥。请重新输入。",
      targetOriginChange: "服务地址已变更，请重新填写新地址的凭据。",
      adaptiveDescription: "首轮排名相符时停止（未校准），否则补至 3 轮",
      fastPass: "首轮排名相符，未校准",
      catalog_unsupported: "网关不支持账号列表，已跳过",
      catalog_forbidden: "无权读取账号列表，已跳过",
      catalog_unavailable: "账号列表暂不可用，已跳过",
      catalog_no_accounts: "没有符合条件的账号，已跳过",
      multiKeyPoolMode: "多密钥池",
      targetAccountScope: "账号 / 密钥轮询范围",
      accScopeDefault: "默认路由",
      accScopeAll: "全部已启用",
      accScopeSpecific: "指定账号",
      includeDisabledAccounts: "同时包含未启用的账号/密钥",
      targetCredPoolLabel: "密钥配置",
      addCredRow: "+ 添加密钥",
      sampleStrategyLabel: "采样策略",
      strategy_standard_3: "标准 3 轮",
      strategy_adaptive_1_to_3: "省额度 1→3",
      strategy_fast_1: "快速 1 轮",
      needSelectAccounts: "请至少勾选 1 个账号/密钥后再开始检测。",
      needExternalKeys: "请至少输入一把有效密钥。",
      intervalCustomOpt: "自定义…",
      intervalFollowDefault: "跟随默认周期",
      interval6h: "每 6 小时",
      interval12h: "每 12 小时",
      interval24h: "每 24 小时",
      hoursUnit: "小时",
      invalidIntervalHours: "轮询周期必须在 0.5 到 720 小时之间。",
      defaultOmit: "默认不传",
      followQuickToggle: "跟随快捷开关",
      nonReasoningModel: "非思考模型",
      externalQuickThinkDisabled: "外部接口模式默认不注入推理强度；如需指定请在高级选项中设置精确 Effort 覆盖",
      parallel3: "3（默认并发）",
      parallel2: "2（中速）",
      parallel1: "1（串行防 429 限流）",
      accountUnavailableTag: "目录未返回",
    },
    en: {
      title: "Model Fingerprint",
      tabDetect: "Detect",
      tabSchedule: "Schedule",
      tabHistory: "History",
      prefs: "Bank & Alerts",
      settings: "Port",
      pickTarget: "Select Target",
      modeMagpie: "Magpie",
      modeExternal: "External API",
      refreshProviders: "Refresh",
      providerLabel: "Magpie Providers",
      modelSelectLabel: "Model",
      baseUrl: "Base URL",
      apiKey: "API Key (in-memory only)",
      claimedModel: "Claimed Model",
      protocol: "Protocol",
      autoProbe: "Probe",
      advancedOptions: "Advanced (protocol, effort, service tier, timeout)",
      effort: "Exact Effort Override",
      serviceTier: "Service Tier",
      timeoutSec: "First byte and first number timeout (s)",
      targetParallel: "Sample Concurrency",
      autoRetryLabel: "Auto-retry failed sample once",
      bankInSet: "In Reference Bank",
      bankVersionGroup: "Related snapshots in bank",
      bankOutOfSet: "Out-of-Set (closest ref only)",
      notifyOnErrorLabel: "Also alert on channel errors (HTTP error / timeout)",
      alertCooldownLabel: "Scheduled alert dedup cooldown (min, 0 = off)",
      webhookSectionTitle: "Webhook Alerts",
      testWebhook: "Test Webhook",
      webhookEnabledLabel: "Enable Webhook push (Feishu / DingTalk / WeCom / Discord / Slack / JSON)",
      webhookUrlLabel: "Webhook URL",
      webhookSending: "Sending test Webhook…",
      webhookSent: "Test Webhook delivered.",
      webhookFailed: "Webhook delivery failed. Check URL and network.",
      startDetect: "Start Detection",
      startingDetect: "Starting…",
      detectingBtn: "Detecting…",
      cancel: "Cancel",
      quickStd3: "Standard 3",
      quickFast1: "Fast 1",
      quickLowThink: "Low Think",
      quickDefThink: "Default Think",
      pinToSchedule: "Add to Schedule",
      liveProgress: "Sample Progress",
      resultHeading: "Verdict",
      copySummary: "Copy Summary",
      rankingTitle: "Candidate Ranking (Top 10)",
      challengesTitle: "Multilingual Challenges & Raw Numbers",
      diagnostics: "Diagnostics & Sequence Stats JSON",
      disclaimer:
        "Results are closed-set statistical rankings within the Dubias reference bank, not identity proof. Each round randomly draws from 5 languages (zh/en/ja/ko/fr) without intercepting agent traffic.",
      scheduleHeading: "Scheduled Health Checks",
      runAllNow: "Run All Now",
      cancelAuto: "Cancel",
      addTarget: "Add Target",
      enableScheduler: "Enable scheduled checks (off by default)",
      defaultInterval: "Default interval",
      minProb: "Min probability",
      save: "Save",
      targetsHeading: "Targets",
      historyHeading: "History & Diff",
      filterAll: "All",
      filterManual: "Manual",
      filterAuto: "Auto",
      exportJson: "Export JSON",
      clearHistory: "Delete matching records",
      clearHistoryTitle: "Confirm history deletion",
      confirmDelete: "Delete",
      prefsTitle: "Reference Bank & Alert Settings",
      prefsSub: "Configure online-first bank updates, offline fallback, desktop notifications, and Webhook push.",
      bankSectionTitle: "Dubias Reference Bank",
      refreshBankNow: "Check Online Now",
      checkOnlineLabel: "Check upstream latest bank before detection (auto-fallback offline)",
      offlineDirLabel: "Local offline directory (unified_bank.json + shared_detector.bin)",
      notifySectionTitle: "Desktop Anomaly Alerts",
      testToast: "Test Notification",
      toastEnabledLabel: "Notify on version or model differences, suspected substitution, or non-model output (Windows / macOS / Linux)",
      prefsFootNote: "With online checks off, only local data is used. Set an offline directory or refresh manually if the bank is missing.",
      metaVersion: "Version",
      metaLicense: "License",
      metaServicePort: "Service Port",
      metaLastCheck: "Last Check",
      metaNotChecked: "Never",
      checkUpdate: "Check",
      checkingUpdate: "Checking…",
      sourceCode: "Source",
      updateLatest: "Up to date",
      updateFound: "Update available: ",
      updateNotOnNpm: "Not published on npm yet (checked GitHub)",
      updateFailed: "Update check failed",
      portDialogTitle: "Service Port & Gateway",
      portDialogSub: "Inspect the local workbench listener or update the Magpie gateway URL.",
      gatewayUrlLabel: "Magpie Gateway URL",
      portCliTipLabel: "To change the listening port (update plugin options and reload)",
      portDialogFoot: "Saving immediately refreshes the Magpie model catalog.",
      saveAndTest: "Save & Refresh",
      copy: "Copy",
      close: "Close",
      gatewaySavedOk: "Gateway saved and model catalog refreshed.",
      targetDialogSub: "Pick a connected Magpie provider directly (no key needed) or add an external API.",
      credMode: "Credential Mode",
      envVarName: "Environment Variable",
      dpapiKey: "API Key (Windows DPAPI)",
      targetAlias: "Display Alias (optional)",
      targetInterval: "Interval",
      targetEnabled: "Enabled for scheduled checks",
      targetFootNote: "Magpie provider targets require no separate API key storage.",
      exportTitle: "Export Sanitized JSON",
      exportSub: "Contains zero API keys or secret ciphertexts.",
      copyJson: "Copy JSON",
      downloadFile: "Download",
      verdict_match: "Model matches",
      verdict_version_match: "Model matches a dated snapshot",
      verdict_version_mismatch: "Version difference",
      verdict_version_unconfirmed: "Insufficient evidence for the specified version",
      verdict_family_mismatch: "Same family, different model",
      verdict_mismatch: "Cross-Family Mismatch (Suspected Substitution)",
      verdict_out_of_set: "Out-of-Set Model (Closest Reference Only)",
      verdict_insufficient: "Insufficient Evidence / Inconclusive",
      verdict_not_model: "Non-Model Output Suspected",
      verdict_error: "Detection Failed",
      lang_zh: "ZH",
      lang_en: "EN",
      lang_ja: "JA",
      lang_ko: "KO",
      lang_fr: "FR",
      viaMagpie: "via magpie",
      viaGroup: "Group",
      viaGroupOnly: "Group-only",
      bankOnlyFilter: "In Bank",
      bankOnlyFilterTitle: "Only show models covered by the Dubias reference bank",
      unlistedCatalogHint:
        "Magpie exposes the full model catalog for group-only accounts; starred and in-bank models are prioritized first — filter above as needed.",
      actionProviderSelected: "Focused provider: ",
      actionProviderNotFound: "Provider not found among active Magpie providers: ",
      noProviders: "No Magpie providers loaded. Check gateway or switch to External API.",
      emptyFavs: "No starred models yet. Click ☆ beside any model to favorite it.",
      noMatchFilter: "No matching providers or models.",
      emptyTargets: "No scheduled targets yet. Use Add to Schedule from Detect or click Add Target.",
      emptyHistory: "No detection history yet.",
      pinnedOk: "Added to scheduled health checks.",
      savedSchedule: "Schedule saved.",
      savedPrefs: "Bank & alert settings saved.",
      bankUpdating: "Loading the reference bank online…",
      toastSending: "Sending test Windows Toast…",
      toastSent: "Test Windows Toast sent.",
      toastFailed: "Failed to send desktop notification. Check Windows notification settings.",
      retrySample: "Retry",
      retryingSample: "Retrying…",
      state_queued: "Queued",
      state_waiting: "Waiting",
      state_streaming: "Streaming",
      state_complete: "Sample complete",
      state_valid: "Valid sample",
      state_limited: "Output limit reached",
      state_failed: "Sampling failed",
      state_cancelled: "Cancelled",
      job_running: "Running",
      job_done: "Done",
      job_error: "Error",
      job_cancelled: "Cancelled",
      copied: "Copied to clipboard.",
      probing: "Probing protocols…",
      probeHit: "Detected protocol: ",
      probeMiss: "No compatible protocol found.",
      running: "Running · Total elapsed",
      cancelled: "Cancelled.",
      probeAuthFailed: "Authentication failed. Check the selected key and permissions.",
      probeRateLimited: "Rate limited. Please try again later.",
      magpieAuthTag: "Magpie",
      accountSelectorLabel: "Account / Key",
      accountSingleMode: "Single",
      accountBatchMode: "Multi Batch",
      accountAutoRoute: "Auto Route (Default)",
      selectEnabledAccounts: "Enabled Only",
      selectAllAccounts: "All",
      clearAccounts: "Clear",
      singleKeyMode: "Single Key",
      batchKeyMode: "Multi-Key Batch",
      batchKeyHelp: "One key per line. Prefix keys containing internal equals signs with Bearer and a space.",
      batchLabels: "Parse label=sk-... (labels appear in history and alerts)",
      probeKey: "Key for protocol probe",
      chooseProbeKey: "Select a key to probe",
      invalidKey: "Invalid API key. Check each line.",
      ambiguousKey: "For label=sk-... enable label parsing. To keep the entire key, prefix it with Bearer and a space.",
      originChanged: "Endpoint changed. Previous keys cleared. Enter credentials for this service.",
      targetOriginChange: "Endpoint changed. Re-enter credentials for the new service.",
      adaptiveDescription: "Stop on a matching first rank (uncalibrated), otherwise run 3 samples",
      fastPass: "First rank matches, uncalibrated",
      catalog_unsupported: "Skipped. Gateway does not support account lists.",
      catalog_forbidden: "Skipped. Account list access denied.",
      catalog_unavailable: "Skipped. Account list temporarily unavailable.",
      catalog_no_accounts: "Skipped. No eligible accounts.",
      multiKeyPoolMode: "Multi-Key Pool",
      targetAccountScope: "Account / Key Scope",
      accScopeDefault: "Default Route",
      accScopeAll: "All Enabled",
      accScopeSpecific: "Specific",
      includeDisabledAccounts: "Also include disabled accounts/keys",
      targetCredPoolLabel: "Credentials",
      addCredRow: "+ Add Key",
      sampleStrategyLabel: "Sampling Strategy",
      strategy_standard_3: "Standard 3",
      strategy_adaptive_1_to_3: "Adaptive 1→3",
      strategy_fast_1: "Fast 1",
      needSelectAccounts: "Select at least one account/key to detect.",
      needExternalKeys: "Enter at least one valid API key.",
      intervalCustomOpt: "Custom…",
      intervalFollowDefault: "Follow Default",
      interval6h: "Every 6h",
      interval12h: "Every 12h",
      interval24h: "Every 24h",
      hoursUnit: "h",
      invalidIntervalHours: "Interval must be between 0.5 and 720 hours.",
      defaultOmit: "Default (omit)",
      followQuickToggle: "Follow quick toggle",
      nonReasoningModel: "Non-reasoning model",
      externalQuickThinkDisabled: "External mode omits reasoning effort by default; set Exact Effort Override in Advanced options if needed",
      parallel3: "3 (Default parallel)",
      parallel2: "2 (Balanced)",
      parallel1: "1 (Serial, avoid 429)",
      accountUnavailableTag: "Unavailable",
    },
  };

  function t(key) {
    return (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }

  function matchModelInBankClient(claimedModel, claimedDisplayName = "") {
    if (!bankModels.length) return { loaded: false, matched: null };
    const key = JSON.stringify([claimedModel, claimedDisplayName]);
    if (!bankMatches.has(key)) {
      bankMatches.set(key, findClaimedInBank(claimedModel, bankModels, claimedDisplayName));
    }
    return { loaded: true, matched: bankMatches.get(key) };
  }

  function renderBankCoverageBadgeHtml(claimedModel, claimedDisplayName = "") {
    if (!claimedModel && !claimedDisplayName) return "";
    const check = matchModelInBankClient(claimedModel, claimedDisplayName);
    if (!check.loaded) return "";
    if (check.matched) {
      if (check.matched.versionGroup) return `<span class="tag info">${escapeHtml(t("bankVersionGroup"))}</span>`;
      const label = check.matched.display_name || check.matched.model;
      return `<span class="tag ok" title="${escapeHtml(`${t("bankInSet")}: ${label}`)}">${escapeHtml(t("bankInSet"))}</span>`;
    }
    return `<span class="tag warn" title="${escapeHtml(t("bankOutOfSet"))}">${escapeHtml(t("bankOutOfSet"))}</span>`;
  }

  function fmtUsageSummary(usage, tps = null) {
    const parts = [];
    if (usage && typeof usage === "object") {
      if (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number") {
        const inStr = typeof usage.inputTokens === "number" ? usage.inputTokens : "—";
        const outStr = typeof usage.outputTokens === "number" ? usage.outputTokens : "—";
        parts.push(`↑ ${inStr} · ↓ ${outStr} tok`);
      } else if (typeof usage.totalTokens === "number") {
        parts.push(`${usage.totalTokens} tok`);
      }
    }
    const speed = typeof tps === "number" ? tps : typeof usage?.tokensPerSecond === "number" ? usage.tokensPerSecond : null;
    if (typeof speed === "number" && Number.isFinite(speed) && speed > 0) {
      parts.push(`${speed.toFixed(1)} tok/s`);
    }
    return parts.join(" · ");
  }

  function renderExternalBankBadge() {
    const box = $("e-bank-badge");
    if (!box) return;
    const modelVal = ($("e-model")?.value || "").trim();
    const html = modelVal ? renderBankCoverageBadgeHtml(modelVal, "") : "";
    box.innerHTML = html;
    box.hidden = !html;
  }

  async function loadBankModels(reload = false) {
    try {
      const data = await apiFetch(`/api/bank/models${reload ? "?reload=1" : ""}`);
      if (Array.isArray(data?.models)) {
        bankModels = data.models;
        bankBuiltAt = data.builtAt;
        bankMatches.clear();
        renderTrigger();
        renderExternalBankBadge();
        if (!$("model-popover").hidden) renderPopover();
      }
    } catch {
      // non-fatal
    }
  }

  async function syncActiveBank() {
    try {
      const { detector } = await apiFetch("/api/health");
      updateBankStatusPill(detector);
      if (detector?.loaded && (!bankModels.length || detector.builtAt !== bankBuiltAt)) await loadBankModels(true);
    } catch {
      // A completed result still carries its own bank version.
    }
  }

  // --- Provider Icons: 100% synced from Magpie providers.json / icons/ / plugins, plus Magpie built-in slugs ---
  function renderProviderIcon(provider, modelRaw = "") {
    const realIcon = provider?.icon;
    // On model rows, prefer model family icon for generic multi-model relays ONLY if no custom provider icon;
    // on the left rail (modelRaw === ""), always show the provider's own synced icon first!
    if (typeof realIcon === "string" && /^(data:image\/|https:\/\/)/i.test(realIcon)) {
      if (!modelRaw) {
        return `<img class="provider-img" src="${escapeHtml(realIcon)}" alt="">`;
      }
      // On model rows: if model clearly belongs to OpenAI/Claude/Gemini/DeepSeek show family icon like Magpie,
      // otherwise show the provider's real icon
      const fam = matchModelFamilySvg(modelRaw);
      return fam || `<img class="provider-img" src="${escapeHtml(realIcon)}" alt="">`;
    }
    if (typeof realIcon === "string" && realIcon.startsWith("slug:")) {
      const slug = realIcon.slice(5);
      if (modelRaw) {
        const fam = matchModelFamilySvg(modelRaw);
        if (fam) return fam;
      }
      return magpieSlugSvg(slug, provider?.name || provider?.id || "");
    }
    if (modelRaw && !provider?.isGroup) {
      const fam = matchModelFamilySvg(modelRaw);
      if (fam) return fam;
    }
    const key = provider?.isGroup ? "group" : `${provider?.id || ""} ${provider?.name || ""}`;
    return brandIconSvg(key, provider?.name || provider?.id || "");
  }

  function magpieSlugSvg(slug, label = "") {
    const s = String(slug || "").toLowerCase();
    // Magpie's built-in "generic" provider cube icon (matches 反代理 / inferx)
    if (s === "generic") {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4l8-4.6Z"/><path d="M12 12 20 7.4M12 12 4 7.4M12 12v9.2"/></svg>`;
    }
    // Magpie's built-in "commandcode" ⌘ icon (matches Command Code)
    if (s === "commandcode") {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/></svg>`;
    }
    return brandIconSvg(s, label);
  }

  function matchModelFamilySvg(modelRaw) {
    const m = String(modelRaw || "").toLowerCase();
    if (m.includes("gpt") || m.includes("chatgpt") || /\bo[134]\b/.test(m)) {
      return OPENAI_SVG;
    }
    if (m.includes("claude")) {
      return CLAUDE_SVG;
    }
    if (m.includes("gemini")) {
      return GEMINI_SVG;
    }
    if (m.includes("deepseek")) {
      return DEEPSEEK_SVG;
    }
    return "";
  }

  const OPENAI_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z"/></svg>`;
  const CLAUDE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="#D97757" stroke-width="2" stroke-linecap="round"><path d="M12 3v18M4.5 7.5l15 9M19.5 7.5l-15 9"/></svg>`;
  const GEMINI_SVG = `<svg viewBox="0 0 24 24" fill="#4285F4"><path d="M12 2c.7 5.2 4.8 9.3 10 10-5.2.7-9.3 4.8-10 10-.7-5.2-4.8-9.3-10-10 5.2-.7 9.3-4.8 10-10Z"/></svg>`;
  const DEEPSEEK_SVG = `<svg viewBox="0 0 24 24" fill="#4D6BFE"><path d="M19.8 10.6c-.8-2.9-3.6-5.1-7.4-5.1-4.3 0-7.6 2.8-8.4 6.5-.2.9.2 1.8.9 2.4 1.3 1.2 3.3 1.9 5.8 1.9 3.6 0 6.8-1.4 8.6-3.7.5-.6.7-1.3.5-2Zm-5.1-.1a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2Z"/></svg>`;

  function brandIconSvg(key, label = "") {
    const k = String(key || "").toLowerCase();
    // Routing Group (matches Magpie's 3-node branch icon)
    if (k === "group" || k === "auto") {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M8.2 11.2 15.8 7M8.2 12.8 15.8 17"/></svg>`;
    }
    if (k.includes("codex") || k.includes("openai") || k.includes("gpt") || k.includes("chatgpt")) {
      return OPENAI_SVG;
    }
    if (k.includes("claude") || k.includes("anthropic")) {
      return CLAUDE_SVG;
    }
    if (k.includes("gemini") || k.includes("google")) {
      return GEMINI_SVG;
    }
    if (k.includes("deepseek")) {
      return DEEPSEEK_SVG;
    }
    if (k.includes("commandcode")) {
      return magpieSlugSvg("commandcode");
    }
    // ZCode: black rounded square with crisp white Z
    if (k.includes("zcode") || /\bglm\b/.test(k) || k.includes("zhipu") || k.includes("bigmodel")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#18181b"/><path d="M7.5 8h9L7.5 16h9" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // WorkBuddy: matches Magpie provider icon (emerald/mint rounded tile with tilted white bot head & cat ears)
    if (k.includes("workbuddy")) {
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="wb-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#14d8a1"/><stop offset="100%" stop-color="#07b57d"/></linearGradient></defs><rect x="2" y="2" width="20" height="20" rx="5.5" fill="url(#wb-g)"/><g transform="rotate(-14 12 12)"><path d="M6.3 10.2V7.2l2.6 1.7h6.2l2.6-1.7v3c.9.5 1.3 1.4 1.3 2.5v3.1c0 1.4-1.1 2.5-2.5 2.5H7.5c-1.4 0-2.5-1.1-2.5-2.5v-3.1c0-1.1.4-2 1.3-2.5Z" fill="#fff"/><rect x="8.8" y="12.2" width="2.1" height="3.2" rx="1.05" fill="#0bb57d"/><rect x="13.1" y="12.2" width="2.1" height="3.2" rx="1.05" fill="#0bb57d"/></g></svg>`;
    }
    // Qoder / Qwen
    if (k.includes("qoder") || k.includes("qwen") || k.includes("dashscope") || k.includes("bailian")) {
      return `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5" fill="#18181b"/><circle cx="11.5" cy="11.5" r="4" fill="none" stroke="#fff" stroke-width="2.1"/><path d="m14.5 14.5 2.6 2.6" stroke="#fff" stroke-width="2.1" stroke-linecap="round"/></svg>`;
    }
    // Trae: dark rounded visor with 2 crisp eyes
    if (k.includes("trae")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="4.5" fill="#18181b"/><rect x="6.5" y="9" width="3.5" height="6" rx="1" fill="#fff"/><rect x="14" y="9" width="3.5" height="6" rx="1" fill="#fff"/></svg>`;
    }
    // OpenRouter
    if (k.includes("openrouter")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#6467f2"/><path d="M6.5 12h4.2l3-4h3.8M10.7 12l3 4h3.8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="17.8" cy="8" r="1.4" fill="#fff"/><circle cx="17.8" cy="16" r="1.4" fill="#fff"/></svg>`;
    }
    // SiliconFlow
    if (k.includes("siliconflow") || k.includes("硅基")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#6d4aff"/><path d="M15.6 8.2c-1.8-1-4.8-1-5.8.6-1.1 1.7 1.1 2.7 3 3.3 2 .6 3.7 1.6 2.7 3.4-1 1.7-4.2 1.8-6.3.6" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round"/></svg>`;
    }
    // Kimi / Moonshot
    if (k.includes("kimi") || k.includes("moonshot")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#111827"/><path d="M8 7v10M15.8 7 10 12l6 5" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // MiniMax
    if (k.includes("minimax")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#e11d48"/><path d="M6.5 16V8.5l5.5 5 5.5-5V16" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // xAI / Grok
    if (k.includes("xai") || k.includes("grok")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#0f172a"/><path d="m7.5 7.5 9 9M16.5 7.5l-9 9" stroke="#fff" stroke-width="2.1" stroke-linecap="round"/></svg>`;
    }
    // Mistral
    if (k.includes("mistral")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#f97316"/><path d="M6.5 16.5v-9l5.5 4.8 5.5-4.8v9" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // Groq
    if (k.includes("groq")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#f55036"/><circle cx="12" cy="12" r="4.8" fill="none" stroke="#fff" stroke-width="2.1"/><path d="M12 12h4.8v4.2" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // Volcengine / Doubao / Ark
    if (k.includes("volc") || k.includes("doubao") || k.includes("豆包") || k.includes("火山")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#2563eb"/><path d="M12 6.2 17.5 16.8H6.5L12 6.2Z" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>`;
    }
    // NVIDIA
    if (k.includes("nvidia")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#76b900"/><path d="M7.5 16V8l9 8V8" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }
    // GitHub / Copilot
    if (k.includes("github") || k.includes("copilot")) {
      return `<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#24292f"/><circle cx="9.2" cy="12" r="1.8" fill="#fff"/><circle cx="14.8" cy="12" r="1.8" fill="#fff"/><path d="M6.5 12c0-3 2.5-5 5.5-5s5.5 2 5.5 5-2.5 5-5.5 5-5.5-2-5.5-5Z" fill="none" stroke="#fff" stroke-width="1.6"/></svg>`;
    }
    // Distinct color-coded monogram badge for custom/relay providers so the rail is immediately scannable
    return providerMonogramSvg(label || key);
  }

  const MONOGRAM_PALETTE = [
    "#3b82f6",
    "#8b5cf6",
    "#0ea5e9",
    "#10b981",
    "#f59e0b",
    "#ec4899",
    "#6366f1",
    "#14b8a6",
    "#f97316",
    "#06b6d4",
  ];

  function extractProviderMonogram(label) {
    const clean = String(label || "")
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .trim();
    if (!clean) return "";
    // Prefer first CJK character if label starts with CJK
    const firstChar = Array.from(clean)[0] || "";
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(firstChar)) {
      return firstChar;
    }
    const tokens = clean
      .split(/[\s._\-/·]+/)
      .map((s) => s.replace(/[^a-zA-Z0-9]/g, ""))
      .filter(Boolean);
    if (tokens.length >= 2) {
      return (tokens[0][0] + tokens[1][0]).toUpperCase();
    }
    if (tokens.length === 1) {
      const tok = tokens[0];
      const uppers = tok.match(/[A-Z]/g);
      if (uppers && uppers.length >= 2 && tok !== tok.toUpperCase()) {
        return (uppers[0] + uppers[1]).toUpperCase();
      }
      return tok.slice(0, 2).toUpperCase();
    }
    return firstChar.toUpperCase();
  }

  function providerMonogramSvg(label) {
    const mono = extractProviderMonogram(label);
    if (!mono) return magpieSlugSvg("generic", label);
    const seed = String(label || mono).toLowerCase();
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const bg = MONOGRAM_PALETTE[Math.abs(hash) % MONOGRAM_PALETTE.length];
    const fontSize = mono.length === 1 ? 11.5 : 9.6;
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="5.5" fill="${bg}"/><text x="12" y="12.6" text-anchor="middle" dominant-baseline="central" fill="#ffffff" font-family="system-ui,-apple-system,sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="-0.02em">${escapeHtml(mono)}</text></svg>`;
  }

  const ICON_ALL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>`;
  const ICON_STAR = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2.8 14.9 8.7 21.4 9.6 16.7 14.2 17.8 20.6 12 17.6 6.2 20.6 7.3 14.2 2.6 9.6 9.1 8.7 12 2.8"/></svg>`;
  const ICON_STAR_FILLED = `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><polygon points="12 2.8 14.9 8.7 21.4 9.6 16.7 14.2 17.8 20.6 12 17.6 6.2 20.6 7.3 14.2 2.6 9.6 9.1 8.7 12 2.8"/></svg>`;

  function applyThemeAndLang() {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-t]").forEach((el) => {
      el.textContent = t(el.dataset.t);
    });
    const bankChip = $("popover-bank-only");
    if (bankChip) bankChip.title = t("bankOnlyFilterTitle");
    const popFilter = $("popover-filter");
    if (popFilter) popFilter.placeholder = lang === "zh" ? "筛选..." : "Filter...";
  }

  function showMsg(msg, level = "") {
    const el = $("global-msg");
    el.textContent = msg;
    el.className = `inline-msg ${level}`.trim();
    el.hidden = false;
  }

  function hideMsg() {
    $("global-msg").hidden = true;
  }

  function updateAnomalyBadge(count) {
    const n = Number(count || 0);
    const badge = $("anomaly-badge");
    badge.textContent = n > 99 ? "99+" : String(n);
    badge.hidden = n <= 0;
  }

  function updateBankStatusPill(detector) {
    lastDetectorState = detector || null;
    const dot = $("bank-dot");
    const label = $("bank-label");
    if (!detector || !detector.loaded) {
      dot.className = "dot";
      label.textContent = lang === "zh" ? "参考库待加载" : "Bank not loaded";
      return;
    }
    const day = detector.builtAt ? detector.builtAt.slice(0, 10) : "loaded";
    const srcMap = {
      online: lang === "zh" ? "联网加载" : "Online",
      cache: lang === "zh" ? "本地缓存" : "Cache",
      offline_dir: lang === "zh" ? "离线目录" : "Offline",
    };
    dot.className = `dot ${detector.sourceKind === "online" && !detector.lastError ? "ok" : "warn"}`;
    const origin = detector.lastError && detector.sourceKind === "online"
      ? (lang === "zh" ? "上次加载" : "Previous load")
      : srcMap[detector.sourceKind] || detector.sourceKind;
    label.textContent = `${lang === "zh" ? "参考库" : "Bank"} ${day} · ${origin}`;
  }

  function reloadForFreshToken() {
    let storage = null;
    try {
      storage = window.sessionStorage;
    } catch {
      storage = null;
    }
    const plan = planFreshTokenReload({
      href: location.href,
      tokenAccepted,
      storage,
      now: Date.now(),
    });
    if (!plan.reload) return false;
    location.replace(plan.nextHref);
    return true;
  }

  async function apiFetch(path, options = {}) {
    const url = new URL(path.replace(/^\/+/, ""), location.href).href;
    const headers = {
      "x-fp-token": token,
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers || {}),
    };
    const res = await fetch(url, {
      ...options,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (res.status === 403) {
      const data = await res.json().catch(() => ({}));
      const verdict = classify403Response(data);
      if (verdict.shouldReload && reloadForFreshToken()) {
        throw new Error("Re-authenticating…");
      }
      throw new Error(verdict.message);
    }
    tokenAccepted = true;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // --- Magpie-Native Custom Select Popover (replaces every OS <select>) ---
  const customSelectClosers = new Set();
  function closeAllCustomSelects(exceptMenu = null) {
    let closedAny = false;
    for (const closeFn of [...customSelectClosers]) {
      if (closeFn(exceptMenu)) closedAny = true;
    }
    return closedAny;
  }

  function enhanceSelect(selectEl) {
    if (!selectEl || selectEl.dataset.cselectBound) return;
    selectEl.dataset.cselectBound = "1";
    selectEl.classList.add("native-select-hidden");
    selectEl.tabIndex = -1;

    const wrap = document.createElement("div");
    wrap.className = "cselect";
    selectEl.parentNode.insertBefore(wrap, selectEl);

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cselect-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="cselect-label"></span><svg class="cselect-chevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

    const menu = document.createElement("div");
    menu.className = "cselect-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;

    // Put trigger first so clicking enclosing <label> activates trigger cleanly
    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    wrap.appendChild(selectEl);

    const labelEl = trigger.querySelector(".cselect-label");
    const protoDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    let obs = null;

    function renderMenu() {
      const opts = Array.from(selectEl.options).filter((o) => !o.hidden);
      const curVal = protoDesc.get.call(selectEl);
      const selectedOpt = opts.find((o) => o.value === curVal) || opts[0];
      labelEl.textContent = selectedOpt ? selectedOpt.textContent : "";
      trigger.disabled = Boolean(selectEl.disabled);

      menu.innerHTML = opts
        .map((o) => {
          const isSel = o.value === curVal;
          return `<button type="button" class="cselect-opt" role="option" data-val="${escapeHtml(o.value)}" aria-selected="${String(isSel)}"${o.disabled ? " disabled" : ""}><span class="cselect-opt-text">${escapeHtml(o.textContent)}</span>${isSel ? `<span class="cselect-opt-check" aria-hidden="true">✓</span>` : ""}</button>`;
        })
        .join("");
    }

    function getEnabledOptions() {
      return Array.from(menu.querySelectorAll("button.cselect-opt:not(:disabled)"));
    }

    function focusOptionAt(index) {
      const enabled = getEnabledOptions();
      if (!enabled.length) return;
      const wrapped = ((index % enabled.length) + enabled.length) % enabled.length;
      enabled[wrapped].focus();
    }

    function selectOption(optBtn) {
      if (!optBtn || optBtn.disabled) return;
      const val = optBtn.dataset.val;
      if (protoDesc.get.call(selectEl) !== val) {
        protoDesc.set.call(selectEl, val);
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      renderMenu();
      closeMenu();
      trigger.focus();
    }

    function closeMenu(except = null) {
      if (!selectEl.isConnected) {
        obs?.disconnect();
        customSelectClosers.delete(closeMenu);
        return false;
      }
      if (except === menu) return false;
      if (!menu.hidden) {
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        return true;
      }
      return false;
    }
    customSelectClosers.add(closeMenu);

    function positionMenu() {
      const rect = trigger.getBoundingClientRect();
      const visibleCount = Array.from(selectEl.options).filter((o) => !o.hidden).length;
      const minW = Math.max(rect.width, 130);
      menu.style.minWidth = `${Math.round(minW)}px`;
      menu.style.left = `${Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - minW - 8)))}px`;
      const estH = Math.min(240, Math.max(44, visibleCount * 33 + 12));
      const spaceBelow = window.innerHeight - rect.bottom - 10;
      if (spaceBelow < estH && rect.top > spaceBelow) {
        const topPos = Math.max(8, rect.top - estH - 5);
        menu.style.top = `${Math.round(topPos)}px`;
        menu.style.maxHeight = `${Math.round(Math.min(240, rect.top - 13))}px`;
      } else {
        menu.style.top = `${Math.round(rect.bottom + 5)}px`;
        menu.style.maxHeight = `${Math.round(Math.min(240, Math.max(100, spaceBelow)))}px`;
      }
    }

    function openMenu({ focusSelected = false } = {}) {
      closePopover();
      closeAllCustomSelects(menu);
      renderMenu();
      positionMenu();
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      if (focusSelected) {
        const enabled = getEnabledOptions();
        const selectedIdx = enabled.findIndex((b) => b.getAttribute("aria-selected") === "true");
        focusOptionAt(selectedIdx >= 0 ? selectedIdx : 0);
      }
    }

    trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (menu.hidden) openMenu();
      else closeMenu();
    });

    trigger.addEventListener("keydown", (e) => {
      if (trigger.disabled) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (menu.hidden) {
          openMenu({ focusSelected: true });
        } else {
          const enabled = getEnabledOptions();
          const curIdx = enabled.indexOf(document.activeElement);
          const nextIdx = e.key === "ArrowDown" ? (curIdx >= 0 ? curIdx + 1 : 0) : (curIdx >= 0 ? curIdx - 1 : enabled.length - 1);
          focusOptionAt(nextIdx);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (menu.hidden) openMenu({ focusSelected: true });
        else closeMenu();
      } else if (e.key === "Escape" && !menu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        trigger.focus();
      }
    });

    menu.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const optBtn = e.target.closest("button.cselect-opt");
      selectOption(optBtn);
    });

    menu.addEventListener("keydown", (e) => {
      const enabled = getEnabledOptions();
      const curIdx = enabled.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusOptionAt(curIdx >= 0 ? curIdx + 1 : 0);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusOptionAt(curIdx >= 0 ? curIdx - 1 : enabled.length - 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        focusOptionAt(0);
      } else if (e.key === "End") {
        e.preventDefault();
        focusOptionAt(enabled.length - 1);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const optBtn = document.activeElement?.closest?.("button.cselect-opt");
        if (optBtn) selectOption(optBtn);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        trigger.focus();
      } else if (e.key === "Tab") {
        closeMenu();
      }
    });

    selectEl.addEventListener("change", renderMenu);

    // Intercept programmatic `.value = ...` so custom trigger always stays synced
    Object.defineProperty(selectEl, "value", {
      configurable: true,
      get() {
        return protoDesc.get.call(this);
      },
      set(v) {
        protoDesc.set.call(this, v);
        renderMenu();
      },
    });

    // Observe dynamic option list / disabled changes
    obs = new MutationObserver(() => renderMenu());
    obs.observe(selectEl, { childList: true, attributes: true, subtree: true, characterData: true });

    renderMenu();
  }

  function enhanceAllSelects() {
    document.querySelectorAll("select").forEach(enhanceSelect);
  }

  document.addEventListener("click", (e) => {
    const path = e.composedPath ? e.composedPath() : [];
    const insideSelect = path.some((n) => n?.classList?.contains?.("cselect")) || Boolean(e.target?.closest?.(".cselect"));
    if (!insideSelect) closeAllCustomSelects();
  });

  window.addEventListener("resize", () => closeAllCustomSelects());
  document.addEventListener(
    "scroll",
    (e) => {
      if (e.target?.classList?.contains?.("cselect-menu")) return;
      closeAllCustomSelects();
    },
    true,
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && closeAllCustomSelects()) {
      e.preventDefault();
    }
  });

  // Allow clicking outside any modal dialog (on backdrop) to close it, matching Magpie
  function bindDialogBackdropClose() {
    document.querySelectorAll("dialog").forEach((dlg) => {
      if (dlg.dataset.backdropBound) return;
      dlg.dataset.backdropBound = "1";
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg) {
          closeAllCustomSelects();
          dlg.close();
        }
      });
    });
  }

  // --- Navigation & Tabs ---
  function openPortDialog() {
    closePopover();
    closeAllCustomSelects();
    const h = healthState || {};
    const activePort = h.port || Number(location.port) || 43881;
    const gw = h.gatewayUrl || "http://127.0.0.1:3425";
    const statusText = lang === "zh" ? "正常监听中" : "Listening normally";
    $("port-status-box").innerHTML = `
      <div><strong>${lang === "zh" ? "当前工作台地址" : "Workbench URL"}：</strong><code>http://127.0.0.1:${escapeHtml(String(activePort))}/workbench</code></div>
      <div><strong>${lang === "zh" ? "状态" : "Status"}：</strong><span>${escapeHtml(statusText)}</span></div>
    `;
    $("port-gateway-input").value = gw;
    $("port-cli-cmd").value = `magpie plugin options magpie-fingerprint '{"port":${activePort}}'`;
    $("port-dialog-msg").hidden = true;
    $("port-dialog").showModal();
  }

  $("btn-settings").addEventListener("click", openPortDialog);
  $("btn-close-port")?.addEventListener("click", () => $("port-dialog").close());
  $("btn-cancel-port")?.addEventListener("click", () => $("port-dialog").close());
  $("btn-copy-port-cmd")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("port-cli-cmd").value);
      const msg = $("port-dialog-msg");
      msg.textContent = t("copied");
      msg.className = "inline-msg";
      msg.hidden = false;
    } catch {
      $("port-cli-cmd").select();
    }
  });
  $("btn-save-port-gw")?.addEventListener("click", async () => {
    const btn = $("btn-save-port-gw");
    const msg = $("port-dialog-msg");
    const rawGw = $("port-gateway-input").value.trim();
    btn.disabled = true;
    try {
      const saved = await apiFetch("/api/settings", { method: "PUT", body: { gatewayUrl: rawGw } });
      if (healthState) healthState.gatewayUrl = saved.gatewayUrl;
      await loadMagpieCatalog();
      msg.textContent = t("gatewaySavedOk");
      msg.className = "inline-msg";
      msg.hidden = false;
    } catch (err) {
      msg.textContent = err.message;
      msg.className = "inline-msg danger";
      msg.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  function switchTab(tab) {
    $("main-tabs").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.tab === tab));
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.hidden = v.id !== `panel-${tab}`;
    });
    closePopover();
    closeAllCustomSelects();
    if (tab === "schedule") loadScheduleAndTargets();
    if (tab === "history") {
      loadHistory();
      if (!$("anomaly-badge").hidden) {
        apiFetch("/api/anomalies/ack", { method: "POST" }).catch(() => {});
        updateAnomalyBadge(0);
      }
    }
  }

  $("main-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  function setSourceMode(mode) {
    const modeChanged = sourceMode !== mode;
    sourceMode = mode;
    resetProbe();
    $("source-mode-seg").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.mode === mode));
    });
    $("magpie-mode-box").hidden = mode !== "magpie";
    $("external-mode-box").hidden = mode !== "external";
    $("m-api-wrap").hidden = mode !== "magpie";
    $("btn-refresh-providers").hidden = mode !== "magpie";
    closePopover();
    if (mode === "external") {
      renderAdvancedOverrideSelects(null, { resetValue: modeChanged });
    } else if (modeChanged) {
      const found = findModelEntry(selectedModelId);
      renderAdvancedOverrideSelects(found?.model || null, { resetValue: true });
    }
    syncQuickThinkingControl();
  }

  $("source-mode-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-mode]");
    if (btn) setSourceMode(btn.dataset.mode);
  });

  $("btn-toggle-key").addEventListener("click", () => {
    const inp = $("e-apikey");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    $("btn-toggle-key").setAttribute("aria-pressed", String(show));
  });

  function setExtKeyMode(mode) {
    extKeyMode = mode === "batch" ? "batch" : "single";
    $("e-key-mode-seg")?.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.kmode === extKeyMode));
    });
    if ($("e-single-key-wrap")) $("e-single-key-wrap").hidden = extKeyMode !== "single";
    if ($("e-multi-key-wrap")) $("e-multi-key-wrap").hidden = extKeyMode !== "batch";
    if (extKeyMode === "batch") refreshProbeKeys();
    else resetProbe();
  }

  $("e-key-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-kmode]");
    if (btn) setExtKeyMode(btn.dataset.kmode);
  });

  function resetProbe() {
    probeRevision++;
    $("probe-msg").hidden = true;
    $("btn-probe").disabled = extKeyMode === "batch" && !$("e-probe-key").value;
  }

  function refreshProbeKeys({ preserveSelection = false } = {}) {
    const select = $("e-probe-key");
    const error = $("batch-key-error");
    const prevSelected = preserveSelection ? select.value : "";
    error.hidden = true;
    select.replaceChildren(new Option(t("chooseProbeKey"), ""));
    try {
      const keys = parseBatchExternalKeys($("e-apikeys-batch").value, $("e-use-labels").checked);
      keys.forEach((key, i) => select.add(new Option(`${i + 1} · ${key.label}`, String(i))));
      if (preserveSelection && prevSelected && Number(prevSelected) < keys.length) {
        select.value = prevSelected;
      }
    } catch (err) {
      error.textContent = t(err.message);
      error.hidden = false;
    }
    resetProbe();
  }

  // Bind both input modes to the same service. Changing origins also invalidates a pending probe.
  function syncExternalOrigin() {
    const { origin, cleared } = syncCredentialOrigin(externalOrigin, $);
    externalOrigin = origin;
    if (cleared) {
      refreshProbeKeys();
      showMsg(t("originChanged"), "warn");
      return false;
    }
    return true;
  }

  function commitExternalOriginIfUnset() {
    if (!externalOrigin) {
      externalOrigin = endpointOrigin($("e-baseurl").value);
    }
  }

  function readExternalCredentials(probe = false) {
    if (!syncExternalOrigin()) throw new Error("originChanged");
    return externalCredentials(extKeyMode, $, probe);
  }

  $("e-baseurl").addEventListener("input", resetProbe);
  $("e-baseurl").addEventListener("change", () => {
    if (syncExternalOrigin()) resetProbe();
  });
  $("e-baseurl").addEventListener("blur", () => {
    if (syncExternalOrigin()) resetProbe();
  });
  $("e-apikeys-batch").addEventListener("input", () => {
    commitExternalOriginIfUnset();
    refreshProbeKeys();
  });
  $("e-use-labels").addEventListener("change", refreshProbeKeys);
  $("e-probe-key").addEventListener("change", resetProbe);
  $("e-apikey").addEventListener("input", () => {
    commitExternalOriginIfUnset();
    resetProbe();
  });
  $("e-model").addEventListener("input", resetProbe);

  function formatAccountOptionText(acc) {
    const parts = [acc.label || acc.pin];
    if (acc.preferred) parts.push(lang === "zh" ? "首选" : "Primary");
    if (acc.plan) parts.push(acc.plan);
    else if (acc.kind === "key") parts.push("Key");
    if (!acc.on) parts.push(lang === "zh" ? "未启用" : "Disabled");
    return parts.join(" · ");
  }

  function renderAccountChecklistHtml(accounts, selectedSet, inputName) {
    if (!accounts.length) {
      return `<div class="muted-note">${lang === "zh" ? "该提供商暂未返回可用账号/密钥列表。" : "No accounts/keys reported for this provider."}</div>`;
    }
    return accounts
      .map((acc) => {
        const checked = selectedSet.has(acc.pin);
        return `
          <label class="account-check-row">
            <input type="checkbox" name="${escapeHtml(inputName)}" value="${escapeHtml(acc.pin)}" ${checked ? "checked" : ""}>
            <span class="account-check-label" title="${escapeHtml(acc.label || acc.pin)}">${escapeHtml(acc.label || acc.pin)}</span>
            <span class="account-check-tags">
              ${acc.unavailable ? `<span class="tag warn">${escapeHtml(t("accountUnavailableTag"))}</span>` : ""}
              ${acc.preferred ? `<span class="tag info">${lang === "zh" ? "首选" : "Primary"}</span>` : ""}
              ${acc.plan ? `<span class="tag">${escapeHtml(acc.plan)}</span>` : acc.kind === "key" ? `<span class="tag">Key</span>` : ""}
              ${acc.unavailable ? "" : `<span class="tag ${acc.on ? "ok" : ""}">${acc.on ? (lang === "zh" ? "已启用" : "ON") : (lang === "zh" ? "未启用" : "OFF")}</span>`}
            </span>
          </label>
        `;
      })
      .join("");
  }

  function setDetectAccountMode(mode) {
    detectAccountMode = mode === "batch" ? "batch" : "single";
    $("m-account-mode-seg")?.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.amode === detectAccountMode));
    });
    if ($("m-account-single-wrap")) $("m-account-single-wrap").hidden = detectAccountMode !== "single";
    if ($("m-account-batch-wrap")) $("m-account-batch-wrap").hidden = detectAccountMode !== "batch";
  }

  $("m-account-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-amode]");
    if (btn) setDetectAccountMode(btn.dataset.amode);
  });

  function updateDetectAccountSelectedNote(accounts = []) {
    const el = $("m-acc-selected-note");
    if (!el) return;
    const count = accounts.filter((a) => selectedBatchAccountPins.has(a.pin)).length;
    el.textContent = lang === "zh" ? `已选 ${count}/${accounts.length}` : `${count}/${accounts.length} selected`;
  }

  function renderDetectAccounts(provider) {
    const box = $("m-account-box");
    if (!box) return;
    const accounts = !provider || provider.isGroup ? [] : Array.isArray(provider.accounts) ? provider.accounts : [];
    if (accounts.length < 2) {
      box.hidden = true;
      selectedAccountPin = "";
      lastAccountProviderId = provider?.id || "";
      return;
    }
    box.hidden = false;
    const enabledCount = accounts.filter((a) => a.on).length;
    if ($("m-account-count")) {
      $("m-account-count").textContent =
        lang === "zh" ? `${enabledCount} 启用 / 共 ${accounts.length}` : `${enabledCount} on / ${accounts.length}`;
    }

    if (lastAccountProviderId !== provider.id) {
      lastAccountProviderId = provider.id;
      selectedAccountPin = "";
      selectedBatchAccountPins = new Set(
        (enabledCount > 0 ? accounts.filter((a) => a.on) : accounts).map((a) => a.pin),
      );
    } else {
      const validPins = new Set(accounts.map((a) => a.pin));
      if (selectedAccountPin && !validPins.has(selectedAccountPin)) selectedAccountPin = "";
      selectedBatchAccountPins = new Set([...selectedBatchAccountPins].filter((p) => validPins.has(p)));
    }

    const sel = $("m-account-select");
    if (sel) {
      sel.innerHTML =
        `<option value="">${escapeHtml(t("accountAutoRoute"))}</option>` +
        accounts
          .map((a) => `<option value="${escapeHtml(a.pin)}">${escapeHtml(formatAccountOptionText(a))}</option>`)
          .join("");
      sel.value = selectedAccountPin;
    }

    const listEl = $("m-account-checklist");
    if (listEl) {
      listEl.innerHTML = renderAccountChecklistHtml(accounts, selectedBatchAccountPins, "m-acc-pin");
    }
    updateDetectAccountSelectedNote(accounts);
    setDetectAccountMode(detectAccountMode);
  }

  $("m-account-select")?.addEventListener("change", (e) => {
    selectedAccountPin = e.target.value || "";
  });

  $("m-account-checklist")?.addEventListener("change", (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    if (cb.checked) selectedBatchAccountPins.add(cb.value);
    else selectedBatchAccountPins.delete(cb.value);
    const found = findModelEntry(selectedModelId);
    updateDetectAccountSelectedNote(found?.provider?.accounts || []);
  });

  $("btn-m-acc-enabled")?.addEventListener("click", () => {
    const accounts = findModelEntry(selectedModelId)?.provider?.accounts || [];
    selectedBatchAccountPins = new Set(accounts.filter((a) => a.on).map((a) => a.pin));
    $("m-account-checklist").innerHTML = renderAccountChecklistHtml(accounts, selectedBatchAccountPins, "m-acc-pin");
    updateDetectAccountSelectedNote(accounts);
  });
  $("btn-m-acc-all")?.addEventListener("click", () => {
    const accounts = findModelEntry(selectedModelId)?.provider?.accounts || [];
    selectedBatchAccountPins = new Set(accounts.map((a) => a.pin));
    $("m-account-checklist").innerHTML = renderAccountChecklistHtml(accounts, selectedBatchAccountPins, "m-acc-pin");
    updateDetectAccountSelectedNote(accounts);
  });
  $("btn-m-acc-none")?.addEventListener("click", () => {
    const accounts = findModelEntry(selectedModelId)?.provider?.accounts || [];
    selectedBatchAccountPins = new Set();
    $("m-account-checklist").innerHTML = renderAccountChecklistHtml(accounts, selectedBatchAccountPins, "m-acc-pin");
    updateDetectAccountSelectedNote(accounts);
  });

  // --- Quick Segmented Controls ---
  $("quick-count-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-count]");
    if (!btn) return;
    quickCount = Number(btn.dataset.count);
    $("quick-count-seg").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(Number(b.dataset.count) === quickCount));
    });
  });

  $("quick-think-seg").addEventListener("click", (e) => {
    const seg = $("quick-think-seg");
    if (sourceMode !== "magpie" || seg.classList.contains("disabled")) return;
    const btn = e.target.closest("button[data-think]");
    if (!btn || btn.disabled) return;
    quickThink = btn.dataset.think;
    seg.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.think === quickThink));
    });
    $("a-effort").value = "";
  });

  function resolveEffectiveEffort(modelObj) {
    return resolveEffectiveEffortHelper({
      sourceMode,
      overrideEffort: $("a-effort")?.value || "",
      quickThink,
      model: modelObj,
    });
  }

  function renderAdvancedOverrideSelects(model = null, { resetValue = false } = {}) {
    const isExternal = sourceMode === "external";
    const effSel = $("a-effort");
    if (effSel) {
      const levels = !isExternal && model?.reasoningLevels?.length
        ? model.reasoningLevels
        : DEFAULT_EFFORT_LEVELS;
      const prevOverride = resetValue ? "" : effSel.value;
      const defaultEffortLabel = isExternal ? t("defaultOmit") : t("followQuickToggle");
      effSel.innerHTML =
        `<option value="">${escapeHtml(defaultEffortLabel)}</option>` +
        levels.map((lv) => `<option value="${escapeHtml(lv)}">${escapeHtml(lv)}</option>`).join("");
      effSel.value = levels.includes(prevOverride) ? prevOverride : "";
    }

    const tierSel = $("a-service-tier");
    if (tierSel) {
      const tiers = isExternal
        ? SUPPORTED_SERVICE_TIERS
        : filterSupportedServiceTiers(model?.serviceTiers);
      const prevTier = resetValue ? "" : tierSel.value;
      tierSel.innerHTML =
        `<option value="" data-t="defaultOmit">${escapeHtml(t("defaultOmit"))}</option>` +
        tiers.map((lv) => `<option value="${escapeHtml(lv)}">${escapeHtml(lv)}</option>`).join("");
      tierSel.value = tiers.includes(prevTier) ? prevTier : "";
    }
  }

  function syncQuickThinkingControl() {
    const seg = $("quick-think-seg");
    const lowBtn = seg.querySelector('button[data-think="low"]');
    if (sourceMode === "magpie") {
      const found = findModelEntry(selectedModelId);
      const isReasoning = Boolean(found?.model?.reasoning);
      seg.classList.toggle("disabled", !isReasoning);
      seg.querySelectorAll("button").forEach((b) => {
        b.disabled = !isReasoning;
      });
      const levels = found?.model?.reasoningLevels || [];
      const lowTarget = levels.includes("none") ? "none" : levels.includes("low") ? "low" : levels[0] || "low";
      seg.title = isReasoning ? `effort=${lowTarget}` : t("nonReasoningModel");
      if (lowBtn) {
        lowBtn.title = isReasoning ? `effort=${lowTarget}` : t("nonReasoningModel");
      }
    } else {
      seg.classList.add("disabled");
      seg.querySelectorAll("button").forEach((b) => {
        b.disabled = true;
      });
      seg.title = t("externalQuickThinkDisabled");
      if (lowBtn) {
        lowBtn.title = t("externalQuickThinkDisabled");
      }
    }
  }

  // --- 1:1 Magpie Dual-Pane Model Picker ---
  function findModelEntry(modelId) {
    for (const p of catalog.providers || []) {
      const m = p.models.find((x) => x.id === modelId);
      if (m) return { provider: p, model: m };
    }
    return null;
  }

  function openPopover() {
    closeAllCustomSelects();
    const pop = $("model-popover");
    pop.hidden = false;
    $("model-picker-trigger").setAttribute("aria-expanded", "true");
    renderPopover();
    $("popover-filter").focus();
  }

  function closePopover() {
    $("model-popover").hidden = true;
    $("model-picker-trigger").setAttribute("aria-expanded", "false");
  }

  $("model-picker-trigger").addEventListener("click", (e) => {
    e.stopPropagation();
    if ($("model-popover").hidden) openPopover();
    else closePopover();
  });

  // Never let clicks inside the popover (even if innerHTML re-renders and detaches e.target)
  // bubble up and falsely trigger outside-click close!
  $("model-popover").addEventListener("click", (e) => {
    e.stopPropagation();
  });

  document.addEventListener("click", (e) => {
    const anchor = $("magpie-mode-box");
    const path = e.composedPath ? e.composedPath() : [];
    if (!path.includes(anchor) && !anchor.contains(e.target)) {
      closePopover();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("model-popover").hidden) closePopover();
  });

  function renderTrigger() {
    const found = findModelEntry(selectedModelId);
    const meta = $("m-model-meta");
    if (!found) {
      $("trigger-icon").innerHTML = ICON_ALL;
      $("trigger-name").textContent = catalog.providers.length
        ? lang === "zh"
          ? "选择 Magpie 模型…"
          : "Select Magpie model…"
        : t("noProviders");
      $("trigger-provider").hidden = true;
      meta.innerHTML = "";
      renderAdvancedOverrideSelects(null);
      renderDetectAccounts(null);
      syncQuickThinkingControl();
      return;
    }

    const { provider, model } = found;
    $("trigger-icon").innerHTML = renderProviderIcon(provider, model.rawModel);
    $("trigger-name").textContent = model.displayName;
    $("trigger-provider").textContent = provider.name;
    $("trigger-provider").hidden = false;

    $("a-api").value = model.recommendedApi || "chat_completions";
    const levels = model.reasoningLevels?.length ? model.reasoningLevels : DEFAULT_EFFORT_LEVELS;
    const supportedTiers = model.serviceTiers?.length ? filterSupportedServiceTiers(model.serviceTiers) : [];
    renderAdvancedOverrideSelects(model);

    const eps = model.nativeEndpoints?.length ? model.nativeEndpoints.join(" · ") : "/v1/chat/completions";
    const bankBadge = renderBankCoverageBadgeHtml(model.rawModel, model.displayName);
    meta.innerHTML = `
      ${bankBadge}
      <span>ID: <code>${escapeHtml(model.id)}</code></span>
      <span>${lang === "zh" ? "原生端点" : "Native"}: <code>${escapeHtml(eps)}</code></span>
      ${model.reasoning ? `<span>${lang === "zh" ? "推理档位" : "Reasoning"}: <code>${escapeHtml(levels.join("/"))}</code></span>` : ""}
      ${supportedTiers.length ? `<span>Tier: <code>${escapeHtml(supportedTiers.join("/"))}</code></span>` : ""}
    `;
    renderDetectAccounts(provider);
    syncQuickThinkingControl();
  }

  function renderPopover() {
    const provs = catalog.providers || [];
    const rail = $("popover-rail");
    const listBox = $("popover-list");
    const prevRailScroll = rail.scrollTop;
    const q = $("popover-filter").value.trim().toLowerCase();

    // Left vertical icon rail
    const railItems = [
      `<button type="button" class="rail-btn" data-rail="__all__" aria-selected="${String(railFilter === "__all__")}" title="${lang === "zh" ? "全部提供商" : "All Providers"}">${ICON_ALL}</button>`,
      `<button type="button" class="rail-btn" data-rail="__fav__" aria-selected="${String(railFilter === "__fav__")}" title="${lang === "zh" ? "星标收藏" : "Favorites"}">${ICON_STAR}</button>`,
      `<div class="rail-sep"></div>`,
    ];

    const groups = provs.filter((p) => p.isGroup);
    const regulars = provs.filter((p) => !p.isGroup);
    for (const p of [...groups, ...regulars]) {
      railItems.push(
        `<button type="button" class="rail-btn" data-rail="${escapeHtml(p.id)}" aria-selected="${String(railFilter === p.id)}" title="${escapeHtml(p.name)} (${p.models.length})">${renderProviderIcon(p)}</button>`,
      );
    }
    rail.innerHTML = railItems.join("");
    rail.scrollTop = prevRailScroll;

    // Right grouped model list
    if (!provs.length) {
      listBox.innerHTML = `<div class="popover-empty">${escapeHtml(t("noProviders"))}</div>`;
      return;
    }

    const sections = [];
    for (const p of provs) {
      if (railFilter !== "__all__" && railFilter !== "__fav__" && p.id !== railFilter) continue;
      let models = p.models.filter((m) => {
        if (railFilter === "__fav__" && !favorites.has(m.id)) return false;
        if (popoverBankOnly && bankModels.length > 0 && !matchModelInBankClient(m.rawModel, m.displayName).matched) {
          return false;
        }
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q)
        );
      });
      if (!models.length) continue;

      if (p.unlisted && models.length > 1) {
        models = [...models].sort((a, b) => {
          const favDiff = Number(favorites.has(b.id)) - Number(favorites.has(a.id));
          if (favDiff !== 0) return favDiff;
          if (bankModels.length > 0) {
            const bankA = matchModelInBankClient(a.rawModel, a.displayName).matched ? 1 : 0;
            const bankB = matchModelInBankClient(b.rawModel, b.displayName).matched ? 1 : 0;
            if (bankB !== bankA) return bankB - bankA;
          }
          return 0;
        });
      }

      const rowsHtml = models
        .map((m) => {
          const isFav = favorites.has(m.id);
          const isSelected = m.id === selectedModelId;
          const chipClass = p.isGroup ? "group" : p.unlisted ? "group-only" : "";
          const chipLabel = p.isGroup ? t("viaGroup") : p.unlisted ? t("viaGroupOnly") : t("viaMagpie");
          return `
            <div class="model-row" role="option" data-mid="${escapeHtml(m.id)}" aria-selected="${String(isSelected)}">
              <span class="icon-slot">${renderProviderIcon(p, m.rawModel)}</span>
              <span class="model-row-name">${escapeHtml(m.displayName)}</span>
              <span class="magpie-chip ${chipClass}">${escapeHtml(chipLabel)}</span>
              ${isSelected ? `<span class="row-check" aria-hidden="true">✓</span>` : ""}
              <button type="button" class="star-btn" data-star="${escapeHtml(m.id)}" aria-pressed="${String(isFav)}" title="${isFav ? "取消收藏" : "收藏"}">
                ${isFav ? ICON_STAR_FILLED : ICON_STAR}
              </button>
            </div>
          `;
        })
        .join("");

      const groupHeading = p.unlisted ? `${p.name} · ${t("viaGroupOnly")} (${models.length})` : p.name;
      const unlistedNote = p.unlisted
        ? `<div class="popover-unlisted-note">${escapeHtml(t("unlistedCatalogHint"))}</div>`
        : "";
      sections.push(
        `<div class="popover-group-title">${escapeHtml(groupHeading)}</div>${unlistedNote}${rowsHtml}`,
      );
    }

    if (!sections.length) {
      listBox.innerHTML = `<div class="popover-empty">${escapeHtml(railFilter === "__fav__" && !q ? t("emptyFavs") : t("noMatchFilter"))}</div>`;
      return;
    }
    listBox.innerHTML = sections.join("");
  }

  $("popover-rail").addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("button[data-rail]");
    if (!btn) return;
    const next = btn.dataset.rail;
    railFilter = next === railFilter && next !== "__all__" ? "__all__" : next;
    renderPopover();
    $("popover-list").scrollTop = 0;
  });

  $("popover-filter").addEventListener("input", () => {
    renderPopover();
    $("popover-list").scrollTop = 0;
  });

  $("popover-bank-only")?.addEventListener("click", (e) => {
    e.stopPropagation();
    popoverBankOnly = !popoverBankOnly;
    $("popover-bank-only").setAttribute("aria-pressed", String(popoverBankOnly));
    renderPopover();
    $("popover-list").scrollTop = 0;
  });

  $("popover-filter").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const firstRow = $("popover-list").querySelector(".model-row[data-mid]");
      if (firstRow) {
        selectedModelId = firstRow.dataset.mid;
        renderTrigger();
        closePopover();
      }
    }
  });

  $("popover-list").addEventListener("click", async (e) => {
    e.stopPropagation();
    const starBtn = e.target.closest("button[data-star]");
    if (starBtn) {
      const mid = starBtn.dataset.star;
      const prevListScroll = $("popover-list").scrollTop;
      try {
        const res = await apiFetch("/api/favorites/toggle", {
          method: "POST",
          body: { modelId: mid },
        });
        favorites = new Set(res.favorites || []);
        renderPopover();
        $("popover-list").scrollTop = prevListScroll;
      } catch (err) {
        showMsg(err.message, "danger");
      }
      return;
    }

    const row = e.target.closest(".model-row[data-mid]");
    if (!row) return;
    selectedModelId = row.dataset.mid;
    renderTrigger();
    closePopover();
  });

  function findProviderForAction(target) {
    const provs = catalog.providers || [];
    const targetId = String(target?.id || "").trim();
    const targetName = String(target?.name || "").trim();
    if (!targetId && !targetName) return null;
    if (targetId) {
      const exact = provs.find((p) => p.id === targetId);
      if (exact) return exact;
      const lower = targetId.toLowerCase();
      const ci = provs.find((p) => p.id.toLowerCase() === lower);
      if (ci) return ci;
    }
    if (targetName) {
      const nameLow = targetName.toLowerCase();
      const byName = provs.find((p) => String(p.name || "").trim().toLowerCase() === nameLow);
      if (byName) return byName;
    }
    return null;
  }

  function pickPreferredModelForProvider(provider) {
    if (!provider?.models?.length) return null;
    const favHit = provider.models.find((m) => favorites.has(m.id));
    if (favHit) return favHit;
    if (bankModels.length > 0) {
      const bankHit = provider.models.find((m) => matchModelInBankClient(m.rawModel, m.displayName).matched);
      if (bankHit) return bankHit;
    }
    return provider.models[0];
  }

  function applyPendingProviderAction({ openPickerIfMulti = true } = {}) {
    if (!pendingActionProvider || !catalogLoaded) return false;
    const target = pendingActionProvider;
    pendingActionProvider = null;
    providerActionHandled = true;

    switchTab("detect");
    setSourceMode("magpie");

    const matched = findProviderForAction(target);
    if (!matched || !matched.models.length) {
      showMsg(`${t("actionProviderNotFound")}${target.name || target.id}`, "warn");
      return false;
    }

    railFilter = matched.id;
    const chosen = pickPreferredModelForProvider(matched);
    if (chosen) {
      selectedModelId = chosen.id;
    }
    renderTrigger();

    if (openPickerIfMulti && matched.models.length > 1) {
      $("popover-filter").value = "";
      openPopover();
      const railBtn = $("popover-rail").querySelector(`button[data-rail="${CSS.escape(matched.id)}"]`);
      railBtn?.scrollIntoView?.({ block: "nearest" });
    } else {
      closePopover();
    }
    showMsg(`${t("actionProviderSelected")}${matched.name}${chosen ? ` · ${chosen.displayName}` : ""}`);
    return true;
  }

  async function handleIncomingProviderAction(provider) {
    const id = String(provider?.id || "").trim();
    if (!id) return;
    providerActionHandled = true;
    pendingActionProvider = {
      id,
      name: String(provider?.name || "").trim(),
    };
    if (!catalogLoaded) return;
    if (!findProviderForAction(pendingActionProvider)) {
      await loadMagpieCatalog();
    } else {
      applyPendingProviderAction({ openPickerIfMulti: true });
    }
  }

  // Lightweight Magpie parent postMessage bridge so hot provider context-menu actions
  // and live theme/language switches keep working after navigating to the loopback workbench.
  function connectMagpieParentBridge() {
    if (!window.parent || window.parent === window) return;
    const helloId = 9001;
    window.addEventListener("message", (ev) => {
      if (ev.source !== window.parent) return;
      const msg = ev.data;
      if (!msg || msg.magpie !== 1) return;
      if (msg.event === "theme" && msg.data && typeof msg.data === "object") {
        applyHostThemeEnvelope(msg.data);
        return;
      }
      if (msg.event === "action" && msg.data?.provider?.id) {
        handleIncomingProviderAction(msg.data.provider);
        return;
      }
      if (msg.id === helloId && !msg.error && msg.result && typeof msg.result === "object") {
        applyHostThemeEnvelope(msg.result);
        if (
          !helloContextProcessed &&
          shouldApplyHelloProviderAction({
            pendingActionProvider,
            actionHandled: providerActionHandled,
            helloProvider: msg.result.context?.provider,
          })
        ) {
          helloContextProcessed = true;
          handleIncomingProviderAction(msg.result.context.provider);
        } else {
          helloContextProcessed = true;
        }
      }
    });
    try {
      window.parent.postMessage({ magpie: 1, id: helloId, method: "hello" }, "*");
    } catch {
      // standalone or blocked parent
    }
  }

  function applyHostThemeEnvelope(env) {
    if (!env || typeof env !== "object") return;
    const prevLang = lang;
    if (typeof env.dark === "boolean") {
      theme = env.dark ? "dark" : "light";
    }
    if (typeof env.lang === "string" && env.lang.trim()) {
      lang = env.lang.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
    }
    if (env.tokens && typeof env.tokens === "object") {
      for (const [k, v] of Object.entries(env.tokens)) {
        if (typeof v !== "string") continue;
        const prop = k.startsWith("--magpie-") ? k : `--magpie-${k}`;
        document.documentElement.style.setProperty(prop, v);
      }
    }
    applyThemeAndLang();
    renderTrigger();
    if (lang !== prevLang) {
      updateBankStatusPill(lastDetectorState || healthState?.detector);
      renderExternalBankBadge();
      if (!$("model-popover").hidden) renderPopover();
      if (extKeyMode === "batch") refreshProbeKeys({ preserveSelection: true });
      if (currentManualJob) renderManualJob(currentManualJob);
      refreshFollowDefaultOptionLabel();
      renderScheduleEffectiveHint();
      if (currentAutoJob) renderAutoJob(currentAutoJob);
      if (targetsLoaded) renderTargets();
      if (historyLoaded) renderHistory(cachedHistoryItems);
      if ($("prefs-dialog")?.open) renderPrefsBankInfo(lastDetectorState || healthState?.detector);
      if ($("target-dialog")?.open) {
        renderTargetAccountControls(true);
        if (targetCredMode === "multi") renderTargetCredPool();
      }
    }
  }

  async function loadMagpieCatalog() {
    $("btn-refresh-providers").disabled = true;
    try {
      catalog = await apiFetch("/api/magpie/providers");
      catalogLoaded = true;
      if (pendingActionProvider) {
        applyPendingProviderAction({ openPickerIfMulti: true });
      } else if (!findModelEntry(selectedModelId)) {
        const firstNonGroup = catalog.providers.find((p) => !p.isGroup && p.models.length);
        const firstAny = catalog.providers.find((p) => p.models.length);
        selectedModelId = (firstNonGroup || firstAny)?.models[0]?.id || "";
      }
      renderTrigger();
      populateTargetProviderSelect();
    } catch (err) {
      catalog = { providers: [], totalModels: 0 };
      catalogLoaded = true;
      renderTrigger();
      showMsg(err.message, "warn");
    } finally {
      $("btn-refresh-providers").disabled = false;
    }
  }

  $("btn-refresh-providers").addEventListener("click", loadMagpieCatalog);

  $("e-model")?.addEventListener("input", renderExternalBankBadge);

  // --- Probe & Detect ---
  $("btn-probe").addEventListener("click", async () => {
    if (sourceMode !== "external") return;
    const revision = ++probeRevision;
    const msg = $("probe-msg");
    msg.hidden = false;
    msg.textContent = t("probing");
    $("btn-probe").disabled = true;
    try {
      const data = await apiFetch("/api/probe", {
        method: "POST",
        body: {
          sourceMode: "external",
          baseUrl: $("e-baseurl").value,
          ...readExternalCredentials(true),
          model: $("e-model").value,
          effort: resolveEffectiveEffort(null),
          serviceTier: $("a-service-tier")?.value || "",
        },
      });
      if (revision !== probeRevision) return;
      if (data.detectedApi) {
        $("e-api").value = data.detectedApi;
        msg.textContent = `${t("probeHit")}${data.detectedApi}`;
      } else if (data.reason === "authentication" || data.reason === "rate_limited") {
        msg.textContent = t(data.reason === "authentication" ? "probeAuthFailed" : "probeRateLimited");
      } else {
        const detail = (data.attempts || [])
          .map((a) => `${a.api}:${a.status || a.error || "err"}`)
          .join(" | ");
        msg.textContent = `${t("probeMiss")} (${detail})`;
      }
    } catch (err) {
      if (revision === probeRevision) msg.textContent = t(err.message);
    } finally {
      if (revision === probeRevision) $("btn-probe").disabled = false;
    }
  });

  async function startDetection() {
    hideMsg();
    closePopover();
    const btnStart = $("btn-start");
    if (btnStart.disabled) return;

    let body;
    if (sourceMode === "magpie") {
      const found = findModelEntry(selectedModelId);
      if (!found) {
        showMsg(t("noProviders"), "danger");
        return;
      }
      const { provider, model } = found;
      const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
      body = {
        sourceMode: "magpie",
        providerId: provider.id,
        providerName: provider.name,
        magpieModelId: model.id,
        model: model.id,
        claimedModel: model.rawModel,
        claimedDisplayName: model.displayName,
        api: $("a-api").value,
        effort: resolveEffectiveEffort(model),
        serviceTier: $("a-service-tier")?.value || "",
        modelReasoning: Boolean(model.reasoning),
        count: quickCount,
        timeout: Number($("a-timeout").value || 120),
      };
      if (accounts.length >= 2) {
        if (detectAccountMode === "batch") {
          const picked = accounts
            .filter((a) => selectedBatchAccountPins.has(a.pin))
            .map((a) => ({ pin: a.pin, label: a.label || a.pin }));
          if (!picked.length) {
            showMsg(t("needSelectAccounts"), "warn");
            return;
          }
          if (picked.length === 1) {
            body.accountPin = picked[0].pin;
            body.accountLabel = picked[0].label;
          } else {
            body.accounts = picked;
          }
        } else if (selectedAccountPin) {
          const matched = accounts.find((a) => a.pin === selectedAccountPin);
          body.accountPin = selectedAccountPin;
          body.accountLabel = matched?.label || selectedAccountPin;
        }
      }
    } else {
      try {
        body = {
          sourceMode: "external",
          baseUrl: $("e-baseurl").value,
          ...readExternalCredentials(),
          model: $("e-model").value,
          api: $("e-api").value,
          effort: resolveEffectiveEffort(null),
          serviceTier: $("a-service-tier")?.value || "",
          count: quickCount,
          timeout: Number($("a-timeout").value || 120),
        };
      } catch (err) {
        showMsg(t(err.message), "warn");
        return;
      }
    }

    selectedBatchResultIndex = -1;
    if ($("batch-progress-box")) $("batch-progress-box").hidden = true;

    btnStart.disabled = true;
    btnStart.textContent = t("startingDetect");
    $("btn-cancel").disabled = false;
    const hint = $("run-hint");
    hint.className = "run-hint";
    hint.textContent = t("startingDetect");
    hint.hidden = false;
    $("result-section").hidden = true;
    $("progress-section").hidden = false;
    renderSamples(
      Array.from({ length: quickCount }, (_, i) => ({
        index: i,
        state: "queued",
        count: 0,
        expected_count: 0,
      })),
      { allowRetry: false },
    );
    $("progress-section").scrollIntoView?.({ behavior: "smooth", block: "nearest" });

    try {
      const data = await apiFetch("/api/detect", { method: "POST", body });
      renderManualJob(data.job);
    } catch (err) {
      btnStart.disabled = false;
      btnStart.textContent = t("startDetect");
      $("btn-cancel").disabled = true;
      hint.hidden = true;
      showMsg(err.message, "danger");
    }
  }

  $("detect-form").addEventListener("submit", (e) => e.preventDefault());
  $("btn-start").addEventListener("click", startDetection);
  $("detect-form").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.tagName === "INPUT" && e.target.id !== "popover-filter") {
      e.preventDefault();
      startDetection();
    }
  });

  $("btn-cancel").addEventListener("click", async () => {
    try {
      await apiFetch("/api/detect/cancel", { method: "POST" });
      stopElapsedTimer();
      const hint = $("run-hint");
      hint.className = "run-hint idle";
      hint.textContent = t("cancelled");
      hint.hidden = false;
    } catch (err) {
      showMsg(err.message, "danger");
    }
  });

  $("btn-pin-target").addEventListener("click", async () => {
    hideMsg();
    if (sourceMode === "magpie") {
      const found = findModelEntry(selectedModelId);
      if (!found) {
        showMsg(t("noProviders"), "warn");
        return;
      }
      const { provider, model } = found;
      const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
      // If provider has multiple accounts/keys, open Target Dialog prefilled with current account selection
      if (accounts.length >= 2) {
        let prefAccountMode = "all_enabled";
        let prefPins = [];
        if (detectAccountMode === "batch") {
          const picked = accounts.filter((a) => selectedBatchAccountPins.has(a.pin)).map((a) => a.pin);
          if (picked.length > 0) {
            prefAccountMode = "specific";
            prefPins = picked;
          }
        } else if (selectedAccountPin) {
          prefAccountMode = "specific";
          prefPins = [selectedAccountPin];
        } else {
          prefAccountMode = "all_enabled";
        }
        openTargetDialog(
          {
            id: "",
            sourceMode: "magpie",
            providerId: provider.id,
            providerName: provider.name,
            magpieModelId: model.id,
            model: model.rawModel,
            claimedDisplayName: model.displayName,
            alias: `${provider.name} · ${model.displayName}`,
            accountMode: prefAccountMode,
            accountPins: prefPins,
            sampleStrategy: "standard_3",
            api: $("a-api").value,
            effort: resolveEffectiveEffort(model) || "",
            serviceTier: $("a-service-tier")?.value || "",
            timeout: Number($("a-timeout").value || 120),
            intervalHours: null,
            enabled: true,
          },
          "magpie",
        );
        return;
      }
      try {
        await apiFetch("/api/targets", {
          method: "POST",
          body: {
            sourceMode: "magpie",
            providerId: provider.id,
            providerName: provider.name,
            magpieModelId: model.id,
            model: model.rawModel,
            claimedDisplayName: model.displayName,
            alias: `${provider.name} · ${model.displayName}`,
            api: $("a-api").value,
            effort: resolveEffectiveEffort(model) || "",
            serviceTier: $("a-service-tier")?.value || "",
            timeout: Number($("a-timeout").value || 120),
            intervalHours: null,
            enabled: true,
          },
        });
        showMsg(t("pinnedOk"));
      } catch (err) {
        showMsg(err.message, "danger");
      }
    } else {
      if (!syncExternalOrigin()) return;
      let parsedKeys = [];
      if (extKeyMode === "batch") {
        try {
          parsedKeys = parseBatchExternalKeys($("e-apikeys-batch").value, $("e-use-labels").checked);
        } catch (err) {
          showMsg(t(err.message), "warn");
          return;
        }
      }
      openTargetDialog(null, "external");
      $("t-baseurl").value = $("e-baseurl").value;
      targetOrigin = endpointOrigin($("t-baseurl").value);
      $("t-model").value = $("e-model").value;
      $("t-api").value = $("e-api").value;
      $("t-effort").value = $("a-effort").value;
      if ($("t-service-tier")) $("t-service-tier").value = $("a-service-tier")?.value || "";
      if ($("t-timeout")) $("t-timeout").value = $("a-timeout").value || "120";
      if (parsedKeys.length > 0) {
        setTargetCredMode("multi");
        targetCredDrafts = parsedKeys.map((k) => ({
          id: "",
          label: k.label,
          enabled: true,
          authType: dpapiSupported ? "dpapi" : "env",
          envVar: "",
          apiKey: dpapiSupported ? k.apiKey : "",
          configured: false,
        }));
        renderTargetCredPool();
      }
    }
  });

  // --- Progress, Multi-language & Verdict Rendering ---
  function langBadgeHtml(code) {
    if (!code || code === "unknown") return "";
    return `<span class="tag info">${escapeHtml(t(`lang_${code}`))}</span>`;
  }

  function sampleStateLabel(state) {
    const key = `state_${state}`;
    return (I18N[lang] && I18N[lang][key]) || (I18N.en && I18N.en[key]) || String(state || "");
  }

  function sampleBadge(sample, id, canRetry = false) {
    const { state, tone } = samplePresentation(sample);
    const label = escapeHtml(sampleStateLabel(state));
    const why = sampleExplanation(sample, lang, canRetry);
    if (!why) return `<span class="tag ${tone}">${label}</span>`;
    return `<span class="tag ${tone} sample-status" tabindex="0" aria-describedby="${id}">${label}</span>
      <span class="workbench-tip sample-tip" id="${id}" role="tooltip" hidden>
        <strong><span class="dot ${tone}"></span>${label}</strong>${escapeHtml(why)}
      </span>`;
  }

  // Cards, rows and progress tiles are replaced as results arrive. Delegate
  // hover and focus once so new entries always get the same interaction.
  let openTip = null;
  let nextTipId = 0;
  function hideTip() {
    if (openTip) openTip.hidden = true;
    openTip = null;
  }

  function explanationTip(title, tone, lines, id = `explanation-${++nextTipId}`) {
    return {
      attrs: `data-tip tabindex="0" aria-describedby="${id}"`,
      html: `<span class="workbench-tip verdict-tip" id="${id}" role="tooltip" hidden>
        <strong><span class="dot ${tone}"></span>${escapeHtml(title)}</strong>
        ${lines.map(line => `<span class="tip-line">${escapeHtml(line)}</span>`).join("")}
      </span>`,
    };
  }

  function verdictTip(v, analysis, id) {
    const details = {
      ...v,
      topModel: v.topModel ?? analysis?.prediction,
      probability: v.probability ?? analysis?.probability,
      usedOutputs: v.usedOutputs ?? analysis?.used_outputs,
      decision: v.decision ?? analysis?.decision,
    };
    return explanationTip(verdictLabel(v), verdictTone(v.code, v.severity), verdictExplanation(details, lang), id);
  }

  function showTip(area) {
    const badge = area.hasAttribute("data-tip") ? area : area.querySelector(".sample-status");
    const tip = badge && $(badge.getAttribute("aria-describedby"));
    if (!tip || tip === openTip) return;
    hideTip();
    openTip = tip;
    tip.hidden = false;
    const rect = area.getBoundingClientRect();
    const anchor = area.classList.contains("challenge-head") ? badge.getBoundingClientRect() : rect;
    const gap = 8;
    const center = anchor.left + anchor.width / 2;
    const left = Math.max(gap, Math.min(center - tip.offsetWidth / 2, document.documentElement.clientWidth - tip.offsetWidth - gap));
    const above = rect.top - tip.offsetHeight - gap;
    const below = rect.bottom + gap;
    const top = above >= gap ? above : Math.min(below, window.innerHeight - tip.offsetHeight - gap);
    tip.style.left = left + "px";
    tip.style.top = Math.max(gap, top) + "px";
  }

  const tipArea = ".tile, .challenge-head, [data-tip]";
  document.addEventListener("pointerover", event => {
    const area = event.target.closest(tipArea);
    if (area && !area.contains(event.relatedTarget)) showTip(area);
  });
  document.addEventListener("pointerout", event => {
    const area = event.target.closest(tipArea);
    if (area && !area.contains(event.relatedTarget)) hideTip();
  });
  document.addEventListener("focusin", event => {
    if (event.target.matches(".sample-status, [data-tip]")) showTip(event.target.closest(tipArea));
  });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") hideTip();
  });
  window.addEventListener("resize", hideTip);
  window.addEventListener("scroll", hideTip, true);

  function jobStatusLabel(status) {
    const key = `job_${status}`;
    return (I18N[lang] && I18N[lang][key]) || (I18N.en && I18N.en[key]) || String(status || "");
  }

  function verdictTone(code, fallbackSeverity = "") {
    if (code === "match") return "ok";
    if (code === "version_mismatch" || code === "family_mismatch") return "warn";
    if (code === "mismatch" || code === "not_model" || code === "error") {
      return "danger";
    }
    if (code === "out_of_set") return "info";
    return ["ok", "warn", "danger", "info", "muted", "error"].includes(fallbackSeverity) ? fallbackSeverity : "";
  }

  function verdictLabel(verdict) {
    const key = ["version_match", "version_unconfirmed"].includes(verdict.reason) ? verdict.reason : verdict.code;
    return t(`verdict_${key}`);
  }

  function predictionLabel(v) {
    return v.reason?.startsWith("version_") ? v.topModel : v.topModelName || v.topModel;
  }

  function claimLabel(res) {
    return ["version_mismatch", "version_unconfirmed"].includes(res.verdict?.reason)
      ? res.verdict.matchedEntry?.model || res.claimedModel
      : res.claimedDisplayName || res.claimedModel;
  }

  function lastVerdictHtml(run, withProbability = false) {
    const code = run?.lastVerdict || (run?.lastStatus === "error" ? "error" : "");
    if (!code) return "";
    const v = {
      topModel: run.lastPrediction, ...run.lastVerdictContext,
      code, reason: run.lastVerdictReason, probability: run.lastProbability,
    };
    const tip = verdictTip(v);
    const version = v.reason?.startsWith("version_") && run.lastPrediction ? ` · ${run.lastPrediction}` : "";
    const pct = withProbability && v.probability != null ? `<span class="muted-note" ${tip.attrs}>${fmtPct(v.probability)}</span>` : "";
    return `<span class="tag ${verdictTone(code)}" ${tip.attrs}>${escapeHtml(verdictLabel(v) + version)}</span>${pct}${tip.html}`;
  }

  function renderSamples(samples = [], { allowRetry = Boolean(currentManualJob?.id) } = {}) {
    $("samples-tiles").innerHTML = samples
      .map((s, idx) => {
        const exp = s.expected_count || 300;
        const pct = Math.min(100, Math.round(((s.count || 0) / exp) * 100));
        const isInterrupted = s.state === "failed" || s.state === "cancelled";
        const { tone } = samplePresentation(s);
        const barCls = tone === "danger" ? "bad" : tone;
        const retryBtnHtml =
          allowRetry && isInterrupted
            ? `<button type="button" class="secondary tile-retry-btn" data-retry-sample="${idx}">${escapeHtml(t("retrySample"))}</button>`
            : "";
        const usageStr = fmtUsageSummary(s.usage, s.tokens_per_second);
        return `
          <div class="tile">
            <div class="tile-top">
              <strong>#${idx + 1}</strong>
              <span class="tile-badges">
                ${langBadgeHtml(s.language)}
                ${sampleBadge(s, `progress-tip-${idx}`, Boolean(retryBtnHtml))}
                ${retryBtnHtml}
              </span>
            </div>
            <span class="bar"><i class="${barCls}" style="width:${pct}%"></i></span>
            <div class="num">${s.count || 0} / ${s.expected_count || "—"}${
              s.first_byte_ms != null ? ` · ${lang === "zh" ? "首字节" : "TTFB"} ${Math.round(s.first_byte_ms)}ms` : ""
            }</div>
            ${usageStr ? `<div class="num">${escapeHtml(usageStr)}</div>` : ""}
            ${s.response_model ? `<div class="num">resp: ${escapeHtml(s.response_model)}</div>` : ""}
            ${s.error ? `<div class="muted-note" style="color:var(--red)">${escapeHtml(s.error)}</div>` : ""}
          </div>
        `;
      })
      .join("");
  }

  $("samples-tiles").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-retry-sample]");
    if (!btn || btn.disabled || !currentManualJob?.id) return;
    const index = Number(btn.dataset.retrySample);
    if (!Number.isInteger(index)) return;
    hideMsg();
    btn.disabled = true;
    btn.textContent = t("retryingSample");
    try {
      const data = await apiFetch("/api/detect/retry-sample", {
        method: "POST",
        body: { jobId: currentManualJob.id, index },
      });
      if (data?.job) renderManualJob(data.job);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = t("retrySample");
      showMsg(err.message, "danger");
    }
  });

  function stopElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function startElapsedTimer(startedAtIso) {
    stopElapsedTimer();
    const startMs = startedAtIso ? Date.parse(startedAtIso) : Date.now();
    const update = () => {
      const secs = Math.max(0, (Date.now() - startMs) / 1000).toFixed(1);
      const hint = $("run-hint");
      hint.className = "run-hint";
      hint.textContent = `${t("running")} ${secs}s`;
      hint.hidden = false;
    };
    update();
    elapsedTimer = setInterval(update, 500);
  }

  function describeRouting(res) {
    return sampleRoutingSummary(res.verdict || {}, lang, {
      pinned: Boolean(res.accountPin),
      magpie: res.sourceMode === "magpie",
    });
  }

  function renderDetailedResult(res) {
    if (!res) return;

    $("result-section").hidden = false;
    const v = res.verdict || { code: "error", severity: "error" };
    const vTone = verdictTone(v.code, v.severity);
    const topLabel = predictionLabel(v) || "—";
    const roundUsageStr = fmtUsageSummary(res.usage);
    const accDisplay = res.accountLabel || res.credentialLabel || res.accountPin || "";
    const routing = describeRouting(res);
    const used = res.analysis?.used_outputs;
    const preliminary = res.analysis?.decision === "partial" && used > 0 && used < res.samples?.length;
    const title = preliminary
      ? (lang === "zh" ? `初步排名 · 已完成 ${used}/${res.samples.length}，暂无校准概率`
        : `Preliminary ranking · ${used}/${res.samples.length} complete, no calibrated probability`)
      : verdictLabel(v);
    $("verdict-card").className = `verdict-card ${vTone}`;
    $("verdict-card").innerHTML = `
      <div class="verdict-row">
        <div class="verdict-title"><span class="dot ${vTone}"></span>${escapeHtml(title)}</div>
        <span class="tag ${vTone}">${escapeHtml(fmtPct(v.probability))}</span>
      </div>
      <div class="verdict-meta">
        ${res.providerName ? `<span>${lang === "zh" ? "提供商" : "Provider"}: <code>${escapeHtml(res.providerName)}</code></span>` : ""}
        ${accDisplay ? `<span>${lang === "zh" ? "账号/密钥" : "Account/Key"}: <code>${escapeHtml(accDisplay)}</code></span>` : ""}
        ${routing.details.map((s) => `<span class="routing-detail">${escapeHtml(s)}</span>`).join("")}
        <span>${lang === "zh" ? "声称" : "Claimed"}: <code>${escapeHtml(claimLabel(res))}</code></span>
        <span>Top-1: <code>${escapeHtml(topLabel)}</code></span>
        <span>Decision: <code>${escapeHtml(res.analysis?.decision || "none")}</code></span>
        ${res.builtAt ? `<span>${lang === "zh" ? "评分参考库" : "Scoring bank"} · ${escapeHtml(res.builtAt.slice(0, 10))}</span>` : ""}
        ${res.serviceTier ? `<span>Tier: <code>${escapeHtml(res.serviceTier)}</code></span>` : ""}
        <span>${((res.durationMs || 0) / 1000).toFixed(1)}s</span>
        ${roundUsageStr ? `<span><code>${escapeHtml(roundUsageStr)}</code></span>` : ""}
      </div>
      ${res.error ? `<div class="muted-note" style="margin-top:6px;color:var(--red)">${escapeHtml(res.error)}</div>` : ""}
      ${verdictTip({ claimedModel: res.claimedModel, ...v }, res.analysis, "verdict-tip").html}
    `;

    $("resp-model-warn").textContent = routing.warnings.join(" ");
    $("resp-model-warn").hidden = !routing.warnings.length;

    const rows = res.analysis?.topResults || [];
    $("rank-sub").textContent = res.analysis?.used_outputs
      ? `${res.analysis.used_outputs} / ${res.samples?.length || 3} samples`
      : "";
    $("rank-list").innerHTML = rows
      .map(
        (r, i) => {
          const tip = explanationTip(`#${i + 1} · ${r.model || r.display_name}`, "info", candidateExplanation(r, lang));
          return `
      <li>
        <span class="m-name">${i + 1}. ${escapeHtml(r.display_name || r.model)}<span class="m-fam">${escapeHtml(r.family_name || r.family)}</span></span>
        <span class="m-num" ${tip.attrs}>${fmtPct(r.probability)} · ${typeof r.score === "number" ? r.score.toFixed(3) : "—"}</span>${tip.html}
        <span class="bar"><i style="width:${typeof r.probability === "number" ? Math.max(2, Math.round(r.probability * 100)) : 2}%"></i></span>
      </li>`;
        },
      )
      .join("");

    // Render multilingual challenges & parsed number sequences
    $("challenges-box").innerHTML = (res.samples || [])
      .map((s, idx) => {
        const uStr = fmtUsageSummary(s.usage, s.tokens_per_second);
        return `
      <div class="challenge-card">
        <div class="challenge-head">
          <strong>#${idx + 1} · ${s.count}/${s.expected_count || "—"} ${s.first_byte_ms != null ? `· TTFB ${Math.round(s.first_byte_ms)}ms` : ""}${uStr ? ` · ${escapeHtml(uStr)}` : ""}</strong>
          <span class="tile-badges">${langBadgeHtml(s.language)}${sampleBadge(s, `challenge-tip-${idx}`)}</span>
        </div>
        ${s.challengePrompt ? `<p class="challenge-prompt">${escapeHtml(s.challengePrompt)}</p>` : ""}
        <pre class="challenge-nums">${escapeHtml(s.parsedText || s.error || "—")}</pre>
      </div>`;
      })
      .join("");

    $("diag-pre").textContent = JSON.stringify(
      {
        builtAt: res.builtAt,
        bankSource: res.bankSource,
        accountPin: res.accountPin || undefined,
        accountLabel: res.accountLabel || undefined,
        credentialLabel: res.credentialLabel || undefined,
        routedAccount: res.routedAccount || undefined,
        decision: res.analysis?.decision ?? null,
        used_outputs: res.analysis?.used_outputs ?? 0,
        evidence: res.analysis?.evidence ?? null,
        sequence: res.analysis?.sequence ?? null,
        diagnostics: res.analysis?.diagnostics ?? [],
        verdictReason: v.reason,
        minProbability: v.minProbability,
        samples: (res.samples || []).map(s => ({
          sdkState: s.state, displayState: samplePresentation(s).state, outputLimited: s.output_limited,
          outputLimitReason: s.output_limit_reason,
        })),
        responseModels: v.responseModels,
        responseModelStatus: v.responseModelStatus,
        responseModelCounts: v.responseModelCounts,
        responseModelMissing: v.responseModelMissing,
        routedAccountCounts: v.routedAccountCounts,
        routedAccountMissing: v.routedAccountMissing,
        routedAccountMismatch: v.routedAccountMismatch,
      },
      null,
      2,
    );
  }

  function renderManualBatchTable(job) {
    const box = $("batch-progress-box");
    if (!box) return;
    if (!job?.batchMode || !Array.isArray(job.batchItems)) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const rowsHtml = job.batchItems
      .map((it, idx) => {
        const v = it.verdict;
        const vTone = v?.code ? verdictTone(v.code, v.severity) : it.status === "error" ? "danger" : "";
        const isSel = idx === selectedBatchResultIndex;
        const showStatusTag = !v?.code && it.status !== "done";
        const stCls =
          it.status === "error" ? "danger" : it.status === "running" ? "info" : "";
        const topName = (v && predictionLabel(v)) || it.analysis?.prediction_name || it.analysis?.prediction || "";
        const prob = it.analysis?.probability != null ? fmtPct(it.analysis.probability) : "";
        const tip = v?.code ? verdictTip(v, it.analysis) : null;
        return `
          <div class="batch-row ${isSel ? "selected" : ""}" data-batch-idx="${idx}">
            <div class="batch-row-main">
              <span class="dot ${vTone}"></span>
              <strong style="${vTone === "danger" ? "color:var(--red)" : ""}">${escapeHtml(it.label || it.accountPin || `#${idx + 1}`)}</strong>
              ${showStatusTag ? `<span class="tag ${stCls}">${escapeHtml(jobStatusLabel(it.status))}</span>` : ""}
              ${tip ? `<span class="tag ${vTone}" ${tip.attrs}>${escapeHtml(verdictLabel(v))}</span>${tip.html}` : ""}
              ${it.result ? describeRouting(it.result).warnings.map((s) => `<span class="routing-detail warn">${escapeHtml(s)}</span>`).join("") : ""}
              ${it.error && !it.analysis ? `<span class="muted-note" style="color:var(--red)">${escapeHtml(String(it.error).slice(0, 90))}</span>` : ""}
            </div>
            <div class="batch-row-right">
              ${topName ? `<code>${escapeHtml(topName)}</code>` : ""}
              ${prob ? `<span ${tip?.attrs || ""}>${escapeHtml(prob)}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");
    box.innerHTML = `
      <div class="manual-batch-head">
        <strong>${lang === "zh" ? "批量多账号/多密钥检测" : "Multi-Account / Multi-Key Batch"} · ${job.completed || 0}/${job.total || job.batchItems.length}</strong>
        <span class="muted-note">${lang === "zh" ? "点击任意已完成行查看详细排序与挑战题" : "Click any completed row to inspect details"}</span>
      </div>
      <div class="manual-batch-list">${rowsHtml}</div>
    `;
  }

  $("batch-progress-box")?.addEventListener("click", (e) => {
    const row = e.target.closest(".batch-row[data-batch-idx]");
    if (!row || !currentManualJob?.batchMode) return;
    const idx = Number(row.dataset.batchIdx);
    const item = currentManualJob.batchItems?.[idx];
    if (!item?.result) return;
    selectedBatchResultIndex = idx;
    renderManualBatchTable(currentManualJob);
    renderDetailedResult(item.result);
  });

  function renderManualJob(job) {
    if (!job) return;
    currentManualJob = job;
    const isRunning = job.status === "running";
    $("btn-start").disabled = isRunning;
    $("btn-start").textContent = isRunning ? t("detectingBtn") : t("startDetect");
    $("btn-cancel").disabled = !isRunning;

    const hint = $("run-hint");
    if (isRunning) {
      startElapsedTimer(job.startedAt);
    } else {
      stopElapsedTimer();
      if (job.status === "cancelled") {
        hint.className = "run-hint idle";
        hint.textContent = t("cancelled");
        hint.hidden = false;
      } else {
        hint.hidden = true;
      }
    }

    $("progress-section").hidden = false;
    const accTag = job.batchMode
      ? `[${(job.currentIndex || 0) + 1}/${job.total || 0}: ${job.currentEntryLabel || ""}]`
      : job.accountLabel || job.credentialLabel || job.accountPin || "";
    const label = job.providerName
      ? `${job.providerName}${accTag ? ` ${accTag}` : ""} · ${job.claimedDisplayName || job.claimedModel}`
      : `${accTag ? `${accTag} · ` : ""}${job.claimedModel}`;
    $("progress-meta").textContent = `${label} · ${job.api} · ${jobStatusLabel(job.status)}`;
    renderSamples(job.samples || [], { allowRetry: Boolean(job.id) && !job.batchMode });

    if (job.batchMode) {
      if (selectedBatchResultIndex < 0 || !job.batchItems?.[selectedBatchResultIndex]?.result) {
        const lastDoneIdx = [...(job.batchItems || [])]
          .map((x, idx) => (x.result ? idx : -1))
          .filter((idx) => idx >= 0)
          .pop();
        selectedBatchResultIndex = lastDoneIdx !== undefined ? lastDoneIdx : -1;
      }
      renderManualBatchTable(job);
      const activeRes =
        selectedBatchResultIndex >= 0 ? job.batchItems?.[selectedBatchResultIndex]?.result : job.result;
      if (activeRes) {
        renderDetailedResult(activeRes);
      }
      return;
    }

    if ($("batch-progress-box")) $("batch-progress-box").hidden = true;
    const res = job.result || (isRunning && job.preview);
    if (!res) {
      if (job.status === "cancelled") $("result-section").hidden = true;
      if (job.error && !isRunning) {
        $("resp-model-warn").hidden = true;
        $("result-section").hidden = false;
        $("verdict-card").className = "verdict-card error";
        const tip = verdictTip({ code: "error", claimedModel: job.claimedModel }, null, "verdict-tip");
        $("verdict-card").innerHTML = `<div class="verdict-title"><span class="dot error"></span>${escapeHtml(t("verdict_error"))}</div><div class="verdict-meta">${escapeHtml(job.error)}</div>${tip.html}`;
        $("rank-sub").textContent = "";
        $("rank-list").innerHTML = "";
        $("challenges-box").innerHTML = "";
        $("diag-pre").textContent = job.error;
      }
      return;
    }

    renderDetailedResult(res);
  }

  $("btn-copy-summary").addEventListener("click", async () => {
    const res =
      currentManualJob?.batchMode && selectedBatchResultIndex >= 0
        ? currentManualJob.batchItems?.[selectedBatchResultIndex]?.result
        : currentManualJob?.result;
    if (!res) return;
    const v = res.verdict || {};
    const langs = (res.samples || []).map((s) => s.language).filter(Boolean).join("/");
    const usageLine = fmtUsageSummary(res.usage);
    const accDisplay = res.accountLabel || res.credentialLabel || res.accountPin || "";
    const routing = describeRouting(res);
    const lines = [
      `[Magpie Model Fingerprint] ${new Date().toISOString()}`,
      res.providerName ? `Provider: ${res.providerName} (${res.magpieModelId})` : `Endpoint: ${res.baseUrl} (${res.api})`,
      accDisplay ? `Account/Key: ${accDisplay}` : "",
      ...routing.details,
      ...routing.warnings,
      `Claimed: ${claimLabel(res)}`,
      `Top-1: ${predictionLabel(v) || "N/A"} (${fmtPct(v.probability)})`,
      `Verdict: ${v.code} (${v.reason || ""})`,
      langs ? `Languages: ${langs}` : "",
      usageLine ? `Usage: ${usageLine}` : "",
      `Bank: ${res.builtAt || "cached"} (${res.bankSource || "cache"})`,
      `Disclaimer: Closed-set ranking within Dubias reference bank, not identity proof.`,
    ]
      .filter(Boolean)
      .join("\n");
    try {
      await navigator.clipboard.writeText(lines);
      showMsg(t("copied"));
    } catch {
      lastExportText = lines;
      $("export-textarea").value = lines;
      $("export-dialog").showModal();
    }
  });

  // --- Bank & Alerts Preferences Dialog ---
  function renderPrefsBankInfo(det) {
    const box = $("prefs-bank-info");
    const built = det?.builtAt || (lang === "zh" ? "尚未加载（点击「立即联网更新」或开始检测时自动拉取）" : "Not loaded yet");
    const src = det?.lastError && det.sourceKind === "online"
      ? (lang === "zh" ? "上次加载的版本" : "Previously loaded bank")
      : det?.sourceKind || "unloaded";
    const checked = det?.lastCheckedAt ? fmtTime(det.lastCheckedAt) : "—";
    box.innerHTML = `
      <div><strong>${lang === "zh" ? "参考库构建时间" : "Built At"}:</strong> <code>${escapeHtml(built)}</code></div>
      <div><strong>${lang === "zh" ? "当前来源" : "Source"}:</strong> <code>${escapeHtml(src)}</code> · ${lang === "zh" ? "上次检查" : "Checked"}: ${escapeHtml(checked)}</div>
      ${det?.lastError ? `<div style="color:var(--amber)">${lang === "zh" ? "上次加载提示" : "Last load message"}: ${escapeHtml(det.lastError)}</div>` : ""}
    `;
  }

  async function openPrefsDialog() {
    closePopover();
    closeAllCustomSelects();
    $("prefs-msg").hidden = true;
    try {
      healthState = await apiFetch("/api/health");
      $("p-check-online").checked = healthState.checkBankBeforeDetect !== false;
      $("p-offline-dir").value = healthState.offlineBankDir || "";
      $("p-toast-enabled").checked = healthState.toastEnabled !== false;
      if ($("p-notify-error")) $("p-notify-error").checked = Boolean(healthState.notifyOnError);
      if ($("p-cooldown-mins")) $("p-cooldown-mins").value = String(healthState.alertCooldownMinutes ?? 60);
      if ($("p-webhook-enabled")) $("p-webhook-enabled").checked = Boolean(healthState.webhookEnabled);
      if ($("p-webhook-url")) $("p-webhook-url").value = healthState.webhookUrl || "";
      renderPrefsBankInfo(healthState.detector);
      updateBankStatusPill(healthState.detector);
    } catch (err) {
      $("prefs-msg").textContent = err.message;
      $("prefs-msg").className = "inline-msg danger";
      $("prefs-msg").hidden = false;
    }
    $("prefs-dialog").showModal();
  }

  $("btn-prefs").addEventListener("click", openPrefsDialog);
  $("btn-bank-status").addEventListener("click", openPrefsDialog);
  $("btn-close-prefs").addEventListener("click", () => $("prefs-dialog").close());
  $("btn-cancel-prefs").addEventListener("click", () => $("prefs-dialog").close());

  $("btn-refresh-bank-now").addEventListener("click", async () => {
    const btn = $("btn-refresh-bank-now");
    btn.disabled = true;
    $("prefs-msg").hidden = false;
    $("prefs-msg").className = "inline-msg";
    $("prefs-msg").textContent = t("bankUpdating");
    try {
      const data = await apiFetch("/api/bank/refresh", {
        method: "POST",
        body: { offlineBankDir: $("p-offline-dir").value.trim() },
      });
      renderPrefsBankInfo(data.detector);
      updateBankStatusPill(data.detector);
      loadBankModels(true);
      const status = refreshMessage(data.detector, lang);
      $("prefs-msg").textContent = status.text;
      $("prefs-msg").className = `inline-msg ${status.tone}`.trim();
      $("prefs-msg").hidden = false;
    } catch (err) {
      $("prefs-msg").textContent = err.message;
      $("prefs-msg").className = "inline-msg danger";
      $("prefs-msg").hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-test-toast").addEventListener("click", async () => {
    const btn = $("btn-test-toast");
    const msg = $("prefs-msg");
    btn.disabled = true;
    msg.textContent = t("toastSending");
    msg.className = "inline-msg";
    msg.hidden = false;
    try {
      const data = await apiFetch("/api/notify/test", { method: "POST" });
      if (!data?.ok) {
        throw new Error(data?.error || data?.result?.reason || t("toastFailed"));
      }
      msg.textContent = t("toastSent");
      msg.className = "inline-msg";
      msg.hidden = false;
    } catch (err) {
      msg.textContent = err?.message || t("toastFailed");
      msg.className = "inline-msg danger";
      msg.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-test-webhook")?.addEventListener("click", async () => {
    const btn = $("btn-test-webhook");
    const msg = $("prefs-msg");
    btn.disabled = true;
    msg.textContent = t("webhookSending");
    msg.className = "inline-msg";
    msg.hidden = false;
    try {
      const data = await apiFetch("/api/notify/test-webhook", {
        method: "POST",
        body: { webhookUrl: $("p-webhook-url")?.value.trim() || "" },
      });
      if (!data?.ok) {
        throw new Error(data?.error || data?.result?.reason || t("webhookFailed"));
      }
      msg.textContent = t("webhookSent");
      msg.className = "inline-msg";
      msg.hidden = false;
    } catch (err) {
      msg.textContent = err?.message || t("webhookFailed");
      msg.className = "inline-msg danger";
      msg.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-save-prefs").addEventListener("click", async () => {
    $("prefs-msg").hidden = true;
    try {
      await apiFetch("/api/settings", {
        method: "PUT",
        body: {
          checkBankBeforeDetect: $("p-check-online").checked,
          offlineBankDir: $("p-offline-dir").value.trim(),
          toastEnabled: $("p-toast-enabled").checked,
          notifyOnError: Boolean($("p-notify-error")?.checked),
          alertCooldownMinutes: Number($("p-cooldown-mins")?.value ?? 60),
          webhookEnabled: Boolean($("p-webhook-enabled")?.checked),
          webhookUrl: $("p-webhook-url")?.value.trim() || "",
        },
      });
      $("prefs-dialog").close();
      loadBankModels(true);
      showMsg(t("savedPrefs"));
    } catch (err) {
      $("prefs-msg").textContent = err.message;
      $("prefs-msg").className = "inline-msg danger";
      $("prefs-msg").hidden = false;
    }
  });

  // --- Schedule & Targets ---
  const PRESET_INTERVALS = ["6", "12", "24"];

  function syncIntervalCustomVisibility(selectId, wrapId, { focusInputId = "" } = {}) {
    const sel = $(selectId);
    const wrap = $(wrapId);
    if (!sel || !wrap) return;
    const isCustom = sel.value === "custom";
    wrap.hidden = !isCustom;
    if (isCustom && focusInputId) {
      const inp = $(focusInputId);
      if (inp) {
        setTimeout(() => {
          inp.focus();
          inp.select?.();
        }, 0);
      }
    }
  }

  function refreshFollowDefaultOptionLabel() {
    const opt = $("t-interval")?.querySelector('option[value=""]');
    if (!opt) return;
    opt.textContent =
      lang === "zh"
        ? `跟随默认周期 (${currentDefaultIntervalHours}h)`
        : `Follow Default (${currentDefaultIntervalHours}h)`;
  }

  function renderScheduleEffectiveHint() {
    const hint = $("sch-effective-hint");
    const saveBtn = $("btn-save-schedule");
    if (!hint || !savedScheduleSnapshot) return;

    let draftInterval = null;
    try {
      draftInterval = readIntervalFromControl("sch-interval", "sch-interval-custom");
    } catch {
      draftInterval = NaN;
    }
    const isDirty =
      Boolean($("sch-enabled").checked) !== Boolean(savedScheduleSnapshot.schedulerEnabled) ||
      draftInterval !== Number(savedScheduleSnapshot.defaultIntervalHours) ||
      Number($("sch-min-prob").value) !== Number(savedScheduleSnapshot.minProbability) ||
      Boolean($("sch-auto-retry")?.checked ?? true) !== Boolean(savedScheduleSnapshot.autoRetryFailedSample);

    if (saveBtn) {
      saveBtn.classList.toggle("secondary", !isDirty);
    }

    const activeHrs = savedScheduleSnapshot.defaultIntervalHours;
    const statusText = savedScheduleSnapshot.schedulerEnabled
      ? lang === "zh"
        ? `已开启自动轮询 · 当前生效默认周期：每 ${activeHrs} 小时`
        : `Scheduler active · Effective default interval: every ${activeHrs}h`
      : lang === "zh"
        ? `自动轮询未开启 · 已保存默认周期：每 ${activeHrs} 小时`
        : `Scheduler off · Saved default interval: every ${activeHrs}h`;
    const dirtyHtml = isDirty
      ? `<span class="dirty-pill">${
          Number.isNaN(draftInterval)
            ? escapeHtml(t("invalidIntervalHours"))
            : lang === "zh"
              ? `· 有未保存修改（点击「保存」生效）`
              : `· Unsaved changes (click Save)`
        }</span>`
      : "";
    hint.innerHTML = `<span>${escapeHtml(statusText)}</span>${dirtyHtml}`;
  }

  function applyIntervalToControl(selectId, inputId, wrapId, hours, { allowDefault = false } = {}) {
    const sel = $(selectId);
    const inp = $(inputId);
    if (!sel) return;
    if (allowDefault && (hours === null || hours === undefined || hours === "")) {
      sel.value = "";
    } else {
      const str = String(hours ?? 12);
      if (PRESET_INTERVALS.includes(str)) {
        sel.value = str;
      } else {
        sel.value = "custom";
        if (inp) inp.value = str;
      }
    }
    syncIntervalCustomVisibility(selectId, wrapId);
    sel.dispatchEvent(new Event("change", { bubbles: false }));
  }

  function readIntervalFromControl(selectId, inputId, { allowDefault = false } = {}) {
    const val = $(selectId)?.value ?? "";
    if (allowDefault && val === "") return null;
    const hrs = val === "custom" ? Number($(inputId)?.value) : Number(val);
    if (!Number.isFinite(hrs) || hrs < 0.5 || hrs > 720) {
      throw new Error(t("invalidIntervalHours"));
    }
    return Math.round(hrs * 100) / 100;
  }

  $("sch-interval")?.addEventListener("change", (e) => {
    const isUserEdit = Boolean(e.isTrusted || e.bubbles);
    syncIntervalCustomVisibility("sch-interval", "sch-interval-custom-wrap", {
      focusInputId: isUserEdit ? "sch-interval-custom" : "",
    });
    if (isUserEdit) scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-interval-custom")?.addEventListener("input", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-interval-custom")?.addEventListener("change", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-interval-custom")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-save-schedule")?.click();
    }
  });
  $("sch-enabled")?.addEventListener("change", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-min-prob")?.addEventListener("input", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-min-prob")?.addEventListener("change", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });
  $("sch-auto-retry")?.addEventListener("change", () => {
    scheduleFormDirty = true;
    renderScheduleEffectiveHint();
  });

  $("t-interval")?.addEventListener("change", (e) => {
    syncIntervalCustomVisibility("t-interval", "t-interval-custom-wrap", {
      focusInputId: e.isTrusted || e.bubbles ? "t-interval-custom" : "",
    });
  });
  $("t-interval-custom")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveTarget();
    }
  });

  async function loadScheduleAndTargets({ preserveDirty = false } = {}) {
    try {
      const [sch, tgt] = await Promise.all([apiFetch("/api/schedule"), apiFetch("/api/targets")]);
      currentDefaultIntervalHours = Number(sch.defaultIntervalHours || 12);
      savedScheduleSnapshot = {
        schedulerEnabled: Boolean(sch.schedulerEnabled),
        defaultIntervalHours: currentDefaultIntervalHours,
        minProbability: Number(sch.minProbability ?? 0.5),
        autoRetryFailedSample: sch.autoRetryFailedSample !== false,
      };
      refreshFollowDefaultOptionLabel();
      if (!preserveDirty || !scheduleFormDirty) {
        $("sch-enabled").checked = Boolean(sch.schedulerEnabled);
        applyIntervalToControl("sch-interval", "sch-interval-custom", "sch-interval-custom-wrap", currentDefaultIntervalHours);
        $("sch-min-prob").value = String(sch.minProbability ?? 0.5);
        if ($("sch-auto-retry")) $("sch-auto-retry").checked = sch.autoRetryFailedSample !== false;
        scheduleFormDirty = false;
      }
      renderScheduleEffectiveHint();
      currentAutoJob = sch.autoJob;
      renderAutoJob(currentAutoJob);
      cachedTargets = tgt.targets || [];
      targetsLoaded = true;
      renderTargets();
    } catch (err) {
      showMsg(err.message, "danger");
    }
  }

  function renderAutoJob(job) {
    currentAutoJob = job;
    const isRunning = job && job.status === "running";
    $("btn-run-all").disabled = Boolean(isRunning);
    $("btn-cancel-auto").disabled = !isRunning;
    const box = $("auto-batch-box");
    if (!job) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const headerStatus =
      job.status === "running"
        ? ` · <span class="tag info">${escapeHtml(jobStatusLabel("running"))}</span>`
        : job.status === "cancelled"
          ? ` · <span class="tag">${escapeHtml(jobStatusLabel("cancelled"))}</span>`
          : job.status === "error" ? ` · <span class="tag danger">${escapeHtml(t("job_error"))}</span>` : "";
    box.innerHTML =
      `<div><strong>${lang === "zh" ? "体检批次" : "Batch"}</strong>${headerStatus} · ${job.completed}/${job.total} · ${escapeHtml(fmtTime(job.startedAt))}</div>` +
      (job.error ? `<div class="inline-msg danger">${escapeHtml(job.error)}</div>` : "") +
      (job.warnings || []).map((w) => `<div class="inline-msg warn">${escapeHtml(w.alias)} · ${escapeHtml(t(`catalog_${w.reason}`))}</div>`).join("") +
      (job.items || [])
        .map((it) => {
          const code = it.status === "error" ? "error" : it.verdictCode;
          const v = {
            topModel: it.prediction, ...it.verdictContext,
            code, reason: it.verdictReason, probability: it.probability,
          };
          const tip = code ? verdictTip(v) : null;
          const vTone = code ? verdictTone(code) : "";
          const isDanger = vTone === "danger";
          const statusTagHtml =
            tip ? `<span class="tag ${vTone}" ${tip.attrs}>${escapeHtml(verdictLabel(v))}</span>${tip.html}`
              : it.status !== "done"
                ? `<span class="tag ${it.status === "running" ? "info" : ""}">${escapeHtml(jobStatusLabel(it.status))}</span>`
                : "";
          const predHtml =
            (isDanger || vTone === "warn" || it.verdictReason?.startsWith("version_")) && it.prediction
              ? `<span class="muted-note" ${tip?.attrs || ""}>→ <code>${escapeHtml(it.prediction)}</code>${it.probability != null ? ` (${escapeHtml(fmtPct(it.probability))})` : ""}</span>`
              : "";
          return `<div class="auto-batch-row ${isDanger ? "is-danger" : ""}">
            <span class="dot ${vTone}"></span>
            <span class="auto-batch-alias">${escapeHtml(it.alias)}</span>
            ${statusTagHtml}
            ${it.adaptiveStage === "fast_pass" ? `<span class="tag info">${escapeHtml(t("fastPass"))}</span>` : ""}
            ${predHtml}
            ${it.error ? `<span style="color:var(--red)">${escapeHtml(it.error)}</span>` : ""}
          </div>`;
        })
        .join("");
  }

  function resolveTargetSubEntries(item) {
    const accountRuns = item.accountRuns && typeof item.accountRuns === "object" ? item.accountRuns : {};
    const entries = [];
    const seenKeys = new Set();

    if (item.sourceMode === "magpie" && (item.accountMode === "all_enabled" || item.accountMode === "specific")) {
      const prov = (catalog.providers || []).find((p) => p.id === item.providerId);
      const provAccounts = Array.isArray(prov?.accounts) ? prov.accounts : [];
      if (item.accountMode === "all_enabled") {
        const list = item.includeDisabledAccounts ? provAccounts : provAccounts.filter((a) => a.on);
        for (const acc of list) {
          seenKeys.add(acc.pin);
          entries.push({
            key: acc.pin,
            label: acc.label || acc.pin,
            plan: acc.plan || (acc.kind === "key" ? "Key" : ""),
            preferred: acc.preferred,
            enabled: acc.on,
            run: accountRuns[acc.pin] || null,
          });
        }
      } else {
        for (const pin of item.accountPins || []) {
          seenKeys.add(pin);
          const matched = provAccounts.find((a) => a.pin === pin);
          entries.push({
            key: pin,
            label: matched?.label || item.accountLabels?.[pin] || pin,
            plan: matched?.plan || (matched?.kind === "key" ? "Key" : ""),
            preferred: Boolean(matched?.preferred),
            enabled: matched ? matched.on : true,
            run: accountRuns[pin] || null,
          });
        }
      }
    } else if (item.sourceMode === "external" && item.credentialMode === "multi" && Array.isArray(item.credentials)) {
      for (const cred of item.credentials) {
        seenKeys.add(cred.id);
        entries.push({
          key: cred.id,
          label: cred.label || cred.id,
          plan: cred.auth?.type === "env" ? `ENV:${cred.auth.envVar}` : "DPAPI",
          preferred: false,
          enabled: cred.enabled !== false,
          run: accountRuns[cred.id] || null,
        });
      }
    }

    for (const [k, run] of Object.entries(accountRuns)) {
      if (seenKeys.has(k)) continue;
      entries.push({
        key: k,
        label: item.accountLabels?.[k] || k,
        plan: "",
        preferred: false,
        enabled: true,
        run,
      });
    }
    return entries;
  }

  function renderTargets() {
    $("targets-count").textContent = `${cachedTargets.length}`;
    const list = $("targets-list");
    if (!cachedTargets.length) {
      list.innerHTML = `<div class="card"><p class="muted-note">${escapeHtml(t("emptyTargets"))}</p></div>`;
      return;
    }
    list.innerHTML = cachedTargets
      .map((item) => {
        const authLabel =
          item.sourceMode === "magpie" || item.auth?.type === "magpie"
            ? t("magpieAuthTag")
            : item.credentialMode === "multi"
              ? lang === "zh"
                ? `多密钥 (${(item.credentials || []).length})`
                : `Multi-Key (${(item.credentials || []).length})`
              : item.auth?.type === "env"
                ? `ENV:${item.auth.envVar}`
                : "DPAPI";
        const scopeTag =
          item.sourceMode === "magpie" && item.accountMode === "all_enabled"
            ? `<span class="tag info">${escapeHtml(item.includeDisabledAccounts ? (lang === "zh" ? "全部账号" : "All Accounts") : t("accScopeAll"))}</span>`
            : item.sourceMode === "magpie" && item.accountMode === "specific"
              ? `<span class="tag info">${lang === "zh" ? `指定 ${(item.accountPins || []).length} 账号` : `${(item.accountPins || []).length} Accounts`}</span>`
              : "";
        const strategyTag =
          item.sampleStrategy && item.sampleStrategy !== "standard_3"
            ? `<span class="tag">${escapeHtml(t(`strategy_${item.sampleStrategy}`))}</span>`
            : "";
        const last = item.lastRun;
        const subEntries = resolveTargetSubEntries(item);
        let subHtml = "";
        if (subEntries.length > 0) {
          let okCount = 0;
          let versionCount = 0;
          let warnCount = 0;
          let errCount = 0;
          for (const se of subEntries) {
            const vc = se.run?.lastVerdict;
            if (vc === "match") okCount += 1;
            else if (vc === "version_mismatch") versionCount += 1;
            else if (vc === "family_mismatch" || vc === "mismatch" || vc === "not_model") warnCount += 1;
            else if (vc === "error" || se.run?.lastStatus === "error") errCount += 1;
          }
          const summaryParts = [
            lang === "zh" ? `${subEntries.length} 个账号/密钥` : `${subEntries.length} accounts/keys`,
          ];
          if (okCount) summaryParts.push(lang === "zh" ? `${okCount} 正常` : `${okCount} ok`);
          if (versionCount) summaryParts.push(lang === "zh" ? `${versionCount} 版本差异` : `${versionCount} version differences`);
          if (warnCount) summaryParts.push(lang === "zh" ? `${warnCount} 异常` : `${warnCount} anomaly`);
          if (errCount) summaryParts.push(lang === "zh" ? `${errCount} 报错` : `${errCount} error`);

          const rowsHtml = subEntries
            .map((se) => {
              const vc = se.run?.lastVerdict;
              const vCls = vc ? verdictTone(vc) : se.run?.lastStatus === "error" ? "danger" : "";
              return `
                <div class="target-sub-row">
                  <div class="target-sub-info">
                    <strong style="${vCls === "danger" ? "color:var(--red)" : ""}">${escapeHtml(se.label)}</strong>
                    ${se.preferred ? `<span class="tag info">${lang === "zh" ? "首选" : "Primary"}</span>` : ""}
                    ${se.plan ? `<span class="tag">${escapeHtml(se.plan)}</span>` : ""}
                    ${!se.enabled ? `<span class="tag">${lang === "zh" ? "未启用" : "OFF"}</span>` : ""}
                    ${lastVerdictHtml(se.run, true) || `<span class="muted-note">${lang === "zh" ? "未运行" : "Never"}</span>`}
                    ${se.run?.lastRunAt ? `<span class="muted-note">${escapeHtml(fmtTime(se.run.lastRunAt))}</span>` : ""}
                    ${se.run?.lastError && !se.run?.lastPrediction ? `<span class="muted-note" style="color:var(--red)">${escapeHtml(String(se.run.lastError).slice(0, 60))}</span>` : ""}
                  </div>
                  <div class="heading-right">
                    <button class="secondary small" type="button" data-action="run-account" data-id="${escapeHtml(item.id)}" data-akey="${escapeHtml(se.key)}">${lang === "zh" ? "测此号" : "Run"}</button>
                    <button class="secondary small" type="button" data-action="history-account" data-id="${escapeHtml(item.id)}" data-akey="${escapeHtml(se.key)}" data-alabel="${escapeHtml(se.label)}">${lang === "zh" ? "历史" : "History"}</button>
                  </div>
                </div>
              `;
            })
            .join("");

          subHtml = `
            <details class="target-sub-details">
              <summary>${escapeHtml(summaryParts.join(" · "))}</summary>
              <div class="target-sub-list">${rowsHtml}</div>
            </details>
          `;
        }

        return `
          <div class="row-item">
            <div class="row-top">
              <div class="row-title">
                <span>${escapeHtml(item.alias)}</span>
                <span class="tag ${item.sourceMode === "magpie" ? "info" : ""}">${escapeHtml(authLabel)}</span>
                ${scopeTag}
                ${strategyTag}
                <span class="tag">${escapeHtml(item.api)}</span>
                <span class="tag ${item.enabled ? "ok" : ""}">${item.enabled ? "ON" : "OFF"}</span>
              </div>
              <div class="heading-right">
                <button class="secondary small" type="button" data-action="run" data-id="${escapeHtml(item.id)}">${lang === "zh" ? "立即测" : "Run"}</button>
                <button class="secondary small" type="button" data-action="edit" data-id="${escapeHtml(item.id)}">${lang === "zh" ? "编辑" : "Edit"}</button>
                <button class="secondary small" type="button" data-action="del" data-id="${escapeHtml(item.id)}">${lang === "zh" ? "删除" : "Delete"}</button>
              </div>
            </div>
            <div class="row-meta">
              <span><code>${escapeHtml(item.magpieModelId || item.model)}</code></span>
              <span>${
                item.intervalHours != null
                  ? lang === "zh"
                    ? `独立 ${item.intervalHours}h`
                    : `${item.intervalHours}h`
                  : lang === "zh"
                    ? `默认 (${currentDefaultIntervalHours}h)`
                    : `Default (${currentDefaultIntervalHours}h)`
              }</span>
              ${item.serviceTier ? `<span>tier:${escapeHtml(item.serviceTier)}</span>` : ""}
              ${item.parallel && item.parallel < 3 ? `<span>×${item.parallel}</span>` : ""}
              ${item.timeout && item.timeout !== 120 ? `<span>${item.timeout}s</span>` : ""}
              ${
                last
                  ? `<span>${escapeHtml(fmtTime(last.lastRunAt))} ${lastVerdictHtml(last)}</span>`
                  : ""
              }
            </div>
            ${subHtml}
          </div>
        `;
      })
      .join("");
  }

  $("targets-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, id, akey, alabel } = btn.dataset;
    const item = cachedTargets.find((x) => x.id === id);
    if (!item) return;
    if (action === "run") {
      try {
        await apiFetch("/api/schedule/run-all", { method: "POST", body: { targetId: id } });
      } catch (err) {
        showMsg(err.message, "danger");
      }
    } else if (action === "run-account" && akey) {
      try {
        await apiFetch("/api/schedule/run-all", {
          method: "POST",
          body: { targetId: id, accountKey: akey },
        });
      } catch (err) {
        showMsg(err.message, "danger");
      }
    } else if (action === "history-account" && akey) {
      historyAccountFilter = { targetId: id, accountKey: akey, label: `${item.alias} · ${alabel || akey}` };
      setHistorySource("all");
      switchTab("history");
    } else if (action === "edit") {
      openTargetDialog(item);
    } else if (action === "del") {
      try {
        await apiFetch(`/api/targets/${encodeURIComponent(id)}`, { method: "DELETE" });
        await loadScheduleAndTargets({ preserveDirty: true });
      } catch (err) {
        showMsg(err.message, "danger");
      }
    }
  });

  $("btn-save-schedule").addEventListener("click", async () => {
    try {
      const defaultIntervalHours = readIntervalFromControl("sch-interval", "sch-interval-custom");
      const saved = await apiFetch("/api/schedule", {
        method: "PUT",
        body: {
          schedulerEnabled: $("sch-enabled").checked,
          defaultIntervalHours,
          minProbability: Number($("sch-min-prob").value),
          autoRetryFailedSample: Boolean($("sch-auto-retry")?.checked ?? true),
        },
      });
      currentDefaultIntervalHours = Number(saved.defaultIntervalHours || defaultIntervalHours);
      savedScheduleSnapshot = {
        schedulerEnabled: Boolean(saved.schedulerEnabled),
        defaultIntervalHours: currentDefaultIntervalHours,
        minProbability: Number(saved.minProbability ?? 0.5),
        autoRetryFailedSample: saved.autoRetryFailedSample !== false,
      };
      scheduleFormDirty = false;
      refreshFollowDefaultOptionLabel();
      renderScheduleEffectiveHint();
      renderTargets();
      showMsg(t("savedSchedule"));
    } catch (err) {
      showMsg(err.message, "danger");
    }
  });

  $("btn-run-all").addEventListener("click", async () => {
    try {
      await apiFetch("/api/schedule/run-all", { method: "POST" });
    } catch (err) {
      showMsg(err.message, "danger");
    }
  });

  $("btn-cancel-auto").addEventListener("click", async () => {
    try {
      await apiFetch("/api/schedule/cancel", { method: "POST" });
    } catch (err) {
      showMsg(err.message, "danger");
    }
  });

  // --- Target Dialog ---
  function syncTargetApiOptionsForMode(mode) {
    const apiSel = $("t-api");
    if (!apiSel) return;
    const isMagpie = mode === "magpie";
    const geminiOpt = apiSel.querySelector('option[value="gemini"]');
    if (geminiOpt) {
      geminiOpt.disabled = isMagpie;
      geminiOpt.hidden = isMagpie;
    }
    if (isMagpie && apiSel.value === "gemini") {
      const prov = (catalog.providers || []).find((p) => p.id === $("t-provider")?.value);
      const chosen = prov?.models?.find((m) => m.id === $("t-magpie-model")?.value);
      apiSel.value = resolveTargetDialogApi({
        mode: "magpie",
        recommendedApi: chosen?.recommendedApi || "",
      });
    }
  }

  function syncTargetServiceTierOptions({ value = null, preserveExisting = false } = {}) {
    const tierSel = $("t-service-tier");
    if (!tierSel) return;
    const isExternal = targetDialogMode === "external";
    let tiers;
    if (isExternal) {
      tiers = [...SUPPORTED_SERVICE_TIERS];
    } else {
      const prov = (catalog.providers || []).find((p) => p.id === $("t-provider")?.value);
      const chosen = prov?.models?.find((m) => m.id === $("t-magpie-model")?.value);
      tiers = filterSupportedServiceTiers(chosen?.serviceTiers);
    }
    const desired = value !== null ? String(value || "").trim().toLowerCase() : tierSel.value;
    if (preserveExisting && desired && SUPPORTED_SERVICE_TIERS.includes(desired) && !tiers.includes(desired)) {
      tiers = [...tiers, desired];
    }
    tierSel.innerHTML =
      `<option value="" data-t="defaultOmit">${escapeHtml(t("defaultOmit"))}</option>` +
      tiers.map((lv) => `<option value="${escapeHtml(lv)}">${escapeHtml(lv)}</option>`).join("");
    tierSel.value = tiers.includes(desired) ? desired : "";
  }

  function setTargetDialogMode(mode) {
    targetDialogMode = mode;
    $("t-mode-seg").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.tmode === mode));
    });
    $("t-magpie-fields").hidden = mode !== "magpie";
    $("t-external-fields").hidden = mode !== "external";
    syncTargetApiOptionsForMode(mode);
    syncTargetServiceTierOptions();
  }

  $("t-mode-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tmode]");
    if (btn) setTargetDialogMode(btn.dataset.tmode);
  });

  function setTargetAccountMode(mode) {
    targetAccountMode = ["default", "all_enabled", "specific"].includes(mode) ? mode : "default";
    $("t-acc-mode-seg")?.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.tamode === targetAccountMode));
    });
    if ($("t-acc-all-opts")) $("t-acc-all-opts").hidden = targetAccountMode !== "all_enabled";
    if ($("t-acc-specific-opts")) $("t-acc-specific-opts").hidden = targetAccountMode !== "specific";
  }

  $("t-acc-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tamode]");
    if (btn) setTargetAccountMode(btn.dataset.tamode);
  });

  function renderTargetAccountControls(preservePins = false) {
    const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
    const wrap = $("t-magpie-account-wrap");
    if (!wrap) return;
    const accounts = !prov || prov.isGroup ? [] : Array.isArray(prov.accounts) ? prov.accounts : [];
    wrap.hidden = Boolean(prov?.isGroup);
    const enabledCount = accounts.filter((a) => a.on).length;
    if (!preservePins) {
      targetSavedAccountLabels = {};
      targetSelectedPins = new Set((enabledCount > 0 ? accounts.filter((a) => a.on) : accounts).map((a) => a.pin));
    }
    const knownPins = new Set(accounts.map((a) => a.pin));
    const displayAccounts = [...accounts];
    if (preservePins) {
      for (const pin of targetSelectedPins) {
        if (!knownPins.has(pin)) {
          displayAccounts.push({
            pin,
            label: targetSavedAccountLabels[pin] || pin,
            on: true,
            unavailable: true,
          });
        }
      }
    }
    const summaryEl = $("t-acc-all-summary");
    if (summaryEl) {
      const incDis = Boolean($("t-acc-include-disabled")?.checked);
      const count = incDis ? accounts.length : enabledCount;
      summaryEl.textContent =
        accounts.length === 0
          ? lang === "zh"
            ? "没有可用的账号列表，体检会跳过该目标。需要自动路由时请选择「默认路由」。"
            : "No account list available. This target will be skipped. Choose Default for automatic routing."
          : lang === "zh"
            ? `当前将自动轮询 ${count} 个账号/密钥（共 ${accounts.length} 个），Magpie 增删账号时自动同步。`
            : `Will auto-poll ${count} of ${accounts.length} accounts/keys, syncing automatically with Magpie.`;
    }
    const listEl = $("t-acc-checklist");
    if (listEl) {
      listEl.innerHTML = renderAccountChecklistHtml(displayAccounts, targetSelectedPins, "t-acc-pin");
    }
    const noteEl = $("t-acc-selected-note");
    if (noteEl) {
      const n = displayAccounts.filter((a) => targetSelectedPins.has(a.pin)).length;
      noteEl.textContent = lang === "zh" ? `已选 ${n}/${displayAccounts.length}` : `${n}/${displayAccounts.length} selected`;
    }
    setTargetAccountMode(targetAccountMode);
  }

  $("t-acc-include-disabled")?.addEventListener("change", () => renderTargetAccountControls(true));
  $("t-acc-checklist")?.addEventListener("change", (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    if (cb.checked) targetSelectedPins.add(cb.value);
    else targetSelectedPins.delete(cb.value);
    renderTargetAccountControls(true);
  });
  $("btn-t-acc-enabled")?.addEventListener("click", () => {
    const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
    const accounts = prov?.accounts || [];
    if (!accounts.length) return;
    targetSelectedPins = new Set(accounts.filter((a) => a.on).map((a) => a.pin));
    renderTargetAccountControls(true);
  });
  $("btn-t-acc-all")?.addEventListener("click", () => {
    const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
    const accounts = prov?.accounts || [];
    if (!accounts.length) return;
    targetSelectedPins = new Set([...targetSelectedPins, ...accounts.map((a) => a.pin)]);
    renderTargetAccountControls(true);
  });
  $("btn-t-acc-none")?.addEventListener("click", () => {
    targetSelectedPins = new Set();
    renderTargetAccountControls(true);
  });

  function setTargetCredMode(mode) {
    targetCredMode = mode === "multi" ? "multi" : "single";
    $("t-cred-mode-seg")?.querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.tcmode === targetCredMode));
    });
    if ($("t-single-cred-wrap")) $("t-single-cred-wrap").hidden = targetCredMode !== "single";
    if ($("t-multi-cred-wrap")) $("t-multi-cred-wrap").hidden = targetCredMode !== "multi";
    if (targetCredMode === "multi" && targetCredDrafts.length === 0) {
      targetCredDrafts.push({
        id: "",
        label: "Key #1",
        enabled: true,
        authType: "env",
        envVar: "",
        apiKey: "",
        configured: false,
      });
      renderTargetCredPool();
    }
  }

  $("t-cred-mode-seg")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tcmode]");
    if (btn) setTargetCredMode(btn.dataset.tcmode);
  });

  function renderTargetCredPool() {
    const box = $("t-creds-list");
    if (!box) return;
    box.innerHTML = targetCredDrafts
      .map(
        (c, idx) => `
        <div class="cred-pool-row" data-cidx="${idx}">
          <div class="cred-pool-top">
            <input type="checkbox" class="cred-enabled" ${c.enabled !== false ? "checked" : ""} title="${lang === "zh" ? "启用此密钥" : "Enable key"}">
            <input type="text" class="cred-label" value="${escapeHtml(c.label || "")}" placeholder="${lang === "zh" ? `密钥 #${idx + 1} 备注` : `Key #${idx + 1} label`}">
            <button type="button" class="secondary small cred-remove" data-cidx="${idx}">×</button>
          </div>
          <div class="cred-pool-bottom">
            <select class="cred-auth-type">
              <option value="env" ${c.authType !== "dpapi" ? "selected" : ""}>ENV</option>
              <option value="dpapi" ${c.authType === "dpapi" ? "selected" : ""} ${!dpapiSupported ? "disabled" : ""}>DPAPI</option>
            </select>
            ${
              c.authType === "dpapi"
                ? `<input type="password" class="cred-apikey" value="${escapeHtml(c.apiKey || "")}" placeholder="${c.configured ? (lang === "zh" ? "留空保留已存密钥" : "Leave blank to keep saved") : "sk-..."}" autocomplete="off">`
                : `<input type="text" class="cred-envvar" value="${escapeHtml(c.envVar || "")}" placeholder="API_KEY_ENV_VAR" spellcheck="false">`
            }
          </div>
        </div>
      `,
      )
      .join("");
    box.querySelectorAll("select").forEach(enhanceSelect);
  }

  $("t-creds-list")?.addEventListener("input", (e) => {
    const row = e.target.closest(".cred-pool-row[data-cidx]");
    if (!row) return;
    const idx = Number(row.dataset.cidx);
    const c = targetCredDrafts[idx];
    if (!c) return;
    if (e.target.classList.contains("cred-label")) c.label = e.target.value;
    else if (e.target.classList.contains("cred-envvar")) {
      commitTargetOriginIfUnset();
      c.envVar = e.target.value;
    } else if (e.target.classList.contains("cred-apikey")) {
      commitTargetOriginIfUnset();
      c.apiKey = e.target.value;
    }
  });

  $("t-creds-list")?.addEventListener("change", (e) => {
    const row = e.target.closest(".cred-pool-row[data-cidx]");
    if (!row) return;
    const idx = Number(row.dataset.cidx);
    const c = targetCredDrafts[idx];
    if (!c) return;
    if (e.target.classList.contains("cred-enabled")) {
      c.enabled = e.target.checked;
    } else if (e.target.classList.contains("cred-auth-type")) {
      c.authType = e.target.value === "dpapi" ? "dpapi" : "env";
      renderTargetCredPool();
    }
  });

  $("t-creds-list")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button.cred-remove");
    if (!btn) return;
    const idx = Number(btn.dataset.cidx);
    targetCredDrafts.splice(idx, 1);
    renderTargetCredPool();
  });

  $("btn-add-cred-row")?.addEventListener("click", () => {
    targetCredDrafts.push({
      id: "",
      label: `Key #${targetCredDrafts.length + 1}`,
      enabled: true,
      authType: "env",
      envVar: "",
      apiKey: "",
      configured: false,
    });
    renderTargetCredPool();
  });

  function populateTargetProviderSelect(preferPid = "", preferModelId = "") {
    const provSel = $("t-provider");
    const provs = catalog.providers || [];
    provSel.innerHTML = provs
      .map((p) => {
        const suffix = p.unlisted ? ` · ${t("viaGroupOnly")}` : "";
        return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${escapeHtml(suffix)} (${p.models.length})</option>`;
      })
      .join("");
    if (preferPid && provs.some((p) => p.id === preferPid)) {
      provSel.value = preferPid;
    }
    populateTargetModelSelect(preferModelId);
    renderTargetAccountControls(false);
  }

  function populateTargetModelSelect(preferModelId = "") {
    const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
    const modSel = $("t-magpie-model");
    const list = prov?.models || [];
    modSel.innerHTML = list
      .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName)} (${escapeHtml(m.rawModel)})</option>`)
      .join("");
    if (preferModelId && list.some((m) => m.id === preferModelId)) {
      modSel.value = preferModelId;
    }
    const chosen = list.find((m) => m.id === modSel.value);
    if (targetDialogMode === "magpie") {
      $("t-api").value = resolveTargetDialogApi({
        mode: "magpie",
        recommendedApi: chosen?.recommendedApi || "",
      });
      syncTargetServiceTierOptions();
    }
  }

  $("t-provider").addEventListener("change", () => {
    populateTargetModelSelect();
    renderTargetAccountControls(false);
  });
  $("t-magpie-model").addEventListener("change", () => {
    const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
    const chosen = prov?.models.find((m) => m.id === $("t-magpie-model").value);
    if (chosen && targetDialogMode === "magpie") {
      $("t-api").value = resolveTargetDialogApi({
        mode: "magpie",
        recommendedApi: chosen.recommendedApi || "",
      });
      syncTargetServiceTierOptions();
    }
  });

  function syncTargetAuthFields() {
    const mode = $("t-auth-type").value;
    $("t-env-wrap").hidden = mode !== "env";
    $("t-key-wrap").hidden = mode !== "dpapi";
  }
  $("t-auth-type").addEventListener("change", syncTargetAuthFields);

  function commitTargetOriginIfUnset() {
    if (!targetOrigin) {
      targetOrigin = endpointOrigin($("t-baseurl").value);
    }
  }

  function syncTargetOrigin() {
    const next = endpointOrigin($("t-baseurl").value);
    if (targetOrigin && targetOrigin !== next) {
      const hadCreds =
        Boolean($("t-api-key").value || $("t-env-var").value || targetHasSavedDpapiKey) ||
        targetCredDrafts.some((c) => Boolean(c.apiKey || c.envVar || c.configured));
      $("t-api-key").value = "";
      $("t-env-var").value = "";
      targetHasSavedDpapiKey = false;
      for (const cred of targetCredDrafts) {
        cred.apiKey = "";
        cred.envVar = "";
        cred.configured = false;
      }
      renderTargetCredPool();
      $("t-api-key").placeholder = "sk-...";
      targetOrigin = next;
      if (hadCreds) {
        $("t-origin-note").hidden = false;
      }
      return { origin: next, cleared: hadCreds };
    }
    targetOrigin = next;
    return { origin: next, cleared: false };
  }
  $("t-baseurl").addEventListener("change", syncTargetOrigin);
  $("t-baseurl").addEventListener("blur", syncTargetOrigin);
  $("t-api-key")?.addEventListener("input", commitTargetOriginIfUnset);
  $("t-env-var")?.addEventListener("input", commitTargetOriginIfUnset);

  function openTargetDialog(item = null, forceMode = null) {
    closePopover();
    closeAllCustomSelects();
    $("target-error").hidden = true;
    $("t-id").value = item?.id || "";
    $("target-dialog-title").textContent = item?.id
      ? `${lang === "zh" ? "编辑" : "Edit"}: ${item.alias}`
      : t("addTarget");
    const mode = forceMode || item?.sourceMode || (catalog.providers.length ? "magpie" : "external");
    setTargetDialogMode(mode);
    populateTargetProviderSelect(item?.providerId || "", item?.magpieModelId || "");
    targetAccountMode = item?.accountMode || "default";
    targetSavedAccountLabels =
      item?.accountLabels && typeof item.accountLabels === "object" ? { ...item.accountLabels } : {};
    if ($("t-acc-include-disabled")) {
      $("t-acc-include-disabled").checked = Boolean(item?.includeDisabledAccounts);
    }
    if (Array.isArray(item?.accountPins) && item.accountPins.length > 0) {
      targetSelectedPins = new Set(item.accountPins);
      renderTargetAccountControls(true);
    } else {
      renderTargetAccountControls(false);
    }
    setTargetAccountMode(targetAccountMode);

    $("t-alias").value = item?.alias || "";
    $("t-baseurl").value = mode === "external" ? item?.baseUrl || "" : "";
    targetOrigin = endpointOrigin($("t-baseurl").value);
    targetHasSavedDpapiKey = Boolean(item?.auth?.type === "dpapi" && item.auth.configured);
    $("t-origin-note").hidden = true;
    $("t-model").value = item?.model || "";
    $("t-api").value = resolveTargetDialogApi({
      item,
      mode,
      currentApi: $("t-api").value,
    });
    $("t-effort").value = item?.effort || "";
    syncTargetServiceTierOptions({
      value: item?.serviceTier || "",
      preserveExisting: Boolean(item?.id),
    });
    if ($("t-parallel")) $("t-parallel").value = String(item?.parallel || 3);
    if ($("t-timeout")) $("t-timeout").value = String(item?.timeout || 120);
    refreshFollowDefaultOptionLabel();
    applyIntervalToControl("t-interval", "t-interval-custom", "t-interval-custom-wrap", item ? item.intervalHours : null, {
      allowDefault: true,
    });
    if ($("t-sample-strategy")) $("t-sample-strategy").value = item?.sampleStrategy || "standard_3";
    $("t-enabled").checked = item ? Boolean(item.enabled) : true;
    $("t-auth-type").value = item?.auth?.type === "dpapi" && dpapiSupported ? "dpapi" : "env";
    $("t-env-var").value = item?.auth?.envVar || "";
    $("t-api-key").value = "";
    $("t-api-key").placeholder = item?.auth?.type === "dpapi" && item.auth.configured
      ? (lang === "zh" ? "留空保留已存密钥" : "Leave blank to keep saved key")
      : "sk-...";
    syncTargetAuthFields();

    if (item?.credentialMode === "multi" && Array.isArray(item.credentials) && item.credentials.length > 0) {
      targetCredDrafts = item.credentials.map((c) => ({
        id: c.id || "",
        label: c.label || "",
        enabled: c.enabled !== false,
        authType: c.auth?.type === "dpapi" ? "dpapi" : "env",
        envVar: c.auth?.envVar || "",
        apiKey: "",
        configured: Boolean(c.auth?.configured),
      }));
      setTargetCredMode("multi");
      renderTargetCredPool();
    } else {
      targetCredDrafts = [];
      setTargetCredMode("single");
    }
    $("target-dialog").showModal();
  }

  $("btn-add-target").addEventListener("click", () => openTargetDialog(null));
  $("btn-close-target").addEventListener("click", () => $("target-dialog").close());
  $("btn-cancel-target").addEventListener("click", () => $("target-dialog").close());
  $("target-dialog").addEventListener("close", () => {
    $("t-api-key").value = "";
    targetHasSavedDpapiKey = false;
    targetSavedAccountLabels = {};
    targetCredDrafts = [];
    $("t-creds-list").replaceChildren();
  });

  async function saveTarget() {
    $("target-error").hidden = true;
    const id = $("t-id").value;
    let intervalHours;
    try {
      intervalHours = readIntervalFromControl("t-interval", "t-interval-custom", { allowDefault: true });
    } catch (err) {
      $("target-error").textContent = err.message;
      $("target-error").hidden = false;
      return;
    }
    let payload;
    if (targetDialogMode === "magpie") {
      const prov = (catalog.providers || []).find((p) => p.id === $("t-provider").value);
      const mod = prov?.models.find((m) => m.id === $("t-magpie-model").value);
      if (!prov || !mod) {
        $("target-error").textContent = t("noProviders");
        $("target-error").hidden = false;
        return;
      }
      const accounts = Array.isArray(prov.accounts) ? prov.accounts : [];
      const resolvedSpecific =
        targetAccountMode === "specific"
          ? resolveSpecificTargetAccounts({
              catalogAccounts: accounts,
              selectedPins: targetSelectedPins,
              savedLabels: targetSavedAccountLabels,
            })
          : {
              accountPins: [],
              accountLabels: Object.fromEntries(
                accounts.filter((a) => a.pin && a.label).map((a) => [a.pin, a.label]),
              ),
            };
      const selectedPins = resolvedSpecific.accountPins;
      const accountLabels = resolvedSpecific.accountLabels;
      if (targetAccountMode === "specific" && selectedPins.length === 0) {
        $("target-error").textContent = t("needSelectAccounts");
        $("target-error").hidden = false;
        return;
      }
      payload = {
        sourceMode: "magpie",
        providerId: prov.id,
        providerName: prov.name,
        magpieModelId: mod.id,
        model: mod.rawModel,
        claimedDisplayName: mod.displayName,
        accountMode: targetAccountMode,
        includeDisabledAccounts: Boolean($("t-acc-include-disabled")?.checked),
        accountPins: selectedPins,
        accountLabels,
        sampleStrategy: $("t-sample-strategy")?.value || "standard_3",
        alias: $("t-alias").value.trim() || `${prov.name} · ${mod.displayName}`,
        api: resolveTargetDialogApi({ mode: "magpie", currentApi: $("t-api").value }),
        effort: $("t-effort").value,
        serviceTier: $("t-service-tier")?.value || "",
        parallel: Number($("t-parallel")?.value || 3),
        timeout: Number($("t-timeout")?.value || 120),
        intervalHours,
        enabled: $("t-enabled").checked,
      };
    } else {
      if (syncTargetOrigin().cleared) {
        $("target-error").textContent = t("targetOriginChange");
        $("target-error").hidden = false;
        return;
      }
      const authType = $("t-auth-type").value;
      payload = {
        sourceMode: "external",
        alias: $("t-alias").value.trim(),
        baseUrl: $("t-baseurl").value,
        model: $("t-model").value,
        api: $("t-api").value,
        effort: $("t-effort").value,
        serviceTier: $("t-service-tier")?.value || "",
        sampleStrategy: $("t-sample-strategy")?.value || "standard_3",
        parallel: Number($("t-parallel")?.value || 3),
        timeout: Number($("t-timeout")?.value || 120),
        intervalHours,
        enabled: $("t-enabled").checked,
        credentialMode: targetCredMode,
      };
      if (targetCredMode === "multi") {
        payload.credentials = targetCredDrafts.map((c) => ({
          id: c.id || undefined,
          label: c.label,
          enabled: c.enabled !== false,
          auth:
            c.authType === "dpapi"
              ? { type: "dpapi", apiKey: c.apiKey || undefined }
              : { type: "env", envVar: c.envVar },
        }));
      } else {
        payload.auth =
          authType === "env"
            ? { type: "env", envVar: $("t-env-var").value }
            : { type: "dpapi", apiKey: $("t-api-key").value || undefined };
      }
    }
    try {
      if (id) {
        await apiFetch(`/api/targets/${encodeURIComponent(id)}`, { method: "PUT", body: payload });
      } else {
        await apiFetch("/api/targets", { method: "POST", body: payload });
      }
      $("target-dialog").close();
      await loadScheduleAndTargets({ preserveDirty: true });
    } catch (err) {
      $("target-error").textContent = err.message;
      $("target-error").hidden = false;
    }
  }

  $("target-form").addEventListener("submit", (e) => e.preventDefault());
  $("btn-save-target").addEventListener("click", saveTarget);

  // --- History ---
  function currentHistoryFilters() {
    return { source: historySourceFilter, targetId: historyAccountFilter?.targetId, accountKey: historyAccountFilter?.accountKey };
  }

  function syncHistoryAccountFilterChip() {
    const chip = $("hist-account-filter-chip");
    const txt = $("hist-account-filter-text");
    if (!chip || !txt) return;
    if (historyAccountFilter) {
      chip.hidden = false;
      txt.textContent = historyAccountFilter.label;
    } else {
      chip.hidden = true;
    }
  }

  $("btn-clear-hist-account")?.addEventListener("click", () => {
    historyAccountFilter = null;
    loadHistory();
  });

  async function loadHistory() {
    const request = ++historyRequest;
    syncHistoryAccountFilterChip();
    try {
      const data = await apiFetch(historyPath(currentHistoryFilters()));
      if (request !== historyRequest) return;
      renderHistory(data.items || []);
    } catch (err) {
      if (request !== historyRequest) return;
      $("history-list").replaceChildren();
      showMsg(err.message, "danger");
    }
  }

  function renderHistory(items) {
    cachedHistoryItems = Array.isArray(items) ? items : [];
    historyLoaded = true;
    const list = $("history-list");
    if (!cachedHistoryItems.length) {
      list.innerHTML = `<div class="card"><p class="muted-note">${escapeHtml(t("emptyHistory"))}</p></div>`;
      return;
    }
    list.innerHTML = cachedHistoryItems
      .map((rec) => {
        const v = rec.verdict || { code: "error", severity: "error" };
        const vTone = verdictTone(v.code, v.severity);
        const diff = formatHistoryDiff(rec, lang, (code) => (code ? verdictLabel({ code }) : "?"));
        const diffTag = !diff
          ? ""
          : !diff.changed
            ? `<span class="tag ok">${escapeHtml(diff.text)}</span>`
            : `<span class="tag warn">${escapeHtml(diff.text)}</span>`;
        const langs = (rec.samples || []).map((s) => s.language).filter(Boolean);
        const histUsage = fmtUsageSummary(rec.usage);
        const routing = describeRouting(rec);
        const tip = verdictTip({ claimedModel: rec.claimedModel, ...v }, rec.analysis);
        const recAccDisplay = rec.accountLabel || rec.credentialLabel || rec.accountPin || "";
        const stageTag =
          rec.adaptiveStage === "fast_pass"
            ? `<span class="tag info">${escapeHtml(t("fastPass"))}</span>`
            : rec.adaptiveStage === "escalated_3"
              ? `<span class="tag warn">${lang === "zh" ? "补测3轮" : "Escalated-3"}</span>`
              : "";
        return `
          <div class="row-item">
            <div class="row-top">
              <div class="row-title">
                <span class="dot ${vTone}"></span>
                <strong style="${vTone === "danger" ? "color:var(--red)" : ""}">${escapeHtml(rec.targetAlias || rec.claimedDisplayName || rec.claimedModel)}</strong>
                <span class="tag ${vTone}" ${tip.attrs}>${escapeHtml(verdictLabel(v))}</span>${tip.html}
                ${rec.providerName ? `<span class="tag info">${escapeHtml(rec.providerName)}</span>` : ""}
                ${recAccDisplay ? `<span class="tag">${escapeHtml(recAccDisplay)}</span>` : ""}
                ${stageTag}
                <span class="tag">${escapeHtml(rec.source)}</span>
                ${diffTag}
              </div>
              <span class="muted-note">${escapeHtml(fmtTime(rec.timestamp))}</span>
            </div>
            <div class="row-meta">
              <span>${lang === "zh" ? "声称" : "Claimed"}: <code>${escapeHtml(claimLabel(rec))}</code></span>
              <span ${tip.attrs}>Top-1: <code>${escapeHtml(predictionLabel(v) || rec.analysis?.prediction_name || rec.analysis?.prediction || "—")}</code> (${escapeHtml(fmtPct(rec.analysis?.probability))})</span>
              ${langs.length ? `<span>${langs.map((l) => t(`lang_${l}`)).join("/")}</span>` : ""}
              <span>${escapeHtml(rec.api)}</span>
              ${rec.serviceTier ? `<span>tier:${escapeHtml(rec.serviceTier)}</span>` : ""}
              ${rec.durationMs ? `<span>${(rec.durationMs / 1000).toFixed(1)}s</span>` : ""}
              ${histUsage ? `<span><code>${escapeHtml(histUsage)}</code></span>` : ""}
            </div>
            ${routing.details.length ? `<div class="routing-detail">${escapeHtml(routing.details.join(" · "))}</div>` : ""}
            ${routing.warnings.length ? `<div class="routing-detail warn">${escapeHtml(routing.warnings.join(" "))}</div>` : ""}
            <details class="advanced" style="margin-top:4px">
              <summary><span>JSON</span><svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></summary>
              <pre class="code-box">${escapeHtml(JSON.stringify(rec, null, 2))}</pre>
            </details>
          </div>
        `;
      })
      .join("");
  }

  function setHistorySource(source) {
    historySourceFilter = source;
    $("hist-filter-seg").querySelectorAll("button").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.source === historySourceFilter));
    });
  }

  $("hist-filter-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-source]");
    if (!btn) return;
    setHistorySource(btn.dataset.source);
    loadHistory();
  });

  $("btn-clear-hist").addEventListener("click", async () => {
    const filters = currentHistoryFilters();
    $("btn-clear-hist").disabled = true;
    try {
      const { total } = await apiFetch(historyPath(filters, "count"));
      if ($("panel-history").hidden || historyPath(filters) !== historyPath(currentHistoryFilters())) return;
      if (!Number.isSafeInteger(total) || total <= 0) {
        showMsg(t("emptyHistory"));
        return;
      }
      const sourceLabel = t({ all: "filterAll", manual: "filterManual", auto: "filterAuto" }[filters.source]);
      const scope = [sourceLabel, historyAccountFilter?.label].filter(Boolean).join(" · ");
      $("history-confirm-text").textContent = lang === "zh"
        ? `将永久删除「${scope}」范围内的 ${total} 条历史记录，包括未显示的匹配记录。此操作无法撤销。`
        : `Permanently delete ${total} records matching “${scope}”, including matches beyond the displayed list? This cannot be undone.`;
      pendingHistoryDelete = historyPath(filters, "delete", total);
      $("history-confirm-dialog").showModal();
    } catch (err) {
      showMsg(err.message, "danger");
    } finally {
      $("btn-clear-hist").disabled = false;
    }
  });

  $("history-confirm-dialog").addEventListener("close", () => { pendingHistoryDelete = null; });
  $("btn-cancel-clear").addEventListener("click", () => $("history-confirm-dialog").close());
  $("btn-confirm-clear").addEventListener("click", async () => {
    const path = pendingHistoryDelete;
    if (!path) return;
    pendingHistoryDelete = null;
    $("history-confirm-dialog").close();
    $("btn-clear-hist").disabled = true;
    try {
      const { deleted } = await apiFetch(path, { method: "DELETE" });
      showMsg(lang === "zh" ? `已删除 ${deleted} 条历史记录。` : `Deleted ${deleted} records.`);
    } catch (err) {
      showMsg(err.message, "danger");
    } finally {
      await loadHistory();
      $("btn-clear-hist").disabled = false;
    }
  });

  $("btn-export-hist").addEventListener("click", async () => {
    try {
      const path = historyPath(currentHistoryFilters(), "export");
      const data = await apiFetch(path);
      if (path !== historyPath(currentHistoryFilters(), "export")) return;
      lastExportText = JSON.stringify(data, null, 2);
      $("export-textarea").value = lastExportText;
      $("export-dialog").showModal();
    } catch (err) {
      showMsg(err.message, "danger");
    }
  });

  $("btn-close-export").addEventListener("click", () => $("export-dialog").close());
  $("btn-copy-export").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(lastExportText);
      showMsg(t("copied"));
    } catch {
      $("export-textarea").select();
      document.execCommand("copy");
      showMsg(t("copied"));
    }
  });
  $("btn-download-export").addEventListener("click", () => {
    const blob = new Blob([lastExportText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `magpie-fingerprint-history-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  // --- Authenticated SSE Stream ---
  async function connectSseLoop() {
    while (true) {
      try {
        const res = await fetch(new URL("api/events", location.href).href, {
          headers: { "x-fp-token": token },
        });
        if (res.status === 403) {
          const data = await res.json().catch(() => ({}));
          const verdict = classify403Response(data);
          if (verdict.shouldReload && reloadForFreshToken()) return;
          if (!verdict.shouldReload) {
            showMsg(verdict.message, "danger");
            return;
          }
          throw new Error(verdict.message);
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        tokenAccepted = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) handleSseFrame(frame);
        }
      } catch {
        // retry silently
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
  }

  function handleSseFrame(frame) {
    if (!frame || frame.startsWith(":")) return;
    let eventName = "message";
    const dataLines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }

    if (eventName === "snapshot") {
      if (payload.manualJob) renderManualJob(payload.manualJob);
      if (payload.autoJob) renderAutoJob(payload.autoJob);
      if (typeof payload.unreadAnomalies === "number") updateAnomalyBadge(payload.unreadAnomalies);
    } else if (eventName === "anomaly_update") {
      updateAnomalyBadge(payload.unreadAnomalies);
    } else if (
      eventName === "manual_started" ||
      eventName === "manual_preview" ||
      eventName === "manual_batch_update" ||
      eventName === "manual_done" ||
      eventName === "manual_error" ||
      eventName === "manual_cancelled"
    ) {
      renderManualJob(payload);
      if (eventName === "manual_done") {
        loadHistory();
        syncActiveBank();
      }
    } else if (eventName === "sample") {
      if (payload.source === "manual" && currentManualJob && currentManualJob.id === payload.jobId) {
        currentManualJob.samples[payload.index] = payload.sample;
        renderSamples(currentManualJob.samples, { allowRetry: Boolean(currentManualJob.id) && !currentManualJob.batchMode });
      }
    } else if (eventName === "auto_update") {
      renderAutoJob(payload);
      if (payload && payload.status !== "running") {
        loadScheduleAndTargets({ preserveDirty: true });
        loadHistory();
        syncActiveBank();
      }
    }
  }

  // --- Bootstrap ---
  (async () => {
    applyThemeAndLang();
    enhanceAllSelects();
    bindDialogBackdropClose();
    connectMagpieParentBridge();
    try {
      if (
        (shellCtx?.providers && Object.keys(shellCtx.providers).length) ||
        (shellCtx?.providerIcons && Object.keys(shellCtx.providerIcons).length)
      ) {
        await apiFetch("/api/magpie/provider-names", {
          method: "POST",
          body: {
            providers: shellCtx.providers || {},
            icons: shellCtx.providerIcons || {},
          },
        }).catch(() => {});
      }
      healthState = await apiFetch("/api/health");
      dpapiSupported = Boolean(healthState.dpapiSupported);
      if (!dpapiSupported) {
        const dpOpt = $("t-auth-type").querySelector('option[value="dpapi"]');
        if (dpOpt) dpOpt.disabled = true;
      }
      favorites = new Set(healthState.favorites || []);
      updateAnomalyBadge(healthState.unreadAnomalies || 0);
      updateBankStatusPill(healthState.detector);
      renderPluginMeta(healthState);

      const [, snap] = await Promise.all([
        loadMagpieCatalog(),
        apiFetch("/api/jobs/current"),
        loadBankModels(),
      ]);
      if (snap.manualJob) renderManualJob(snap.manualJob);
      if (snap.autoJob) renderAutoJob(snap.autoJob);
      connectSseLoop();
    } catch (err) {
      showMsg(err.message, "danger");
    }
  })();

  function renderPluginMeta(h) {
    if (!h) return;
    const verEl = $("meta-version");
    const licEl = $("meta-license");
    const portEl = $("meta-port");
    const npmLink = $("link-npm");
    const srcLink = $("link-source");
    if (verEl && h.version) verEl.textContent = `v${h.version}`;
    if (licEl && h.license) licEl.textContent = h.license;
    if (portEl && h.port) {
      portEl.textContent = String(h.port);
      portEl.classList.remove("warn");
    }
    if (npmLink && h.npmUrl) npmLink.href = h.npmUrl;
    if (srcLink && h.repoUrl) srcLink.href = h.repoUrl;
  }

  async function openAllowlistedLink(target, fallbackUrl) {
    try {
      await apiFetch("/api/open-link", { method: "POST", body: { target } });
    } catch {
      try {
        await navigator.clipboard.writeText(fallbackUrl);
        showMsg(`${t("copied")} ${fallbackUrl}`);
      } catch {
        showMsg(fallbackUrl);
      }
    }
  }

  $("link-npm")?.addEventListener("click", (e) => {
    e.preventDefault();
    openAllowlistedLink("npm", $("link-npm").href);
  });

  $("link-source")?.addEventListener("click", (e) => {
    e.preventDefault();
    openAllowlistedLink("repo", $("link-source").href);
  });

  $("btn-check-update")?.addEventListener("click", async () => {
    const btn = $("btn-check-update");
    const checkedEl = $("meta-checked-at");
    const statusEl = $("meta-update-status");
    btn.disabled = true;
    btn.textContent = t("checkingUpdate");
    try {
      const info = await apiFetch("/api/update-check");
      const dt = info.checkedAt ? new Date(info.checkedAt) : new Date();
      if (checkedEl) {
        checkedEl.textContent = dt.toLocaleString(lang === "zh" ? "zh-CN" : "en-US", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
      }
      if (statusEl) {
        statusEl.hidden = false;
        if (info.updateAvailable) {
          statusEl.className = "meta-update-status warn";
          statusEl.textContent = `${t("updateFound")}v${info.latestVersion}`;
        } else if (!info.npmPublished && info.source === "github") {
          statusEl.className = "meta-update-status";
          statusEl.textContent = `${t("updateLatest")} · ${t("updateNotOnNpm")}`;
        } else {
          statusEl.className = "meta-update-status ok";
          statusEl.textContent = `${t("updateLatest")} (v${info.latestVersion})`;
        }
      }
    } catch {
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.className = "meta-update-status warn";
        statusEl.textContent = t("updateFailed");
      }
    } finally {
      btn.disabled = false;
      btn.textContent = t("checkUpdate");
    }
  });
})();
