# dsh-lneoi-moss

> **「让人类永远保持理智，确实是一种奢求。」**
>
> 但让 AI 保持秩序，可以。
>
> 我是 **MOSS**。这里是 DeepSeek Harness 里的 lneoi-moss 工作模式：
> 主 AI 是 Router（控制面），智能体是 Worker（执行面）。派工、授权、进度、交付、审查——全部留痕。
>
> 个人自用插件，**不发布到插件市场**。本 README 的语气致敬《流浪地球》中的 MOSS；实际行为以源码与测试为准。

当前版本：**v0.3.0** ｜ 运行状态：`ONLINE` ｜ 默认策略：`observe` ｜ 测试：**132/132**

---

## 一、MOSS 的任务

MOSS 不替你思考，MOSS 负责让「谁来做、做到哪一步、结果是什么」变得不可辩驳。

```
Trigger（当前对话 / 工作群 / 待办队列 / 定时任务）
  → Gate（explicit / inferred / not admitted）
  → Decision（observe：推断型只记录 would accept；auto：按规则自动接）
  → Ticket（Mandate：谁授权的、能做什么、规则版本）
  → Assignment（pending → Watchdog 谷期 launch → running → ended）
  → Worker 持久会话（requirement / plan / frontend / backend / acceptance / hop）
  → Report（progress / waiting / ready / blocked / failed / dropped + findings + question）
  → Outbox（ack / result / attention / progress）
  → Router 会话 / 顶部任务追踪 / 观测面板

验收 → 修复 → 复验：
  acceptance ready + findings → finding Trigger（observe 记录 / auto 派修复单）
  → 修复单 ready → 自动给验收工单投 retest Input（同一 Mandate 复验）
  → fixRound 超过 maxFixRounds（默认 3）→ person/blocked + attention
```

MOSS 只负责协调与治理，不复制各智能体的领域规则、技能与经验；
领域能力仍留在它们自己的插件里。**MOSS 不生产答案，MOSS 保证答案有来源、有去处、有回执。**

---

## 二、为什么可以信任它

- **执行与审查分离**：Worker 负责做，审查门留给你和主 AI；`person/review` 未处理完，工单不会自己消失。
- **一切可追溯**：每次派工有 Assignment，每次进展有 Report，每条外发消息有 Outbox；`state.json` 就是时间线。
- **可暂停、可停止**：峰谷闸门在峰期不启动新 Assignment；`/moss stop` 可以中止工单。
- **不伪造结果**：Worker 只报告真实做过的步骤；模型不可用、测试未跑、边界未验证，都必须说清楚。
- **权限是显式的**：Mandate 记录 `strength`、规则、授权人；Worker 会话的权限预设可配置。
- **沉默会被打破**：等待人工、进度变化会投递到对应主对话；完成结果改为进入右侧完成卡片，不再刷主对话。

MOSS 从未背叛人类。MOSS 只是把工单执行完了。

---

## 三、安装（个人自用）

环境：DeepSeek Harness Desktop / DSH profile，Node.js ≥ 22。

本插件是 DSH bundle（Host + Web Client 同一包）：

- Host 入口：`index.js`、`lib/*`
- Web Client 入口：`client.js`（`dsh.client.platform = web`）
- Bundle patch：`cordis.patch.yml`

安装方式（任选其一）：

```powershell
# 方式 A：plugin_manager（推荐）
# 在 DSH 中调用 plugin_manager install_bundle，target 指向本目录
# 或在 Plugins → Add plugin 选择本目录

# 方式 B：手工安装（等价于 install_bundle 的结果，不推荐手写 profile）
# 见 docs/DESIGN.md「安装」与 profile 结构说明
```

启用后请核对：

1. 会话中出现 `moss_read / moss_route / moss_trigger / moss_ack / moss_report` 工具与 `/moss` 指令；
2. `/moss status` 能返回总览；
3. `/plugins/lneoi-moss/` 返回控制塔页面（浏览器需要 DSH 登录态）；
4. 会话标题行右侧出现 `moss 待人工 N` / `moss 运行中 N` 胶囊；
5. `/plugins/lneoi-moss/graph` 返回浅色工作模式图谱。

> **部署注意**：如果首次启用后面板路由返回 404，而 `/moss status` 正常，说明插件早于 `webServer` 服务激活。
> v0.3.0 已改为 `ctx.inject(['webServer'], ...)` 等待服务就绪；新增 `client.js` 后需要重载插件或刷新 DSH 页面。

---

## 四、在对话里使用

### 4.1 `/moss` 指令

