import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createEngine, emptyState, ticketStage } from '../lib/engine.js'
import { createJsonStore, createMemoryStore } from '../lib/store.js'

function engine() {
  return createEngine({ state: emptyState() })
}

test('gate: 明确请求成为候选；未 @ 的群消息进入 observe；陌生人被拒绝', () => {
  const e = engine()
  const explicit = e.receive({ id: 't1', source: 'chat', threadId: 'chat:1', text: '给采购订单列表加导出按钮' })
  assert.equal(explicit.outcome, 'candidate')
  assert.equal(e.candidates().length, 1)

  const groupQuiet = e.receive({ id: 't2', source: 'group', threadId: 'group:1', text: '前端页面之后再说' })
  assert.equal(groupQuiet.outcome, 'would_accept')
  assert.equal(groupQuiet.strength, undefined)
  assert.equal(e.candidates().length, 1, '未 @ 的消息不进入候选取')
  assert.ok(e.decisions().some((d) => d.triggerId === 't2' && d.wouldAccept === true))

  const stranger = e.receive({ id: 't3', source: 'group', threadId: 'group:2', actor: 'other', addressed: true, text: '页面' })
  assert.equal(stranger.outcome, 'not_admitted')
  assert.equal(e.candidates().length, 1)
})

test('observe: 定时 / 待办推断型触发只记录 would accept，不建工单', () => {
  const e = engine()
  const r = e.receive({ id: 't1', source: 'schedule', threadId: 'schedule:weekly', text: '每周一生成采购报表（Hop）' })
  assert.equal(r.outcome, 'would_accept')
  assert.deepEqual(r.ruleIds, ['hop-etl'])
  assert.equal(e.tickets().length, 0)
  assert.equal(e.outbox().length, 0)
  const d = e.decisions().at(-1)
  assert.equal(d.outcome, 'ignore')
  assert.equal(d.wouldAccept, true)
  assert.equal(d.strength, 'inferred')
})

test('no rule matched 不记录 wouldAccept', () => {
  const e = engine()
  const r = e.receive({ id: 't1', source: 'schedule', threadId: 'schedule:1', text: '随便聊两句' })
  assert.equal(r.outcome, 'ignored')
  assert.equal(r.reason, 'no_rule_matched')
  assert.equal(e.decisions().at(-1).wouldAccept, undefined)
})

test('route accept → Ticket + Mandate + Assignment + ack；inferred 不能被 route accept', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:1', text: '给页面加导出' })
  const rec = e.receive({ id: 't2', source: 'schedule', threadId: 'schedule:1', text: '报表 hop' })

  const refused = e.route([{ action: 'accept', triggerId: 't2' }])
  assert.equal(refused.results[0].refused, true)
  assert.equal(refused.results[0].reason, 'trigger_not_routable:observed')
  assert.equal(e.tickets().length, 0)

  const routed = e.route([{ action: 'accept', triggerId: 't1' }])
  const r = routed.results[0]
  assert.equal(r.kind, 'accept')
  assert.equal(r.worker, 'frontend')
  const ticket = e.ticket(r.ticketId)
  assert.equal(ticket.mandate.strength, 'explicit')
  assert.equal(ticket.mandate.policyVersion, 'moss-1')
  assert.equal(ticket.stage, 'working')
  assert.equal(e.outbox()[0].kind, 'ack')

  const again = e.route([{ action: 'accept', triggerId: 't1' }])
  assert.equal(again.results[0].refused, true)
})

test('report ready → person/review + result outbox；follow-up 在同线程恢复为 working', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:1', text: '验收采购订单导出' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]

  const progress = e.report(ticketId, { status: 'progress', summary: '正在跑搜索条件组合' })
  assert.equal(progress.ok, true)
  assert.equal(progress.stage, 'working')

  const ready = e.report(ticketId, { status: 'ready', summary: '13 项全部通过' })
  assert.equal(ready.stage, 'person/review')
  assert.ok(e.outbox().some((m) => m.kind === 'result' && m.ticketId === ticketId))

  const follow = e.receive({ id: 't2', source: 'chat', threadId: 'chat:1', text: '再补一个导出文件名校验' })
  assert.equal(follow.followUp, true)
  assert.equal(follow.ticketId, ticketId)
  assert.equal(e.ticket(ticketId).stage, 'working')
  assert.equal(e.ticket(ticketId).inputs.length, 1)
})

