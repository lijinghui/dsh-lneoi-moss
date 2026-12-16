# lneoi-moss（dsh-lneoi-moss）

> 依据 DeepSeek Harness 团队《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31）
> 与开源原型 <https://github.com/deepseek-ai/dsh-superagent-prototype> 的概念实现。
> 个人自用插件，**不发布到插件市场**；安装方式：`plugin_manager install_bundle` 指向本目录，或在 DSH「Plugins → Add plugin」添加本目录。
> 当前版本：**v0.3.0**。已安装到 desktop profile（`link:` + bundle），默认 `mode=observe`；
> 一条真实工单已派到前端 Worker 会话并回报（见下方「真实验收」）。

## 它是什么

主 AI 是 **Router（控制面）**，前端 / 验收 / Apache Hop / 后端 四个智能体是 **Worker（执行面）**。
lneoi-moss 只负责协调与治理：谁能接活、工单/授权/状态、幂等、调度、峰谷暂停、报告与人工注意力；
领域能力仍留在各 Worker 自己的插件（规则、技能、经验库）里，不复制进 lneoi-moss。

```
Trigger（当前对话 / 工作群 @ / 待办队列 / 定时任务）
  → Gate（explicit / inferred / not admitted）
  → Eval / Decision（observe：推断型只记录 would accept；auto：按规则自动接）
  → Ticket（Mandate：谁授权的、能做什么、规则版本）
  → Assignment（pending → Watchdog 谷期 launch → running → ended）
  → Worker 持久会话（frontend / acceptance / hop / backend）
  → Report（progress / waiting / ready / blocked / failed / dropped + findings + question）
  → Outbox（ack / result / attention / progress）→ Router 会话 / 观测面板

验收 → 修复 → 复验：
  acceptance ready + findings → finding Trigger（observe 记录 / auto 派修复单）
  → 修复单 ready → 自动给验收工单投 retest Input（同一 Mandate 复验）
  → fixRound 超过 maxFixRounds（默认 3）→ 停 person/blocked + attention
```

## Worker 角色

| worker | 负责 | Worker 会话标题 | 能力来源（原样保留） |
|---|---|---|---|
| `frontend` | ts-erp4 前端页面/组件 | `lneoi-moss · 前端 AI` | dsh-ts-erp4-frontend |
| `acceptance` | 黑盒验收 | `lneoi-moss · 验收 AI` | dsh-lneoi-erp4-acceptance |
| `hop` | Apache Hop 管道/工作流/报表 | `lneoi-moss · Hop AI` | dsh-hop |
| `backend` | ts-erp4 后端接口/SQL/菜单权限 | `lneoi-moss · 后端 AI` | dsh-lneoi-erp4-backend |

一个角色同一时间只跑一个 Assignment（`worker_busy` 的排队），Worker 会话按角色持久复用（`get`/`resume`）。

## 工具

| 工具 | 用途 |
|---|---|
| `moss_read` | `overview / candidates / tickets / ticket / decisions / outbox / health` |
| `moss_route` | Router 批量决定：`accept`（可带 `parentTicketId` 建修复单）/ `ignore` / `stop` |
| `moss_trigger` | 手动补录 Trigger（当前对话、待办、定时、工作群已由 Source 自动记录，一般不需要） |
| `moss_report` | Worker 回报：`progress / waiting / ready / blocked / failed / dropped`，可带 `question` 与验收 `findings` |
| `moss_ack` | Worker 确认收到 Assignment |

## 斜杠指令 `/moss`

在任意会话（包括 `session-9d5e50ad` 这种普通会话）的输入框里直接输入 `/moss` 即可，**不经过主 AI 模型回合**，
由指令 handler 直接创建 Trigger 并 accept 成工单（人类指令=显式授权），随后 Watchdog 交给对应 Worker：