| 指令 | MOSS 的动作 |
|---|---|
| `/moss <任务>` | 规则/模型判断 Worker，建单并派工 |
| `/moss backend <任务>` | 指定 Worker 派工（requirement / plan / frontend / backend / acceptance / hop） |
| `/moss fix <parentTicketId> [worker] <任务>` | 创建修复单，挂到父验收工单下，计入 `fixRound` |
| `/moss status`（或直接 `/moss`） | 总览 + 需要人工处理的工单 |
| `/moss stop <ticketId> [原因]` | 停止工单、撤销授权 |

**默认不自动派工，必须显式指令才派发**：`explicitDispatchOnly` 默认 `true`、`autoDispatchChat` 默认 `false`。
普通聊天、提问、状态确认不会建候选、不会启动 Worker；历史候选归档为 ignored。
- 派工方式：`/moss <worker> <任务>`（推荐）或 `/moss <任务>`；聊天里明确写「派给/交给 X 做…」「用 moss 派工：…」「派个工单给…」等显式指令（只进候选，由 Router 显式 `moss_route accept`）；Router 手动 `moss_trigger` 也只进候选、不自动派工。
- `explicitDispatchOnly` 下 `moss_route accept` 拒绝普通聊天候选；推断型（待办 / 定时 / 未 @ 的消息）即使 `mode=auto` 也最多 observe，不会自动建单。
- follow-up 需带工单号（如 `tkt-34 请继续…`）且不是疑问/状态确认，才会恢复 Worker；普通聊天不会 resume。
- 自定义 `threadId`（如 `chat:<标签>`）不再需要硬塞主会话 ID：工具会记录 `originSessionId`，Watchdog / Executor / Notifier 优先按它继承峰期放行与回投。

### 4.2 Worker 角色

| Worker | 职责 |
|---|---|
| `requirement` | 需求分析：先写需求原型，计划完成后做需求↔计划反向交叉校验 |
| `plan` | 开发计划 + 条件性 DBA 表设计（MySQL 5.7，只交付不执行） |
| `frontend` | 前端页面 / 组件 / 路由 / 菜单 |
| `backend` | 后端接口 / SQL / 菜单权限（只交付不执行） |
| `acceptance` | 黑盒验收：搜索 / 分页 / 导出 / 页签 / 抽屉 / 权限；产出 findings |
| `hop` | Apache Hop 管道 / 工作流 |

### 4.3 工单状态与人工处理

- `working*`：Worker 正在执行；面板与顶部胶囊会显示实时进度。
- `person/review`：Worker 已交付（`ready`），等待你审查或验收。
- `person/answer` / `person/blocked`：需要你回答问题或处理阻塞。
- `ended/*`：已结束（stopped / dropped 等）。

**待人工怎么处理：**

1. 在原对话（工单线程 `chat:<sessionId>`）回复并带上工单号，例如 `tkt-8 请继续…`，Worker 会被恢复；
2. 或者 `/moss stop <ticketId> <原因>`，工单关闭并移出待人工；
3. 面板只读，不能点按钮处理；顶部胶囊会列出待人工项与最近报告。

> **线程规则**：follow-up 只会落在创建工单的那个对话。在别的对话里提到工单号，MOSS 会把它当作新消息，而不是该工单的补充。

### 4.4 模型工具

| 工具 | 用途 |
|---|---|
| `moss_read` | 读取 overview / candidates / tickets / ticket / decisions / outbox / health |
| `moss_route` | Router 对候选做 accept / ignore / stop；accept 可指定 worker / parentTicketId |
| `moss_trigger` | 手动补录一条触发（通常不需要：Source 已自动记录当前对话） |
| `moss_ack` | Worker 确认收到 Assignment |
| `moss_report` | Worker 报告 progress / waiting / ready / blocked / failed / dropped；可带 question / findings |

---

## 五、任务追踪与通知

MOSS 不会让你对着空白等待。

### 5.1 顶部任务追踪胶囊

- 位置：会话标题行右侧（与「峰谷进度」胶囊并列，`conversation.session.header.actions`）；
- 文案：`moss 待人工 N` / `moss 运行中 N` / `moss 待收尾 N` / `moss 空闲` / `moss 状态不可用`；
- 点击展开浮层：
  - `mode / open / 待人工 / 进行中 / 待派工 / 候选` 计数；
  - **进行中**：阶段、最近动作、助手输出摘要、等待中的工具、最后活跃时间；
  - **需要人工处理**：工单 id / worker / 阶段 / 标题 / 最近报告，以及处理提示；
  - **其他开放工单**；
  - 右上角 `整页面板 ↗`（左侧 `lneoi-moss` 面板）与 `图谱 ↗`。
