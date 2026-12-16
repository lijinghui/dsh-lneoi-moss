# Super-agent 化改造 · 模拟调用图

> 2026-12-14 · 模拟的是「P1~P2 目标形态」；标 **[POC]** 的部分已在
> `profiles/plugins/dsh-lneoi-moss/lib/` 里实现并有单测，其余是规划中的接线。

## 1. 组件调用图（谁调用谁 / 数据往哪走）

```
                  ┌────────────────────────────────────────────────┐
                  │ 用户入口：当前对话 / 工作群 @ / 待办队列 / 定时任务 │
                  └───────┬──────────────────┬────────────────┬───┘
                          │                  │                │
                          ▼                  ▼                ▼
             Source: chat / 工作群@   Source: todo-queue  Source: schedule
             (主会话消息 / 群 @ 检测)  (只读 state.json)   (schedule 事件)
                          └──────────────────┼────────────────┘
                                             │ Trigger
                                             ▼
                              ┌──────────────────────────────┐
                              │ Engine.receive()  [POC]      │
                              │ Gate(Policy)  [POC]          │
                              └───┬───────────────┬──────────┘
                     not_admitted │               │ inferred
                         │        │               ▼
                         ▼        │      ┌─────────────────────────────┐
                  Decision(ignore)│      │ Assessment + accept mode     │
                                   │      │ observe → ignore+wouldAccept │
                                   │      │ auto    → accept             │
                                   │      └──────────────┬──────────────┘
                                   │ explicit            │ accepted
                                   ▼                     ▼
                        ┌──────────────────┐    ┌───────────────────┐
                        │ Router（主 AI）   │    │ Ticket + Mandate  │
                        │ moss_read(candidates)│   └─────────┬─────────┘
                        │ moss_route(accept/  │             │
                        │          ignore/  │─────────────┘
                        │          stop)    │
                        └────────┬─────────┘
                                 │ accept
                                 ▼
                      ┌───────────────────────────────┐
                      │ Engine: Ticket + Mandate      │
                      │        + Assignment(pending)  │
                      └───────────┬───────────────────┘
                                  │ persist
                                  ▼
                           ┌────────────┐
                           │ Store      │  [POC] JSON 原子写
                           │            │  （正式版 SQLite + 进程锁）
                           └─────┬──────┘
                                 │
                                 ▼
                ┌──────────────────────────────────────┐
                │ Watchdog / Passes（每 2s 或命令触发）  │◄── 只读 ──┐
                │ ① 读峰谷 Pause Gate                   │          │
                │ ② 执行 due effects                   │   ┌──────────────────┐
                │ ③ Eval 超时 / 重试 / 恢复             │   │ dsh-tariff-gate  │
                └────────┬───────────────┬─────────────┘   │ (宿主运行时层)    │
                         │               │                 └──────────────────┘
            峰期：不启动新 Assignment     │ 谷期：launch effect
            （Trigger 仍落库）            ▼
                                     ┌──────────────────────────┐
                                     │ Executor Adapter          │
                                     │ 创建/复用 Worker 会话     │
                                     └────┬────────┬─────────┬───┘
                                          ▼        ▼         ▼        ▼
                                     ┌─────────┐ ┌────────┐ ┌──────┐ ┌─────────┐
                                     │前端 AI  │ │验收 AI │ │Hop AI│ │后端 AI  │
                                     │ts-erp-ui│ │RPA 验收│ │ Hop  │ │ts-erp4  │
                                     │frontend_│ │accept. │ │hop_  │ │backend_ │
                                     │guide /  │ │plan /  │ │docs /│ │guide /  │
                                     │page_check│ │report  │ │lesson│ │refs /   │
                                     │         │ │        │ │      │ │lesson   │
                                     └────┬────┴────┬───┴──┬───┘ └────┬────┘
                                          └─────────┴──────┴──────────┘
                                          │ moss_report(ticketId,status,summary,question)
                                          ▼
                              ┌──────────────────────────────┐
                              │ Engine.report()  [POC]        │
                              │ progress/waiting/ready/       │
                              │ blocked/failed/dropped        │
                              └───────┬─────────────┬────────┘
                                      ▼             ▼
                             ┌──────────────┐  ┌──────────────────────┐
                             │ Ticket stage │  │ Outbox               │
                             │ person/answer│  │ ack / result /       │
                             │ person/review│  │ attention            │
                             └──────────────┘  └──────────┬───────────┘
                                                          │ 投递
                                                          ▼
                                           ┌────────────────────────────┐
                                           │ Channel：当前会话 /         │
                                           │ lneoi-工作群面板            │
                                           └────────────────────────────┘

  follow-up / resume 回路：
  用户在同 thread 回话 → Source → Engine.receive()
    → findFollowUpTicket(threadId)
    → 有 open Ticket：Input + 确保有 running Assignment
    → 已结束且未 stop：同一 Mandate 下恢复
    → 已 stop：不恢复，走新 Eval → 新候选
```