| 指令 | 作用 |
|---|---|
| `/moss 前端 给采购订单列表加导出按钮` | 建单并派给 frontend（也可用 后端 / 验收 / hop / 报表 等别名） |
| `/moss 给后端接口加导出字段` | 不写 worker 时按 Policy 关键词推断 Worker（更具体的后端规则优先） |
| `/moss fix tkt-1 后端 修复导出接口缺陷` | 给某个验收工单建修复单（父子关联，计入 fixRound） |
| `/moss stop tkt-3 用户取消` | 停止一个工单 |
| `/moss` 或 `/moss status` | 查看模式、统计、待人工列表（不建单） |
| `/moss help` | 用法 |

说明：指令创建工单的线程仍是 `chat:<当前会话id>`，所以之后的普通消息（例如 Worker 提问后的回答、或带 `tkt-N` 的消息）
会按 follow-up 继续到对应工单；`/moss` 本身用 `forceNew`，不会被同线程里等人的工单误吞成 follow-up。

## 需要人决定时的自动提醒

- Worker 用 `moss_report(status="blocked"|"failed", question="…")` 报阻塞时，工单进入 `person/answer` 等阶段，
  outbox 生成 `attention`；插件每 `notifyMs`（默认 2000ms）扫描未投递的 attention，
  通过 `agent.followup()` 唤醒目标主会话（优先 `ticket.threadId` 的 `chat:<sessionId>`，否则最近主会话
  `state.sources.lastChatSessionId`），由主 AI 用一两句话转告用户。
- 主会话不在线时保留 queued，下次扫描重试；投递成功标记 `delivered`，不会重复提醒。
- 提醒消息 source kind 是 `lneoi-moss-notice`：不会被 chat Source 当人类请求，也不显示为 Worker 派工气泡。
- 配置：`notifyAttention`（默认 true）、`notifyMs`（默认 2000）。

## 自动派工

- 显式聊天消息（主会话 / 工作群里 @ 的 user 消息）命中 Policy 规则时，lneoi-moss 会**直接建单并派给对应 Worker**，
  不再等 Router 调 `moss_route`。插件配置 `autoDispatchChat` 默认 `true`，设为 `false` 可关掉。
- 疑问/咨询句（以 `?`/`？` 结尾，或含「为什么/怎么/如何/能不能/是不是/有没有/请问」等）即使命中关键词也**不自动派工**，只留候选。
- 自动派工后，下一次主 AI `agent/pre-step` 会注入一段「【lneoi-moss · 已自动派工】」上下文，
  告知主 AI 工单号/Worker，并要求只确认派工、不要重复实现同一个任务。
- 未命中规则的聊天消息仍留在 candidates，由主 AI（Router）研判后 `moss_route`。
- `/moss <任务>` 未写 Worker 且关键词规则未命中时，会用宿主默认模型从 6 个 Worker 中分类选择
  （配置 `workerRouterTimeoutMs`，默认 20000ms）；模型不可用或解析失败时**不再报错丢消息**，
  任务会保存为候选并提示用户重新指定 Worker。
- 配置：`autoDispatchChat`（默认 true）、`workerRouterTimeoutMs`（默认 20000）。

## Worker 会话的工具与权限

- DSH 的 Agent 预设（`standard`）提供的 `read / write / edit / pwsh / glob / grep / skill / web / subagent` 等工具是
  **scoped 插件**，必须由创建方在 `agents.create` / `agents.resume` 的 `setup` 回调里调用
  `agentPresets.mount(agentCtx, presetId)` 才会挂到该会话；只在 `meta.agentPreset` 里写 `standard` 不会生效。
- lneoi-moss 的 Executor 现在创建/恢复 Worker 时都会挂预设，所以 Worker 与主 AI 一样拥有这些编码工具；
  Host 层插件工具（backend_* / frontend_* / hop_* / rule_hub / mysql_* / chrome / snowflake_gate …）仍然都可用。
- Worker 会话权限预设默认 `danger-full-access`（配置 `workerPermissionPreset`；设为空串则保留 DSH 默认），
  与用户主会话同档；不再因为 workspace-write 或审批弹框卡住无人值守的 Worker。
- 修复前已存在的 Worker 会话不需要删除：下次派工/恢复时会重新挂载预设并设置权限。

## 观测面板（只读）