test('report blocked + question → person/answer + attention；用户回答后清除等待并恢复', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:2', text: '验收页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]

  const blocked = e.report(ticketId, { status: 'blocked', summary: '缺登录态', question: '请确认 [RPA] 标签组已登录？' })
  assert.equal(blocked.stage, 'person/answer')
  const att = e.outbox().find((m) => m.kind === 'attention')
  assert.ok(att && att.text.includes('请确认'))

  const answer = e.receive({ id: 't2', source: 'chat', threadId: 'chat:2', text: '已登录，继续' })
  assert.equal(answer.followUp, true)
  assert.equal(e.ticket(ticketId).stage, 'working')
  const ready = e.report(ticketId, { status: 'ready', summary: '通过' })
  assert.equal(ready.stage, 'person/review')
})

test('stop 撤销 Mandate；stop 之后同线程的消息成为新候选而不是恢复', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:3', text: '改前端页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1' }]).results[0]

  const stopped = e.route([{ action: 'stop', ticketId, reason: '不用做了' }]).results[0]
  assert.equal(stopped.kind, 'stop')
  const ticket = e.ticket(ticketId)
  assert.equal(ticket.stage, 'ended/stopped')
  assert.ok(ticket.mandate.revokedAt)

  const next = e.receive({ id: 't2', source: 'chat', threadId: 'chat:3', text: '还是改一下吧' })
  assert.equal(next.outcome, 'candidate')
  assert.equal(next.followUp, undefined)
})

test('已结束但未 stop 的工单，follow-up 会用同一个 Mandate 恢复', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:4', text: '改前端页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1' }]).results[0]
  e.report(ticketId, { status: 'dropped', summary: '已无需要' })
  assert.equal(e.ticket(ticketId).stage, 'ended/dropped')

  const next = e.receive({ id: 't2', source: 'chat', threadId: 'chat:4', text: '又需要了 tkt-1' })
  assert.equal(next.followUp, true)
  assert.equal(next.resumed, true)
  assert.equal(e.ticket(ticketId).stage, 'working')
})

test('chat 线程：没有等人处理的工单时，新消息是新候选而不是旧工单的 follow-up', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:new', text: '前端页面加导出' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'frontend' }]).results[0]
  assert.equal(e.ticket(ticketId).stage, 'working')

  const second = e.receive({ id: 't2', source: 'chat', threadId: 'chat:new', text: '后端接口再加一个字段' })
  assert.equal(second.outcome, 'candidate', '进行中的工单不应吞掉同一对话里的新请求')
  assert.equal(second.followUp, undefined)
  assert.equal(e.candidates().length, 1)
})

test('触发幂等：同一个 trigger id 重复提交只存一次', () => {
  const e = engine()
  const a = e.receive({ id: 'same', source: 'chat', threadId: 'chat:5', text: '一次' })
  const b = e.receive({ id: 'same', source: 'chat', threadId: 'chat:5', text: '两次' })
  assert.equal(a.stored, 'stored')
  assert.equal(b.stored, 'duplicate')
  assert.equal(Object.keys(e.state().triggers).length, 1)
})

test('JSON 存储：保存后能读回同一个状态；坏文件被备份并按空状态处理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-lite-'))
  const file = path.join(dir, 'nested', 'state.json')
  const store = createJsonStore(file)
  assert.equal(store.load(), null)
  store.save(emptyState())
  const e = createEngine({ state: store.load(), persist: (next) => store.save(next) })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:6', text: '页面' })
  const reloaded = createJsonStore(file).load()
  assert.ok(reloaded.triggers.t1)
  assert.ok(reloaded.threads['chat:6'].triggers.includes('t1'))

  fs.writeFileSync(file, '{bad json', 'utf8')
  assert.equal(createJsonStore(file).load(), null)
  assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.includes('.corrupt-')))

  const mem = createMemoryStore()
  mem.save(emptyState())
  assert.ok(mem.load())
})

test('ticketStage 表：waiting → idle，progress → working', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:7', text: '前端页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1' }]).results[0]
  const ticket = e.ticket(ticketId)
  assert.equal(ticketStage(e.state(), ticket), 'working')
  e.report(ticketId, { status: 'waiting', summary: '本段结束' })
  assert.equal(e.ticket(ticketId).stage, 'idle')
})

