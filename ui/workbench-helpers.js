// Validation messages must never echo the input.
export function parseBatchExternalKeys(rawText, useLabels = false) {
  const keys = [];
  for (const raw of String(rawText || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let apiKey = line;
    let label = "";
    if (/^Bearer\s/i.test(line)) {
      apiKey = line.replace(/^Bearer\s+/i, "");
    } else if (!/^sk-/i.test(line) && /=[^=]/.test(line)) {
      // "=" padding is part of the raw key. Never infer a public label from it.
      const legacy = line.match(/^([^=]+?)\s*=\s*(sk-\S+)$/i);
      if (!legacy || !useLabels) throw new Error("ambiguousKey");
      label = legacy[1].trim();
      apiKey = legacy[2];
    }
    if (!apiKey || /^=+$/.test(apiKey) || /^Bearer$/i.test(apiKey) || /[\s\u0000-\u001f\u007f]/.test(apiKey)) {
      throw new Error("invalidKey");
    }
    keys.push({ label: label || `Key #${keys.length + 1}`, apiKey });
  }
  return keys;
}

export function enabledAccountPins(accounts) {
  return new Set(accounts.filter((a) => a.on).map((a) => a.pin));
}

export function externalCredentials(mode, field, probe = false) {
  if (mode === "single") {
    const apiKey = field("e-apikey").value.trim();
    if (!apiKey) throw new Error("needExternalKeys");
    return { apiKey };
  }
  const keys = parseBatchExternalKeys(field("e-apikeys-batch").value, field("e-use-labels").checked);
  if (!keys.length) throw new Error("needExternalKeys");
  if (probe) {
    const selected = field("e-probe-key").value;
    if (!/^\d+$/.test(selected) || !keys[selected]) throw new Error("chooseProbeKey");
    return { apiKey: keys[selected].apiKey };
  }
  // The server assigns fresh IDs, even for a batch containing only one key.
  return { keys };
}

export function endpointOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

export function syncCredentialOrigin(previous, field) {
  const origin = endpointOrigin(field("e-baseurl").value);
  if (!previous || previous === origin) return { origin, cleared: false };
  const single = field("e-apikey");
  const batch = field("e-apikeys-batch");
  const cleared = Boolean(single.value || batch.value);
  single.value = "";
  batch.value = "";
  field("e-use-labels").checked = false;
  field("e-probe-key").value = "";
  return { origin, cleared };
}

export function historyPath({ source = "all", targetId = "", accountKey = "" }, action = "list", expectedCount) {
  const qs = new URLSearchParams({ source });
  if (targetId) qs.set("targetId", targetId);
  if (accountKey) qs.set("accountKey", accountKey);
  if (action === "list") qs.set("limit", "100");
  if (action === "count") qs.set("limit", "1");
  if (action === "delete") {
    if (!Number.isSafeInteger(expectedCount) || expectedCount <= 0) throw new Error("Missing history count");
    qs.set("expectedCount", String(expectedCount));
  }
  return `/api/history${action === "export" ? "/export" : ""}?${qs}`;
}

// Keep SDK states intact for retries, scoring and diagnostics. The same
// presentation is used for live progress and the expanded challenge.
export function samplePresentation(sample) {
  const { state, count, expected_count: target, output_limited: limited } = sample;
  const accepted = state === "complete" || state === "truncated";
  if (accepted && target > 0 && count >= target) return { state: "complete", tone: "ok" };
  if (limited && (accepted || state === "failed")) return { state: "limited", tone: "warn" };
  if (accepted) return { state: "valid", tone: "warn" };
  if (state === "failed" || state === "cancelled") return { state, tone: "danger" };
  return { state, tone: state === "streaming" || state === "waiting" ? "info" : "" };
}

// Explain the SDK's decision without using the display threshold to rescore a sample.
export function sampleExplanation(sample, lang, canRetry = false) {
  const { state } = samplePresentation(sample);
  const zh = lang === "zh";
  const count = sample.count ?? 0;
  const target = sample.expected_count;
  // Mirrors lmfpd-sdk 0.2.2 minimumNumbers for display only.
  const minimum = Math.max(80, Math.ceil(target * 0.55));
  const progress = target > 0
    ? (zh ? `目标 ${target} 个数字，已收集 ${count} 个。` : `Collected ${count} of ${target} requested numbers. `)
    : "";
  const retry = canRetry ? (zh ? "可点击「重新尝试」单独重测本轮。" : "Select Retry to repeat just this sample.") : "";
  switch (state) {
    case "complete": {
      const done = zh ? `已收齐所需的 ${target} 个数字，可参与评分。` : `All ${target} requested numbers are available for scoring. `;
      return done + (sample.state === "truncated"
        ? (zh ? "检测器提前取满后会标记为 truncated。即使后续输出达到上限，已收齐的样本仍有效。"
          : "The detector marked the sample truncated after taking the requested numbers. A later output limit does not invalidate them.")
        : "");
    }
    case "valid": {
      const accepted = target > count && count >= minimum
        ? (zh ? `还差 ${target - count} 个，但已达到本轮最低要求（${minimum} 个）` : `The sample is ${target - count} short but meets the minimum of ${minimum}`)
        : (zh ? "检测器已接受本轮样本" : "The detector accepted this sample");
      return progress + accepted + (zh ? "，且服务未报告输出受限，可参与评分。" : ". The service reported no output limit. The sample can be scored.");
    }
    case "limited": {
      const reason = sample.output_limit_reason;
      const marker = reason ? (zh ? `（${reason}）` : ` (${reason})`) : "";
      const scoring = sample.state === "failed"
        ? (zh ? "本轮未通过采样检查，不能参与评分。" : "The sample did not qualify for scoring. ")
        : (zh ? "虽未收齐，检测器仍接受了本轮样本。" : "The detector accepted the shorter sample for scoring.");
      return progress + (zh ? `服务明确报告已达到输出上限${marker}。` : `The service reported an output limit${marker}. `) + scoring + retry;
    }
    case "failed": {
      let why = zh ? "本轮未通过采样检查，不能参与评分。" : "The sample failed validation and cannot be scored. ";
      if (/timeout|timed out/i.test(sample.error || "")) {
        why = zh ? "请求超时，本轮不能参与评分。" : "The request timed out. This sample cannot be scored. ";
      } else if (target > 0 && count < minimum && (!sample.error || /too few valid numbers/i.test(sample.error))) {
        why = zh ? `未达到本轮最低要求（${minimum} 个），不能参与评分。` : `At least ${minimum} valid numbers are required for scoring. `;
      } else if (sample.error) {
        why = zh ? "请求出错，本轮不能参与评分。请查看本轮的错误信息。" : "The request failed. See the sample error for details. ";
      }
      return progress + why + retry;
    }
    case "cancelled":
      return progress + (zh ? "本轮在采样完成前已取消，不参与评分。" : "Sampling was cancelled before completion. This sample is excluded from scoring. ") + retry;
    default:
      return "";
  }
}

export function fmtPct(p) {
  return Number.isFinite(p) ? `${(p * 100).toFixed(1)}%` : "—";
}

function verdictReason(v, lang) {
  const zh = lang === "zh";
  switch (v.code) {
    case "match":
      if (v.reason === "version_match") return zh
        ? "声明未指定日期，首位候选是同一型号的日期版本。"
        : "No date was specified. The top candidate is a dated snapshot of the requested model.";
      return zh ? "声明的型号或其别名与排名第一的参考型号一致。"
        : "The requested model or its alias matches the top reference candidate.";
    case "version_mismatch":
      return zh ? "指定的日期版本与首位候选的日期不同，基础型号相同。仅凭版本差异无法判断是否降级。"
        : "The model matches, but the requested and top-ranked snapshots have different dates. This alone cannot establish a downgrade.";
    case "family_mismatch":
      return zh ? "本次检测将声明型号与首位候选归入同一家族，但识别为不同型号。指纹排名无法判断性能高低。"
        : "The requested model and the top candidate belong to the same family but differ in model ID. The ranking does not measure performance.";
    case "mismatch":
      return zh ? "首位候选与声明型号属于不同家族。建议固定账号复测，单次结果无法证实模型被替换。"
        : "The top candidate belongs to a different family. Retest with one account before drawing conclusions about substitution.";
    case "out_of_set":
      return zh ? "参考库无法唯一匹配声明的型号或别名。排名只给出库内最接近的候选，无法核实声明。"
        : "The bank has no unique match for the claimed model or alias. The ranking only identifies the closest available candidate.";
    case "not_model":
      return zh ? "相邻数字的变化规律与参考库中的语言模型样本差异较大，未生成候选排名。仅凭这一点无法确定输出来源。"
        : "The pattern of changes between adjacent numbers differs from reference samples. No ranking was produced. This cannot establish how the output was generated.";
    case "error":
      if (v.reason === "routing_mismatch") return zh ? "实际路由与指定账号不符，无法将结果归入该账号。请单独复测。"
        : "Routing differed from the selected account. Retest that account separately.";
      return zh ? "请求或分析未能完成，缺少可用的检测结果。请查看错误信息后重试。"
        : "The request or analysis did not produce a usable result. Check the error message before retrying.";
    case "insufficient":
      if (v.reason === "version_unconfirmed") return zh
        ? "声明指定了日期，首位候选只有通用型号。即使排名靠前，也无法确认具体版本。"
        : "A date was requested, but the top candidate is undated. The exact version cannot be confirmed.";
      if (v.reason === "decision_partial" || v.decision === "partial") return zh
        ? "不足 3 个有效样本，只能生成初步排名。需要 3 个有效样本才能计算校准概率。"
        : "Fewer than three valid samples produced a preliminary ranking. Three are required to calibrate probabilities.";
      if (v.reason === "decision_unscorable" || v.decision === "unscorable") return zh
        ? "有效样本数量不满足评分要求，无法生成排名。请补齐 3 个有效样本后重试。"
        : "There were not enough usable samples to rank models. Retry with three valid samples.";
      if (v.reason === "low_probability" && Number.isFinite(v.probability)) return zh
        ? "首位候选的概率低于本次判定门槛，暂不判断型号是否一致。"
        : "The top candidate fell below the cutoff for this run, so the model comparison is inconclusive.";
      if (v.decision === "scored" && !Number.isFinite(v.probability)) return zh
        ? "本次有候选排名，但没有可用的校准概率，无法判断是否达到判定门槛。"
        : "Candidates were ranked, but no calibrated probability is available to compare against the cutoff.";
      return zh ? "排名缺少可靠的校准概率或其他必要证据，暂时无法判断型号是否一致。"
        : "The ranking lacks a reliable calibrated probability or other required evidence for a model comparison.";
    default:
      return zh ? "这条记录没有保留详细判定依据。" : "The detailed decision criteria were not recorded.";
  }
}

// Build plain text only. Renderers escape every line, including upstream model IDs.
export function verdictExplanation(v, lang) {
  const zh = lang === "zh";
  const lines = [verdictReason(v, lang)];
  if (v.claimedModel) lines.push(`${zh ? "声明型号" : "Claimed model"} · ${v.claimedModel}`);
  if (v.topModel && v.code !== "not_model" && v.reason !== "decision_unscorable") {
    lines.push(`${zh ? "排名第一" : "Top candidate"} · ${v.topModel}`);
  }
  const stats = [];
  if (Number.isInteger(v.usedOutputs)) stats.push(zh ? `有效样本 ${v.usedOutputs} 个` : `Valid samples ${v.usedOutputs}`);
  const p = v.probability;
  const threshold = v.minProbability;
  if (Number.isFinite(p)) {
    if (Number.isFinite(threshold)) {
      const cutoff = fmtPct(threshold);
      const rounded = p < threshold && fmtPct(p) === cutoff;
      const comparison = rounded ? (zh ? "显示值经四舍五入，实际值低于" : "Rounded value, actual value below")
        : p < threshold ? "<" : "≥";
      stats.push(`${fmtPct(p)} ${comparison} ${cutoff}${zh ? "（本次门槛）" : " (run cutoff)"}`);
    } else {
      stats.push(zh ? `${fmtPct(p)}（当时的门槛未记录）` : `${fmtPct(p)} (cutoff not recorded)`);
    }
  }
  if (stats.length) lines.push(stats.join(" · "));
  lines.push(Number.isFinite(p)
    ? (zh ? "百分比是首位候选在参考库内的相对匹配概率。库外模型未参与比较。它不能证明模型身份，也不代表降级概率或样本通过率。"
      : "The percentage is the top candidate’s relative probability among all models in the reference bank. It excludes unlisted models and cannot prove identity, measure downgrade risk or indicate the sample pass rate.")
    : (zh ? "「—」表示没有可用的校准概率，不等于 0%。" : "A dash means no calibrated probability is available. It does not mean 0%."));
  return lines;
}

export function candidateExplanation(candidate, lang) {
  const zh = lang === "zh";
  const probability = Number.isFinite(candidate.probability)
    ? (zh ? `${fmtPct(candidate.probability)} 是该候选在整个参考库中的相对匹配概率。这里只展示前 10 名，百分比之和可能小于 100%。`
      : `${fmtPct(candidate.probability)} is this candidate’s relative probability across the entire bank. The top ten alone may add up to less than 100%.`)
    : (zh ? "「—」表示本轮没有可用的校准概率，仍可查看排名。" : "A dash means the ranking has no calibrated probability.");
  const lines = [probability];
  if (Number.isFinite(candidate.score)) lines.push(zh
    ? `${candidate.score.toFixed(3)} 是原始排名分数，分数越高，候选越靠前。它没有百分比单位。`
    : `${candidate.score.toFixed(3)} is the raw ranking score. Higher scores rank first. This score has no percentage unit.`);
  return lines;
}

export function sampleRoutingSummary(verdict, lang, { pinned = false, magpie = false } = {}) {
  const zh = lang === "zh";
  function distribution(values = [], counts = {}, missing = 0) {
    const parts = values.map((v) => (counts[v] > 0 ? `${v} ×${counts[v]}` : v));
    if (missing) parts.push(`${zh ? "未返回" : "missing"} ×${missing}`);
    return parts.join(" · ");
  }
  const models = distribution(verdict.responseModels, verdict.responseModelCounts, verdict.responseModelMissing);
  const accounts = distribution(verdict.routedAccounts, verdict.routedAccountCounts, verdict.routedAccountMissing);
  const details = [];
  const warnings = [];
  if (models) details.push(`${zh ? "响应模型" : "Response models"} · ${models}`);
  if (accounts && (magpie || verdict.routedAccounts?.length)) {
    details.push(`${zh ? "实际路由账号" : "Routed accounts"} · ${accounts}`);
  }
  if (verdict.responseModelMismatch) {
    warnings.push(verdict.responseModelStatus === "partial_mismatch"
      ? (zh ? "部分样本的响应模型与声明不符。" : "Some response models differ from the claim.")
      : (zh ? "上游返回的模型与声明不符。" : "The reported model differs from the claim."));
  }
  if (verdict.routedAccountMismatch || verdict.routedAccounts?.length > 1) {
    warnings.push(pinned
      ? (zh ? "实际路由与指定账号不符，建议按账号复测。" : "Routing differs from the selected account. Retest individually.")
      : (zh ? "样本经不同账号路由，建议按账号复测。" : "Samples used different accounts. Retest individually."));
  }
  return { details, warnings };
}

export function refreshMessage(detector, lang) {
  const zh = lang === "zh";
  const day = detector?.builtAt?.slice(0, 10) || "";
  if (detector?.sourceKind === "online" && !detector.lastError) {
    return { text: `${zh ? "已联网加载参考库" : "Loaded bank online"} ${day}`.trim(), tone: "" };
  }
  const source = detector?.sourceKind === "offline_dir"
    ? (zh ? "离线目录" : "offline directory")
    : detector?.sourceKind === "cache"
      ? (zh ? "本地缓存" : "local cache")
      : (zh ? "上次加载的版本" : "previously loaded bank");
  const text = zh ? `联网更新失败，当前使用${source}` : `Online refresh failed. Using ${source}`;
  return { text: `${text} ${day}`.trim(), tone: "warn" };
}

export const SUPPORTED_SERVICE_TIERS = ["flex", "fast", "ultrafast"];
export const DEFAULT_EFFORT_LEVELS = ["none", "low", "medium", "high"];
export const REAUTH_GUARD_KEY = "magpie_fp_reauth_guard";

function extractServiceTierId(entry) {
  if (typeof entry === "string") return entry.trim().toLowerCase();
  if (entry && typeof entry === "object") {
    for (const candidate of [entry.id, entry.tier, entry.value]) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim().toLowerCase();
      }
    }
  }
  return "";
}

