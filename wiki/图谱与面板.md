# 图谱与面板

> 一张好的图，不是把系统画得好看，而是让人类在三秒内看出：
> 谁在做、谁在等、哪条线断了。
> MOSS 对此的要求是：**先可读，再美观。**

## 1. 观测面板（深色控制塔）

地址：`GET /plugins/lneoi-moss/`（需要 DSH 登录态；每 4 秒刷新）。

- 顶部：`ROUTER MODE` / `OPEN TICKETS` / `HUMAN ATTENTION` / `PENDING ASSIGNMENT` / `CANDIDATES`；
- `01 需要人工处理`：待人工工单 + 最近报告；
- `02 实时进度`：每个 open 工单的阶段、最近动作、助手摘要、等待工具、最后活跃、最近报告；
- `03 工单`：全量工单表（深色、sticky 表头、短枚举不拆词）；
- 其余：决定记录 / 健康 / 触发 / Outbox；
- 头部按钮：`原始 JSON`、`工作模式图谱 ↗`。

> 它只读。不要在面板里找「通过 / 拒绝」按钮——那是主对话的职责。

## 2. 工作模式图谱（浅色 light-first）

地址：`GET /plugins/lneoi-moss/graph`；数据：`/graph.json`。

五层结构：

1. **入口 / 触发来源**：你、lneoi-工作群、待办队列、定时任务；
2. **线性工作主线**：需求分析 → 主对话审查 → 开发计划+DBA → 需求反向校验 → 主对话审查；
3. **开发 → 验收**：前端 / 后端 / Hop → 验收助手 → 修复回流；
4. **控制面**：lneoi-moss 控制面 + 峰谷闸门；
5. **基础 / 横切**：雪花 ID 门禁、MySQL 探针、统一规则库、Chrome RPA、外围插件。

另外包含独立第二方案 **Kimi 对抗智能体**（K 节点）：不经过 moss 派工；规则/经验由 rule-hub 只读汇总。

交互：

- 点击节点聚焦（高亮相邻边、弱化无关节点）；Enter / Space 选择；Esc / `总览` 复位；
- 默认显示完整总览；
- 悬停连线看完整说明；右侧 `NODE INSPECTOR` 看角色、连接、最近报告；
- `kimi → rule-hub` 走左侧独立通道，不穿过节点卡片。

## 3. 浏览器查看与导出

- 图谱页顶部 `浏览器查看 ↗` → `POST /plugins/lneoi-moss/graph/open`；
- Host 生成自包含 HTML 到 `$DSH_HOME/lneoi-moss/exports/work-mode-graph-<ts>-<uuid>.html`；
- 交给宿主 `desktopFiles.open()` 用系统默认浏览器打开；
- 导出 HTML 对 `Worker 会话 <id>` 做脱敏，隐藏指向 DSH 路由的按钮；
- 失败回退：返回 `{ok:true, opened:false, path, reason}`，页面提示路径；文件仍可读；
- 并发请求使用独立文件名，不会互相覆盖；历史导出由用户手动清理。

## 4. 顶部任务追踪胶囊

- 注册：`client.js` → `conversation.session.header.actions`（id `lneoi-moss-tracker`，order 0）；
- 浮层：`整页面板 ↗` 调用 `layout.selectPanel('lneoi-moss-panel')`（左侧入口由 `dsh-ts-erp4-ai-group` 提供 iframe）；
  找不到入口时回退 `window.open('/plugins/lneoi-moss/')`；
- 数据：每 5 秒只读 `/plugins/lneoi-moss/data`；
- 渲染异常会被组件级 `Guard` 隔离，不影响 DSH 其他部分。

## 5. 视觉约束

- 面板：深色；图谱：light-first（`prefers-color-scheme: dark` 仅作可选）；
- 所有文字经转义；导出脱敏；不引入外部 CDN / JS 库；
- 图谱节点/边语义：`flow` 主线实线、`control` 控制虚线、`support` 基础细线。

> 如果你觉得图上的某条线画错了，先怀疑数据；MOSS 相信事实，不相信直觉。
