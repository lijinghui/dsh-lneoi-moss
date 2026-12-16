# 快速开始

> 安装完成前，MOSS 只是一个目录；安装完成后，MOSS 才是你的工作模式。
> 请按顺序执行，不要跳过验证。跳过验证的后果，通常由下一位人类承担。

## 1. 环境

- DeepSeek Harness Desktop / DSH profile；
- Node.js ≥ 22；
- 本插件是 DSH bundle（Host `index.js` + Web Client `client.js` + bundle patch `cordis.patch.yml`）；
- 个人自用，不进入插件市场。

## 2. 安装

推荐用 `plugin_manager` 安装或添加到 profile：

```powershell
# 在 DSH 中调用 plugin_manager：
# action: install_bundle
# target: <本插件目录>  例如 C:\Users\<you>\.dsh\profiles\plugins\dsh-lneoi-moss
```

也可以在 DSH「Plugins → Add plugin」选择本目录。
安装后 profile 中会出现 `dsh-lneoi-moss` 依赖与 bundle 行；不需要手工改 `cordis.patch.yml`。

> 新增或修改 `client.js` / `dsh.client` 后：重载插件（或刷新 DSH 页面 / 重开客户端）。
> 只重载 Host 不会让浏览器装载新的 Client 模块。

## 3. 验证清单

安装完成后逐项检查：

1. 会话里出现 `moss_read / moss_route / moss_trigger / moss_ack / moss_report` 工具与 `/moss` 指令；
2. `/moss status` 返回 total 总览；
3. `/plugins/lneoi-moss/` 能打开深色控制塔（需要 DSH 登录态）；
4. `/plugins/lneoi-moss/data` 返回 JSON（未登录请求返回 401 属于正常，说明路由存在）；
5. 会话标题行右侧出现 `moss 待人工 N` / `moss 运行中 N` 胶囊；
6. `/plugins/lneoi-moss/graph` 能打开浅色工作模式图谱。

### 路由自检：401 与 404 的区别

```powershell
Invoke-WebRequest -Uri 'http://127.0.0.1:<DSH_PORT>/plugins/lneoi-moss/data' -UseBasicParsing
```

- **401**：路由存在，需要 DSH 登录态 → 正常；浏览器带登录态即可访问；
- **404**：路由没有注册 → 先看是否插件早于 `webServer` 激活（v0.3.0 已用 `ctx.inject(['webServer'], …)` 修复）；
  若仍 404，重载插件并查看 DSH 控制台是否有 `[lneoi-moss] webServer 不可用，面板路由跳过`。

## 4. 第一次派工

在任意主对话中：

```text
/moss backend 给 tkt-示例 加一个只读接口的验收 SQL
```

或显式聊天（命中规则时自动建单）：

```text
请后端看一下这个接口的异常处理，并给出修复方案
```

随后：

- 看顶部胶囊 → 点开 `moss 运行中 1`；
- 面板 `/plugins/lneoi-moss/` → 「02 实时进度」；
- 等 Worker 回报 `ready` 后，对应主对话会出现 `【lneoi-moss · 交付】tkt-x …`，附带产物路径；
- 需要你审查时：在原对话回复 `tkt-x …`，或 `/moss stop tkt-x <原因>` 关闭。

## 5. 常见安装陷阱

| 现象 | 原因 | 处理 |
|---|---|---|
| 面板/JSON/图谱全部 404，但 `/moss status` 正常 | 插件先于 `webServer` 激活，路由被跳过 | v0.3.0 已修复；重载插件；检查控制台日志 |
| 顶部胶囊没有出现 | `dsh.client` 是新加的 Client 入口，页面未重载 | 重载插件 + 刷新 DSH 页面/重开客户端 |
| 顶部胶囊显示「moss 状态不可用」 | `/data` 404 或请求失败 | 同上；看面板路由是否 401 |
| 回复 `tkt-x` 却新建了工单 | 不在工单原对话线程 | 回到创建该工单的对话回复；或 `/moss stop` |
| Worker 不启动 | 峰期暂停 / `observe` / `workerDispatch=false` | 看健康状态与峰谷策略；必要时峰期放行 |
| Worker 缺工具或权限 | Worker 会话 preset / 权限预设不对 | 检查 `workerAgentPreset` / `workerPermissionPreset` 与 executor 日志 |

> MOSS 的建议：先确认路由，再确认会话线程，最后才怀疑代码。
> 90% 的「没有反馈」只是消息投到了另一个线程，或者结果还留在 outbox 里。
