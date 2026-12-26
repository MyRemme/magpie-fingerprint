# magpie-fingerprint 开发与运维交接

适用于 v0.5.2。安装和使用见 [README](../README.md)。从 v0.5.0 升级时无需迁移历史数据。旧记录保留当时的判定。

## 检测结论与候选分数

将鼠标移到整张结论卡、批量结果、历史记录或定时体检的结论标签与百分比上，即可查看当次判定理由。也可以按 Tab 聚焦，按 Esc 关闭。声明型号和首位候选分两行显示，方便核对日期。候选列表中的数字有单独的提示。

- **概率和分数**　例如 `72.2% · 2.333` 中，72.2% 是该候选在整个参考库内的校准相对概率，2.333 是原始排名分数，分数越高排名越靠前。只显示前十名时，概率合计可能小于 100%。结论卡显示第一名的概率。库外模型未参与比较，百分比不能证明模型身份，也不代表降级概率或样本通过率。
- **证据条件**　只有排名可评分、证据充分且首位概率达到当次门槛时，才继续比较型号。默认门槛为 50%，比较使用完整精度。显示值经四舍五入后相同而实际值偏低时，提示会说明原因。1 或 2 个有效样本只能提供初步排名，3 个有效样本才可能得到校准概率。`—` 表示无可用的校准概率，不能当作 0%。
- **判定说明**　有排名时区分型号或别名一致、日期版本、同家族异型号、跨家族不一致，以及参考库中无法唯一匹配声明的情况。具体版本规则见下文的型号与通知表。无排名时分别说明样本不足、相邻数字的变化特征异常和检测失败。定向账号路由不符时，体检批次会说明无法归入该账号的原因。
- **历史兼容**　[判定函数](../lib/detect.mjs) 将本次门槛写入 `verdict.minProbability`。[定时体检](../lib/schedule.mjs) 在批次条目中保留 `verdictContext`，[存储模块](../lib/store.mjs) 在账号和目标最近一次结果中保留 `lastVerdictContext`。有概率但缺少门槛的旧记录显示「当时的门槛未记录」。未重算旧记录，未改变评分、告警或采样条件。
- **维护与验证**　中英文说明集中于 [界面辅助函数](../ui/workbench-helpers.js)。[界面回归](../test/ui-regression.test.mjs) 新增 5 项，[调度回归](../test/schedule-regression.test.mjs) 补充自定义门槛和版本留存断言。无头 Chrome 模拟验证了结论卡、候选分数、批量、历史、定时目标与账号、键盘、深色主题和英文窄屏，另复测了采样提示。

## 采样状态提示

将鼠标移到任一已结束的采样卡片或挑战详情的标题栏，即可看到本轮的判定条件。移出即隐藏，键盘可用 Tab 聚焦状态标签、Esc 关闭。提示跟随界面语言和主题。

- 完成时解释目标是否已收齐，以及提前取满的样本为什么有效。短样本会显示实际数量、差额、最低要求和评分资格。例如 300 / 301 还差 1 个，已超过最低要求 166 个。最低数量按 SDK 0.2.2 的 `max(80, ceil(目标 × 0.55))` 展示，是否接受由 SDK 决定。升级 SDK 时须核对该公式。
- 输出受限时显示服务实际返回的结束原因。流式和普通 JSON 响应均仅保存允许的 `output_limit_reason` 代码，见 [流测试](../test/stream-regression.test.mjs)。失败及取消分别说明，只有存在单轮重试按钮时才提示重试。
- [界面测试](../test/ui-regression.test.mjs) 新增 4 项。使用模拟样本在无头 Chrome 验证悬停切换、移出隐藏、键盘操作、挑战详情、深色主题和英文窄屏布局。本次未修改样本接受规则、评分逻辑或历史数据。

## 采样判定与版本识别

相关代码位于 [工作台状态](../ui/workbench-helpers.js)、[四种协议的结束原因](../lib/stream-drain.mjs)、[型号与日期解析](../lib/models.mjs)、[评分](../lib/detect.mjs) 和 [通知](../lib/notify.mjs)。回归用例见 [版本与采样](../test/versions-regression.test.mjs)、[调度](../test/schedule-regression.test.mjs) 和 [响应流](../test/stream-regression.test.mjs)。

### 采样状态

| 显示 | 条件 |
| --- | --- |
| 采样完成 | SDK 接受，数字达到目标。提前收齐后即使 SDK 标为 `truncated`、服务随后达到输出上限，仍可参与评分 |
| 有效采样 | 目标数量未满，SDK 已接受样本，未收到上游输出受限信号 |
| 输出受限 | 采样未正常完成，且上游明确报告 `length`、`max_tokens`、`MAX_TOKENS` 或 `max_output_tokens` |
| 采样失败 / 已取消 | 其余失败场景显示错误，可用时允许单轮重测。取消任务保留已取消状态 |

上游输出恰好为 2048 Token 不能单独证明采样失败。进度卡和挑战详情共用显示规则。诊断区保留 SDK 原始状态、页面状态与输出限制标记，重试和评分仍使用原始样本。

### 型号与通知

下表适用于证据充足的校准排名。默认概率门槛为 50%。单轮初筛使用同一版本比较规则，仍标明未校准。