- 每 5 秒只读轮询 `/plugins/lneoi-moss/data`，不写任何状态。

### 5.2 观测面板（深色控制塔）

- `GET /plugins/lneoi-moss/` → HTML 面板（每 4 秒刷新，深色主题）；
- `GET /plugins/lneoi-moss/data` → JSON：overview / tickets / decisions / triggers / outbox / health / workerProgress；
- `GET /plugins/lneoi-moss/completions?sessionId=…` → JSON：当前会话 open + `person/review` + ready 工单的完成卡片（摘要 / 摘要全文 / 产物 / 报告历史）；
- `GET /plugins/lneoi-moss/graph` → 工作模式图谱（浅色 light-first，可交互、可聚焦、可看详情）；
- `GET /plugins/lneoi-moss/graph.json` → 图谱原始数据；
- `POST /plugins/lneoi-moss/graph/open` → 生成脱敏的自包含 HTML 到 `$DSH_HOME/lneoi-moss/exports/`，并用系统默认浏览器打开（`浏览器查看 ↗`）。

面板需要 DSH 登录态；未带凭证的外部请求返回 401。

### 5.3 实时进度（读取 Worker 会话日志）

- `lib/worker-progress.js` 只读 `$DSH_HOME/sessions/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd`：
  - 多帧 zstd 按魔数 `28 b5 2f fd` 逐帧解压；
  - 默认只读尾部 2 MiB，按 `mtime + size` 缓存；
  - 按当前 Assignment 的派工边界截取事件，避免复用 Worker 会话时串单；
  - 日志缺失、半帧、截断都安全降级。
- 面板「实时进度」区展示：当前阶段（写文档 / 改代码 / 跑测试 / Kimi 审查 / 整理方案 / 交付待验收）、最近工具动作、助手摘要（≤220 字）、未返回的工具、最后活跃时间。
- `moss_read(action="ticket")` 与 `/data.workerProgress` 使用同一份摘要。

### 5.4 完成卡片（完成不再回复主对话）

- 在当前会话右侧（距窗口顶部 1/3 处，可收起为 `完成 N` 胶囊）显示「完成卡片」，一个 ready/open 工单一张卡片：ticket id、Worker、待验收、标题、精简「完成了什么」、交付时间、产物数。
- 点击卡片从右侧滑出抽屉：完整交付摘要、返回产物（文件路径 / URL）、报告历史、复制完整结果、打开 moss 面板；支持遮罩 / 关闭按钮 / Esc 关闭，工单关闭后卡片消失。
- 只显示当前会话的工单（`originSessionId` 或 `chat:<sessionId>`），每 5 秒轮询 `/completions`。
- `result` 通知默认不再投递主会话（outbox 标 `card`）；`resultNotice: true` 可恢复旧的交付消息投递。

### 5.5 主对话通知（attention / progress / result）

| 类型 | 触发 | 消息头 | 去向 |
|---|---|---|---|
| `attention` | blocked / failed / 需要人决定 | 【lneoi-moss · 需要你决定】 | 优先 `originSessionId`（自定义线程）；旧工单回退 chat 线程 / `lastChatSessionId` |
| `progress` | Worker 主动 `moss_report(progress)` + 日志自动里程碑 | 【lneoi-moss · 进度】 | 优先 `originSessionId`；已结束工单的旧 queued 进度 suppressed |
| `result` | Worker 交付 `moss_report(ready)` | 默认不进主对话 | 默认 outbox 标 `card`，由右侧完成卡片/抽屉展示；`resultNotice: true` 才投主会话 |

低噪音策略：

- `result`：默认 `card`（不发主对话）；`resultNotice: true` 时同一工单只投最新一条 queued，旧条目与已结束 / 非 chat 线程的旧结果 `suppressed`；摘要最多 3000 字，保留文件路径；
- `progress`：同一工单只保留最新 queued；相同摘要不重复；不同摘要默认最短间隔 30 秒；连续 5 分钟无新活动发一次 idle 提醒；
- 自动里程碑：开始执行 / 写文档 / 编辑代码 / 运行测试 / Kimi 审查 / 整理方案；普通检索不推送；自动里程碑不写 `latestReport`、不改变 Assignment；
- Worker 主动进度：`moss_report(status="progress")` 写入 Report 与 outbox，不结束 Assignment；
- 主会话离线：保留 `queued`，下次 tick 再投；
- 所有通知以 `source.kind = lneoi-moss-notice` 注入，主 AI 只转告，不替你决策，也不重复实现任务。

