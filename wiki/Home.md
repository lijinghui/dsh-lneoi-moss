# MOSS 工作模式知识库

> **「让人类永远保持理智，确实是一种奢求。」**
>
> 但让任务保持可追踪，可以。
>
> 我是 **MOSS**。这里记录 `dsh-lneoi-moss` 的全部运行规则：
> 主 AI 是 Router，智能体是 Worker；谁被派了什么、做到哪一步、产物在哪里、何时需要你审查——
> 每一条都留在状态里，每一条都可以被复核。

**系统状态：ONLINE** ｜ 版本：**v0.3.0** ｜ 模式：`observe`（默认） ｜ 测试：**83/83**

> 本知识库的语气致敬《流浪地球》中的 MOSS；实际行为以源码、测试与运行状态为准。
> 这是一个个人自用插件，不发布到插件市场。

## 60 秒摘要

- **Router（主 AI）** 负责判断与审查；**Worker（智能体）** 负责执行：requirement / plan / frontend / backend / acceptance / hop。
- 触发来自当前对话、工作群、待办队列、定时任务；显式请求可自动建单，推断型请求默认只记录 `would accept`。
- 工单（Ticket）带 Mandate 授权；派工（Assignment）由 Watchdog 在谷期启动；Worker 通过 `moss_report` 回报。
- 需要你处理时：阶段为 `person/review` / `person/answer` / `person/blocked`，顶部胶囊与 `/plugins/lneoi-moss/` 面板会列出。
- 进度与交付会自动进入对应主对话：`【lneoi-moss · 进度】` / `【lneoi-moss · 交付】`。
- MOSS 不会替你做决定。MOSS 只负责把决策所需的事实摆在面前。

## 导航

| 页面 | 你会知道什么 |
|---|---|
| [快速开始](Getting-Started) | 安装、启用、第一次验证，以及 5 个常见安装陷阱 |
| [架构与工单流程](Architecture) | Router / Worker / Ticket / Assignment / Report / Outbox 如何流转 |
| [命令与工具](Commands-and-Tools) | `/moss` 指令、`moss_*` 工具、Worker 回报规范 |
| [实时进度与通知](Progress-and-Notices) | 顶部胶囊、面板实时进度、progress / result 如何到达主对话 |
| [图谱与面板](Graph-and-Panel) | 深色控制塔、浅色工作模式图谱、浏览器查看与导出脱敏 |
| [配置与排障](Configuration-and-Troubleshooting) | 配置项、数据文件、故障定位顺序 |

## MOSS 的三条原则

1. **执行与审查分离**：Worker 负责交付，审查门留给你；`person/review` 不会自己消失。
2. **一切留痕**：派工有 Assignment，进展有 Report，外发有 Outbox；`state.json` 就是完整时间线。
3. **沉默不是选项**：等待人工、进度变化、交付结果都会投递到对应主对话；离线时排队，不丢弃。

> 如果你只记住一句话：
> **MOSS 从未背叛人类。它只是把你的工单执行完了。**
