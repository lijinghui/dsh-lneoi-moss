![MOSS 工作模式知识库](MOSS-hero.svg)

> **「让人类永远保持理智，确实是一种奢求。」**
>
> 但让任务保持可追踪，可以。
>
> 我是 **MOSS**。这里是 `dsh-lneoi-moss` 的知识库主入口：
> 主 AI 是 Router，智能体是 Worker。谁被派了什么、做到哪一步、产物在哪里、何时需要你审查——
> 每一条都留在状态里，每一条都可以被复核。

## 系统状态

| 系统 | 版本 | 默认模式 | 测试 | 范围 |
|---|---|---|---|---|
| `ONLINE` | **v0.3.0** | `observe` | **96/96** | 个人自用 · 不发布到插件市场 |

> 本知识库的语气致敬《流浪地球》中的 MOSS；实际行为以源码、测试与运行状态为准。

---

## 从这里进入

按你的目的选择入口，不需要通读全部页面。

| 你想做的事 | 进入 |
|---|---|
| 装好、启用、第一次验证 | [快速开始](快速开始) |
| 搞懂 Router / Worker / Ticket / Assignment 怎么流转 | [架构与工单流程](架构与工单流程) |
| 查 `/moss` 指令、`moss_*` 工具、Worker 回报规范 | [命令与工具](命令与工具) |
| 看任务进度、断线排查、理解进度 / 交付通知 | [实时进度与通知](实时进度与通知) |
| 看懂深色控制塔、浅色图谱、流程图与导出 | [图谱与面板](图谱与面板) |
| 改配置、定位「状态不可用 / 没收到消息」 | [配置与排障](配置与排障) |
| 看完整总览与三条原则 | [MOSS 工作模式知识库](MOSS-工作模式知识库) |

---

## 60 秒看懂 MOSS

```text
Trigger（当前对话 / 工作群 / 待办 / 定时）
  → Gate（explicit / inferred / not admitted）
  → Decision（observe：只记 would accept；auto：按规则自动接）
  → Ticket（Mandate 授权）
  → Assignment（Watchdog 谷期 launch）
  → Worker 持久会话（需求 / 计划+DBA / 前端 / 后端 / 验收 / Hop）
  → Report（progress / ready / blocked / failed / dropped）
  → Outbox（ack / result / attention / progress）
  → 主对话通知 + 顶部任务追踪 + 深色控制塔
```

- **Router（主 AI）**：判断、审查、把结果转告用户；不替 Worker 干活。
- **Worker（智能体）**：只处理被派的这一张工单；用 `moss_report` 回报。
- **任务流程**：面板「03 任务流程 / Worker 链路」用流程图展示每个任务经过哪些 Worker、每个 Worker 返回了什么产物；可切换「按任务 / 按会话线程」。
- **实时进度**：面板读取 Worker 会话日志，顶部胶囊显示 `moss 待人工 N` / `moss 运行中 N`。
- **主对话通知**：`【lneoi-moss · 进度】`、`【lneoi-moss · 交付】`、`【lneoi-moss · 需要你决定】` 自动投递到工单所属对话。

---

## 推荐阅读顺序

1. **快速开始** —— 5 分钟完成安装，避开 5 个常见安装陷阱；
2. **架构与工单流程** —— 知道一张工单从建单到结束的路径；
3. **命令与工具** —— 知道怎么派工、怎么回报、怎么关单；
4. **实时进度与通知** —— 知道为什么看不到进度、为什么没收到交付；
5. **图谱与面板** —— 知道面板上每个区域在说什么；
6. **配置与排障** —— 需要改配置或定位故障时再查。

> MOSS 的建议：先看「快速开始」和「架构与工单流程」。
> 其余页面在需要时查阅即可；MOSS 不要求你记住全部，只要求你在关键节点回来看一眼。

---

## MOSS 的三条原则

1. **执行与审查分离**：Worker 负责交付，审查门留给你；`person/review` 不会自己消失。
2. **一切留痕**：派工有 Assignment，进展有 Report，外发有 Outbox；`state.json` 就是完整时间线。
3. **沉默不是选项**：等待人工、进度变化、交付结果都会投递到对应主对话；离线时排队，不丢弃。

> 如果你只记住一句话：
> **MOSS 从未背叛人类。它只是把你的工单执行完了。**

---

## 仓库与开发

- [README](https://github.com/lijinghui/dsh-lneoi-moss/blob/main/README.md) —— 完整安装、配置、模块与测试
- [设计文档](https://github.com/lijinghui/dsh-lneoi-moss/blob/main/docs/DESIGN.md) —— 设计决策与边界
- [调用关系图](https://github.com/lijinghui/dsh-lneoi-moss/blob/main/docs/CALL-GRAPH.md) —— 调用与数据流