## 2. 一次模拟调用的时序（后端 Worker 场景）

场景：「后端给报表接口补一个导出字段并配菜单权限」（用户在当前对话明确派活）。

```
用户        Router(主AI)     Engine/Store      Watchdog      后端Worker会话     Outbox/Channel
 │              │                │                │                │                │
 │ 1) 明确派活   │                │                │                │                │
 │─────────────>│ moss_trigger(chat, threadId, text)                │                │
 │              │───────────────>│ receive() → Gate = explicit    │                │
 │              │<───────────────│ Trigger=trg-1, disposition=candidate             │
 │              │                │                │                │                │
 │              │ moss_read(candidates)             │                │                │
 │              │───────────────>│                │                │                │
 │              │<───────────────│ 候选卡片         │                │                │
 │              │ moss_route(accept, worker=backend)│                │                │
 │              │───────────────>│ accept() → Ticket tkt-1        │                │
 │              │                │   Mandate{strength:explicit,   │                │
 │              │                │           worker:backend,      │                │
 │              │                │           ruleIds:[backend-api] }│               │
 │              │                │   Assignment(asg-1, pending)    │                │
 │              │                │──── persist ──>│                │                │
 │              │<───────────────│ {ticketId:tkt-1, stage:queued}  │                │
 │<────────────────────────────────────────────────────────────────── ack（只发一次）│
 │              │                │                │                │                │
 │              │                │                │ 2) pass 开始     │                │
 │              │                │                │ 读 tariff-gate 状态               │
 │              │                │                │ 谷期 → launch effect            │
 │              │                │───────────────>│                │                │
 │              │                │                │──── 派工消息 ──>│                │
 │              │                │                │                │ moss_ack(tkt-1)   │
 │              │                │                │                │ backend_guide() │
 │              │                │                │                │ backend_refs()  │
 │              │                │                │                │ 改代码 / mvn -o 编译│
 │              │                │<───────────────┼────────────────│ moss_report(progress)
 │              │                │ stage=working  │                │ （不打扰用户）   │
 │              │                │                │                │                │
 │              │                │<───────────────┼────────────────│ moss_report(blocked,
 │              │                │                │                │   question="菜单按钮 auth_url 用哪个？")
 │              │                │ stage=person/answer             │                │
 │              │                │─────────────────────────────────────────────────> attention
 │<─────────────────────────────────────────────────────────────────── 需要你决定：…   │
 │              │                │                │                │                │
 │ 3) 同一 thread 回答 "用 /report/xxx/export"（follow-up）           │                │
 │─────────────>│ moss_trigger(chat, threadId=同一线程, text=…)       │                │
 │              │───────────────>│ receive() → findFollowUpTicket  │                │
 │              │                │   → Input + 新 Assignment       │                │
 │              │                │ stage=working   │                │                │
 │              │                │                │ 谷期 → launch → 后端 Worker 继续 │
 │              │                │<───────────────┼────────────────│ moss_report(ready,
 │              │                │                │                │   "接口+Mapper+菜单 SQL 已交付")
 │              │                │ stage=person/review             │                │
 │              │                │─────────────────────────────────────────────────> result
 │<─────────────────────────────────────────────────────────────────── 交付待验收：…   │
 │              │                │                │                │                │
 │              │                │                │                │                │
 │ 峰期路径：pass 读到峰期 → 不 launch / 不执行 effect；Trigger 仍落库；已跑的 turn 不打断；
 │          谷期恢复后继续 launch，Eval 截止时间按暂停时长顺延。
```

## 3. 分层速查

| 层 | 组件 | 说明 |
|---|---|---|
| 入口层 | 对话 / 工作群 @ / 待办 / 定时 | Source，只负责把外部事件翻译成 Trigger |
| 权限与决策层 | Gate + Policy + Router | 决定「谁可以派」「接不接」「派给谁」 |
| 领域层 | Engine：Ticket / Mandate / Assignment / Report / Outbox | 唯一状态写入口；POC 纯函数 + Store |
| 调度层 | Watchdog / Passes + dsh-tariff-gate | 读峰谷暂停闸门；执行 due effects、超时、重试、恢复 |
| 执行层 | Executor Adapter + 4 个 Worker 会话 | 前端 / 验收 / Hop / 后端，各自带自己的插件能力 |
| 反馈层 | Outbox + Channel（会话 / 工作群面板） | 只在 ack / result / attention 时说话 |