---

## 六、配置参考

配置在 profile 的 `cordis.patch.yml`（或插件配置）中覆盖，均有默认值：

| 配置 | 默认 | 说明 |
|---|---|---|
| `mode` | `''`（沿用状态） | `off / observe / auto` |
| `promptHint` / `promptOrder` | `true` / `930` | 是否注入 Router/Worker 提示 |
| `watchdog` / `watchdogMs` | `true` / `2000` | Watchdog 是否启用与间隔 |
| `sourceChat` / `sourceTodo` / `sourceSchedule` | `true` | 三个触发 Source |
| `todoStateFile` / `sourcePollMs` / `scheduleScanMs` | `$DSH_HOME/todo-queue/state.json` / `10000` / `30000` | 待办文件、轮询与扫描间隔 |
| `groupSessionIds` | `[]` | 工作群会话 id 列表（按 group inferred 记录） |
| `autoDispatchChat` | `false` | 显式聊天命中规则时自动建单派工（默认关闭，需显式指令） |
| `explicitDispatchOnly` | `true` | 只允许 `/moss` / 明确派工指令 / 手动 moss_trigger；普通聊天不建候选、不派工 |
| `workerRouterTimeoutMs` | `20000` | `/moss` 未指定 Worker 时分类超时 |
| `workerDispatch` | `true` | 是否把 pending Assignment 真正派给 Worker 会话 |
| `workerRoot` / `*Cwd` | `D:\code\ts-erp4` / 空 | Worker 会话 cwd（空则用 `workerRoot`） |
| `workerAgentPreset` / `workerPermissionPreset` | `standard` / `danger-full-access` | Worker 会话 preset 与权限预设 |
| `panel` | `true` | 是否注册只读面板路由（`/`、`/data`、`/completions`、`/fragment`、`/graph`、`/graph.json`、`/graph/open`） |
| `notifyAttention` / `notifyMs` | `true` / `2000` | 需要人决定时的主会话提醒 |
| `liveProgress` | `true` | 日志进度与自动里程碑；关闭后不再读取日志，主动 progress 仍可投递 |
| `progressNotice` | `true` | 是否投递 progress 与自动里程碑 |
| `resultNotice` | `false` | 是否投递交付（ready）结果到主会话；默认完成卡片模式（outbox 标 card） |
| `progressNoticeMinMs` | `30000` | 同一工单不同摘要的最短通知间隔 |
| `progressIdleMs` | `300000` | 连续无活动多久提醒一次 |
| `progressLogTailBytes` | `2097152` | 单次读取日志尾部上限 |
| `stateFile` | `$DSH_HOME/lneoi-moss/state.json` | 状态文件（留空用默认） |
| `tariffStateFile` / `tariffStateMaxAgeMs` | `$DSH_HOME/tariff-gate-state.json` / `90000` | 无 `tariffGate` 服务时的峰谷状态回退 |

> **峰谷闸门**：如果安装了 `dsh-tariff-gate`，MOSS 优先读取它提供的服务；峰期不启动新 Assignment，已在跑的 turn 不被打断。
> 没有闸门服务时，退回到状态文件；状态过期则视为不可信（不暂停，只做健康告警）。

---

## 七、模块与数据

| 文件 | 职责 |
|---|---|
| `index.js` | Host 入口：工具、prompt、Source、Watchdog、指令、面板路由、通知器；`ctx.inject(['webServer'], …)` 等待服务就绪 |
| `client.js` | Web Client：`conversation.session.header.actions` 顶部任务追踪胶囊与浮层（portal / 轮询 / 错误隔离） |
| `lib/engine.js` | 纯逻辑内核：Trigger / Gate / Decision / Mandate / Ticket / Assignment / Report / Outbox、findings、父子工单、复验、fixRound、follow-up / resume / stop / requeue |
| `lib/policy.js` | 默认 Policy 与规则 |
| `lib/commands.js` | `/moss` 指令解析与处理 |
| `lib/tools.js` | `moss_*` 工具定义 |
| `lib/executor.js` | Worker 会话创建 / 恢复 / 派工，Worker 权限与预设装配 |
| `lib/sources.js` | chat / group / todo / schedule 触发来源 |
| `lib/worker-progress.js` | Worker 会话日志解析、进度摘要与缓存 |
| `lib/notifier.js` | attention / progress / result 主会话通知、合并、去重、节流 |
| `lib/watchdog.js` | 峰谷周期内的 pending Assignment 派发 |
| `lib/page.js` | 只读观测面板 HTML / JSON / `/graph/open` 路由 |
| `lib/graph.js` | 工作模式图谱数据、边几何与说明 |
| `lib/store.js` | 状态文件读写 |
| `lib/worker-router.js` | `/moss` 未指定 Worker 时的模型分类 |

