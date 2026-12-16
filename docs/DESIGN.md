# lneoi 多智能体 Super-agent 化改造设计（lneoi-moss）

> 日期：2026-12-14
> 状态：v0.2.0 已实现并安装到 desktop profile；默认 `observe`；真实 Worker 派工已验收
> 依据：DeepSeek Harness 团队《Super-agent 设计探索：迈向更自主的 Agent 系统》（2026-10-31）及其开源原型
> <https://github.com/deepseek-ai/dsh-superagent-prototype>（文档 000~007）

## 1. 目标与原则

文章的核心原则：**Take as little human attention as possible, and give as much value as possible.**
（用最少的人类注意力，换最大的价值。）

落到本次改造的硬约束：

1. **只在被要求或有书面规则允许时行动。** 明确请求（用户直接派活）才直接接；推断型（待办 / 定时 / 未 @ 消息）先受 accept mode 与规则约束。
2. **只在人必须行动或能用到结果时说话。** 一个请求只确认一次（ack），干完给结果（result），卡住/需要决定才打扰（attention）。
3. **一次只问一个具体问题**，放在结构化字段里，而不是埋在一段长报告里。
4. **权限由代码强制执行，不靠提示词。** 谁能派活由 Gate 判定，Mandate 记录授权范围；Prompt 只是解释。
5. **文档/规则是写给智能体读的，不是给用户看的。** 本文档给实现和用户验收用。

### 本次用户决策（2026-12-14）

| 决策项 | 选择 |
|---|---|
| Router / Worker 划分 | 主 AI = Router；前端 / 验收 / Apache Hop / 后端 四个智能体 = Worker |
| 实现路径 | 先出设计文档 + 最小 POC，再决定是否迁移 |
| 触发来源 | 当前对话 + 工作群 @ + 待办队列 / 定时 |
| 推断型自主程度 | `observe`：只记录「本来会接什么」，不真执行 |

### 非目标（本 POC 不做）

- 不接 GitHub / 飞书（官方原型已有 Source 实现，后续如需可评估直接复用或借用其代码）。
- 不改现有 `dsh-ts-erp4-frontend` / `dsh-lneoi-erp4-acceptance` / `dsh-hop` / `dsh-lneoi-erp4-backend` 插件里的硬规则、技能与经验库。
- 不启用 `auto` 模式，不自动开跑任何工作。
- 不做完整 Web 面板（POC 只保留数据与扩展点）。
- 不替换 DSH 的会话 / subagent / agent-team 机制。

### 实施状态（2026-12-14 更新）

以下已在 `profiles/plugins/dsh-lneoi-moss/` 实现并验证（下文的 POC/阶段描述保留为历史设计记录）：

- 内核：Trigger/Gate/Decision/Mandate/Ticket/Assignment/Report/Outbox，`findings`、父子工单、`finding→修复单`、复验回链、`fixRound` 上限、follow-up/resume/stop/requeue/worker 记录；
- 工具：`moss_read / moss_route / moss_trigger / moss_report / moss_ack`；
- Sources：当前对话（session/event）、工作群（配置的 `groupSessionIds`，inferred observe）、待办队列（只读 state.json）、定时任务（schedule catalog/history 只读）；
- 峰谷：Watchdog + 优先 `tariffGate` 服务 / 回退状态文件，峰期不启动新 Assignment，Worker 回合被停后 requeue，谷期带恢复说明重派；
- Executor：4 个持久 Worker 会话（带默认模型 `agentOptions`）、角色串行派工、producer 派工消息、tariff `defer` 策略、`agents.resume` 复用；
- 观测：`/plugins/lneoi-moss/` 只读面板与 `/data` JSON、`moss_read(action="health")`；
- Worker 无人值守：lneoi-moss 暴露 `lneoiMoss.isWorkerSession/workerRoleOf` 服务；`dsh-ts-erp4-frontend` 闸门对 Worker 会话预设为 `allowed`（`via=worker-preapproved`，配置 `frontendGateWorkerAutoApprove` 默认 true），不弹框、不代问、仍注入前端流程上下文并照常自动学习；
- 安装与验收：已安装到 desktop profile；`tkt-2` 真实派到前端 Worker 会话并回报 `ready`；单测 47/47 通过。

仍未实现/未启用：模型化 assessment、`auto` 生产验证、工作群 @ 经 Router 路由、effect 重试/Eval 超时、面板真机截图验收、SQLite 迁移。详见文末「实施记录」。

## 2. 现状盘点（改造前）