| 声明与指纹排名首位 | 结论 | 告警 |
| --- | --- | --- |
| 同一型号与版本 | `match` 型号一致 | 无 |
| 通用型号 → 同型号日期版本 | `match`，原因 `version_match`，展示具体版本 | 无 |
| 指定日期版本 → 同型号另一日期 | `version_mismatch` 版本差异 | 单独提醒并列出两个 ID，独立冷却 |
| 指定日期版本 → 通用型号 | `insufficient`，原因 `version_unconfirmed` | 无 |
| 同家族不同型号，如 Pro → Flash | `family_mismatch` 同家族异型号 | 型号提醒，不推断性能高低 |
| 跨家族 | `mismatch` 疑似跨家族替换 | 异常提醒 |

日期后缀支持有效的 `MMDD`、`YYYYMMDD`、`YYYY-MM-DD`。单独年份、上下文长度、无效日期和型号档位不会被当作日期移除。完整模型 ID 优先。仅有关联版本且家族唯一时以 `versionGroup` 标注，避免按排名选择声明版本。自动体检保留 `lastVerdictReason` 和预测 ID，历史记录保留当时的原始判定，未做追溯改写。

## 修复清单与维护入口

启动入口 [index.mjs](../index.mjs) 创建存储、任务管理器、调度器和回环服务。[page/app.js](../page/app.js) 负责宿主壳页，[ui/workbench.js](../ui/workbench.js) 负责工作台，[lib/server.mjs](../lib/server.mjs) 负责接口与静态模块。

| 模块 | 当前行为 | 重点代码与回归测试 |
| --- | --- | --- |
| 批量密钥 | 探测需指定一行，跨源切换清空旧值。保留末尾等号，旧式标签需主动启用。临时密钥使用新 ID，调换行序不串联历史 | [输入处理](../ui/workbench-helpers.js)、[接口测试](../test/workbench-api.test.mjs)、[界面测试](../test/ui-regression.test.mjs) |
| 模型与路由 | 按模型 ID 优先匹配，清理旧展示名。展示各样本模型和路由分布。定向路由偏差跳过账号基线与结论告警，单轮排名标明未校准 | [模型解析](../lib/models.mjs)、[判定](../lib/detect.mjs)、[检测测试](../test/detection-regression.test.mjs) |
| 自动体检 | 补测取消后不推进完成时间。持久化失败释放批次。目录失败时跳过依赖目录的目标并退避。停止调度、编辑或禁用目标后不继续执行原计划 | [调度](../lib/schedule.mjs)、[账号目录](../lib/magpie.mjs)、[调度测试](../test/schedule-regression.test.mjs) |
| 响应读取 | 非成功响应正文限制在 16 KiB 和 5 秒内，保留用户取消与超时传播 | [流处理](../lib/stream-drain.mjs)、[流测试](../test/stream-regression.test.mjs) |
| 参考库 | 关闭联网检查后只读本地。手动刷新会下载完整库，加载成功再替换缓存。离线设置不阻止用户发起模型请求 | [参考库](../lib/bank.mjs)、[检测测试](../test/detection-regression.test.mjs) |
| 协议探测 | 验证四类协议实际输出，拒绝空响应、HTML 和 SSE 错误，鉴权失败或限流时停止继续尝试 | [协议解析](../lib/probe.mjs)、[检测测试](../test/detection-regression.test.mjs) |
| 通知 | 桌面与 Webhook 分渠道确认成功。定时告警失败后退避 30 秒，之后再次检测到相同异常才重试。未读计数独立维护 | [通知](../lib/notify.mjs)、[任务](../lib/jobs.mjs)、[通知测试](../test/alerts-regression.test.mjs) |
| 历史管理 | 导出与删除遵循当前筛选，覆盖分页之外的匹配项，不含归档。删除前确认范围和数量，数量有变时返回 409 | [存储](../lib/store.mjs)、[接口测试](../test/workbench-api.test.mjs) |

## 从源码复测

在源码根目录执行以下命令。Node.js 需要 22 或以上版本，Bun 需要 1.4.4 或以上版本。Windows 下的 DPAPI 测试需要当前用户的正常会话。

```sh
bun install --frozen-lockfile
bun test test/
node docs/review-checks.mjs
npm pack --dry-run --ignore-scripts
```

- [CI 工作流](../.github/workflows/test.yml) 在 Windows、macOS 和 Linux 上运行 Bun 测试。独立复核脚本使用模拟服务和临时数据，不需要真实模型或通知凭据。
- 发布前核对 `package.json`、`page/index.html` 与 `ui/workbench.html` 的版本，检查 npm 包清单中包含 `lib`、`page`、`ui` 和入口模块。不要打包本地数据、环境变量文件、账号、历史、通知地址或工作台令牌。
- 升级或回退插件前先等检测结束。只启用一个插件实例，避免端口冲突。升级后可在工作台页脚核对版本。测试通知和真实模型会对外发送请求，进行集成验证时请使用专用测试目标。

## 数据与回退

插件数据目录下的 `targets.json` 保存目标，`state.json` 保存设置和运行状态，`results.jsonl` 保存历史。轮转归档另存。旧版本可能将带等号的密钥片段写入标签或别名，分享旧记录前请核对这些字段。Windows DPAPI 凭据绑定当前用户，换机时需要重新配置。回退代码不会撤销已写入的历史。