export function filterSupportedServiceTiers(rawTiers) {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    return [...SUPPORTED_SERVICE_TIERS];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of rawTiers) {
    const val = extractServiceTierId(raw);
    if (SUPPORTED_SERVICE_TIERS.includes(val) && !seen.has(val)) {
      seen.add(val);
      filtered.push(val);
    }
  }
  return filtered;
}

export function resolveEffectiveEffort({
  sourceMode = "magpie",
  overrideEffort = "",
  quickThink = "low",
  model = null,
} = {}) {
  const override = String(overrideEffort || "").trim();
  if (override) return override;
  if (sourceMode !== "magpie") return undefined;
  if (quickThink === "default") return undefined;
  if (!model || !model.reasoning) return undefined;
  const levels = Array.isArray(model.reasoningLevels) ? model.reasoningLevels : [];
  if (levels.includes("none")) return "none";
  if (levels.includes("low")) return "low";
  return levels[0] || "low";
}

export function classify403Response(data) {
  const code = typeof data?.code === "string" ? data.code.trim() : "";
  const error = typeof data?.error === "string" ? data.error.trim() : "";
  if (code === "origin_forbidden") {
    return {
      code,
      shouldReload: false,
      message: error || "Forbidden (origin)",
    };
  }
  return {
    code: code || "invalid_token",
    shouldReload: true,
    message: error || "Forbidden (403)",
  };
}