| 现有资产 | 现在的形态 | 在 Super-agent 里的位置 | 缺口 |
|---|---|---|---|
| 主 AI / 当前会话（lead） | 直接对话、直接调工具、直接派 subagent | Router / Main Session | 没有结构化的「决定记录」「授权」「工单状态」 |
| `dsh-ts-erp4-frontend` | Host 插件：注入规则/技能/工具（frontend_guide、frontend_page_check 等） | Worker 的能力与知识库 | 能力作用在当前会话上，不是「可被调度的独立 Worker」 |
| `dsh-lneoi-erp4-acceptance` | 插件：验收 SOP、checklist、报告工具 | 验收 Worker 的能力 | 同上；验收报告与工单不关联 |
| `dsh-hop` | 插件：版本闸门、文档工具、经验库 | Hop Worker 的能力 | 同上 |
| `dsh-lneoi-erp4-backend` | 插件：14 条后端硬规则、分主题知识库、`backend_guide` / `backend_refs` / `backend_lesson`、技能 `lneoi-erp4-backend`、自动学习；仓库分支 `dev` | **后端 Worker 的能力与知识库** | 能力作用在当前会话上，不是「可被调度的独立 Worker」；没有工单/授权/报告 |
| `dsh-ts-erp4-ai-group`（lneoi-工作群） | 主 AI 与独立「前端 AI」会话并排聊天；按主会话复用前端会话；展示子角色 | **Worker 会话 + 面板的雏形** | 只有前端一个 Worker；消息只是聊天，没有工单/授权/报告 |
| `dsh-todo-queue` | `~/.dsh/todo-queue/state.json` 队列 + 自动建 goal | **Source（待办）** | 待办与工单、Worker 报告未打通 |
| `schedule_*` 定时任务 | 定时把 prompt 投进会话 | **Source（定时）** | 定时触发没有授权与观察记录 |
| `dsh-tariff-gate` | 峰谷闸门：pre-step 暂停/放行，状态在 `~/.dsh/tariff-gate-state.json` | **Watchdog / 暂停恢复** | 与 Super-agent 的「暂停处理」尚未合并 |
| `subagent` / `agent-team` | 主 AI 临时派活；teammate 是可续话的持久会话 | **Assignment / Executor 的雏形** | 没有 Ticket 状态、Mandate、结构化 Report、Attention |
| `dsh-rule-hub` | 汇总各智能体的规则 / checklist / 经验 | 规则文本来源、审计 | 未参与「能不能接活」的准入判定 |

## 3. Super-agent 概念 → lneoi 落地映射

| Super-agent 概念 | 官方定义 | lneoi 落地 |
|---|---|---|
| Source | 事件流（插件 kind + 配置实例），自己保存读取位置，过滤掉自己的消息 | 当前对话 / 工作群 @ / 待办队列 / 定时任务。POC 用 `moss_trigger` 模拟，正式版各自做来源适配器 |
| Trigger | 一个不可变事件（含来源与 actor） | 用户原话 / 待办条目 / 定时任务内容 / 群消息；带幂等键 |
| Thread | 按时间排序的 Trigger 序列，是 Eval 与订阅的单位 | 一个对话、一个群话题、一条待办 / 定时任务线程 |
| Correlation | 多个 Thread 共享一个 Trigger 时的关联（只给上下文，不路由） | 验收工单关联前端工单 / PR（后续阶段） |
| Channel | Thread 的写侧（评论、回复、PR） | 工作群 / 会话回复、面板通知（POC 用 Outbox 记录） |
| Policy | 带版本的准入规则 + 各 Source 的允许名单 / 模式 / 规则 | `lib/policy.js`：allowedSenders、mode、rules；后续可把 rule-hub 的硬规则作为规则文本来源 |
| Eval | 对一批 Trigger 的研判：Gate（确定性）+ Assessment（模型） | Router（主 AI）研判；observe 下推断型自动记录为 ignore+wouldAccept |
| Decision | accept / stop / ignore / unavailable | `moss_route` 的结果或自动记录 |
| Mandate | 授权：Policy 版本、强度、范围、规则、发送者 | Ticket 上的 `mandate` 字段；只有 accept 建立、stop 撤销、复核失败撤销 |
| Ticket | 一个授权工作单元 | 一个工单；阶段（stage）+ 报告（report）+ 输入（follow-up） |
| Assignment | 工单与一个 Executor 实例的绑定 | 工单派给某个 Worker（前端 / 验收 / Hop / 后端）的一次执行 |
| Subscription | 工单订阅 Thread，后续消息自动到达 Worker | 同一线程上的用户消息作为 follow-up / resume；不再新开 Eval |
| Executor | 运行 Assignment 的执行器（一个 Session / 一个目录） | Worker 的持久 DSH 会话：前端 AI（已有）、验收 AI、Hop AI、后端 AI |
| Execution environment | 执行器及准备命令的环境变量与描述 | Worker 会话的 cwd、仓库、验收地址、Chrome [RPA] 标签组等；POC 暂不涉及 |
| Report | 对工单的状态报告：progress / waiting / ready / blocked / failed / dropped | `moss_report`；`question` 字段进入 Attention |
| Attention | 等待人工决定的工单问题 | `person/answer` 阶段 + attention 外发消息 + 面板待人工列表 |
| Disposition | Trigger 去向：filtered / evaluated / fanned out | Trigger 的 `disposition` 字段 |
| Outbox | 外发消息的持久回执，保证顺序与去重 | `outbox` 数组；POC status=queued，正式版接 Channel 轮询 |
| 观察 / 自动模式 | `off` / `observe`（只记录 would accept）/ `auto` | 默认 `observe`；POC 测试覆盖 `observe`、闸门、follow-up、stop；`auto` 代码已留但不建议现在使用 |