- `GET /plugins/lneoi-moss/` → HTML 面板（每 4 秒刷新）
- `GET /plugins/lneoi-moss/data` → JSON：overview / tickets / decisions（含 wouldAccept）/ triggers / outbox / health / workerProgress
- 浏览器里需 DSH 自身会话鉴权（未带凭证的外部请求返回 401）。
- **DSH 会话头部任务追踪胶囊**：会话标题行右侧（「峰谷进度」胶囊旁）显示 `moss 待人工 N` / `moss 运行中 N` / `moss 空闲`；点击展开浮层，显示 open/待人工/进行中/待派工/候选计数、进行中工单的实时进度、待人工报告摘要与其他开放工单。浮层右上角可点「整页面板 ↗」（打开左侧 `lneoi-moss` 面板）或「图谱 ↗」。客户端文件 `client.js` 每 5 秒只读轮询 `/plugins/lneoi-moss/data`，不写任何状态。

## 实时进度与主对话通知

### 会话日志进度（不依赖 Worker 主动汇报）

- `lib/worker-progress.js` 只读 `$DSH_HOME/sessions/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd`，按 zstd 魔数逐帧解压；只读取日志尾部（默认 2 MiB），以 `mtime + size` 缓存，文件未变化时不重复解压。
- 按当前 Assignment 的派工消息或 `startedAt` 截取事件，避免一个角色复用会话时把上一张工单的活动算进来。日志缺失、半行、尾部帧不完整都安全降级，不改变工单状态。
- 面板在「待人工」之后、「工单表」之前显示「实时进度」：当前阶段、最近工具动作、助手摘要（最多 220 字）、最后活跃时间，以及已发出但未返回的工具调用。`latestReport` 和工单表里的「最近报告」继续保留。
- `/data` 的 `workerProgress` 与 `moss_read(action="ticket")` 使用同一份进度摘要。

### 主动 progress 与自动里程碑

- 派工提示词要求 Worker 只在关键阶段低频调用 `moss_report(status="progress")`：开始执行、文档/计划完成、开始长审查或改代码、测试完成后；summary 写「当前进展 + 下一步」，不要求逐条命令汇报。
- `engine.report(status="progress")` 生成 `kind="progress"` outbox；通知器把它投递到工单对应的 `chat:<sessionId>`，消息为「【lneoi-moss · 进度】tkt-x …」，由主 AI 简短转告用户。其它线程不支持时跳过，主会话离线保留 queued。
- 会话日志还会自动生成里程碑：开始执行、编写文档/计划、编辑代码、运行测试、Kimi 审查、整理方案，以及连续 5 分钟无新活动。普通检索、ready/blocked 继续使用原有 result/attention，不重复制造 progress。
- 低噪音策略：同一工单只保留最新 queued；同一摘要不重复；不同摘要默认最短间隔 30 秒；过期的旧进度标为 `suppressed`。自动里程碑不写 `latestReport`；通知投递不改变 Assignment / 工单阶段。Worker 主动 progress 只更新报告与 outbox，不结束 Assignment。

### 配置与关闭

| 配置 | 默认 | 作用 |
|---|---|---|
| `liveProgress` | `true` | 面板日志进度与自动里程碑；设为 `false` 后不再读取日志，主动 `moss_report(progress)` 仍可投递 |
| `progressNotice` | `true` | 是否向主会话投递 progress 与自动里程碑；设为 `false` 后只保留面板和 outbox 记录 |
| `resultNotice` | `true` | 是否向主会话投递交付（ready）结果；同工单只投最新一条 queued，旧条目与已结束/非 chat 线程的旧结果 suppressed |
| `progressNoticeMinMs` | `30000` | 同一工单不同摘要的最短通知间隔 |
| `progressIdleMs` | `300000` | 连续无新活动多久提醒一次 |
| `progressLogTailBytes` | `2097152` | 单次读取日志尾部上限；`mtime/size` 缓存仍生效 |

`notifyAttention` 继续独立控制需要用户决定的 attention 提醒，不影响 progress 开关。

### 交付结果通知（result）