export function planFreshTokenReload({
  href,
  tokenAccepted = false,
  storage = null,
  now = Date.now(),
  windowMs = 10_000,
  maxReloads = 1,
} = {}) {
  const u = new URL(href);
  if (u.searchParams.has("reauth") && !tokenAccepted) {
    return { reload: false, reason: "already_reauthed_unaccepted" };
  }
  const prevParam = Number(u.searchParams.get("reauth"));
  if (Number.isFinite(prevParam) && prevParam > 0 && now >= prevParam && now - prevParam < windowMs) {
    return { reload: false, reason: "window_guard" };
  }
  let recent = [];
  if (storage) {
    try {
      const raw = storage.getItem(REAUTH_GUARD_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        recent = parsed.filter((ts) => Number.isFinite(ts) && now >= ts && now - ts < windowMs);
      }
    } catch {
      recent = [];
    }
  }
  if (recent.length >= maxReloads) {
    return { reload: false, reason: "session_guard" };
  }
  recent.push(now);
  if (storage) {
    try {
      storage.setItem(REAUTH_GUARD_KEY, JSON.stringify(recent));
    } catch {
      // ignore storage errors; URL param still enforces windowMs guard
    }
  }
  u.searchParams.set("reauth", String(now));
  return { reload: true, nextHref: u.href };
}