官方拒绝的概念同样不引入：不设 Principal / Membership / 跨 Source 身份映射；不允许 Eval 自己延迟调度；不设「等待中 / 已撤销」的 Eval 状态；不把工单状态等同于 DSH 会话状态。

### 3.1 Super-agent 的定位：控制面（Control Plane），不是通信层

| 平面 | 内容 | 谁拥有 |
|---|---|---|
| 能力 / 知识面 | guide、skills、checklist、pitfalls、经验库（`frontend_lesson` / `backend_lesson` / `hop_lesson`）、统一规则库 | 现有 Worker 插件（前端 / 后端 / 验收 / Hop） |
| 协调 / 控制面 | Gate/Policy、Router 决定、Mandate、Ticket/Assignment 状态、Report、follow-up/resume、stop、幂等、Outbox、Watchdog、暂停/恢复 | **Super-agent** |
| 执行面 | Worker 的持久 DSH 会话及其工具 | DSH 会话（前端 AI / 验收 AI / Hop AI / 后端 AI） |

Super-agent 不生产领域能力、不替 Worker 干活，但也不是「只转发消息」的通信层：授权、工单状态、幂等、调度、暂停/恢复、审计与注意力管理都是控制面的职责。Outbox / Channel 只是它的一个出口。

## 4. 总体架构

```
 Sources（对话 / 工作群@ / 待办 / 定时）
    │  Trigger（幂等）
    ▼
 Gate（确定性：谁、是否明确）
    │            └── inferred ──► Assessment + accept mode（observe 只记录）
    ▼ explicit
 Router / Main Session ── Decision（accept / ignore / stop）
    │ accept
    ▼
 Ticket（Mandate：policyVersion / strength / sender / worker / ruleIds）
    │
    ▼
 Assignment（pending → running → ended）
    │ 派工消息
    ▼
 Worker（前端 / 验收 / Hop / 后端的持久会话）
    │ moss_report（progress / waiting / ready / blocked / failed / dropped + question）
    ▼
 Outbox（ack / result / attention）──► Router 会话 / 工作群面板

 Watchdog（Phase 3）：effect 队列重试 + Eval 超时 + 暂停/恢复（只读取 tariff-gate 的状态，不复制其逻辑）
```

### 4.1 组件

| 组件 | 职责 | 位置（POC） |
|---|---|---|
| Engine（纯逻辑） | Trigger 入库、Gate、Decision、Mandate、Ticket、Assignment、Report、follow-up/resume、stop、Outbox | `lib/engine.js` |
| Policy | allowedSenders、mode、rules、Gate 判定、关键词匹配（简化 assessment） | `lib/policy.js` |
| Store | 状态读写；POC 用 JSON 原子写 | `lib/store.js`（正式版 SQLite + 进程锁） |
| Tools | `moss_read` / `moss_route` / `moss_trigger` / `moss_report` / `moss_ack` | `lib/tools.js` |
| Host 插件 | 注册工具 + 注入 Router 提示 | `index.js` |
| Sources 适配器 | 对话 / 工作群 @ / 待办 / 定时 → Trigger | Phase 1（POC 用 `moss_trigger` 模拟） |
| Executor 适配器 | 把 Assignment 落到真实 Worker 会话，并把用户输入送达 | Phase 2（POC 直接 running） |
| Watchdog | 定时 pass、重试、超时、暂停恢复 | Phase 3 |
| 面板 | 待人工、工单阶段、报告 | Phase 1~2（扩展 `lneoi-工作群`） |

### 4.2 工单阶段表（POC 已实现，对应官方 003）

| 阶段 | 条件 | 含义 |
|---|---|---|
| `person/answer` | 最新报告有 `question`，且之后没有用户消息 | 等人回答 |
| `person/review` | 最新报告 `ready`，且之后没有用户消息 | 等人验收 |
| `person/blocked` / `person/failed` | 最新报告 blocked/failed，且之后没有用户消息 | 阻塞 / 失败待处理 |
| `working` | 当前 Assignment running | 执行中 |
| `working/queued` | 当前 Assignment pending | 排队中（正式版） |
| `idle` | 最新报告 waiting，或没有运行中的 Assignment | 等待新触发 |
| `ended/stopped` 等 | 已结束 | 结束原因 |

### 4.3 Report 语义

