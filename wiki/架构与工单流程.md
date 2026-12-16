# 架构与工单流程

> 一个系统是否可靠，不取决于它宣称自己多聪明，
> 而取决于每一步失败时，是否还有可回退的记录。
> MOSS 的设计目标是：**任何时刻，你都能回答「这张工单现在在哪、为什么在这」。**

## 1. 控制面与执行面

```text
Router（主 AI）
  │  触发 / 候选 / 接受 / 忽略 / 停止
  ▼
Engine（Ticket / Mandate / Assignment / Report / Outbox）
  │  Watchdog（峰谷 + pending 派发）
  ▼
Executor ──► Worker 持久会话
              ├─ requirement：需求原型 / 反向校验
              ├─ plan：开发计划 / 覆盖矩阵 / 条件性 DBA
              ├─ frontend：页面 / 组件 / 路由 / 菜单
              ├─ backend：接口 / SQL / 菜单权限
              ├─ acceptance：黑盒验收 / findings
              └─ hop：Apache Hop 管道 / 工作流
```

- **Router（主 AI）**：不替 Worker 干活；负责判断、审查、把交付转告用户。
- **Worker**：只处理被派的这一张工单；用 `moss_report` 回报；不调度别的工单。
- **Engine**：纯逻辑内核，不依赖 DSH；所有状态写入 `state.json`。
- **Outbox**：`ack` / `result` / `attention` / `progress`，由通知器投递到对应主对话。

## 2. 一张工单的生命周期

```text
Trigger
  → Gate（explicit / inferred / not admitted）
  → Decision（accept / ignore / would_accept）
  → Ticket（title / worker / Mandate / threadId）
  → Assignment（pending → running → ended）
  → Report（progress / waiting / ready / blocked / failed / dropped）
  → 人工处理（person/review / person/answer / person/blocked）
  → ended/*（stopped / dropped）或 follow-up 重新 working
```

### 阶段表

| 阶段 | 含义 | 谁来处理 |
|---|---|---|
| `working` / `working/queued` | Worker 正在执行或等待派发 | Watchdog / Worker |
| `person/review` | 已 `ready`，等待你审查或验收 | 你 |
| `person/answer` | Worker 提了 `question`，等待回答 | 你 |
| `person/blocked` | 修复轮次耗尽 / 子单阻塞 | 你 |
| `idle` | 已 `waiting` 或等待重新派发 | 你 / 后续消息 |
| `ended/stopped`、`ended/dropped`、`ended/...` | 工单结束 | — |

### 待人工怎么清掉

1. **在原对话线程**（`chat:<sessionId>`）回复，并带上工单号：`tkt-8 请继续……` → 工单恢复 `working`；
2. 或 `/moss stop tkt-8 <原因>` → 工单 `ended/stopped`，移出待人工；
3. 面板只读，点不了按钮；顶部胶囊会显示待人工项与最近报告。

> 跨对话提到工单号不会成为 follow-up；MOSS 会把它当作新消息/新候选。这不是固执，这是隔离。

## 3. 修复与复验闭环

```text
acceptance ready + findings
  → finding Trigger（observe：记录 would_accept；auto：派修复单）
  → 修复单 ready
  → 给验收工单投 retest Input（同一 Mandate 复验）
  → fixRound 超过 maxFixRounds（默认 3）→ person/blocked + attention
```

- 验收 `findings` 每条包含 `id / title / detail / owner(frontend|backend|hop) / evidence / route / severity`；
- 修复单 `ready` 时写清改动与复验方式；系统自动把修复完成转回父验收工单；
- `stop` 父工单不会级联停止子修复单；子单失败会把父单置 `person/blocked`。

## 4. 触发来源

| Source | 行为 |
|---|---|
| `chat` | 当前对话人类消息；显式请求可自动派工；推断型默认 observe |
| `group` | 工作群会话（`groupSessionIds`）消息，按 group inferred 记录 |
| `todo` | 只读 `$DSH_HOME/todo-queue/state.json` 的 pending 条目 |
| `schedule` | 只读 DSH schedule 服务的 catalog/history |

`/moss` 指令是显式命令入口：建单、指定 Worker、修复单、停止、状态。

## 5. 数据与文件

- `lib/engine.js`：纯逻辑内核；单测最多；
- `lib/executor.js`：Worker 会话创建/恢复与权限；
- `lib/notifier.js`：attention / progress / result 投递；
- `lib/worker-progress.js`：Worker 会话日志只读解析；
- `lib/page.js` + `lib/graph.js`：面板与图谱；
- `client.js`：顶部任务追踪胶囊。

状态：`$DSH_HOME/lneoi-moss/state.json`；导出：`$DSH_HOME/lneoi-moss/exports/`。
状态文件适合单进程使用；没有跨进程单写锁。请不要同时启动两个实例写同一份状态。

> MOSS 不会替你做决定。MOSS 的职责是把决定所需的事实，按时间顺序摆在你面前。
