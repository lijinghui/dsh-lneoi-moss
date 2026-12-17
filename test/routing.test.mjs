import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { mossTools } from '../lib/tools.js'
import { createMossCommandHandler } from '../lib/commands.js'
import {
  DEFAULT_POLICY,
  looksLikeStatusConfirmation,
  matchRules,
  workerHintFromText,
} from '../lib/policy.js'

const TKT19_TEXT = [
  '开发计划+DBA 任务：请基于已验收的需求原型 doc/Summary凭证推送UI触发入口与状态查询/Summary凭证推送UI触发入口与状态查询-需求原型.md（v3），',
  '编写「Summary 凭证推送 UI 触发入口与状态查询」的开发计划、正向需求覆盖矩阵（逐条覆盖需求章节/验收 A1~A23），并做条件性 DBA 表设计。',
  '要求：1) 开发计划按阶段给验收标准，覆盖登录态 Controller/Service 复用新引擎应用服务、后端凭证级预览与范围解析、范围排他/灰度开关、',
  '前端页面/路由/菜单权限节点、表名按 ts_fms_ 规范、MySQL 5.7 DDL 草案、索引与审计列；只交付文档与 DDL、不改代码、不启停服务；',
  'plan_check 自查后 plan_report 并请主对话审查。',
].join('')

const TKT20_TEXT = [
  '开发计划+DBA 任务：基于已验收需求原型 doc/Summary凭证推送UI触发入口与状态查询/Summary凭证推送UI触发入口与状态查询-需求原型.md（v3），',
  '产出开发计划、正向需求覆盖矩阵（逐条覆盖需求章节与验收 A1~A23）及 DBA 表设计。范围：登录态触发入口与凭证级预览、范围排他/灰度开关、',
  'ensureFrozen 快照冻结、逐张凭证推送、凭证推送任务只读查询、FAILED 显式重排、配置警告展示、结果未知查询确认/巡检/SLA、路由与功能节点规划、',
  '测试与上线回滚切流步骤。只交付文档与 DDL草案、不改代码、不启停服务；plan_check 自查后 plan_report 并请主对话审查。',
].join('')

function autoEngine() {
  const state = emptyState()
  state.policy.autoDispatchChat = true
  return { e: createEngine({ state }), state }
}

test('关键词匹配：英文按词边界；about / plan_check / MySQL 不再误命中', () => {
  const rules = DEFAULT_POLICY.rules
  assert.deepEqual(matchRules('README 和wiki帮我写写，还有about，用流浪地球moss的口气写一下', rules), [], 'about 不应命中 bo → backend')
  assert.deepEqual(matchRules('about plan_check plan_report MySQL', rules), [], 'plan_check / plan_report / MySQL 不应命中 plan / sql')
  assert.deepEqual(matchRules('开发计划 表设计 DBA', rules).map((r) => r.worker), ['plan'])
  assert.deepEqual(matchRules('backend 同步旧表名并回归', rules).map((r) => r.worker), ['backend'])
})

test('显式 Worker 提示：任务标题标签 / 派给指令优先；普通提问不产生提示', () => {
  assert.equal(workerHintFromText(TKT19_TEXT), 'plan')
  assert.equal(workerHintFromText('金蝶凭证推送迁移表设计收尾（DBA）：006 快照表 DDL 改名，同步表设计说明'), 'plan')
  assert.equal(workerHintFromText('需求分析任务：请为「Summary 凭证推送 UI」写需求原型'), 'requirement')
  assert.equal(workerHintFromText('把「backend 同步旧表名并回归」作为 tkt-8 follow-up 派给 backend'), 'backend')
  assert.equal(workerHintFromText('帮我看看开发计划哪里有问题'), '', '非任务标题标签的提问不应被当成 plan 提示')
  assert.equal(workerHintFromText('tkt-8 验收完成吧，已经有新的任务开始运行了'), '')
})

test('状态确认护栏：验收完成/确认没问题/关闭类短消息不自动派工；真实任务仍可派工', () => {
  for (const text of [
    'tkt-8 验收完成吧，已经有新的任务开始运行了',
    'tkt-18 已确认验收并关闭',
    'tkt-17 验收通过',
    '确认没问题',
    '验收完成',
  ]) {
    assert.equal(looksLikeStatusConfirmation(text), true, text)
  }
  for (const text of [
    '帮我验收 tkt-8',
    '验收采购订单页面',
    '帮我改前端页面加导出按钮',
    '金蝶凭证推送迁移表设计收尾（DBA）：006 快照表 DDL 改名',
  ]) {
    assert.equal(looksLikeStatusConfirmation(text), false, text)
  }
})

