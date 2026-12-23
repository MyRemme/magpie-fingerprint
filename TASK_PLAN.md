# Magpie 模型指纹检测插件 —— 任务计划书（修订版）

> 项目代号：`magpie-fingerprint`
> 目标：把 Dubias（lm.ikale.io）的模型指纹检测做成 Magpie 插件，提供**独立页面**做手动检测，并支持**自动检测**（定时/手动触发，在后台对指定渠道体检），**不经 Magpie 网关拦截或转发**，与 agent 日常流量完全隔离。

---

## 1. 背景与结论

### 1.1 lm.ikale.io 没有可调用的检测接口

已核实：`https://lm.ikale.io/` 是纯静态前端（React + Vite 打包），**没有后端检测 API**。它只支持手动粘贴回答或浏览器直连目标 API，检测算法和参考库都在客户端运行。因此“直接调用网站接口”不可行，浏览器自动化脆且慢（已否决）。

### 1.2 上游是开源 MIT 项目，且有现成 SDK

仓库：[`Ikaleio/dubias`](https://github.com/Ikaleio/dubias)（MIT）。提供：

- `lmfpd`（CLI，npm，`bin: fpd`，需 Node ≥ 22 或 Bun ≥ 1.4.4；含数字指纹检测与 `--tokenizer` 分词器探测）
- `lmfpd-sdk`（npm，`v0.2.2`，TypeScript，零依赖，需 Node ≥ 22 或 Bun ≥ 1.4.4）
- Rust / Go / Python 同功能 SDK

**决策：首版使用 `lmfpd-sdk@0.2.2`，不自己实现指纹算法。**
> **能力边界确认**：经核查 `lmfpd-sdk@0.2.2` 实际类型定义，SDK 导出 `loadDetector`、`Detector`（`analyze` / `detect`）、`generateChallenges`、`parseNumbers`、`buildRequest`、`requestSample`、`DEFAULT_DATA_URLS`，**不包含分词器探测（`--tokenizer` 仅在 `lmfpd` CLI 中提供）**。首版聚焦核心数字指纹检测，分词器探测列为后续扩展项。

### 1.3 手上的 `unified_bank.json` 与数据加载

`%USERPROFILE%\Downloads\unified_bank.json`（19.4 MB）包含 84 个模型 / 17 个家族的指纹参考（36 组 × 355 维，最小有效整数 80，推荐 3 轮；1/2/3 轮 CV 标定准确率约 76% / 85% / 89%），但**缺少 `shared_detector.bin`（约 7 MB）**，单独使用无法完成打分。

**决策：默认使用 `loadDetector()` 在线下载并缓存**（按顺序尝试 `https://lm.ikale.io/data/` 与国内镜像 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`，下载约 3.6 MB 压缩数据并缓存至 `<OS cache>/lmfpd/data.bin`，默认 `ttl` 为 86400 秒后台刷新）。
**可选离线模式**：将 `unified_bank.json` 与 `shared_detector.bin` 放入同一目录，传 `loadDetector({ source: './data' })` 即可完全离线加载（待 §9 确认是否纳入首版）。

---

## 2. 需求定义

### 2.1 首版明确要做的

1. **手动检测（主流程）**：在 Magpie 独立插件页填写 `baseUrl` / `apiKey` / `model` / 协议（及可选 `effort`）→ 点击检测 → 实时展示 3 条样本进度（状态、已收整数/期望数、`first_byte_ms`、`response_model`）→ 完成后输出 Top-N 排名、标定置信度、四态比对结论与样本诊断；支持中途干净取消，且**切换侧边栏标签页后可恢复进行中的进度**。
2. **自动检测（后台体检）**：配置一组“渠道 + 模型 + 协议”体检清单，设定周期（6h / 12h / 24h / 手动）或点“全部体检一次”，在后台串行直连检测并落盘。
3. **历史与对比**：每次检测结果持久化，页面按时间倒序展示，可对比“上次 vs 本次”，按四态规则高亮异常（区分同家族降级与跨家族替换）。
4. **结果可导出**：导出 JSON / 复制文本摘要（**严格脱敏，不含任何 API Key**）。

### 2.2 明确不做的（边界）

- ❌ **不做网关中间件式实时拦截**，也**不通过 Magpie 网关（`127.0.0.1:3425`）发体检请求**（走网关会被路由组、fallback、affinity、masking、第三方 hooks 改写或分流，导致测出的不是目标渠道真实指纹，同时还会污染 `usage:summary` 统计）。
- ❌ 不做供应商插件（不新增 provider，不侵入模型选择器）。
- ❌ 不自己实现指纹算法、不维护参考库。
- ❌ 首版不做分词器探测（`lmfpd-sdk` 不提供；v2 若需要再通过可选调用 `lmfpd` CLI 补齐）。
- ❌ 不做“模型身份证明”的宣称——结果是参考库内的封闭集合排序，页面固定展示免责声明。
- ❌ 不支持通过远程 `magpie web` 代理执行检测（依赖 `127.0.0.1` 回环服务，仅支持桌面端/本机访问）。
- ❌ 不把 API Key 写入日志、导出文件、URL 参数或前端存储（Magpie 沙盒 iframe 中 `localStorage` 本身会抛 `SecurityError`）。

---

## 3. 目标形态

### 3.1 插件架构：Magpie `page.service` 壳页 + Bun 回环工作台

```
magpie-fingerprint/
├── package.json           # 声明 main + magpie.page（含 page.icon、page.service）+ magpie.options
├── index.mjs              # Bun 插件宿主入口：export default { id, async server(_input, options) }
├── page/                  # Magpie 沙盒壳页（运行在 connect-src 'none' iframe 中）
│   ├── index.html         # 读取主题/语言/端口/配置，提供「进入工作台」与端口/选项设置
│   ├── app.js             # 通过 _magpie/bridge.js 获取 window.magpie.service 并导航跳转
│   ├── style.css
│   └── icon.svg           # magpie.page.icon 指向此文件（非顶层 magpie.icon）
├── ui/                    # 由 Bun 回环服务自渲染的工作台静态资源（同源 fetch + SSE）
│   ├── workbench.html
│   ├── workbench.js
│   └── workbench.css
├── lib/
│   ├── server.mjs         # Bun.serve 回环 HTTP + SSE + Host/Origin/Token 安全校验
│   ├── detect.mjs         # 封装 lmfpd-sdk、总超时兜底、协议探测、四态比对逻辑
│   ├── jobs.mjs           # 任务状态机（手动/定时隔离、AbortController 管理、切页重连快照）
│   ├── store.mjs          # targets.json / results.jsonl（含轮转）/ state.json 持久化
│   ├── secrets.mjs        # 凭据管理（env 引用 + Windows DPAPI / 凭据库封装）
│   └── schedule.mjs       # 基于 lastRunAt 的周期调度器（串行、抖动、防重载重复注册）
├── docs/
│   └── feasibility.md     # 阶段 0 实测结论
└── data/                  # 可选：离线参考库（unified_bank.json + shared_detector.bin）
```

### 3.2 为什么采用 `magpie.page.service` 导航模式（修正原方案通信设计）

经对照本机 Magpie `0.1.6343` 及已安装插件实测，已明确两条硬约束：
1. Magpie 插件页运行在 `sandbox="allow-scripts"` 且 `CSP: connect-src 'none'` 的 iframe 中，**页面直接 `fetch("127.0.0.1:<port>")` 必然被拦**；
2. `magpie.read()` 的 scope 由宿主硬编码白名单控制，**不支持自定义 read 接口**。

本机已安装的官方插件 `@magpie-community/gateway-nowledge-mem` 给出了 Magpie 现成且受支持的官方通信模式：
- `package.json` 同时声明 `"main": "./index.mjs"` 与：
  ```json
  "magpie": {
    "options": { "port": 3481 },
    "page": {
      "title": "Model Fingerprint",
      "titles": { "zh": "模型指纹检测" },
      "file": "page/index.html",
      "icon": "page/icon.svg",
      "service": { "port": 3481, "option": "port" }
    }
  }
  ```
  > 端口默认 `3481`（避开 `gateway-nowledge-mem` 的 `3479`），并可通过 `magpie.options.port` 修改。
- Bun 侧通过 `server(_input, options)` 起 `Bun.serve({ hostname: "127.0.0.1", port })`；
- 沙盒壳页 `page/index.html` 在 `await magpie.ready` 完成主题/语言/配置初始化后，通过 `window.magpie.service` 拿到回环地址，用 `location.assign(...)` 将 iframe 导航至 Bun 渲染的工作台页面（携带 `lang` 与 `theme=dark|light` 参数），从而脱离 `connect-src 'none'` 限制，以同源 `fetch` + SSE 完成检测、实时进度、取消与历史管理；工作台内提供“返回插件设置”按钮（`history.back()`）回到壳页修改端口等 Magpie 选项。

**阶段 0 真正的 P0 待验证项**：
`gateway-nowledge-mem` 同时声明了 `magpie.hooks`，由 gateway hook 触发 Bun 插件宿主启动。本插件**没有 `hooks` 也没有 `auth`**，必须在阶段 0 实测 Magpie `0.1.6343` 下：
1. 仅声明 `"main"` + `"magpie.page.service"` 是否会自动拉起 `magpie-bun` 并调用 `server(_input, options)`；
2. 若不自动拉起，需验证最小触发方式（如极简无副作用的生命周期入口，或评估降级方案）及插件禁用/重载时的端口回收行为。

### 3.3 本机可参考模板

- **壳页与桥接**：`%USERPROFILE%\.config\magpie\plugins\node_modules\@magpie-community\page-usage\`（`magpie.ready`、`magpie.onTheme`、`magpie.options`、`package.json` 的 `magpie.page` 结构）
- **`page.service` + 回环安全**：`%USERPROFILE%\.config\magpie\plugins\node_modules\@magpie-community\gateway-nowledge-mem\`（`service.mjs` 的 `server()` 入口、`Host`/`Origin`/`TOKEN` 防护、宿主重启后的单次 `reauth` 机制、`page/settings.js` 的 `window.magpie.service` 跳转）

---

## 4. 技术方案

### 4.1 检测调用（核心）

```js
import { loadDetector } from 'lmfpd-sdk'

const detector = await loadDetector() // 首次下载 ~3.6 MB 并缓存；之后秒开

// SDK 的 timeout 仅覆盖首字节（TTFB）或整包 JSON，需叠加整轮总超时兜底流式半途卡死
const ctrl = new AbortController()
const hardTimer = setTimeout(() => ctrl.abort(new Error('round_timeout')), totalTimeoutMs)

try {
  const result = await detector.detect(
    {
      baseUrl: 'https://api.example.com/v1',
      apiKey:  'sk-xxx',
      model:   'deepseek-v4-pro',
      api:     'chat_completions', // 'responses' | 'chat_completions' | 'messages' | 'gemini'
      effort:  undefined,          // 可选；如 Anthropic Messages 传 'none' 关闭 thinking
      count:   3,                  // 1–3，3 条有效回复才有标定置信度
      parallel: 3,
      stream:  true,
      strict:  false,
      timeout: 120,                // 秒（首字节/整包响应超时）
    },
    {
      signal: ctrl.signal,
      onSample: (i, sample) => {
        // sample.state: queued | waiting | streaming | complete | truncated | failed | cancelled
        // 同时收集 sample.count / sample.expected_count / sample.first_byte_ms / sample.response_model / sample.error
      },
    }
  )
} finally {
  clearTimeout(hardTimer)
}
```

**关键要点**：
- `detect()` 仅在配置非法时抛异常；网络/鉴权/上游错误走 `result.error` 与 `result.samples[i].error`，必须逐条检查。
- `analysis.decision` 有 **4 种**独立值：`scored`（3 条有效且有标定置信度）、`partial`（1–2 条有效，无标定置信度）、`unscorable`（有效样本不足无法打分）、`not_model`（序列统计特征不像大模型，对应 `analysis.sequence.model_like === false`）。UI 必须把 `not_model` 与 `unscorable` 区分展示。
- 充分利用 `analysis.evidence.insufficient`、`sample.response_model` 与 `sample.first_byte_ms` 作为辅助诊断信号。

### 4.2 声称 vs 实测判定逻辑（四态 + 库外识别）

为避免“同家族降级漏报”和“库外模型误报”，采用以下判定顺序：

1. **非模型输出 (`not_model`)**：`analysis.decision === 'not_model'` → 高亮警告“输出统计特征异常（疑似非大模型/脚本伪造）”。
2. **证据不足 / 不可判定**：`analysis.decision !== 'scored'`，或 `analysis.evidence?.insufficient === true`，或 `analysis.probability == null || analysis.probability < 0.50`（阈值可配置）→ 标记“证据不足 / 不可判定”，展示 Top-N 供参考但不告警。
3. **库外模型识别（Out-of-Set）**：将用户填写的模型名做大小写/分隔符/常见前缀别名归一化（如 `claude-opus-4.5` ↔ `claude-opus-4-5`、`vendor/model` 去前缀），检查是否存在于本次参考库候选集合（`analysis.results` 或参考库模型清单）中。若**不在参考库内** → 标记“库外模型（不在当前 84 模型参考库中，以下仅展示最接近模型）”，不直接报掺假。
4. **库内模型比对**：
   - 归一化后匹配 `analysis.prediction` → **一致 ✅**
   - 型号不匹配，但所属家族匹配 `analysis.family_prediction`（如声称 `deepseek-v4-pro` 实测 `deepseek-v4-flash`，或 Opus 实测 Haiku）→ **同家族异型号（疑似降级/变体）⚠️**
   - 家族亦不匹配 → **跨家族不一致（疑似替换）🚨**
5. **辅助比对**：若上游响应体返回了 `sample.response_model` 且与填写的 `model` 明显不一致，在诊断区额外标出。

### 4.3 后台任务状态机与生命周期

- **状态归 Bun 侧持有**：在 `lib/jobs.mjs` 维护当前运行中的手动任务（`manualJob`）与自动体检任务（`autoJob`），彼此独立、各自持独立 `AbortController`（取消手动检测不会误杀定时体检，反之亦然）。
- **切页不丢进度**：工作台打开时先 `GET /api/jobs/current` 拉取当前快照，再连接 `GET /api/events`（SSE）持续接收增量进度；即使 Magpie 销毁重建 iframe，切回后也能无缝恢复进度条与取消按钮。
- **幂等启动与热重载清理**：模块级持有 `running` server 与 scheduler 句柄；`server()` 再次被调用时更新 `pluginOptions`，如端口变化或插件停用/卸载时干净关闭旧 `Bun.serve` 与定时器，防止 `EADDRINUSE` 与双倍定时触发。

### 4.4 本地回环服务安全基线（必做）

参考 `gateway-nowledge-mem/service.mjs`，所有回环服务端点强制执行：
1. 仅绑定 `127.0.0.1`（绝不监听 `0.0.0.0`）。
2. **防 DNS Rebinding**：严格校验 `Host` 头，仅放行 `127.0.0.1:<port>` 与 `localhost:<port>`，其余直接 `403`。
3. **防跨站 CSRF / 数据窃取**：
   - 校验 `Origin` 头（仅放行 `null`——即沙盒 iframe 发出的请求——或同源 `http://127.0.0.1:<port>` / `http://localhost:<port>`），绝不返回 `Access-Control-Allow-Origin: *`。
   - 进程启动时生成 32 字节高熵随机 `TOKEN`，注入工作台 HTML `<meta>`，所有 `POST`/`DELETE` 与敏感 `GET` 端点校验自定义请求头 `x-fp-token`（使用 `crypto.timingSafeEqual`）。
   - 宿主重启导致 `TOKEN` 变化时，前端捕获 `403` 自动执行单次 `reauth` 重载工作台重新取新 Token（限制最多一次，防死循环）。
4. **防 SSRF / 凭证泄漏**：校验表单提交的 `baseUrl` 必须是合法 `http:`/`https:` URL，禁止 URL 中内嵌 `username:password@`。

### 4.5 自动检测（旁路定时体检）

- **默认关闭**，需用户显式开启。
- **持久化到期调度**：在 `state.json` 记录每个 target 的 `lastRunAt`；调度器每隔 1 分钟检查一次 `now - lastRunAt >= intervalMs`，避免单纯 `setInterval` 在重启或系统休眠唤醒后丢轮次。
- **严格直连隔离**：直接对目标 `baseUrl` 发起 SDK 请求，不经过 Magpie 网关。
- 周期可选：`6h` / `12h` / `24h` / `手动`；并发固定 `1`；每个 target 之间加 `2–5s` 随机抖动；单次失败不无限重试（记录失败原因，等待下一周期或手动重试）。

### 4.6 数据持久化与 API Key 存储

数据目录：`~/.config/magpie/fingerprint/`

```
~/.config/magpie/fingerprint/
├── targets.json     # 体检清单（id, alias, baseUrl, model, api, effort, authRef, enabled, intervalHours）
├── state.json       # 调度状态（各 target 的 lastRunAt、上次状态）
└── results.jsonl    # 检测历史（单行 JSON；超过 1000 条或 10 MB 自动轮转归档，绝不含 key）
```

**API Key 管理策略（彻底弃用“走网关方案”与硬编码密钥的伪加密）**：
1. **单次手动检测**：默认仅在内存中用于本次请求，不落盘。
2. **体检清单持久化密钥**（二选一，按目标配置）：
   - **环境变量引用（推荐，零明文落盘）**：`targets.json` 只存 `apiKeyEnv`（如 `MY_DEEPSEEK_KEY`），Bun 侧运行时读取 `process.env[apiKeyEnv]`；
   - **系统凭据库存储**：Windows 下通过 DPAPI（`ProtectedData`）加密存储于当前用户上下文，或写入系统 Credential Manager，不把加密密钥硬编码在插件源码中。

### 4.7 页面设计

单页工作台（随壳页同步明暗主题与 `zh`/`en` 语言），三块区域：
1. **检测表单**：`baseUrl`、`apiKey`（密码框，默认不保存）、`model`、协议下拉（`responses` / `chat_completions` / `messages` / `gemini`）、可选 `effort`、样本数（默认 3）、超时；`[自动探测协议] [开始检测] [取消]`。
2. **实时结果区**：
   - 3 条样本进度条（状态、已收整数 / 期望数、首字节耗时 `first_byte_ms`、`response_model`）
   - 四态结论横幅（一致 ✅ / 同家族异型号 ⚠️ / 跨家族不一致 🚨 / 证据不足或库外模型 ℹ️ / 非模型输出 ⛔）
   - Top-N 排名表（模型名、家族、得分、标定置信度）
   - 诊断折叠区（每条样本有效整数数、是否达 80 下限、截断/报错详情）
   - **固定免责声明**：“结果是参考库内的封闭集合排序，不是模型身份证明。”
3. **体检清单 & 历史记录**：体检清单增删改、周期开关、“全部体检一次”；历史列表支持来源筛选（手动/自动）、上次 vs 本次对比、导出脱敏 JSON / 复制摘要。

### 4.8 协议支持与轻量自动探测

- 支持 `lmfpd-sdk@0.2.2` 全部 4 种协议：`responses`、`chat_completions`、`messages`、`gemini`。
- **自动探测协议**：按常见特征排序依次尝试（结合较短首字节超时与 `stream: true`）；HTTP 400/404/405 快速跳过，一旦某协议成功收到首包数据即立即中止或直接将本次结果复用为正式检测的第 1 条样本，避免浪费完整 300 个整数的输出额度。

---

## 5. 实施阶段

### 阶段 0：可行性验证（0.5 天）—— **必须先做**

目标：实测 Magpie `0.1.6343` 下 `magpie.page.service` 完整闭环。

1. **宿主拉起验证（P0）**：编写最小插件（仅 `main` + `magpie.page.service`，无 `hooks`/`auth`），用 `magpie plugin add` 安装，实测是否自动启动 `magpie-bun` 并调用 `server(_input, options)`。若不自动拉起，验证最小合规触发方式并记录限制。
2. **导航与 SSE 验证**：壳页 `await magpie.ready` → 跳转 `window.magpie.service` → 同源 `fetch` + SSE 流式推送 → `history.back()` 返回壳页。
3. **生命周期验证**：修改 `options.port`、关闭/重新启用插件，确认监听端口与定时器能干净释放。

**产出**：`docs/feasibility.md`（含实测结论与截图）。

### 阶段 1：项目骨架与安全基线（0.5 天）

- `package.json` 声明 `main`、`magpie.page`（含 `page.icon`、`page.service`）、`magpie.options`；安装 `lmfpd-sdk@0.2.2`。
- 搭建壳页（参照 `page-usage`）与 `lib/server.mjs` 回环服务安全层（`Host`/`Origin`/`x-fp-token` + `reauth`）。
- **验收**：页面出现在侧边栏，主题与中英文正常，跨站 `Origin` 或无 Token 请求一律 `403`。

### 阶段 2：手动检测闭环与任务状态机（2 天）

- `lib/detect.mjs`：封装 `loadDetector` + `detect`（4 种协议 + `effort` + 总超时兜底 + `onSample` + `signal`）与轻量协议探测。
- `lib/jobs.mjs`：服务端任务状态机 + SSE 推送 + 切页重连恢复。
- 工作台表单、实时 3 条进度条、取消按钮与结果渲染。
- **验收**：真实 Key 跑通 3 条样本，排名/置信度/`first_byte_ms`/`response_model` 正常；切走标签页再切回进度仍在；中途取消无残留请求。

### 阶段 3：四态判定与告警（1 天）

- 实现 §4.2 完整判定逻辑（`not_model` / 证据不足 / 库外模型 / 一致 / 同家族异型号 / 跨家族不一致）与模型名归一化。
- **验收**：分别用“填对模型、同家族填错（如 Pro vs Flash）、跨家族填错、填库外模型名、低置信度/样本不足” 5 组用例验证展示无误报漏报。

### 阶段 4：持久化、凭据安全与历史对比（1.5 天）

- `lib/store.mjs`：`targets.json`、`state.json`、`results.jsonl`（含轮转上限）。
- `lib/secrets.mjs`：环境变量引用 + Windows DPAPI 加密存储。
- 页面历史列表、上次 vs 本次对比、脱敏导出 JSON / 复制摘要。
- **验收**：重启 Magpie 后历史与清单仍在；导出文件与日志中零 API Key 残留。

### 阶段 5：后台自动检测（1.5 天）

- `lib/schedule.mjs`：基于 `lastRunAt` 的到期检查、串行执行、2–5s 抖动、与手动任务隔离。
- 页面体检清单管理、开关、周期配置、“全部体检一次”。
- **验收**：开启后按周期触发写入 `results.jsonl`；关闭或停用插件后无残留定时器。

### 阶段 6：打磨、错误处理与文档（1 天）

- 错误态全覆盖：缺 Key、URL 非法、模型不存在、首字节超时、流式卡死总超时、全部样本失败、额度不足、端口被占用、服务未启动提示。
- 中英文案同步、固定免责声明、`README.md`（明确桌面端限制与安全说明）。

**总工期：约 8 个工作日**

---

## 6. 验收标准

| # | 标准 | 判定方式 |
|---|---|---|
| 1 | 插件出现在 Magpie 侧边栏，主题跟随明暗切换，支持中英文 | 肉眼验证 |
| 2 | 手动检测跑通，实时展示 3 样本进度、Top-N 排名、标定置信度与诊断 | 真实 Key 实测 |
| 3 | 检测中切走侧边栏再切回，进度可恢复；中途取消后无残留请求 | 操作 + 抓包/日志 |
| 4 | 四态比对准确：同家族降级标 ⚠️、跨家族替换标 🚨、库外模型标 ℹ️、非模型标 ⛔ | 5 类用例验证 |
| 5 | 回环服务拒绝非法 `Host`、外部 `Origin` 与无/错 `x-fp-token` 请求 | `curl`/脚本验证返回 403 |
| 6 | 结果与体检清单持久化，重启不丢；导出 JSON 与日志不含任何 API Key | 重启 + 检索文件 |
| 7 | 自动检测按周期直连执行，不污染 Magpie 网关统计；关闭/停用插件后端口与定时器干净释放 | 周期实测 + 端口检查 |
| 8 | *(条件验收：若 §9 确认启用离线模式)* 断网下 `source: './data'` 正常加载打分 | 断网实测（需补齐 `shared_detector.bin`） |

---

## 7. 工作量与产出

| 阶段 | 内容 | 工期 |
|---|---|---|
| 0 | 可行性验证（`page.service` 宿主拉起与生命周期） | 0.5 d |
| 1 | 项目骨架 + 回环服务安全基线 | 0.5 d |
| 2 | 手动检测闭环 + 服务端任务状态机 + 协议探测 | 2 d |
| 3 | 四态判定 + 库外识别 + 告警 | 1 d |
| 4 | 持久化 + DPAPI/env 凭据安全 + 历史对比 | 1.5 d |
| 5 | 后台自动检测（`lastRunAt` 调度） | 1.5 d |
| 6 | 错误态打磨、i18n 与文档 | 1 d |
| | **合计** | **8 d** |

**产出物**：可 `magpie plugin add` 安装的本地插件目录 + `docs/feasibility.md` + `README.md`。

---

## 8. 风险与对策

| # | 风险 | 影响 | 对策 |
|---|---|---|---|
| **R1** | 无 `hooks`/`auth` 时 Magpie `0.1.6343` 不自动拉起 `magpie-bun` 执行 `server()` | 高：影响入口形态 | 阶段 0 第一优先级实测，验证最小合规触发方式并留存报告 |
| **R2** | 本地回环服务遭恶意网页 CSRF / DNS Rebinding / SSRF 利用 | 高 | 强制 `127.0.0.1` + `Host` 校验 + `Origin` 校验 + 随机 `x-fp-token` + URL 校验 |
| **R3** | 思考/推理模型耗时长导致首字节或流式超时 | 中 | 暴露 `effort` 参数（支持关闭 thinking）；叠加整轮总超时兜底 |
| **R4** | 封闭集合导致库外模型误报“不一致”或同家族降级漏报 | 中 | 实施四态判定 + 库外模型前置检查 + `evidence.insufficient` 与置信度阈值门控 |
| **R5** | 自动检测消耗上游额度 | 中 | 默认关闭、串行、周期 ≥ 6h、单次最多 3 请求、失败不盲目重试 |
| **R6** | `unified_bank.json` 缺 `shared_detector.bin` 导致离线不可用 | 低 | 默认在线下载缓存；确认需要离线时从上游 `lmfpd-data` 补齐两文件 |
| **R7** | API Key 泄漏 | 高 | 手动检测默认不落盘；定时清单走 `apiKeyEnv` 或 Windows DPAPI；日志/导出严格脱敏 |
| **R8** | 远程 `magpie web` 无法访问 `127.0.0.1` 回环服务 | 低 | 文档与页面明确提示仅支持桌面端/本机访问 |

---

## 9. 待确认事项

1. **是否需要首版支持离线模式**：默认在线下载缓存（推荐，零维护）；若需完全离线，请确认并先补齐 `shared_detector.bin`。
2. **体检清单的密钥偏好**：优先只用环境变量引用（`apiKeyEnv`，最安全简单），还是需要同时支持在页面里加密保存 Key（Windows DPAPI）？
3. **自动检测粒度**：按“渠道 + 指定模型”清单逐项体检（推荐，目标明确且可控成本），还是其他组织方式？
4. **首版是否确认不做分词器探测**：`lmfpd-sdk` 不提供该能力，若一定要在首版加入，需改为调用 `lmfpd` CLI 并额外增加 0.5–1 天工期。
5. **不一致时的动作**：只告警记录，不自动禁用 Magpie 渠道账号（强烈建议保持只告警）。

---

## 10. 附：关键事实速查（已核实）

- 上游仓库：`https://github.com/Ikaleio/dubias`（MIT）
- SDK：`lmfpd-sdk@0.2.2`（零依赖，需 Node ≥ 22 或 Bun ≥ 1.4.4；**不含分词器探测**）
- 支持协议：`responses` | `chat_completions` | `messages` | `gemini`（4 种）
- `analysis.decision`：`scored` | `partial` | `unscorable` | `not_model`（4 种）
- CLI 调试参考：`npx lmfpd@latest -b <baseurl> -k <key> -m <model> --json`
- 参考库：84 模型 / 17 家族，355 维，最少 80 个有效整数；1/2/3 轮 CV 标定准确率 76% / 85% / 89%
- 本机 Magpie：`0.1.6343`，网关 `127.0.0.1:3425`，配置目录 `%USERPROFILE%\.config\magpie`
- 本机运行时：Node `v24.20.0`；Magpie 内置 Bun 已就绪并运行中（`%USERPROFILE%\.cache\magpie\bun\1.4.5\magpie-bun.exe`，v1.4.5，满足 SDK `>=1.4.4` 要求）
