# 命令与工具

> 让 Worker 明白边界，比让它更努力更重要。
> MOSS 的每条指令都对应一个明确的状态变更；没有无副作用的「再想想」。

## 1. `/moss` 指令

| 指令 | 作用 | 示例 |
|---|---|---|
| `/moss <任务>` | 规则/模型判断 Worker 后建单派工 | `/moss 修复导出接口的 500` |
| `/moss <worker> <任务>` | 指定 Worker 派工 | `/moss backend 加只读验收 SQL` |
| `/moss fix <parentTicketId> [worker] <任务>` | 创建修复单，挂到父验收工单 | `/moss fix tkt-12 frontend 修导出文件名` |
| `/moss status` | 总览 + 待人工 | `/moss` 也可以 |
| `/moss stop <ticketId> [原因]` | 停止工单并撤销授权 | `/moss stop tkt-8 开发完成，用户验收` |

未指定 Worker 且规则未命中时，MOSS 调用默认模型分类（`workerRouterTimeoutMs`，默认 20s）。
分类失败时不会丢消息：保存为候选，并提示用 `/moss <worker> <任务>` 或让主 AI 指派。

## 2. 模型工具

| 工具 | 调用方 | 作用 |
|---|---|---|
| `moss_read` | Router | 读取 overview / candidates / tickets / ticket / decisions / outbox / health |
| `moss_route` | Router | 对候选批量决定：accept / ignore / stop；accept 可带 worker / parentTicketId |
| `moss_trigger` | Router | 手动补录触发（通常不需要） |
| `moss_ack` | Worker | 确认收到 Assignment |
| `moss_report` | Worker | 汇报 progress / waiting / ready / blocked / failed / dropped |

### `moss_report` 的语义

| status | 含义 | 对工单的影响 |
|---|---|---|
| `progress` | 继续中 | 不结束 Assignment；写 Report + `progress` outbox |
| `waiting` | 暂时无事 | 结束 Assignment；阶段回到 idle |
| `ready` | 交付待验收 | 结束 Assignment；阶段 `person/review`；写 `result` outbox；验收 findings 触发修复流 |
| `blocked` | 受阻 | 结束 Assignment；写 attention；`question` → `person/answer` |
| `failed` | 失败 | 结束 Assignment；写 attention |
| `dropped` | 无需处理 | 结束工单 |

### 验收 findings

`acceptance` Worker 在 `ready` 时提交 `findings` 数组，每条：

```json
{
  "id": "F1",
  "title": "导出文件名缺少筛选条件",
  "detail": "复现步骤 / 期望与实际",
  "owner": "frontend",
  "evidence": "截图路径或报告路径",
  "route": "/report/manage/xxx",
  "severity": "high"
}
```

- observe：只记录 `would_accept`，不派修复单；
- auto 或用户明确要求：按 owner 创建修复单；同一 Mandate 下复验；超过 `maxFixRounds` 停 `person/blocked`。

## 3. Worker 的工作纪律

1. 收到带「【lneoi-moss 派工】」的消息 → 你就是 Worker：只处理这一张工单；
2. 用 `moss_ack` 确认收到；开始时调用 `moss_report(ticketId, status="progress", summary="…")`；
3. 关键阶段低频汇报：写完文档/计划、开始改代码、跑完测试、开始长审查；
4. 完成时 `ready` 并写清**产物路径 / 已执行验证 / 未覆盖边界**；
5. 需要用户回答时用 `blocked` + `question`，不要猜；
6. 不要调用 `moss_route`，不要接别的工单，不要替主 AI 派工。

> MOSS 不要求你每条命令都汇报。MOSS 要求你在**会改变别人判断的节点**上汇报。

## 4. follow-up 与线程

- 工单属于创建它的对话线程 `chat:<sessionId>`；
- 在该线程回复 `tkt-x …` → 成为该工单的 follow-up，必要时恢复 Worker；
- 在别的线程提到 `tkt-x` → 只是新消息/候选，不会附加到旧工单；
- 结束工单可被 follow-up 恢复（未 `stopped` 的情况下）。

## 5. 一个完整的回合

```text
用户：/moss backend 给枚举加验收 SQL
  → tkt-21 建单，Assignment asg-x
  → Watchdog 谷期 dispatch → Worker 会话（backend）
  → 顶部胶囊 moss 运行中 1；面板 02 实时进度
  → 【lneoi-moss · 进度】tkt-21 写文档 / 编辑代码 / 跑测试
  → Worker：moss_report(ready, "SQL 已生成：doc/…/xxx.sql；测试通过；未执行")
  → 主对话收到【lneoi-moss · 交付】tkt-21 …（含路径）
  → 用户审查后：/moss stop tkt-21 已验收
```

> 如果用户没有审查，MOSS 不会替你宣布通过；它只会把工单留在 `person/review`，等你。
