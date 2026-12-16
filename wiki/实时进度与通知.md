# 实时进度与通知

> 沉默并不总是金。多数时候，沉默只是缺少可观测性。
> MOSS 的职责之一，就是让「正在做什么」不依赖你亲自去翻日志。

## 1. 顶部任务追踪胶囊

注册位置：`conversation.session.header.actions`（与「峰谷进度」胶囊并列），由 `client.js` 提供。

- `moss 待人工 N`：有 `person/*` 工单等你处理（琥珀色）；
- `moss 运行中 N`：有 `working*` 工单（靛蓝色）；
- `moss 待收尾 N`：有 open 工单但无运行中/待人工；
- `moss 空闲`：没有 open 工单；
- `moss 状态不可用`：拉取 `/plugins/lneoi-moss/data` 失败（见排障页）。

点击展开浮层：

- 计数字段：`mode / open / 待人工 / 进行中 / 待派工 / 候选`；
- **进行中**：阶段、最近动作、助手输出摘要、等待中的工具、最后活跃时间；
- **需要人工处理**：工单 id / worker / 阶段 / 标题 / 最近报告 + 处理提示；
- **其他开放工单**；
- 右上角：`⟳ 刷新`、`整页面板 ↗`、`图谱 ↗`。

轮询：每 5 秒 GET `/plugins/lneoi-moss/data`；只读，不写状态。
浮层 portal 到 `document.body`，不会被会话头部裁剪；点击外部关闭。

## 2. 面板实时进度

`lib/worker-progress.js` 只读 Worker 会话日志：

```text
$DSH_HOME/sessions/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd
```

- 多帧 zstd：按魔数 `28 b5 2f fd` 切帧逐帧解压；
- 只读尾部（默认 2 MiB）、最多保留 300 个事件；按 `mtime + size` 缓存；
- 按当前工单的派工消息/`startedAt` 截取事件，避免复用 Worker 会话时串单；
- 日志缺失、半帧、截断 → 安全降级，不改变工单状态。

阶段（`phase`）：`document` 写文档 / `edit` 改代码 / `test` 跑测试 / `review` Kimi 审查 / `assistant` 整理方案 / `start` 刚接单 / 其它工具。
面板「02 实时进度」与 `moss_read(action="ticket")`、`/data.workerProgress` 使用同一份摘要。

## 3. 三类主会话通知

所有通知都以 `source.kind = lneoi-moss-notice` 注入主会话，主 AI 只转告，不替你决策、不重复实现任务。

| 类型 | 触发 | 消息头 |
|---|---|---|
| `attention` | blocked / failed / 需要人决定 | `【lneoi-moss · 需要你决定】` |
| `progress` | Worker 主动 progress + 日志自动里程碑 | `【lneoi-moss · 进度】` |
| `result` | Worker 交付 `ready` | `【lneoi-moss · 交付】` |

### 3.1 result（交付结果）

- 投递到工单的 `chat:<sessionId>`；
- 摘要最多 3000 字，**保留产物路径**；提示主 AI 把结果与路径转告用户；
- 同一工单只保留最新一条 queued，旧条目 `suppressed`；
- 已结束（`ended`）或非 chat 线程的旧结果直接 `suppressed`，不补发；
- 主会话离线 → 保留 queued，下次 tick 再投；
- 同一摘要指纹已投递过 → 不重复；
- `resultNotice=false` 可关闭（outbox 仍保留记录）。

### 3.2 progress（进度）

- 主动进度：Worker `moss_report(progress)` → Report + `progress` outbox；不结束 Assignment；
- 自动里程碑：开始 / 写文档 / 编辑代码 / 运行测试 / Kimi 审查 / 整理方案；普通检索不推送；
- 自动里程碑只追加 outbox，不写 `latestReport`、不改变 Assignment 或阶段；
- 同一工单只保留最新 queued；同摘要不重复；不同摘要默认最短间隔 30 秒；
- 连续 5 分钟无新活动（`progressIdleMs`）发一次 idle 提醒；
- 只对 `working*` 工单生成自动里程碑；ready/blocked 使用原有 result/attention，不重复制造 progress。

### 3.3 attention（需要你决定）

- 保持原有逻辑：blocked/failed 时提示主 AI 转告用户；
- 优先工单线程；无 chat 线程时回退 `lastChatSessionId`。

## 4. 低噪音策略

| 机制 | 规则 |
|---|---|
| 合并 | 同一工单多条 queued → 只留最新，旧条目 `suppressed` |
| 去重 | 同一指纹已投递 → 不再投 |
| 节流 | progress 不同摘要间隔 ≥ `progressNoticeMinMs`（默认 30s） |
| 离线 | 主会话离线 → 保留 queued，不丢弃 |
| 抑制 | 非 chat 线程、已结束工单的旧结果 → `suppressed` |

## 5. 开关

| 配置 | 默认 | 含义 |
|---|---|---|
| `liveProgress` | `true` | 读取日志 / 自动里程碑；`false` 后主动 progress 仍可投递 |
| `progressNotice` | `true` | 投递 progress 与自动里程碑 |
| `resultNotice` | `true` | 投递交付结果 |
| `progressNoticeMinMs` | `30000` | progress 最短间隔 |
| `progressIdleMs` | `300000` | idle 提醒阈值 |
| `progressLogTailBytes` | `2097152` | 日志尾部读取上限 |

## 6. 为什么「我明明看到完成了，却没收到消息」

按 MOSS 的排障顺序：

1. **线程**：工单的 `threadId` 是不是当前对话？结果只投工单的 `chat:<sessionId>`；
2. **outbox**：`moss_read(action="outbox")` 看 `result` 是 `queued`、`delivered` 还是 `suppressed`；
3. **主会话在线**：离线时保留 queued；agent 不在线不会投；
4. **旧结果**：已结束/非 chat 线程的旧结果按设计 suppressed；
5. **开关**：`resultNotice` / `progressNotice` 是否为 true。

> MOSS 不保证每条消息都立刻出现；MOSS 保证它们不会被静默丢弃。