test('后端 Worker：关键词匹配与显式派工', () => {
  const e = engine()
  const r = e.receive({ id: 't1', source: 'chat', threadId: 'chat:8', text: '后端接口加一个导出字段，并配好菜单权限' })
  assert.equal(r.outcome, 'candidate')
  const routed = e.route([{ action: 'accept', triggerId: 't1' }]).results[0]
  assert.equal(routed.worker, 'backend', '同时命中「导出」时应优先按更具体的后端关键词落到 backend')
  assert.equal(routed.stage, 'working')
  const ready = e.report(routed.ticketId, { status: 'ready', summary: '接口与菜单 SQL 已交付（SQL 待用户执行）' })
  assert.equal(ready.stage, 'person/review')
})

test('observe：定时触发命中后端规则', () => {
  const e = engine()
  const r = e.receive({ id: 't1', source: 'schedule', threadId: 'schedule:backend', text: '每周巡检后端报表接口 SQL' })
  assert.equal(r.outcome, 'would_accept')
  assert.equal(r.ruleIds[0], 'backend-api')
  assert.equal(e.tickets().length, 0)
})

test('验收 findings：observe 只记录 wouldAccept（acceptance-fix-loop），不建修复单', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-1', text: '验收采购订单页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  const ready = e.report(ticketId, {
    status: 'ready',
    summary: '验收完成，2 个缺陷',
    findings: [
      { id: 'f1', title: '导出按钮无效', detail: '点击无反应', owner: 'frontend', route: '/purchase/order' },
      { id: 'f2', title: '导出接口缺字段', owner: 'backend' },
    ],
  })
  assert.equal(ready.stage, 'person/review')
  assert.equal(ready.findings, 2)
  assert.equal(e.tickets().length, 1, 'observe 不建修复工单')
  const findingTriggers = Object.values(e.state().triggers).filter((t) => t.kind === 'finding')
  assert.equal(findingTriggers.length, 2)
  const observed = e.decisions().filter((d) => d.wouldAccept && (d.ruleIds ?? []).includes('acceptance-fix-loop'))
  assert.equal(observed.length, 2)
  assert.equal(e.ticket(ticketId).latestReport.findings.length, 2)
})