| status | 行为 |
|---|---|
| `progress` | Assignment 继续 running，阶段 working |
| `waiting` | Assignment 结束，阶段 idle；线程上的新触发可续做 |
| `ready` | Assignment 结束；阶段 person/review（等人工验收）；Outbox 发 result |
| `blocked` | Assignment 结束；阶段 person/blocked（有 question 则 person/answer）；Outbox 发 attention |
| `failed` | 同 blocked；Outbox 发 attention |
| `dropped` | 工单结束（outcome=dropped）；后续用户消息可恢复 |

### 4.4 峰谷插件（dsh-tariff-gate）放在哪一层

**结论：放在宿主运行时层（Host plane / Runtime 执行调度层），作为 Watchdog pass 的「暂停闸门（Pause Gate）」，不放进 Worker、不放进 Main Session 预设，也不是 Source。**

理由：

1. 它不是 **Source**：峰谷变化不产生 Trigger / 工单，只是「现在允不允许跑」的时间条件。官方 003 的「Pause processing」属于 Runtime / Settings 层，Source 在暂停期间仍继续记录 Trigger。
2. 它不是 **Policy（授权）**：Policy 决定「谁能派活、能做什么」，峰谷决定「什么时候执行」；Router / 提示词不能改它。
3. 它不是 **Executor / Worker**：把它塞进 Worker 预设会变成每个会话各管各的，重复且互不知道——这正是现有插件 README 里强调必须留在宿主平面的原因（它监听全局 `agents` / `goals` 与所有 agent 的 `agent/pre-step`）。
4. 它对应官方原型的 **`processing.paused` + passes**：`Engine.evaluateDue` 在暂停时不启动新 Eval、不推进 Eval 超时，`Effects` 不执行 launch / relay / delivery / reply；已经在跑的 Worker turn 不打断。

落地方式：

- 现有 `dsh-tariff-gate` 仍是峰谷唯一权威（desktop profile 的 patch 行），不复制它的判断逻辑。
- Super-agent 的 Watchdog / pass 在每轮开始时**只读**峰谷状态（`~/.dsh/tariff-gate-state.json`，或由它暴露一个只读 `paused()` 查询）：
  - 峰期：不启动新 Assignment、不派新工单、不执行 effect 队列的 launch / relay / delivery / reply、不推进 Eval 超时；Source 继续记 Trigger；已在跑的 turn 不打断。
  - 谷期：pass 继续处理积压；Eval 截止时间按暂停时长顺延。
- 现有 `agent/pre-step` 闸门继续负责「运行中会话每一步」，Super-agent pass 负责「新工作进入执行」；两层各司其职。

### 4.5 dsh-tariff-gate 接入方式与同步语义

**原则：tariff-gate 是峰谷的唯一真相；Super-agent 只消费只读信号；不复制时间窗 / 节假日计算；不把 phase 持久化成 Super-agent 自己的状态。**

两条接入路径：

| 路径 | 做法 | 优点 | 代价 / 注意 |
|---|---|---|---|
| A. 读状态文件（P1，零改动） | Watchdog 每轮读 `$DSH_HOME/tariff-gate-state.json` 的 `phase` 与 `lastTick.at`；`phase === 'peak'` → 暂停；用 `lastTick.at` 做新鲜度校验（建议阈值 ≥ 3×pollMs；默认 30s 轮询 → 90s）；stale 视为「无闸门」并在健康面板报 warning（与 todo-queue 一致）；读到半截 JSON 时保留上次已知值、下一轮重试 | 不改 tariff-gate；改它的窗口 / 节假日逻辑后，它下一次 tick 写出的 phase 立刻被读到 | 最多一个 pollMs（默认 30s）延迟；`writeState` 是非原子写，有半写竞态（可顺手改成 tmp + rename） |
| B. 只读服务 / 事件（P2，推荐） | tariff-gate 提供 `tariffGate` 服务：`phase()` / `paused()`（可再加 `onPhaseChange`）；Super-agent 可选注入 / `ctx.get`，每轮 pass 调实时函数；没有该服务时回退路径 A | 无延迟、无文件竞态；改 tariff-gate 的判断逻辑后调用方自动得到新结果 | 需要对 tariff-gate 做一个小的、只读的、加性改动 |

**关于 `processingPaused`：**

