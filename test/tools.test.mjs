import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { mossTools } from '../lib/tools.js'

function setup() {
  const e = createEngine({ state: emptyState() })
  const tools = Object.fromEntries(mossTools(e).map((t) => [t.name, t]))
  return { e, tools }
}

test('工具面：moss_trigger → moss_read → moss_route → moss_report → moss_read', async () => {
  const { tools } = setup()
  let r = await tools.moss_trigger.execute({
    source: 'chat', threadId: 'chat:tools', text: '给页面加导出按钮',
  })
  assert.equal(r.ok, true)
  assert.equal(r.data.outcome, 'candidate')

  let read = await tools.moss_read.execute({ action: 'candidates' })
  assert.equal(read.ok, true)
  assert.match(read.summary, /等待主 AI 研判的候选/)

  r = await tools.moss_route.execute({ decisions: [{ action: 'accept', triggerId: 'trg-1' }] })
  assert.equal(r.ok, true)
  assert.match(r.summary, /已接单/)

  r = await tools.moss_report.execute({ ticketId: 'tkt-1', status: 'ready', summary: '已完成' })
  assert.equal(r.ok, true)
  assert.match(r.summary, /person\/review/)

  read = await tools.moss_read.execute({ action: 'overview' })
  assert.match(read.summary, /需要人工处理/)
  assert.match(read.summary, /tkt-1/)
})

test('工具面：observe 下定时触发只记录 would accept', async () => {
  const { tools } = setup()
  const r = await tools.moss_trigger.execute({
    source: 'schedule', threadId: 'schedule:weekly', text: '每周生成报表（Hop）',
  })
  assert.equal(r.ok, true)
  assert.equal(r.data.outcome, 'would_accept')
  const read = await tools.moss_read.execute({ action: 'tickets' })
  assert.match(read.summary, /还没有工单/)
})

test('工具面：moss_report 对不存在的工单返回失败', async () => {
  const { tools } = setup()
  const r = await tools.moss_report.execute({ ticketId: 'nope', status: 'ready', summary: 'x' })
  assert.equal(r.ok, false)
  assert.match(r.error, /ticket_not_found/)
})

test('工具面：验收 findings 走 observe，moss_route 可显式建修复单', async () => {
  const { tools } = setup()
  await tools.moss_trigger.execute({ source: 'chat', threadId: 'chat:tools-2', text: '验收采购订单页面' })
  await tools.moss_route.execute({ decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'acceptance' }] })
  const reported = await tools.moss_report.execute({
    ticketId: 'tkt-1',
    status: 'ready',
    summary: '发现 1 个缺陷',
    findings: [{ id: 'f1', title: '导出按钮无效', owner: 'frontend' }],
  })
  assert.equal(reported.ok, true)
  assert.equal(reported.data.findings, 1)
  assert.match(reported.summary, /person\/review/)

  // observe 下没有自动修复单；用户明确要求修复时用 parentTicketId 建修复单
  await tools.moss_trigger.execute({ source: 'chat', threadId: 'chat:tools-3', text: '修复导出按钮' })
  const routed = await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-3', worker: 'frontend', parentTicketId: 'tkt-1' }],
  })
  assert.equal(routed.ok, true)
  assert.match(routed.summary, /已接单：tkt-2（frontend，working）/)
})

test('工具面：moss_read(action="health") 返回 watchdog / 峰谷健康', async () => {
  const e = createEngine({ state: emptyState() })
  const tools = Object.fromEntries(mossTools(e, {
    getHealth: () => ({
      passes: 3,
      launched: 1,
      skipped: 2,
      running: false,
      lastPassAt: '2026-12-14T12:00:00.000Z',
      lastError: null,
      lastPause: { paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' },
    }),
  }).map((t) => [t.name, t]))
  const r = await tools.moss_read.execute({ action: 'health' })
  assert.equal(r.ok, true)
  assert.match(r.summary, /watchdog passes=3 launched=1 skipped=2/)
  assert.match(r.summary, /"phase":"valley"/)
})

test('工具面：moss_read(ticket) 附带同一实时进度摘要', async () => {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 'progress-tool', source: 'chat', threadId: 'chat:tools-progress', text: '后端接口加字段' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 'progress-tool', worker: 'backend' }]).results[0]
  const tools = Object.fromEntries(mossTools(e, {
    getWorkerProgress: () => ({
      [ticketId]: { available: true, phase: 'test', phaseLabel: '运行测试 / 检查', summary: 'pwsh · mvn test', waitingTool: { name: 'pwsh' }, lastActivityAt: '2026-12-15T12:00:00.000Z' },
    }),
  }).map((tool) => [tool.name, tool]))
  const result = await tools.moss_read.execute({ action: 'ticket', id: ticketId })
  assert.equal(result.ok, true)
  assert.equal(result.data.progress.phase, 'test')
  assert.match(result.summary, /实时进度：运行测试/)
  assert.match(result.summary, /等待 pwsh 返回/)
})
