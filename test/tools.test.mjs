import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { mossTools } from '../lib/tools.js'
import { createAttentionNotifier } from '../lib/notifier.js'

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

test('工具面：moss_route 记录调用方主会话，自定义 threadId 的交付仍回投原对话', async () => {
  const { e, tools } = setup()
  const exec = { agent: { id: 'session-aee' } }
  // 触发由 Source 记录（无 exec），接单由主 AI 调用（有 exec）→ 工单记录调用方会话。
  await tools.moss_trigger.execute({
    source: 'chat', threadId: 'requirement-summary-voucher-push-ui', text: '写需求原型',
  })
  await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'requirement' }],
  }, exec)
  assert.equal(e.ticket('tkt-1').originSessionId, 'session-aee')

  await tools.moss_report.execute({ ticketId: 'tkt-1', status: 'ready', summary: '交付 doc/需求原型.md' })
  const sent = []
  const ctx = {
    get(name) {
      if (name !== 'agents') return undefined
      return {
        get(id) {
          return id === 'session-aee' ? { followup(message) { sent.push(message) } } : undefined
        },
      }
    },
  }
  createAttentionNotifier({ ctx, engine: e }).notifyPending()
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /【lneoi-moss · 交付】/)
  assert.match(sent[0].content[0].text, /doc\/需求原型\.md/)
  assert.equal(e.outbox().find((m) => m.kind === 'result' && m.ticketId === 'tkt-1').status, 'delivered')
})

test('工具面：moss_trigger 记录 originSessionId，后续 accept 时继承到工单', async () => {
  const { e, tools } = setup()
  const exec = { agent: { id: 'session-main' } }
  await tools.moss_trigger.execute({
    source: 'chat', threadId: 'requirement-manual-thread', text: '写需求原型',
  }, exec)
  assert.equal(e.state().triggers['trg-1'].meta.originSessionId, 'session-main')
  await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'requirement' }],
  })
  assert.equal(e.ticket('tkt-1').originSessionId, 'session-main')
})

test('工具面：旧自定义线程工单收到新工具 follow-up 时回填 originSessionId', async () => {
  const { e, tools } = setup()
  // 升级前创建的工单：没有 originSessionId
  await tools.moss_trigger.execute({
    source: 'chat', threadId: 'requirement-legacy', text: '写需求原型',
  })
  await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'requirement' }],
  })
  assert.equal(e.ticket('tkt-1').originSessionId, '')

  const exec = { agent: { id: 'session-aee' } }
  const r = await tools.moss_trigger.execute({
    source: 'chat', threadId: 'requirement-legacy', text: 'tkt-1 follow-up 修订原型',
  }, exec)
  assert.equal(r.ok, true)
  assert.equal(r.data.followUp, true)
  assert.equal(e.ticket('tkt-1').originSessionId, 'session-aee')
  assert.equal(e.state().triggers['trg-2'].meta.originSessionId, 'session-aee')
})