- 推荐做成 Super-agent 的**派生只读字段**：`effectivePaused = manualPaused || tariffGate.paused()`，每轮 pass / 每次读设置时重新计算，只用于展示与调度判断。
- **不要把它持久化**成 Super-agent 的设置或 `state.json` 字段。否则它只是快照：改 tariff-gate 不会自动同步，需要另做同步机制，而且峰谷切换时会陈旧（例如 9:00 已进峰期但字段仍是 false）。
- 手动暂停（Super-agent 自己的命令）与峰谷暂停分开命名：`manualPaused`（可改）与 `tariffPaused`（只读）；不要让 Router 工具或提示词去改 `tariffPaused`。
- 改 dsh-tariff-gate 的同步边界：
  - 语义：路径 A 每次读文件（≤30s 滞后）、路径 B 每次调实时函数（立即）→ 只要读的是它的实时状态 / 函数，**改动会同步生效**。
  - 代码加载：`desktop/cordis.patch.yml` 里 `tariff-gate` 指向实现文件 `../plugins/dsh-tariff-gate/lib/gate.js`；ESM 按 URL 缓存，改 `gate.js` 后要重启 DSH 或把 patch 行指到新文件路径，才会加载新代码。
  - 配置（`valleyWindows` / 节假日等）在插件加载时读入，改配置同样需重载；之后 `phaseNow()` 用新规则计算，Super-agent 读到的就是新结果。

**Worker 会话与现有 pre-step 的关系（必须约定）：**

- `dsh-tariff-gate` 监听全局 `agent/pre-step`，对每个 Worker 会话的每一步也会生效；不处理的话，峰期每个 Worker 都可能弹 A/B/C/D 问用户，或按 `ask` 策略停住。Super-agent 必须为它管理的 Worker 会话选定策略：
  - 推荐：**创建 / 复用时把该会话的 tariff 策略设为 `defer`（峰期自动停、不弹问答）**；峰期 Watchdog 不 launch 新 Assignment，运行中被 pre-step 停住的 Assignment 由 Super-agent 标记 interrupted，谷期用 recovery note 重新 launch（对应官方 003 的 restart 语义）。这样符合「峰期自动暂停任务」，且不会让多个 Worker 反复打扰人。
  - 备选：设为 `pass`（峰期也不打断正在跑的 turn，与官方 "running turn 不被中断" 一致），代价是峰期仍在消耗 token，与「谷期才跑」的省钱目标不一致。
- 策略由 Executor 适配器在会话创建时设置、结束时清理；不要靠 Worker 自己调用 `tariff_gate` 工具，也不要把峰谷逻辑塞进 Worker 插件。

## 5. 关键规则（POC 已可验证）

1. **Gate（准入）**
   - 允许名单里的发送者在当前对话或明确 @ → `explicit`；
   - 待办 / 定时 → `inferred`（来自书面规则的来源）；
   - 允许名单里但没有 @ 的群消息 → `inferred`（observe 下记录）；
   - 不在名单的人 → `not_admitted`，只记录 ignore。
2. **Observe**：推断型触发若命中规则，记一条 `ignore + wouldAccept=true + ruleIds`，不建工单、不发消息；未命中规则记 `no_rule_matched`；`off` 模式全部不接。
3. **Mandate**：只在 accept 时创建；包含 policyVersion、strength、sender、worker、ruleIds、grantedAt、revokedAt。
4. **Follow-up / resume**：同一线程、同一允许发送者的新消息 → 若线程上有 open 工单，记入其 inputs 并确保有 running Assignment；若是 ended 且未 stop 的工单，在同一 Mandate 下恢复（POC 复核为发送者仍在 allowedSenders）；stop 过的工单不恢复，消息走新的 Eval → 新候选。
5. **Stop**：终止当前 Assignment，撤销 Mandate，阶段 ended/stopped。
6. **Outbox 克制**：accept 只发一条 ack；ready 发 result；blocked/failed 发 attention。Progress 不打扰人。
7. **幂等**：同一 trigger id 重复提交只存一次。

## 6. POC 范围与验证

POC 目录：`profiles/plugins/dsh-lneoi-moss/`（**未安装、未改 profile**）。

已实现：
- `lib/engine.js`、`lib/policy.js`、`lib/store.js`、`lib/tools.js`、`index.js`
- 测试：`test/engine.test.mjs`、`test/tools.test.mjs`（`node --test`）
- 演示：`test/demo.mjs`（内存状态，打印完整时间线：明确派活 → 前端接单 → ready → 验收派单 → blocked+提问 → 用户回答恢复 → ready → 定时触发 observe → stop）

简化（正式版补齐）：
- accept 后 Assignment 直接 `running`（没有真实 Worker 会话；正式版 `pending → launch effect → running`）。
- assessment 用关键词规则（正式版由 Router 模型研判；推断型候选需要 Router 给出每个规则的判断）。
- 无 effect 队列重试、Eval 超时 unavailable、Source 轮询、Watchdog、面板。
- 无跨线程 attach（POC 拒绝 attach；实际后续由 Router 显式引用触发）。

## 7. 与现有智能体的对接方案（后续阶段）

### 7.1 Router（主 AI）
- 保持当前主会话；插件注入一段 Router 提示（已写在 `index.js`）并注册 `moss_*` 工具。
- Router 只做研判与路由：读 candidates → `moss_route` accept/ignore/stop；不替 Worker 做实现。
- Router 不等待长任务；worker 报告与用户 follow-up 通过 Outbox / 消息异步到达。是否接 `agent.teams` 消息通道在 Phase 2 决定。