test('auto：验收 findings 自动建修复单 → 修复 ready 自动回验收复验 → 通过', () => {
  const state = emptyState()
  state.policy.mode = 'auto'
  const e = createEngine({ state })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-2', text: '验收采购订单页面' })
  const { ticketId: parentId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(parentId, {
    status: 'ready',
    summary: '发现 1 个缺陷',
    findings: [{ id: 'f1', title: '导出按钮无效', owner: 'frontend', route: '/purchase/order' }],
  })
  const fix = e.tickets().find((t) => t.kind === 'fix')
  assert.ok(fix, 'auto 应自动建修复单')
  assert.equal(fix.parentTicketId, parentId)
  assert.equal(fix.worker, 'frontend')
  assert.equal(fix.stage, 'working')
  const parent = e.ticket(parentId)
  assert.equal(parent.stage, 'working/queued')
  assert.deepEqual(parent.waitingOn, [fix.id])
  assert.equal(parent.fixRound, 1)

  const fixed = e.report(fix.id, { status: 'ready', summary: '已修复导出按钮' })
  assert.equal(fixed.ok, true)
  const parentAfterFix = e.ticket(parentId)
  assert.equal(parentAfterFix.stage, 'working', '修复完成应自动回验收复验')
  assert.equal(parentAfterFix.waitingOn.length, 0)
  assert.ok(parentAfterFix.inputs.some((i) => i.kind === 'retest' && i.fromTicketId === fix.id))
  assert.ok(Object.values(e.state().triggers).some((t) => t.kind === 'retest'))

  const clean = e.report(parentId, { status: 'ready', summary: '复验通过', findings: [] })
  assert.equal(clean.stage, 'person/review')
  assert.equal(e.outbox().filter((m) => m.kind === 'attention').length, 0)
})

test('observe：用户明确要求修复 → accept(parentTicketId) 建修复单并记 fixRound', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-3', text: '验收采购订单页面' })
  const { ticketId: parentId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(parentId, {
    status: 'ready',
    summary: '发现 1 个缺陷',
    findings: [{ id: 'f1', title: '导出接口缺字段', owner: 'backend' }],
  })
  e.receive({ id: 't2', source: 'chat', threadId: 'chat:fix-1', text: '修复导出接口缺字段' })
  const routed = e.route([{ action: 'accept', triggerId: 't2', worker: 'backend', parentTicketId: parentId, title: '修复导出接口' }]).results[0]
  assert.equal(routed.kind, 'accept')
  assert.equal(routed.parentTicketId, parentId)
  assert.equal(e.tickets().filter((t) => t.kind === 'fix').length, 1)
  assert.equal(e.ticket(parentId).fixRound, 1)
  assert.equal(e.ticket(parentId).stage, 'working/queued')
})

test('fixRound 上限：超过后不再自动建修复单，并给父工单 attention', () => {
  const state = emptyState()
  state.policy.mode = 'auto'
  state.policy.maxFixRounds = 1
  const e = createEngine({ state })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-4', text: '验收采购订单页面' })
  const { ticketId: parentId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(parentId, {
    status: 'ready',
    summary: '发现 1 个缺陷',
    findings: [{ id: 'f1', title: '导出按钮无效', owner: 'frontend' }],
  })
  const fix = e.tickets().find((t) => t.kind === 'fix')
  assert.ok(fix)
  e.report(fix.id, { status: 'ready', summary: '已修一版' })
  e.report(parentId, {
    status: 'ready',
    summary: '仍然失败',
    findings: [{ id: 'f1', title: '导出按钮无效', owner: 'frontend' }],
  })
  assert.equal(e.tickets().filter((t) => t.kind === 'fix').length, 1, '不应再建第 2 个修复单')
  assert.ok(e.decisions().some((d) => d.reason === 'fix_round_limit'))
  assert.ok(e.outbox().some((m) => m.kind === 'attention' && m.ticketId === parentId && m.text.includes('上限')))
})

test('修复单 failed → 父工单移除等待并停在 person/blocked + attention', () => {
  const state = emptyState()
  state.policy.mode = 'auto'
  const e = createEngine({ state })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-5', text: '验收采购订单页面' })
  const { ticketId: parentId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(parentId, {
    status: 'ready',
    summary: '发现 1 个缺陷',
    findings: [{ id: 'f1', title: '接口报错', owner: 'backend' }],
  })
  const fix = e.tickets().find((t) => t.kind === 'fix')
  e.report(fix.id, { status: 'failed', summary: '无法定位根因' })
  const parent = e.ticket(parentId)
  assert.equal(parent.waitingOn.length, 0)
  assert.equal(parent.stage, 'person/blocked')
  assert.ok(e.outbox().some((m) => m.kind === 'attention' && m.ticketId === parentId))
})

test('autoStart=false：Assignment 先 pending，launch() 后才 running', () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:acc-6', text: '前端页面加导出' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'frontend' }]).results[0]
  assert.equal(e.ticket(ticketId).stage, 'working/queued')
  assert.equal(e.pendingAssignments().length, 1)
  assert.equal(e.report(ticketId, { status: 'progress', summary: 'x' }).error, 'no_running_assignment')
  const launched = e.launch(ticketId)
  assert.equal(launched.ok, true)
  assert.equal(e.ticket(ticketId).stage, 'working')
  assert.equal(e.report(ticketId, { status: 'ready', summary: '完成' }).ok, true)
})

test('Worker turn 失败 → assignmentFailed 转 person/failed + attention', () => {
  const e = engine()
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:fail-1', text: '前端页面加导出' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1' }]).results[0]
  const r = e.assignmentFailed(ticketId, 'model error')
  assert.equal(r.ok, true)
  assert.equal(e.ticket(ticketId).stage, 'person/failed')
  assert.match(e.ticket(ticketId).latestReport.summary, /执行失败：model error/)
  assert.ok(e.outbox().some((m) => m.kind === 'attention' && m.ticketId === ticketId))
})

