import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { buildCompletionCards, shortSummary } from '../lib/completion-cards.js'

let seq = 0

function addTicket(e, { threadId, originSessionId = '', worker = 'backend', text = '实现任务' } = {}) {
  const id = `trg-cc-${++seq}`
  // forceNew：测试里同线程的多个工单要独立建单，不能继承已有 person/review 工单成为 follow-up。
  e.receive({ id, source: 'chat', threadId, text, manual: true, forceNew: true })
  const decision = { action: 'accept', triggerId: id, worker }
  if (originSessionId) decision.originSessionId = originSessionId
  return e.route([decision]).results[0].ticketId
}

function addReady(e, options) {
  const ticketId = addTicket(e, options)
  e.report(ticketId, { status: 'ready', summary: options.summary })
  return ticketId
}

test('完成卡片：只收当前会话 open+person/review+ready；自定义线程按 originSessionId 归位', () => {
  const e = createEngine({ state: emptyState() })
  const a = addReady(e, {
    threadId: 'chat:session-a',
    worker: 'frontend',
    summary: '请主对话审查：tkt 完成，产物 doc/a/list.md 与 https://example.com/a 。其余正常',
  })
  const b = addReady(e, { threadId: 'chat:session-b', summary: 'B 完成 doc/b.md' })
  const custom = addReady(e, {
    threadId: 'custom-plan-a',
    originSessionId: 'session-a',
    worker: 'plan',
    summary: '计划完成 doc/plan.md',
  })
  const working = addTicket(e, { threadId: 'chat:session-a', worker: 'backend' })
  const ended = addReady(e, { threadId: 'chat:session-a', summary: '旧任务完成 doc/old.md' })
  e.route([{ action: 'stop', ticketId: ended, reason: '用户已验收' }])

  const result = buildCompletionCards({ engine: e, sessionId: 'session-a' })
  assert.equal(result.sessionId, 'session-a')
  assert.equal(result.cardCount, 2)
  assert.deepEqual(result.cards.map((card) => card.id).sort(), [a, custom].sort())
  const card = result.cards.find((item) => item.id === a)
  assert.equal(card.worker, 'frontend')
  assert.equal(card.workerLabel, '前端智能体')
  assert.equal(card.stage, 'person/review')
  assert.equal(card.summaryShort.startsWith('tkt 完成'), true, '卡片摘要去掉「请主对话审查：」流程前缀')
  assert.ok(card.summaryFull.includes('doc/a/list.md'))
  assert.ok(card.summaryFull.includes('https://example.com/a'))
  assert.ok(card.artifacts.some((item) => item.kind === 'file' && item.value.includes('doc/a/list.md')))
  assert.ok(card.artifacts.some((item) => item.kind === 'url' && item.value === 'https://example.com/a'))
  assert.equal(card.reportCount, 1)
  assert.equal(card.reports.length, 1)

  const planCard = result.cards.find((item) => item.id === custom)
  assert.equal(planCard.workerLabel, '开发计划+DBA智能体')
  assert.ok(planCard.threadId.startsWith('custom-'))
  assert.equal(planCard.originSessionId, 'session-a')

  assert.ok(!result.cards.some((item) => item.id === b), '其他会话的工单不进入卡片')
  assert.ok(!result.cards.some((item) => item.id === working), '未交付工单不进入卡片')
  assert.ok(!result.cards.some((item) => item.id === ended), '已关闭工单不进入卡片')
  assert.equal(buildCompletionCards({ engine: e, sessionId: 'session-b' }).cards.map((x) => x.id).join(','), b)
})

test('完成卡片：不传 sessionId 时返回全部 ready 卡片；空状态安全', () => {
  const empty = buildCompletionCards({ engine: createEngine({ state: emptyState() }), sessionId: 'nope' })
  assert.deepEqual(empty.cards, [])
  assert.equal(empty.cardCount, 0)

  const e = createEngine({ state: emptyState() })
  const a = addReady(e, { threadId: 'chat:s-1', summary: 'A 完成 doc/a.md' })
  const b = addReady(e, { threadId: 'chat:s-2', summary: 'B 完成 doc/b.md' })
  const all = buildCompletionCards({ engine: e })
  assert.equal(all.cardCount, 2)
  assert.deepEqual(all.cards.map((card) => card.id).sort(), [a, b].sort())
})

test('完成卡片：验收 findings 的 evidence 也作为产物；长摘要保留全文+精简摘要', () => {
  const e = createEngine({ state: emptyState() })
  const id = addTicket(e, { threadId: 'chat:s-acc', worker: 'acceptance', text: '验收采购订单页面' })
  e.report(id, {
    status: 'ready',
    summary: '验收完成，发现 2 个缺陷：导出按钮无效 / 接口缺字段',
    findings: [
      { id: 'f1', title: '导出按钮无效', detail: '点击无反应', owner: 'frontend', evidence: 'doc/accept/report.md', route: '/purchase/order' },
      { id: 'f2', title: '接口缺字段', owner: 'backend', evidence: 'reports/accept-1.md' },
    ],
  })
  const card = buildCompletionCards({ engine: e, sessionId: 's-acc' }).cards[0]
  assert.equal(card.workerLabel, '验收助手')
  assert.equal(card.stage, 'person/review')
  assert.ok(card.artifacts.some((item) => item.value.includes('doc/accept/report.md')))
  assert.ok(card.artifacts.some((item) => item.value.includes('reports/accept-1.md')))
  assert.equal(card.summaryFull, '验收完成，发现 2 个缺陷：导出按钮无效 / 接口缺字段')
  assert.ok(!card.summaryShort.includes('请主对话审查'))

  assert.equal(shortSummary('请主对话审查：'), '（交付报告未填写摘要）')
  assert.equal(shortSummary('请主对话审查：已完成 X'), '已完成 X')
  const long = shortSummary('很长的结果 '.repeat(80))
  assert.ok(long.length <= 140)
  assert.ok(long.endsWith('…'))
})

test('完成卡片：同一工单 follow-up 第二版 ready → 卡片取最新摘要，历史报告与两版产物都在', () => {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 'trg-fu-1', source: 'chat', threadId: 'chat:s-fu', text: '写文档', manual: true })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 'trg-fu-1', worker: 'plan' }]).results[0]
  e.report(ticketId, { status: 'ready', summary: '第一版 doc/v1.md 完成' })
  e.receive({ id: 'trg-fu-2', source: 'chat', threadId: 'chat:s-fu', text: `${ticketId} follow-up 修订：出第二版`, manual: true })
  e.report(ticketId, { status: 'ready', summary: '第二版 doc/v2.md 完成' })

  const cards = buildCompletionCards({ engine: e, sessionId: 's-fu' })
  assert.equal(cards.cardCount, 1)
  const card = cards.cards[0]
  assert.ok(card.summaryFull.includes('第二版'))
  assert.equal(card.reportCount, 2)
  assert.equal(card.reports[0].summary, '第二版 doc/v2.md 完成', '报告历史最新在前')
  assert.ok(card.artifacts.some((item) => item.value.includes('doc/v2.md')))
  assert.ok(card.artifacts.some((item) => item.value.includes('doc/v1.md')), '历史交付产物保留')
})