### 7.2 Worker（前端 / 验收 / Hop / 后端）
- 复用各自已有的插件能力（规则、技能、工具、经验库）——它们通过 profile 加载，Worker 会话天然拥有。
- Worker 会话：
  - 前端 AI：复用 `lneoi-工作群` 已实现的「按主对话复用的前端 AI 会话」思路（新键 `lneoi-ai-group:front:<主会话id>`、目录认领等）；把 @ 派发改成工单派发。
  - 验收 AI / Hop AI / 后端 AI：按同样模式各自维护一个持久会话（或按工单目录/会话策略）。会话标题如 `lneoi-工作群 · 验收 AI`、`lneoi-工作群 · Hop AI`、`lneoi-工作群 · 后端 AI`。
- Assignment 消息包含：工单 id / 标题、来源触发卡片、Mandate 的强度与规则、允许的工作范围、`moss_report` 用法。Worker 完成后调用 `moss_report`。
- Worker 自己的硬规则（UAT 不可读、Hop 版本先确认、只验 dev、不启停服务）**继续由各插件执行**，Super-agent 的 Policy 不重复也不削弱它们。
- 后端 Worker 的对接要点：仓库 `D:\code\ts-erp4` 分支 `dev`；能力走 `backend_guide(topic)` / `backend_refs(kind)` / `backend_lesson` 与技能 `lneoi-erp4-backend`。它的硬规则（分层落点、单表 BO、Controller 契约、全量菜单权限 `auth_url`、SQL 只交付不执行、只允许 dev 10.16.2.4:3308、不启停 Java 服务、改完跑 `mvn -o` 编译/测试）保持原样，工单里只在 Mandate/规则文本层面记录「这次要做的是后端接口/SQL/菜单权限」，不接管它的开发流程。

### 7.3 Sources 接入点
- 当前对话：主会话收到明确请求时调用 `moss_trigger`（或由插件在 user message 钩子中自动产生 Trigger；POC 以 Router 主动调用模拟）。
- 工作群 @：`dsh-ts-erp4-ai-group` 的 @ 解析已经能区分 `@主AI` / `@前端AI`；Phase 2 把 `@前端AI` 改为生成 Trigger → Router 接单 → 派给 frontend Worker（保留现有聊天展示）。
- 待办队列：只读 `~/.dsh/todo-queue/state.json`（不修改该插件），为每条待办生成 inferred Trigger，幂等键用待办 id；不重复驱动它的 goal 启动逻辑，避免和现有流程打架。
- 定时任务：为 `schedule_*` 触发的消息生成 Trigger；定时任务本身不强塞到 Router，除非明确配置。

### 7.4 暂停 / 峰谷
- 层级见 4.4：`dsh-tariff-gate` 留在宿主运行时层，是 Watchdog pass 的 Pause Gate；Super-agent 只读它的状态，峰期不启动新 Assignment / 新 Eval / effect，谷期恢复并顺延超时；不复制它的判断。

### 7.5 规则库 / 经验
- `dsh-rule-hub` 继续汇总规则与经验；Super-agent 的 Policy rules 可在面板里预览、由 rule-hub 索引，但「能否接活」仍由 `lib/policy.js` 代码判定。

### 7.6 规则 / 经验沉淀的同步边界
- **领域经验（能力/知识面）**：继续通过现有插件沉淀（`frontend_lesson` / `backend_lesson` / `hop_lesson` / `rule_hub` 等）。任何加载了该插件的 Worker 会话自动拥有，**不需要复制进 Super-agent**；工具调用时读最新库，提示词里注入的清单按各插件自己的刷新策略（例如后端 60s 快照）。Super-agent 的 Store 只存 Trigger / Decision / Ticket / Mandate / Assignment / Report / Outbox 等控制数据。
- **准入规则（Policy）**：`lib/policy.js` 里的「哪类主动工作可以被接」与领域经验是两类东西，**不会**从 rule-hub / 经验库自动同步。若将来要由外部驱动，必须显式做 Policy Sync（带版本号，并按官方 002 通知受影响的运行中 Eval / Ticket），不要把自由文本经验自动当成授权规则。
- 结论：Worker 的规则更新 → Worker 行为更新（通过插件加载）；Super-agent 的授权边界保持稳定、可审计；两者解耦。

### 7.7 跨 Worker 协作：验收发现缺陷 → 前端/后端修复 → 复验

**结论：能。** 工单模型本来就支持一个 Thread 上多个 Ticket 和多轮 Assignment；但 POC 还缺三样东西：结构化的「缺陷（finding）」、finding 到修复工单的关联、修复完成后的复验回链。补上后闭环如下：