test('autoDispatchChat：开启时显式聊天消息命中规则直接派工，未命中留候选；默认关闭', () => {
  const state = emptyState()
  state.policy.autoDispatchChat = true
  const e = createEngine({ state })
  const accepted = e.receive({
    id: 'auto-1', source: 'chat', threadId: 'chat:auto', text: '帮我改前端页面加导出按钮',
  })
  assert.equal(accepted.outcome, 'accepted')
  assert.equal(accepted.auto, true)
  assert.equal(accepted.worker, 'frontend')
  assert.equal(e.ticket(accepted.ticketId).stage, 'working')
  const candidate = e.receive({
    id: 'auto-2', source: 'chat', threadId: 'chat:auto', text: '随便聊聊',
  })
  assert.equal(candidate.outcome, 'candidate')
  assert.equal(e.tickets().length, 1)
  // 疑问/咨询句即使命中关键词也不自动建单
  const question = e.receive({
    id: 'auto-q', source: 'chat', threadId: 'chat:auto', text: '我的子智能体不能用我主AI一样的权限吗？',
  })
  assert.equal(question.outcome, 'candidate')
  assert.equal(e.tickets().length, 1)

  const e2 = createEngine({ state: emptyState() })
  assert.equal(
    e2.receive({ id: 'off-1', source: 'chat', threadId: 'chat:off', text: '前端页面加导出' }).outcome,
    'candidate',
  )
})

test('Policy 旧 state 缺 plan/requirement 规则时自动补齐；DDL/表设计派 plan，实体/Mapper 派 backend', () => {
  const state = emptyState()
  state.policy.rules = state.policy.rules.filter((r) => r.id !== 'dev-plan-dba' && r.id !== 'requirement-analysis')
  state.policy.autoDispatchChat = true
  const e = createEngine({ state })
  assert.ok(e.state().policy.rules.some((r) => r.id === 'dev-plan-dba'), '旧 state 应补回 dev-plan-dba')
  assert.ok(e.state().policy.rules.some((r) => r.id === 'requirement-analysis'), '旧 state 应补回 requirement-analysis')
  const planTicket = e.receive({
    id: 'plan-1', source: 'chat', threadId: 'chat:plan-1',
    text: '金蝶凭证推送迁移表设计收尾（DBA）：006 快照表 DDL 改名，同步表设计说明',
  })
  assert.equal(planTicket.outcome, 'accepted')
  assert.equal(planTicket.worker, 'plan')
  const codeTicket = e.receive({
    id: 'be-1', source: 'chat', threadId: 'chat:plan-2',
    text: '把实体 @TableName 和 Mapper 改成新表名',
  })
  assert.equal(codeTicket.outcome, 'accepted')
  assert.equal(codeTicket.worker, 'backend')
})

test('咨询句（你觉得/哪个/呢结尾）即使命中关键词也不自动派工', () => {
  const state = emptyState()
  state.policy.autoDispatchChat = true
  const e = createEngine({ state })
  for (const text of ['你觉得这个sql修改放哪个worker好呢', '表设计该用 ts_ 还是 tb_ 呢']) {
    const r = e.receive({ id: `q-${text.length}`, source: 'chat', threadId: `chat:q-${text.length}`, text })
    assert.equal(r.outcome, 'candidate', text)
  }
  assert.equal(e.tickets().length, 0)
})

test('autoDispatchChat：派工控制指令与闸门确认提示只留候选；显式 worker 名可正确选 Worker', () => {
  const state = emptyState()
  state.policy.autoDispatchChat = true
  const e = createEngine({ state })

  const routing = e.receive({
    id: 'route-1',
    source: 'chat',
    threadId: 'chat:route-1',
    text: '把「backend 同步旧表名并回归」作为 tkt-8 follow-up 派给 backend',
  })
  assert.equal(routing.outcome, 'candidate', '派工控制指令应留给 Router，不能自动建单')

  const gate = e.receive({
    id: 'gate-1',
    source: 'chat',
    threadId: 'chat:gate-1',
    text: '【lneoi-erp4-前端智能体】用户已确认按前端智能体流程开发：先 frontend_refs() 找同类参考页、按现有骨架改。',
  })
  assert.equal(gate.outcome, 'candidate', '闸门确认提示不是开发任务')
  assert.equal(e.tickets().length, 0)

  const backend = e.receive({
    id: 'be-2',
    source: 'chat',
    threadId: 'chat:be-2',
    text: 'backend 同步旧表名并回归',
  })
  assert.equal(backend.outcome, 'accepted')
  assert.equal(backend.worker, 'backend')
})

test('Policy 迁移：旧 state 的 acceptance 宽泛关键词「回归」被移除', () => {
  const state = emptyState()
  const acceptance = state.policy.rules.find((r) => r.id === 'acceptance')
  acceptance.keywords.push('回归')
  const e = createEngine({ state })
  const rule = e.state().policy.rules.find((r) => r.id === 'acceptance')
  assert.equal(rule.keywords.includes('回归'), false)
  assert.equal(rule.keywords.includes('验收'), true)
})