export function resolveTargetDialogApi({ item = null, mode = "magpie", currentApi = "", recommendedApi = "" } = {}) {
  const safeMagpie = (api) => (api && api !== "gemini" ? api : "chat_completions");
  if (item?.api) {
    return mode === "magpie" ? safeMagpie(item.api) : item.api;
  }
  if (mode === "magpie") {
    return safeMagpie(recommendedApi || currentApi);
  }
  return "chat_completions";
}

export function resolveSpecificTargetAccounts({ catalogAccounts = [], selectedPins = [], savedLabels = {} } = {}) {
  const selectedSet = new Set(Array.from(selectedPins || []).filter(Boolean));
  const accounts = Array.isArray(catalogAccounts) ? catalogAccounts : [];
  const accountLabels = {};
  const orderedPins = [];
  const seen = new Set();

  for (const a of accounts) {
    if (a?.pin && a?.label) accountLabels[a.pin] = a.label;
    if (a?.pin && selectedSet.has(a.pin) && !seen.has(a.pin)) {
      seen.add(a.pin);
      orderedPins.push(a.pin);
    }
  }
  for (const pin of selectedSet) {
    if (!seen.has(pin)) {
      seen.add(pin);
      orderedPins.push(pin);
    }
    if (!accountLabels[pin] && savedLabels && typeof savedLabels[pin] === "string" && savedLabels[pin]) {
      accountLabels[pin] = savedLabels[pin];
    }
  }
  return { accountPins: orderedPins, accountLabels };
}