```
用户：「验收 X」（explicit）
   │
   ▼
Router accept → Ticket T1（worker=acceptance）
   │
   ▼ 验收助手执行，moss_report(ready, findings=[
   │     { id, title, detail, owner:'frontend'|'backend'|'hop', evidence, route, severity } ])
   │
   ├─ findings 为空 → T1 stage=person/review（交人验收）
   │
   └─ findings 非空
         → Engine 为每条 finding 生成关联事件（Trigger kind=finding，来历=T1，thread 沿用 T1 的线程）
         → Gate：不是人发的 → inferred（observe：只记录 wouldAccept；auto / 用户明确「验收并修复」才真派）
         → Router accept → Ticket T2（worker=owner，parentTicketId=T1，带 finding/证据）
         → 前端 / 后端 / Hop Worker 修复 → moss_report(ready, 改动文件 + 如何复验)
         → Engine 生成 retest 事件/Input → 回到 T1（同一验收 Mandate，原线程）
         → 验收助手复验：
               通过（findings 为空）→ T1 stage=person/review
               仍有缺陷 → 新 findings → 新一轮 T2（受循环上限约束）
```

规则与授权：

1. **修复是新工作，需要新的工单与授权。** 「验收 X」的 Mandate 不能直接拿去派前端/后端干活；T1 的 Mandate 只覆盖验收/复验，T2 是新 Ticket，Mandate 记录 `parentTicketId=T1`、`findingId`、证据。这对应官方 001「只有 Eval 能创建 Ticket」与 002「Mandate 限定范围，更宽范围意味着新 Ticket」。
2. **默认 observe，不自动派修。** finding 来自 Worker（不是人）→ 按推断型处理：observe 只记录「本来会修什么、派给谁、依据哪条 finding」；要真正自动跑，二选一：
   - 用户原话明确「验收发现 bug 就交给前端/后端修，最多 N 轮」→ 授权范围写进 T1 的 Mandate / 规则；
   - Policy 开启规则 `acceptance-fix-loop` 且 accept mode = `auto`。
3. **归属判定**：finding 自带 `owner`（建议：页面 / 交互 / 组件 → frontend；接口 / SQL / 菜单权限 / 服务 → backend；管道 / 工作流 → hop），Router 可改派；拿不准就发 attention 问人。修复 Worker 只在 finding 范围内工作，超范围需 handback / 新工单。
4. **复验走同一 Mandate。** T2 `ready` → 自动给 T1 投一个 Input（带 T2 的摘要、改动文件、复现步骤）→ T1 重新进入 working；复验通过 → `person/review`；不通过 → 新 findings → 新一轮。复验是原验收范围的延续，不需要新的 `accept`；但修复工单本身仍需独立授权。
5. **循环控制**：T1 记 `fixRound`（建议默认上限 3 轮，可配）与 finding 指纹去重；超过上限或同一缺陷连续两轮仍失败 → `person/blocked` + attention，不再自动派；T2 `failed` / `stop` 时把 T1 也停在 `person/blocked`（除有其它并行修复外）。
6. **数据与工具（需要补）**：
   - `moss_report` 增加 `findings: [{ id, title, detail, owner, evidence, route, severity }]`；验收助手从失败用例 / 报告里生成这些字段，不要只写自由文本 summary；
   - Ticket 增加 `parentTicketId` / `childTicketIds` / `waitingOn` / `fixRound` / `relatedTicketIds`；
   - finding / retest 用带 `kind` 的 Trigger 或内部 effect 表示，Router 读 candidates 决定 accept / attach；
   - T1 在等待修复期间阶段应为 `working/queued`（`waitingOn: [T2…]`），不能显示成 `person/review`；
   - Outbox：修复派单的 ack、T1 复验的 result、卡上限的 attention。
7. **当前 POC 对照**：已有 Ticket / Report / Assignment / follow-up / stop / observe；**还没有** findings 字段、父子工单关联、finding→新工单、retest 回链与循环上限。这些可以在纯逻辑层先补（单测覆盖），再随 Phase 2 的真实 Worker 派发一起接。

## 8. 分阶段落地与验收标准

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **P0（本次）** | 设计文档 + POC（纯逻辑 + 工具 + 测试 + demo） | `node --test` 全绿；demo 跑通；未改 profile / 未改动现有插件 |
| P1 | 启用 observe：只读接入 当前对话 / 工作群 @ / 待办 / 定时；面板显示 would-accept 记录与工单 | 不产生真实 Worker 派发；用户能看到「本来会接什么」；关掉插件即恢复 |
| P2 | 真实 Worker 派发：前端 / 验收 / Hop / 后端 持久会话；Assignment/Report/follow-up/stop；ack/result/attention 进工作群或会话 | 用户明确派活 → 工单 → Worker 完成 → 用户验收；follow-up 恢复；stop 真正终止运行；无重复派单 |
| P3 | effect 队列 + Watchdog + 超时 unavailable + 重试 + 暂停/恢复（接 tariff-gate）+ 重启恢复 | 模拟 Worker 失败/重启后不丢工单、不重复执行；峰期暂停不启动新 Assignment |
| P4（可选） | 对选定规则启用 auto；GitHub / 飞书 Source（或评估直接采用官方原型） | observe 记录稳定后再开 auto；每条自动接单都能追溯到规则与授权 |