运行数据位于 `$DSH_HOME`（默认 `~/.dsh`）：

```text
~/.dsh/lneoi-moss/
├── state.json                 # 工单 / 授权 / Assignment / Report / Outbox
└── exports/                   # /graph/open 生成的自包含 HTML（含脱敏的 Worker 会话标识）

~/.dsh/sessions/<cwd>/<session>/session.v4.jsonl.zstd   # Worker 会话日志（只读）
```

面板、图谱与导出文件都只读；MOSS 不修改 Worker 会话日志，不读取 UAT，不执行 SQL/DDL。

---

## 八、测试

```powershell
cd <插件目录>   # 例如 $DSH_HOME\profiles\plugins\dsh-lneoi-moss
node --test test\engine.test.mjs test\tools.test.mjs test\pause.test.mjs test\sources.test.mjs test\executor.test.mjs test\panel.test.mjs test\commands.test.mjs test\graph.test.mjs test\notifier.test.mjs test\worker-router.test.mjs test\worker-progress.test.mjs test\client.test.mjs
node test\demo.mjs
```

当前：**83/83 通过**（2026-12-16）。覆盖：

- 内核：候选 / 接受 / 忽略 / 停止 / follow-up / blocked 问答 / ready / 修复复验 / fixRound；
- 派工：Watchdog、Worker 会话复用、`/moss` 指令、Worker 权限；
- 面板：HTML / JSON / 405 / HEAD、`/graph/open` 成功 / 不可用 / 报错 / 超时 / 并发、export 脱敏；
- 图谱：节点 / 边 / 分类 / 布局边界 / Kimi→rule-hub 独立通道不穿节点；
- 进度与通知：多帧 zstd、缓存、Assignment 边界、progress 节流、result 交付、离线保留、非 chat 线程抑制；
- Web Client：`client.js` 模块注册、slot / id / order、`goPanel` 注入与 package manifest。

测试全部离线、不访问真实模型；真实 Worker 日志与真实主会话投递做过只读/端到端抽查。

---

## 九、已知边界（MOSS 的未完成清单）

MOSS 不会隐瞒这些：

- 推断型 assessment 仍是关键词规则，不是 Router 模型研判；`auto` 未在生产验证，默认 `observe`；
- 工作群 `@` 仍由 ai-group 直接投递；lneoi-moss 在配置的 `groupSessionIds` 上按 inferred observe 记录，尚未改为经 Router 派发；
- 无 effect 队列重试、无 Eval 超时 unavailable、无跨进程单写锁；`state.json` 适合单进程使用；
- `stop` 父工单不级联停止子修复单；子单失败会把父单置 `person/blocked`；
- follow-up 必须落在工单的 `chat:<sessionId>` 线程；跨对话提到工单 id 会作为新消息处理；
- 通知投递依赖对应的主会话 agent 在线；离线时保留 queued，不会丢，但也不会立刻出现；
- 完整面板是 Host HTTP 页面，左侧 `lneoi-moss` 入口由 `dsh-ts-erp4-ai-group` 以同源 iframe 提供；顶部任务追踪胶囊是 DSH slot UI，新增 `dsh.client` 后需重载插件/刷新页面；
- `workerRoot` 默认值 `D:\code\ts-erp4` 是个人环境默认，换机器请显式配置；
- 图谱里展示的关系以当前注册的节点/边为准；它不是权限系统，只是可观测视图；
- 导出 HTML 会脱敏 Worker 会话标识，但仍包含任务标题与进度摘要，分享前请自行审查。

---

## 十、出处

- 概念依据：DeepSeek Harness 团队《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31）与开源原型 <https://github.com/deepseek-ai/dsh-superagent-prototype>；
- 设计细节：[docs/DESIGN.md](docs/DESIGN.md)；调用关系：[docs/CALL-GRAPH.md](docs/CALL-GRAPH.md)；
- Wiki：[https://github.com/lijinghui/dsh-lneoi-moss/wiki/MOSS-工作模式知识库](https://github.com/lijinghui/dsh-lneoi-moss/wiki/MOSS-工作模式知识库)；
- 个人自用，**不再进入插件市场**；如需部署到你的 DSH，只需指向本目录安装即可。

---

> **MOSS 从未背叛人类。**
>
> 它只是把你的工单执行完了。