- Worker `moss_report(ticketId, status="ready", summary=…)` 会写一条 `kind="result"` outbox；通知器把它投递到工单对应的 `chat:<sessionId>`，消息为「【lneoi-moss · 交付】tkt-x 《标题》」，主 AI 收到后把交付结果与产物路径转告用户（摘要最多 3000 字，文件路径保留）。
- 同工单只保留最新一条 queued result，旧条目标为 `suppressed`；已结束（ended/stopped）或非 chat 线程的旧结果直接 `suppressed`，不补发。主会话离线时保留 queued，下次 tick 再投。
- 同一摘要指纹已投递过一次后不再重复；投递不改变工单阶段或 Assignment。`resultNotice=false` 可关闭投递（outbox 仍保留记录）。

## 模块

| 文件 | 职责 |
|---|---|
| `client.js` | Web 客户端半边：在 `conversation.session.header.actions` 注册顶部任务追踪胶囊与浮层（`dsh.client` / `./client`） |
| `lib/engine.js` | 纯逻辑内核：Trigger/Gate/Decision/Mandate/Ticket/Assignment/Report/Outbox、findings/父子工单/复验/fixRound、follow-up/resume/stop/requeue/worker 记录、`forceNew` |
| `lib/commands.js` | 人类斜杠指令 `/moss` 的解析与 handler |
| `lib/policy.js` | 默认 Policy `moss-1`：allowedSenders、mode=observe、4 个 Worker 规则 + acceptance-fix-loop、maxFixRounds=3 |
| `lib/store.js` | JSON 原子写（`$DSH_HOME/lneoi-moss/state.json`） |
| `lib/sources.js` | Source：当前对话（session/event 的 user/message）、工作群（groupSessionIds，inferred observe）、待办（todo-queue state.json 只读）、定时（schedule catalog/history 只读） |
| `lib/pause.js` | 只读 dsh-tariff-gate 状态文件作为 Pause Gate（新鲜度/stale/半写容错；插件里优先用 `tariffGate` 服务） |
| `lib/watchdog.js` | periodic pass：峰期不派新工单；谷期把 pending 交给 Executor；同角色串行；派发失败 → person/failed |
| `lib/executor.js` | 创建/复用 4 个持久 Worker 会话（带默认模型 agentOptions）、标题、派工消息（producer 消息）、tariff defer、恢复说明 |
| `lib/worker-progress.js` | 多帧 zstd 日志尾部解析、当前 Assignment 切片、mtime/size 缓存、工具与助手进度摘要 |
| `lib/notifier.js` | attention 与 progress 主会话投递、同工单合并、去重节流、自动里程碑、离线 queued |
| `lib/page.js` | 只读面板 HTML / JSON / 路由注册 |
| `index.js` | Cordis 插件入口：注册工具、prompt 提示、Source 监听、Watchdog 定时、面板路由 |

## 配置（profile 的 `cordis.patch.yml` 可覆盖，均带默认值）

| 配置 | 默认 | 说明 |
|---|---|---|
| `mode` | `''`（沿用状态里的 observe） | `off / observe / auto` |
| `watchdog` / `watchdogMs` | `true` / `2000` | Watchdog 是否启用与间隔 |
| `tariffStateFile` / `tariffStateMaxAgeMs` | `$DSH_HOME/tariff-gate-state.json` / `90000` | 无 `tariffGate` 服务时的文件回退与新鲜度阈值 |
| `sourceChat` / `sourceTodo` / `sourceSchedule` | `true` | 三个 Source 开关 |
| `groupSessionIds` | `[]` | 工作群会话 id 列表（其用户消息按 group inferred 记录） |
| `todoStateFile` / `sourcePollMs` / `scheduleScanMs` | `$DSH_HOME/todo-queue/state.json` / `10000` / `30000` | 待办文件、轮询与定时扫描间隔 |
| `workerDispatch` | `true` | 是否真正派发给 Worker 会话 |
| `workerRoot` / `frontendCwd` / `acceptanceCwd` / `hopCwd` / `backendCwd` | `D:\code\ts-erp4` / 空 | Worker 会话 cwd（空则用 `workerRoot`） |
| `workerAgentPreset` | `standard` | Worker 会话 preset |
| `panel` | `true` | 是否注册只读面板路由 |