## 9. 风险与开放问题

1. **上下文隔离与交接**：Worker 是独立会话，必须带齐原始触发、线程上下文和相关前序结果（比如前端工单的改动说明给验收工单），否则会重复问用户。建议 Assignment 卡片里带来源与关联工单 id；跨工单引用用显式 attach/note，不靠主题相似度。
2. **重复工作**：同时存在 subagent / agent-team / todo goal 三条旧路径。Phase 2 必须明确「Super-agent 启用的工单」优先，旧路径只保留兼容或停用，否则会重复执行。POC 本身不碰旧路径。
3. **Attention 成本**：只允许 ack / result / attention 三类外发；progress 不发给用户。面板只突出待人工项。
4. **成本与峰谷**：长 Worker 会话会消耗 token；与 tariff-gate 的暂停/恢复需要在 P3 做对（暂停不打断已在跑的 turn，但不再启动新 Assignment）。
5. **API 依赖**：DSH 版本 `0.3.0-rc.1`；Phase 2 用到的 `agents` / `sessions` / `systemPrompt` 接口需要按安装版本文档核对。官方原型代码是 MIT，如需要更完整的 Source / 面板 / effect 队列，可评估直接引用或移植而不是重写。
6. **开放问题（待用户确认）**
   - Worker 会话的 cwd 分别放哪里？前端在 `ts-erp-ui` 仓库、后端在 `D:\code\ts-erp4`（dev 分支）、验收用哪个目录以运行验收脚本/报告、Hop 用哪个目录？
   - 前端 `ready` 后是否自动生成一条「验收」工单（Router 自动接），还是等人说验收？
   - 待办 / 定时与线程 id 的映射规则（一条待办 = 一个 thread？周期性定时是否每次新 thread？）。
   - 最终采用本轻量 POC 继续演进，还是改用官方 `dsh-superagent-prototype` 并在其上接现有技能？

## 10. 参考

- 官方原型：<https://github.com/deepseek-ai/dsh-superagent-prototype>
- 设计文档：
  - [000 Philosophy](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/000-philosophy.md)
  - [001 Domain model](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/001-domain.md)
  - [002 Authorization](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/002-authorization.md)
  - [003 Execution](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/003-execution.md)
  - [004 Prompts](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/004-prompts.md)
  - [007 Architecture](https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/docs/007-architecture.md)
- 本地 DSH 插件开发参考：`dsh-doc` 技能（`references/plugin-development.md`、`host-plugin.md`、`practices.md`、`tool-design.md`）

## 11. 实施记录（2026-12-14）

| 项 | 结果 |
|---|---|
| 插件包 | `dsh-lneoi-moss` v0.2.0，目录 `~/.dsh/profiles/plugins/dsh-lneoi-moss` |
| 安装 | desktop profile：`link:` + bundle `dsh-lneoi-moss`；安装时修复了工具 schema 子对象缺少 `additionalProperties` 的 `JsonSchemaError` |
| 状态 | `$DSH_HOME/lneoi-moss/state.json`（schema 2；当前 mode=observe；policy=moss-1） |
| 真实派工 | `tkt-2` → Worker 会话 `session-86ea5e41-b544-4c1d-8a8f-c368e1028c9b`（`lneoi-moss · 前端 AI`）→ Worker 调 `moss_report` 回报 `ready` → 阶段 `person/review` |
| 发现并修复 | `agents.create/resume` 必须传默认模型 `agentOptions`（来自 `agentDefaultModel.currentSelection()`），否则首个 turn 报 `has no provider/model` |
| 其它插件改动 | `dsh-tariff-gate/lib/gate.js` 加性提供 `tariffGate` 服务（`phase/paused/sessionPolicy/setSessionPolicy`），smoke 73 项通过 |
| 测试 | lneoi-moss 47/47 通过；`dsh-tariff-gate` smoke 73 项通过 |
| 真实验证限制 | 面板 HTTP 处理器由单测验证；真实浏览器画面未截图；工作群 @ 仍由 ai-group 直发，moss 只记录 inferred observe |

偏差说明：

- chat Source 的线程模型：同一对话共用 `chat:<sessionId>` 线程；只有存在 `person/*` 工单或文本显式提到 `tkt-N` 时才作为 follow-up，否则视为新候选（避免新请求被旧工单吞掉）。
- Executor 模型：每个角色一个持久会话（不是每工单一个会话），同一角色串行派工。
- `assignmentFailed` / `launchFailed` 把失败工单转 `person/failed` + attention；峰期被闸门停住（turn/end blocked）则自动 requeue。