test('auto-dispatch：tkt-19 v1 长文案派 plan（不再被 Controller/Service/后端/菜单/权限拉去 backend）', () => {
  const { e } = autoEngine()
  const r = e.receive({ id: 'r-19', source: 'chat', threadId: 'chat:plan-19', text: TKT19_TEXT })
  assert.equal(r.outcome, 'accepted')
  assert.equal(r.worker, 'plan')
  const ticket = e.ticket(r.ticketId)
  assert.equal(ticket.worker, 'plan')
  assert.equal(ticket.mandate.workerHint, 'plan')
  assert.equal(ticket.mandate.dispatch, 'auto')
  assert.deepEqual(ticket.mandate.ruleIds, ['dev-plan-dba'], 'mandate.ruleIds 只记录选中的规则')
  assert.ok(ticket.mandate.matchedRuleIds.includes('dev-plan-dba'))
  const decision = e.decisions().find((d) => d.ticketId === r.ticketId)
  assert.equal(decision.ruleId, 'dev-plan-dba')
  assert.equal(decision.dispatch, 'auto')
  assert.equal(decision.workerHint, 'plan')
})

test('auto-dispatch：tkt-20 v2 文案派 plan；tkt-11 about 文案不派工', () => {
  const { e } = autoEngine()
  const r20 = e.receive({ id: 'r-20', source: 'chat', threadId: 'chat:plan-20', text: TKT20_TEXT })
  assert.equal(r20.outcome, 'accepted')
  assert.equal(r20.worker, 'plan')

  const r11 = e.receive({
    id: 'r-11', source: 'chat', threadId: 'chat:docs-11',
    text: 'README 和wiki帮我写写，还有about，用流浪地球moss的口气写一下',
  })
  assert.equal(r11.outcome, 'candidate')
  assert.equal(e.tickets().length, 1, 'about 不应自动建 backend 工单')
})

test('auto-dispatch：状态确认与低置信度消息只留候选，不建工单', () => {
  const { e } = autoEngine()
  for (const [id, text, thread] of [
    ['r-21', 'tkt-8 验收完成吧，已经有新的任务开始运行了', 'chat:status-21'],
    ['r-low', '验收', 'chat:low-score'],
    ['r-tie', '验收采购订单页面', 'chat:tie'],
    ['r-doc', '随便聊聊', 'chat:chat'],
  ]) {
    const r = e.receive({ id, source: 'chat', threadId: thread, text })
    assert.equal(r.outcome, 'candidate', text)
  }
  assert.equal(e.tickets().length, 0)
  assert.equal(e.state().triggers['r-21'].disposition.status, 'candidate', 'tkt-21 类确认语不能被自动接单')
})

test('auto-dispatch：高置信度显式聊天仍自动派工（前后端）', () => {
  const { e } = autoEngine()
  const front = e.receive({ id: 'r-fe', source: 'chat', threadId: 'chat:fe', text: '帮我改前端页面加导出按钮' })
  assert.equal(front.outcome, 'accepted')
  assert.equal(front.worker, 'frontend')
  const back = e.receive({ id: 'r-be', source: 'chat', threadId: 'chat:be', text: '后端接口加导出字段' })
  assert.equal(back.outcome, 'accepted')
  assert.equal(back.worker, 'backend', '后端(2)+接口(2)=4，领先 frontend(导出=2) 2 分，应派 backend')
})

test('手动 moss_trigger 不自动派工：只进候选，由 moss_route 显式指定 plan', async () => {
  const state = emptyState()
  state.policy.autoDispatchChat = true
  const e = createEngine({ state })
  const tools = Object.fromEntries(mossTools(e).map((tool) => [tool.name, tool]))
  const exec = { agent: { id: 'session-aee' } }

  const triggered = await tools.moss_trigger.execute({
    source: 'chat', threadId: 'plan-summary-voucher-push-ui-20261216', text: TKT19_TEXT,
  }, exec)
  assert.equal(triggered.ok, true)
  assert.equal(triggered.data.outcome, 'candidate')
  assert.equal(e.tickets().length, 0, '手动触发不应被关键词自动接单')
  assert.equal(e.state().triggers['trg-1'].meta.manual, true)

  const routed = await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'plan' }],
  }, exec)
  assert.equal(routed.ok, true)
  assert.match(routed.summary, /已接单/)
  const ticket = e.ticket('tkt-1')
  assert.equal(ticket.worker, 'plan')
  assert.equal(ticket.mandate.dispatch, 'route')
  assert.equal(ticket.mandate.workerHint, 'plan')
  assert.equal(ticket.originSessionId, 'session-aee')
})

