# 配置与排障

> 故障不会因为被忽略而消失，只会因为未被定位而重复。
> MOSS 的排障顺序：**状态 → 线程 → outbox → 路由 → 日志 → 代码**。

## 1. 常用配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `mode` | `''`（沿用状态） | `off / observe / auto` |
| `autoDispatchChat` | `true` | 显式聊天命中规则时自动建单派工 |
| `workerDispatch` | `true` | 是否把 pending Assignment 真正派给 Worker |
| `workerRoot` / `*Cwd` | `D:\code\ts-erp4` / 空 | Worker 会话 cwd |
| `workerAgentPreset` | `standard` | Worker 会话 preset |
| `workerPermissionPreset` | `danger-full-access` | Worker 权限预设（`''` 不覆盖 DSH 默认） |
| `panel` | `true` | 面板/图谱路由 |
| `notifyAttention` / `notifyMs` | `true` / `2000` | attention 提醒 |
| `liveProgress` | `true` | 日志进度与自动里程碑 |
| `progressNotice` | `true` | progress 投递 |
| `resultNotice` | `true` | 交付结果投递 |
| `progressNoticeMinMs` | `30000` | progress 最短间隔 |
| `progressIdleMs` | `300000` | 无活动提醒阈值 |
| `progressLogTailBytes` | `2097152` | 日志尾部读取上限 |
| `watchdog` / `watchdogMs` | `true` / `2000` | Watchdog 开关与间隔 |
| `sourceChat` / `sourceTodo` / `sourceSchedule` | `true` | 触发来源 |
| `groupSessionIds` | `[]` | 工作群会话 id 列表 |
| `tariffStateFile` | `$DSH_HOME/tariff-gate-state.json` | 无 tariffGate 服务时的回退 |

完整默认值见 `index.js` 中 `Config`。

## 2. 数据文件

```text
$DSH_HOME/lneoi-moss/state.json         # 工单 / 授权 / Assignment / Report / Outbox
$DSH_HOME/lneoi-moss/exports/           # /graph/open 的导出 HTML
$DSH_HOME/sessions/.../*.jsonl.zstd     # Worker 会话日志（只读）
```

凭证与 API Key 不写入状态；Worker 的会话标识只在导出 HTML 中脱敏，普通面板/JSON 保持原值。

## 3. 故障定位

### 3.1 顶部胶囊显示「moss 状态不可用」

1. 确认 `/moss status` 是否可用：如果可用，说明 Host 插件已加载；
2. 检查面板路由：
   - 未登录请求 `/plugins/lneoi-moss/data` 返回 **401** → 路由正常；顶部失败是客户端/鉴权问题；
   - 返回 **404** → 路由未注册：插件早于 `webServer` 激活（v0.3.0 已用 `ctx.inject(['webServer'], …)` 修复）；
     重载插件；必要时看控制台日志 `[lneoi-moss] webServer 不可用，面板路由跳过`。
3. 若 401 但胶囊仍不可用：刷新 DSH 页面（重新装载 Client 与登录态）。

### 3.2 面板/图谱 404

- 先看 `panel` 配置是否为 true；
- 再确认插件 `webServer` 注册是否成功（见 3.1）；
- 重启 DSH 后曾出现插件先于 `webServer` 激活的时序问题，已修复；若仍复现，记录日志与时间点。

### 3.3 交付完成了，主对话没收到消息

1. `moss_read(action="outbox")` 查 `kind="result"` 的 `status`：
   - `queued`：主会话离线/不在线，保留待投；或 `resultNotice=false`；
   - `suppressed`：被更新的结果/已结束工单/非 chat 线程抑制；
   - `delivered`：已投递，去对应 `threadId` 的 `chat:<sessionId>` 查看；
2. 确认工单 `threadId` 是否当前对话；
3. 旧版本的 `result` 曾只进 outbox 未投递；v0.3.0 的 notifier 已支持 result（同工单只投最新、离线 queued）。

### 3.4 回复 `tkt-x` 没有落到工单上

- follow-up 只匹配**同一 `chat:<sessionId>` 线程**；
- 在别的对话里带工单号不会被附加；请回原对话，或直接 `/moss stop`。

### 3.5 Worker 不启动 / 没有进度

- 峰期被峰谷闸门暂停 → 检查 tariff 服务/状态与策略（峰期放行 / defer）；
- `mode=observe` 且是推断型触发 → 只记录 would accept，未建单；
- `workerDispatch=false` → 只体检不派工；
- 顶部/面板看 `pendingAssignments` 与 `health`。

### 3.6 Worker 缺工具 / 权限不足

- 检查 `workerAgentPreset` / `workerPermissionPreset`；
- 看 executor 日志与 Worker 会话首条工具调用；
- lneoi-moss 通过 `ctx.provide('lneoiMoss', …)` 标记 Worker 会话，权限门禁可识别 super-agent 会话。

### 3.7 顶部胶囊不出现

- `client.js` 属于 DSH Web Client 入口；新增 `dsh.client` 后需要重载插件并刷新 DSH 页面/重开客户端；
- 可用 `cordis_inspect`（client）查看 `conversation.session.header.actions` 是否有 `lneoi-moss-tracker` occupant；
- 如果组件异常，Guard 会显示 `⚠ moss 任务追踪异常` 而非拖垮页面。

## 4. 自检命令

```powershell
cd <插件目录>
node --test test\engine.test.mjs test\tools.test.mjs test\pause.test.mjs test\sources.test.mjs test\executor.test.mjs test\panel.test.mjs test\commands.test.mjs test\graph.test.mjs test\notifier.test.mjs test\worker-router.test.mjs test\worker-progress.test.mjs test\client.test.mjs
node test\demo.mjs
```

当前 83/83 通过。

> 如果你仍然找不到原因：把 `state.json` 的工单与 outbox、对应会话的 `threadId`、以及 `/moss status` 输出交给 MOSS。
> MOSS 不会猜。MOSS 会计算。