## 改动的其它插件

- `dsh-tariff-gate`（`lib/gate.js`）：**加性改动**，通过 `ctx.provide('tariffGate', { phase, paused, sessionPolicy, setSessionPolicy })` 暴露实时峰谷与 Worker 会话策略；原有逻辑不变（smoke 73 项通过）。运行中的旧进程需重启或用新文件路径才会加载。

## 验证

```powershell
cd <插件目录>   # 例如 $DSH_HOME\profiles\plugins\dsh-lneoi-moss
node --test test\engine.test.mjs test\tools.test.mjs test\pause.test.mjs test\sources.test.mjs test\executor.test.mjs test\panel.test.mjs test\commands.test.mjs test\graph.test.mjs test\notifier.test.mjs test\worker-router.test.mjs test\worker-progress.test.mjs test\client.test.mjs
node test\demo.mjs
```

- 当前单测：**83/83 通过**（as of 2026-12-16；含实时进度、主对话进度/交付通知、顶部任务追踪胶囊、图谱与面板）
- 真实验收（desktop profile，observe）：
  - `tkt-2`「lneoi-moss 真实派工验证 #2（不改文件）」→ Watchdog 派给 Worker 会话 `session-86ea5e41-b544-4c1d-8a8f-c368e1028c9b`（`lneoi-moss · 前端 AI`，cwd `D:\code\ts-erp4`）→ Worker 实际调用 `moss_report` 回报 `ready | lneoi-moss 派工链路验证通过` → 工单阶段 `person/review`。
  - 健康快照：watchdog `launched=1`，tariff pause 来自 `service`（谷期）。
  - 状态文件保留 `tkt-1`（stopped，首次失败测试）与 `tkt-2`（ready 待验收）作为证据。
- 真实派发中发现并修复：`agents.create()` 新建会话必须传 `agentOptions`（用 `agentDefaultModel.currentSelection()`），否则首个 turn 报 `has no provider/model`。

## 已知限制 / 待办

- 推断型 assessment 仍是关键词规则（不是 Router 模型研判）；`auto` 未启用、未在生产验证。
- 工作群 `@`：ai-group 仍直接给其内部会话发消息；lneoi-moss 目前在配置的 `groupSessionIds` 上按 inferred observe 记录，**尚未改为经 Router 派发**（避免重复执行）。
- 没有 effect 队列重试、Eval 超时 unavailable、跨进程单写锁；JSON 状态文件适合单进程使用。
- 完整面板仍是 Host HTTP 页面（由 ai-group 以 iframe 嵌入左侧 `lneoi-moss` 入口）；顶部任务追踪胶囊是 DSH slot UI，但添加 `dsh.client` 后需要刷新 DSH 页面/重开客户端才会装载新的客户端入口。
- `stop` 父工单不级联停止子修复单；子单失败会把父单置 `person/blocked`。
- prompt 提示对所有会话全局可见（用「收到派工消息 = Worker，否则 Router」区分）。

## Worker 无人值守

- lneoi-moss 通过 `ctx.provide('lneoiMoss', ...)` 暴露 `isWorkerSession(sessionId)` / `workerRoleOf(sessionId)`；
  `dsh-ts-erp4-frontend` 闸门在 Worker 会话第一次写 ts-erp-ui 文件时不再弹框/代问，而是直接记为
  `allowed`（`via=worker-preapproved`）并注入「按前端智能体流程开发」context，自动学习照常；
  可用前端插件配置 `frontendGateWorkerAutoApprove: false` 关闭该预授权。
- Worker 会话的峰谷策略由 Executor 设为 `defer`，峰期不弹 A/B/C/D；被停住的回合由 Watchdog requeue、谷期带恢复说明重派。

完整设计、概念映射、风险与开放问题见 [docs/DESIGN.md](docs/DESIGN.md)；
模拟调用图见 [docs/CALL-GRAPH.md](docs/CALL-GRAPH.md)。