test('accept 冲突校验：文本指向 plan/backend 时拒绝错配 worker（tkt-12/13/16 类错误）', () => {
  const state = emptyState()
  state.policy.autoDispatchChat = false
  const e = createEngine({ state })

  e.receive({
    id: 'c-plan', source: 'chat', threadId: 'chat:c-plan', manual: true,
    text: '金蝶凭证推送迁移表设计收尾（DBA）：006 快照表 DDL 改名，同步表设计说明',
  })
  const wrongPlan = e.route([{ action: 'accept', triggerId: 'c-plan', worker: 'backend' }]).results[0]
  assert.equal(wrongPlan.refused, true)
  assert.match(wrongPlan.reason, /worker_conflict.*plan.*backend/)
  const rightPlan = e.route([{ action: 'accept', triggerId: 'c-plan', worker: 'plan' }]).results[0]
  assert.equal(rightPlan.worker, 'plan')

  e.receive({
    id: 'c-backend', source: 'chat', threadId: 'chat:c-backend', manual: true,
    text: '把「backend 同步旧表名并回归」作为 tkt-8 follow-up 派给 backend',
  })
  const wrongBackend = e.route([{ action: 'accept', triggerId: 'c-backend', worker: 'acceptance' }]).results[0]
  assert.equal(wrongBackend.refused, true)
  assert.match(wrongBackend.reason, /worker_conflict.*backend.*acceptance/)
  const rightBackend = e.route([{ action: 'accept', triggerId: 'c-backend', worker: 'backend' }]).results[0]
  assert.equal(rightBackend.worker, 'backend')
})

test('/moss 无 worker 时用文本提示/置信门槛；显式 worker 不受冲突校验影响', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })
  const inferred = await handle({
    agent: { id: 'session-cmd-hint' },
    rawInput: ` ${TKT19_TEXT}`,
    commandId: 'cmd-hint',
  })
  assert.equal(inferred.kind, 'success')
  assert.match(inferred.text, /→ plan/)
  assert.equal(e.ticket('tkt-1').worker, 'plan')
  assert.equal(e.ticket('tkt-1').mandate.dispatch, 'command')

  // 用户显式写的 /moss <worker> 以用户为准
  const explicit = await handle({
    agent: { id: 'session-cmd-explicit' },
    rawInput: ' plan 给采购订单列表加导出',
    commandId: 'cmd-explicit',
  })
  assert.equal(explicit.kind, 'success')
  assert.equal(e.ticket('tkt-2').worker, 'plan')
})

test('Policy 兼容迁移：旧 state 的 bo/controller/service/表名/数据表/裸需求 被移除，置信门槛补齐', () => {
  const state = emptyState()
  const backend = state.policy.rules.find((rule) => rule.id === 'backend-api')
  backend.keywords.push('bo', 'controller', 'service', '表名', '数据表')
  const requirement = state.policy.rules.find((rule) => rule.id === 'requirement-analysis')
  requirement.keywords.push('需求')
  delete state.policy.autoDispatchMinScore
  delete state.policy.autoDispatchMinMargin
  const e = createEngine({ state })
  const migratedBackend = e.state().policy.rules.find((rule) => rule.id === 'backend-api')
  const migratedRequirement = e.state().policy.rules.find((rule) => rule.id === 'requirement-analysis')
  for (const word of ['bo', 'controller', 'service', '表名', '数据表']) {
    assert.equal(migratedBackend.keywords.includes(word), false, `backend 应移除 ${word}`)
  }
  assert.equal(migratedRequirement.keywords.includes('需求'), false, 'requirement 应移除裸「需求」')
  assert.equal(e.state().policy.autoDispatchMinScore, 4)
  assert.equal(e.state().policy.autoDispatchMinMargin, 2)
})