export function formatHistoryDiff(rec, lang = "zh", formatVerdict = (code) => code || "?") {
  const prev = rec?.previous;
  if (!prev) return null;
  const curVerdictCode = rec?.verdict?.code || "error";
  const prevVerdictCode = prev.verdictCode || null;
  const curPred = rec?.analysis?.prediction ?? null;
  const prevPred = prev.prediction ?? null;

  if (prevVerdictCode === curVerdictCode && prevPred === curPred) {
    const label = lang === "zh" ? "与上次一致" : "Unchanged";
    return { changed: false, label, text: label };
  }

  const prefix = lang === "zh" ? "较上次变化" : "Changed";
  const curName = rec?.analysis?.prediction_name || "";
  const prevName = prev.predictionName || "";

  let fromText;
  let toText;
  if (prevPred === curPred) {
    fromText = formatVerdict(prevVerdictCode);
    toText = formatVerdict(curVerdictCode);
  } else {
    const prevDisplay = prevName || prevPred || formatVerdict(prevVerdictCode);
    const curDisplay = curName || curPred || formatVerdict(curVerdictCode);
    if (prevDisplay !== curDisplay) {
      fromText = prevDisplay;
      toText = curDisplay;
    } else if (prevPred !== curPred && (prevPred || curPred)) {
      fromText = prevPred || formatVerdict(prevVerdictCode);
      toText = curPred || formatVerdict(curVerdictCode);
    } else {
      fromText = formatVerdict(prevVerdictCode);
      toText = formatVerdict(curVerdictCode);
    }
  }

  return {
    changed: true,
    label: prefix,
    from: fromText,
    to: toText,
    text: `${prefix}: ${fromText} → ${toText}`,
  };
}

export function shouldApplyHelloProviderAction({
  pendingActionProvider = null,
  actionHandled = false,
  helloProvider = null,
} = {}) {
  if (pendingActionProvider || actionHandled) return false;
  return Boolean(helloProvider?.id && String(helloProvider.id).trim());
}
