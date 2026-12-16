/**
 * lneoi-moss · 工作模式图谱（Agent / 插件 / 支撑服务）
 *
 * 图谱回答三个问题：这套工作模式下「有哪些角色 / 插件」、
 * 「谁调用谁（输入/输出是什么）」、「它们分别在哪里被用到」。
 * 节点位置为手工布局，保证主线稳定可读；实时信息（mode / 峰谷 / 工单数）
 * 来自 Engine 与健康快照，安装状态/版本来自 profile 与插件目录。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const NODE_W = 210
const NODE_H = 76

// 五层画布：入口 → 需求/计划主线 → 开发/验收 → 控制底座 → 横切能力。
// 主线的五个节点共用 y 坐标，确保阅读顺序是一条真正的水平线。
const NODE_DEFS = [
  {
    id: 'user', label: '你（人类）', kind: 'human', layer: '入口', glyph: '人', x: 160, y: 60,
    desc: '你在当前对话 / 工作群里发消息，或在工作群输入 /moss …。你只负责目标设定与验收；Worker 需要你回答时，会以工单待人工 / attention 的形式出现。',
  },
  {
    id: 'ai-group', label: 'lneoi-工作群', kind: 'ui', layer: '入口', glyph: '群', x: 410, y: 60,
    pkg: 'dsh-ts-erp4-ai-group',
    desc: 'dsh-ts-erp4-ai-group：工作群面板（工单板 + Worker 时间线 + /moss 输入）。每 3 秒轮询 /plugins/lneoi-moss/data；输入 /moss 时用 remote.commands.execute 调主会话的 /moss 指令；左侧还有 lneoi-moss 独立面板入口。',
  },
  {
    id: 'kimi', label: 'Kimi 对抗智能体', kind: 'kimi', layer: '入口 · 独立第二方案', glyph: 'K', x: 660, y: 60,
    pkg: 'dsh-kimi-agent',
    desc: 'dsh-kimi-agent：与 DeepSeek 对抗的独立第二方案 AI。用户主动点名「让 Kimi 干XXX」等才触发，单任务一次性、session 隔离；真实模型 kimi-coding/k3.1-pro。工具 kimi_ask / kimi_gate / kimi_guide / kimi_lesson；规则库与自学习经验保存在 ~/.dsh/kimi-agent/，并由 rule-hub 实时汇总（只读聚合，默认不自动双写）。它不经过 lneoi-moss Worker 派工，可由主对话审查门提交 DeepSeek 方案做独立对抗评审。',
  },
  {
    id: 'todo-queue', label: '待办队列', kind: 'source', layer: '入口', glyph: '待', x: 910, y: 60,
    pkg: 'dsh-todo-queue',
    desc: 'dsh-todo-queue：待办队列（~/.dsh/todo-queue/state.json）。lneoi-moss 只读其中 pending 条目，生成 source=todo 的推断型 Trigger（默认 observe，不改写队列）。',
  },
  {
    id: 'schedule', label: '定时任务', kind: 'source', layer: '入口', glyph: '时', x: 1160, y: 60,
    desc: 'DSH 内置 schedule（schedule_* 工具）：lneoi-moss 只读 catalog/history 中在本插件启动之后实际投递的记录，生成 source=schedule 的推断型 Trigger。',
  },
  {
    id: 'requirement', label: '需求分析智能体', kind: 'agent', layer: '主线 · 需求原型', glyph: '需', x: 160, y: 188,
    pkg: 'dsh-lneoi-erp4-requirement',
    worker: 'requirement',
    desc: 'dsh-lneoi-erp4-requirement：ts-erp4 需求分析 Worker。工具 requirement_guide / requirement_refs / requirement_write / requirement_check / requirement_report / requirement_lesson；先写需求原型并请主对话审查，计划完成后再做需求↔计划反向交叉校验。',
  },
  {
    id: 'review-req', label: '主对话审查', kind: 'human', layer: '主线 · 审查门', glyph: '审', x: 410, y: 188,
    desc: '需求原型写完后，requirement_report(stage="prototype") 会要求「请主对话审查」；主 AI 向你汇报，你审查需求原型是否完整/口径是否正确。审查通过前不派 plan；未通过则回到 requirement 修订。',
  },
  {
    id: 'plan', label: '开发计划+DBA 智能体', kind: 'agent', layer: '主线 · 开发计划 / DBA', glyph: '计', x: 660, y: 188,
    pkg: 'dsh-lneoi-erp4-plan',
    worker: 'plan',
    desc: 'dsh-lneoi-erp4-plan：ts-erp4 开发计划+DBA Worker。工具 plan_guide / plan_refs / plan_write / plan_check / plan_report / plan_lesson；读需求原型先写需求覆盖矩阵，再写开发计划；涉及数据结构变更时产出表设计/DDL 草案（MySQL 5.7，只交付不执行）。',
  },
  {
    id: 'requirement-check', label: '需求反向校验', kind: 'agent', layer: '主线 · 交叉校验', glyph: '核', x: 910, y: 188,
    pkg: 'dsh-lneoi-erp4-requirement',
    worker: 'requirement',
    desc: '开发计划 ready 后，主对话再派 requirement Worker 读需求原型与开发计划，逐条核对需求是否被覆盖、计划是否引入新口径/未确认前提，产出 requirement_write(kind="crosscheck")；最多一轮，争议交主对话裁决。',
  },
  {
    id: 'review-plan', label: '主对话审查', kind: 'human', layer: '主线 · 审查门', glyph: '审', x: 1160, y: 188,
    desc: '主对话审查需求↔计划交叉校验结果与 DBA 表设计（如有）；未闭环问题由你裁决。最终审查通过后才进入开发，未通过则不派前端/后端/Hop。',
  },
  {
    id: 'hop', label: 'Apache Hop 智能体', kind: 'agent', layer: '主线 · 开发', glyph: 'H', x: 660, y: 322,
    pkg: 'dsh-hop',
    worker: 'hop',
    desc: 'dsh-hop：Apache Hop 管道/工作流 Worker。工具 hop_version / hop_docs / hop_lesson；版本必须先确认（当前全局 2.16.0），再按官方手册读组件；经验自动沉淀到 hop-dev。',
  },
  {
    id: 'backend', label: 'Java 后端智能体', kind: 'agent', layer: '主线 · 开发', glyph: '后', x: 910, y: 322,
    pkg: 'dsh-lneoi-erp4-backend',
    worker: 'backend',
    desc: 'dsh-lneoi-erp4-backend：ts-erp4 后端 Worker（Spring Boot 3 + MyBatis + BO）。工具 backend_guide / backend_refs / backend_lesson；首次写后端 Java/.xml/.sql 的后端闸门对 lneoiMoss Worker 自动 allowed；改完必须 mvn 编译/测试。',
  },
  {
    id: 'frontend', label: '前端智能体', kind: 'agent', layer: '主线 · 开发', glyph: '前', x: 1160, y: 322,
    pkg: 'dsh-ts-erp4-frontend',
    worker: 'frontend',
    desc: 'dsh-ts-erp4-frontend：ts-erp-ui（Vben Admin 5 + ant-design-vue + vxe-table）前端 Worker。工具 frontend_guide / frontend_refs / frontend_page_check / frontend_lesson；首次写 ts-erp-ui 文件的前端闸门对 lneoiMoss Worker 自动 allowed（via=worker-preapproved）。',
  },
  {
    id: 'acceptance', label: '验收助手', kind: 'agent', layer: '主线 · 验收', glyph: '验', x: 910, y: 452,
    pkg: 'dsh-lneoi-erp4-acceptance',
    worker: 'acceptance',
    desc: 'dsh-lneoi-erp4-acceptance：ts-erp4 黑盒验收 Worker。工具 acceptance_plan / acceptance_checklist / acceptance_lesson / acceptance_report；验收 ready 时用 findings 结构化缺陷（owner 指定修复者），触发 验收→修复→复验 闭环。',
  },
  {
    id: 'moss', label: 'lneoi-moss 控制面', kind: 'core', layer: '控制面 · 贯穿全程', glyph: '控', x: 510, y: 586, w: 400, h: 86,
    pkg: 'dsh-lneoi-moss',
    desc: 'lneoi-moss v0.2.0：Router（主 AI）+ Gate/Policy + Ticket/Mandate/Assignment + Report/Outbox + Watchdog + Executor。负责谁能接活、工单/授权/复验、峰期暂停与恢复；/moss 指令、moss_* 工具、/plugins/lneoi-moss/ 面板都来自它。它横贯管线负责派工/回报，但阶段顺序由上面的主线与主对话审查决定。',
  },
  {
    id: 'tariff-gate', label: '峰谷闸门', kind: 'plugin', layer: '控制面 · 执行闸门', glyph: '峰', x: 1100, y: 594,
    pkg: 'dsh-tariff-gate',
    desc: 'dsh-tariff-gate：宿主层峰谷闸门。写 ~/.dsh/tariff-gate-state.json，并通过 tariffGate 服务暴露 phase / paused / setSessionPolicy。lneoi-moss 只读它决定是否派新工单（峰期 Pause Gate），并把 Worker 会话策略设为 defer；峰期被停住的 Worker 回合由 moss requeue，谷期带恢复说明重派。',
  },
  {
    id: 'snowflake-gate', label: '雪花 ID 门禁', kind: 'plugin', layer: '基础/横切', glyph: '雪', x: 160, y: 722,
    pkg: 'dsh-snowflake-gate',
    desc: 'dsh-snowflake-gate：任何含雪花 ID 的 SQL（菜单 SQL、初始化脚本、测试数据等）写入前，必须先调 snowflake_gate 确认设备码（workerId / datacenterId，项目规范 / 本机 / 手动输入），再原样写入它返回的 19~20 位纯数字 id。后端智能体写 ts_auth_system_menu 等菜单 SQL 时必用。',
  },
  {
    id: 'mysql-readonly', label: '只读 MySQL 探针', kind: 'plugin', layer: '基础/横切', glyph: '库', x: 410, y: 722,
    pkg: 'dsh-mysql-readonly',
    desc: 'dsh-mysql-readonly：只读 MySQL 工具 mysql_query / mysql_schema / mysql_servers。后端智能体查 dev 只读实例表结构/数据、核对菜单权限 auth_url 时使用；护栏按 host 默认拒绝 UAT 与 test 实例。',
  },
  {
    id: 'rule-hub', label: '统一规则库', kind: 'plugin', layer: '基础/横切', glyph: '规', x: 660, y: 722,
    pkg: 'dsh-rule-hub',
    desc: 'dsh-rule-hub：统一规则/经验中心（/plugins/rule-hub/ + rule_hub 工具）。实时汇总 requirement / plan / frontend / backend / hop / acceptance / Kimi / lneoi-moss 的硬规则、技能、checklist 与经验；各 Worker 通过自己的 lesson 工具或 rule_hub 沉淀，Router / 面板可检索。',
  },
  {
    id: 'chrome-bridge', label: 'Chrome RPA 桥', kind: 'plugin', layer: '基础/横切', glyph: 'C', x: 910, y: 722,
    pkg: 'dsh-chrome-bridge',
    desc: 'dsh-chrome-bridge：chrome 工具（RPA Bridge 扩展 + 本地桥 127.0.0.1:8765），只在专用 [RPA] 标签组操作。验收助手用它跑黑盒验收、截图取证、用 click_trusted 触发下载并校验导出文件。',
  },
  {
    id: 'peripheral', label: '外围插件', kind: 'external', layer: '外围', glyph: '外', x: 1160, y: 722,
    desc: '不参与 lneoi-moss 工单链路的外围/桌面插件：dsh-pet（桌宠）、dsh-pet-ai-bridge、dsh-deepseek-monitor（余额监控）、dshmarket（插件市场）等。它们不会出现在派工/报告中。',
  },
]

const EDGE_DEFS = [
  // 入口 / 控制
  { from: 'user', to: 'ai-group', label: '打开/输入工作群、查看工单板与时间线', kind: 'control', bend: 0 },
  { from: 'user', to: 'kimi', label: '主动点名「让 Kimi 干XXX」→ 单任务一次性门禁（session 隔离）→ 真实模型 kimi-coding/k3.1-pro', kind: 'control', bend: -85 },
  { from: 'review-req', to: 'kimi', label: '主对话提交 DeepSeek 需求方案 ↔ Kimi 独立对抗评审 / 第二方案（不经过 moss Worker 派工）', kind: 'support', bidirectional: true, bend: 0 },
  { from: 'review-plan', to: 'kimi', label: '主对话提交 DeepSeek 计划与交叉校验 ↔ Kimi 独立质疑、反例与替代实现（不经过 moss Worker 派工）', kind: 'support', bidirectional: true, bend: 0 },
  { from: 'kimi', to: 'rule-hub', label: 'Kimi 规则 / 自学习经验 → 统一规则库实时汇总（只读聚合，默认不自动双写）', kind: 'support', via: [{ x: 140, y: 136 }, { x: 140, y: 700 }, { x: 765, y: 700 }] },
  { from: 'user', to: 'moss', label: '当前对话消息 / 工作群输入 `/moss …` 指令', kind: 'control', bend: -86 },
  { from: 'ai-group', to: 'moss', label: '每 3s 读 /plugins/lneoi-moss/data · remote.commands.execute("/moss …") · 打开 /graph', kind: 'control', bend: -70 },
  { from: 'todo-queue', to: 'moss', label: 'Source：只读 state.json 的 pending → inferred Trigger（observe 只记录 would accept）', kind: 'control', bend: 62 },
  { from: 'schedule', to: 'moss', label: 'Source：只读 catalog/history 的投递记录 → inferred Trigger', kind: 'control', bend: 90 },

  // 线性工作主线（按阶段顺序）
  { from: 'user', to: 'requirement', label: '提出目标 → 主对话派 requirement 写需求原型（/moss 需求 …）', kind: 'flow', bend: 0 },
  { from: 'requirement', to: 'review-req', label: 'requirement_report(stage="prototype")「请主对话审查」', kind: 'flow', bend: 0 },
  { from: 'review-req', to: 'plan', label: '审查通过 → 派 plan 写需求覆盖矩阵 + 开发计划 + 条件性 DBA 表设计', kind: 'flow', bend: 0 },
  { from: 'plan', to: 'requirement-check', label: 'plan_report(ready)「请主对话审查」→ 审查通过后派 requirement 反向交叉校验', kind: 'flow', bend: 0 },
  { from: 'requirement-check', to: 'review-plan', label: 'requirement_report(crosscheck)「请主对话审查」（最多一轮）', kind: 'flow', bend: 0 },
  { from: 'requirement-check', to: 'plan', label: '未覆盖 / 冲突项 → 回主对话裁决（必要时修订计划）', kind: 'flow', bend: 68 },
  { from: 'review-plan', to: 'frontend', label: '最终审查通过 → 派开发（/moss 前端 …）', kind: 'flow', bend: 0 },
  { from: 'review-plan', to: 'backend', label: '最终审查通过 → 派开发（/moss 后端 …）', kind: 'flow', bend: -22 },
  { from: 'review-plan', to: 'hop', label: '最终审查通过 → 派开发（/moss hop …）', kind: 'flow', bend: -36 },
  { from: 'frontend', to: 'acceptance', label: '开发 ready → 主对话派验收（开发可按模块并行，验收在开发之后）', kind: 'flow', bend: -16 },
  { from: 'backend', to: 'acceptance', label: '开发 ready → 主对话派验收', kind: 'flow', bend: 0 },
  { from: 'hop', to: 'acceptance', label: '开发 ready → 主对话派验收', kind: 'flow', bend: -16 },
  { from: 'acceptance', to: 'frontend', label: 'findings.owner=frontend → 建修复单 → 修复后自动回验收复验', kind: 'flow', bend: 58 },
  { from: 'acceptance', to: 'backend', label: 'findings.owner=backend → 建修复单 → 自动回验收复验', kind: 'flow', bend: 58 },
  { from: 'acceptance', to: 'hop', label: 'findings.owner=hop → 建修复单 → 自动回验收复验', kind: 'flow', bend: 58 },

  // 控制面派工 / 回报
  { from: 'moss', to: 'requirement', label: '派工需求原型 / 反向校验 Assignment ↔ moss_report（请主对话审查）；闸门预授权', bidirectional: true, kind: 'control', bend: -110 },
  { from: 'moss', to: 'plan', label: '派工开发计划+DBA Assignment ↔ moss_report（请主对话审查）；闸门预授权', bidirectional: true, kind: 'control', bend: -72 },
  { from: 'moss', to: 'frontend', label: 'Executor 派工 Assignment（ticket worker=frontend）↔ moss_report 回报；闸门预授权', bidirectional: true, kind: 'control', bend: 48 },
  { from: 'moss', to: 'backend', label: 'Executor 派工 Assignment（ticket worker=backend）↔ moss_report 回报；闸门预授权', bidirectional: true, kind: 'control', bend: 24 },
  { from: 'moss', to: 'acceptance', label: '派工验收 Assignment ↔ moss_report(findings / ready / blocked)', bidirectional: true, kind: 'control', bend: -24 },
  { from: 'moss', to: 'hop', label: '派工 Hop Assignment ↔ moss_report 回报', bidirectional: true, kind: 'control', bend: -52 },
  { from: 'moss', to: 'tariff-gate', label: '读 paused/phase（Pause Gate）；Worker 会话执行前设 setSessionPolicy(defer)；峰期中断重排', bidirectional: true, kind: 'control', bend: 0 },

  // 基础 / 横切支撑
  { from: 'backend', to: 'snowflake-gate', label: '写菜单/初始化/测试 SQL 前调 snowflake_gate 确认设备码 → 取 19~20 位雪花 id（gate 在 Host）', kind: 'support', bend: -82 },
  { from: 'backend', to: 'mysql-readonly', label: '只读查 dev 表结构/数据/字典（拒 UAT/test）', kind: 'support', bend: -64 },
  { from: 'requirement', to: 'rule-hub', label: 'requirement_lesson / 自动学习 → 规则库汇总', kind: 'support', bend: -92 },
  { from: 'plan', to: 'rule-hub', label: 'plan_lesson / 自动学习 → 规则库汇总', kind: 'support', bend: 72 },
  { from: 'frontend', to: 'rule-hub', label: 'frontend_lesson / 自动学习 → 规则库汇总', kind: 'support', bend: 86 },
  { from: 'backend', to: 'rule-hub', label: 'backend_lesson / 自动学习 → 规则库汇总', kind: 'support', bend: 44 },
  { from: 'acceptance', to: 'rule-hub', label: 'acceptance_lesson / acceptance_report → 规则库汇总', kind: 'support', bend: -34 },
  { from: 'hop', to: 'rule-hub', label: 'hop_lesson / 自动学习 → 规则库汇总', kind: 'support', bend: 34 },
  { from: 'acceptance', to: 'chrome-bridge', label: 'chrome 工具在 [RPA] 标签组验收、截图、下载校验', kind: 'support', bend: 0 },
]

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function resolveProfileDir(dshHome) {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  return path.join(dshHome, 'profiles', 'desktop')
}

export function buildWorkModeGraph({ engine, getHealth, dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh') } = {}) {
  const profileDir = resolveProfileDir(dshHome)
  const pluginsDir = path.join(dshHome, 'profiles', 'plugins')
  const profilePkg = readJson(path.join(profileDir, 'package.json')) ?? {}
  const deps = new Set([
    ...Object.keys(profilePkg.dependencies ?? {}),
    ...((profilePkg.dsh && profilePkg.dsh.profile && profilePkg.dsh.profile.bundles) || []),
  ])
  const health = typeof getHealth === 'function' ? getHealth() : null
  const tickets = engine && typeof engine.tickets === 'function' ? engine.tickets() : []
  const openByWorker = {}
  for (const t of tickets) {
    if (String(t.stage ?? '').startsWith('ended/')) continue
    openByWorker[t.worker] = (openByWorker[t.worker] ?? 0) + 1
  }
  const overview = engine && typeof engine.overview === 'function' ? engine.overview() : null

  const nodes = NODE_DEFS.map((def) => {
    const node = {
      ...def,
      w: def.w ?? NODE_W,
      h: def.h ?? NODE_H,
      installed: null,
      version: '',
      live: '',
    }
    if (def.pkg) {
      const dir = path.join(pluginsDir, def.pkg)
      const pkg = readJson(path.join(dir, 'package.json'))
      node.installed = Boolean(pkg) || deps.has(def.pkg)
      node.version = pkg && pkg.version ? String(pkg.version) : ''
    }
    if (def.id === 'moss' && overview) {
      node.live = `mode=${overview.mode}｜工单 open ${overview.counts?.openTickets ?? 0}｜候选 ${overview.counts?.candidates ?? 0}`
    }
    if (def.worker) {
      const n = openByWorker[def.worker] ?? 0
      const session = health && health.workers && health.workers[def.worker]
        ? `Worker 会话 ${String(health.workers[def.worker].sessionId || '').slice(0, 18)}…`
        : '尚未创建 Worker 会话'
      node.live = `进行中/待处理工单 ${n}｜${session}`
    }
    if (def.id === 'tariff-gate' && health && health.lastPause) {
      node.live = `当前 ${health.lastPause.phase}｜paused=${health.lastPause.paused ? 'true' : 'false'}｜source=${health.lastPause.source || '?'}`
    }
    if (def.id === 'kimi') {
      node.live = 'kimi-coding/k3.1-pro｜主动点名 · 单任务一次性 · session 隔离｜独立第二方案（不经过 moss 派工）'
    }
    return node
  })

  return {
    generatedAt: new Date().toISOString(),
    title: 'lneoi-moss 工作模式图谱',
    subtitle: '从目标到交付：一张图读懂 Agent 协作、审查门、控制面与共享能力',
    width: 1420,
    height: 860,
    nodes,
    edges: EDGE_DEFS.map((e) => ({ ...e, bidirectional: Boolean(e.bidirectional) })),
    legend: [
      { kind: 'human', label: '人类 / 审查门' },
      { kind: 'ui', label: '工作群 UI' },
      { kind: 'source', label: '触发来源' },
      { kind: 'core', label: '控制面' },
      { kind: 'agent', label: '智能体 Worker' },
      { kind: 'kimi', label: 'Kimi 第二方案' },
      { kind: 'plugin', label: '共享插件' },
      { kind: 'external', label: '外围' },
    ],
    notes: [
      '工作主线（粗实线）：需求原型 → 主对话审查 → 开发计划+DBA → 需求反向校验 → 主对话审查 → 开发 → 验收；缺陷走「修复单 → 复验」闭环。',
      '控制 / 派工（点虚线）：lneoi-moss 贯穿全流程负责建单、派工、授权、暂停恢复与回报；它不是流程中的一个并行步骤。',
      '双向箭头表示「派工 + 回报」或「读取 + 设置」；点击任意节点聚焦相邻关系，点击「总览」恢复完整图谱。',
      '前端/后端闸门、Hop 版本闸门都是各智能体插件内部逻辑；lneoiMoss Worker 会话会自动预授权。',
      'Kimi（K）是用户主动点名的独立第二方案：真实 kimi-coding/k3.1-pro；不经过 moss 派工。原生经验库在 ~/.dsh/kimi-agent/，由 rule-hub 只读聚合；默认不自动双写 deposits。',
    ],
  }
}

/** 计算一条边在节点边界之间的起止点与路径；via 可指定不经过节点卡片的折线通道。 */
export function edgeGeometry(edge, nodeMap) {
  const from = nodeMap[edge.from]
  const to = nodeMap[edge.to]
  if (!from || !to) return null
  const fc = { x: from.x + from.w / 2, y: from.y + from.h / 2 }
  const tc = { x: to.x + to.w / 2, y: to.y + to.h / 2 }
  const dx = tc.x - fc.x
  const dy = tc.y - fc.y
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const border = (c, n, w, h) => {
    const tx = Math.abs(n.x) > 1e-6 ? (w / 2) / Math.abs(n.x) : Infinity
    const ty = Math.abs(n.y) > 1e-6 ? (h / 2) / Math.abs(n.y) : Infinity
    const t = Math.min(tx, ty)
    return { x: c.x + n.x * t, y: c.y + n.y * t }
  }
  const start = border(fc, { x: ux, y: uy }, from.w, from.h)
  const end = border(tc, { x: -ux, y: -uy }, to.w, to.h)
  if (Array.isArray(edge.via) && edge.via.length > 0) {
    const points = [start, ...edge.via.map((point) => ({ x: Number(point.x), y: Number(point.y) })), end]
    if (points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return null
    const last = points[points.length - 2]
    const control = { x: (last.x + end.x) / 2, y: (last.y + end.y) / 2 }
    const lines = points.slice(0, -1).map((point) => `${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    return {
      start,
      end,
      control,
      points,
      d: `M ${lines.join(' L ')} Q ${control.x.toFixed(1)} ${control.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    }
  }
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }
  const defaultOffset = (Math.abs(ux) > 0.7 ? 18 : 10) * (fc.x < tc.x ? -1 : 1)
  const offset = typeof edge.bend === 'number' ? edge.bend : defaultOffset
  const control = { x: mid.x - uy * offset, y: mid.y + ux * offset }
  return {
    start,
    end,
    control,
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${control.x.toFixed(1)} ${control.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
  }
}
