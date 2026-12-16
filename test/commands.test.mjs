import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { createMossCommandHandler, parseMossInput } from '../lib/commands.js'

test('/moss 解析：显式 worker / 隐式 / fix / stop / status / help', () => {
  assert.deepEqual(parseMossInput(' 前端 给采购订单列表加导出'), {
    subcommand: 'dispatch', worker: 'frontend', text: '给采购订单列表加导出',
  })
  assert.deepEqual(parseMossInput(' 给后端接口加导出字段'), {
    subcommand: 'dispatch', worker: null, text: '给后端接口加导出字段',
  })
  assert.deepEqual(parseMossInput(' fix tkt-1 backend 修复接口缺陷'), {
    subcommand: 'fix', parentTicketId: 'tkt-1', worker: 'backend', text: '修复接口缺陷',
  })
  assert.equal(parseMossInput('').subcommand, 'status')
  assert.equal(parseMossInput('status').subcommand, 'status')
  assert.equal(parseMossInput('help').subcommand, 'help')
  const stop = parseMossInput(' stop tkt-3 用户取消')
  assert.equal(stop.subcommand, 'stop')
  assert.equal(stop.ticketId, 'tkt-3')
  assert.equal(stop.reason, '用户取消')
  assert.equal(parseMossInput(' stop').subcommand, 'error')
})

test('/moss 指令：直接建单并 accept 给指定 Worker，不经过 Router 模型', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })
  const r = await handle({ agent: { id: 'session-cmd-1' }, rawInput: ' 前端 给采购订单列表加导出', commandId: 'cmd-1' })
  assert.equal(r.kind, 'success')
  assert.match(r.text, /已建单 tkt-1 → frontend/)
  const ticket = e.ticket('tkt-1')
  assert.equal(ticket.worker, 'frontend')
  assert.equal(ticket.stage, 'working')
  assert.equal(e.state().triggers['cmd:cmd-1'].kind, 'command')
  assert.equal(e.state().triggers['cmd:cmd-1'].threadId, 'chat:session-cmd-1')
  assert.ok(e.decisions().some((d) => d.ticketId === 'tkt-1' && d.outcome === 'accept'))
  assert.ok(e.outbox().some((m) => m.kind === 'ack' && m.ticketId === 'tkt-1'))
})

test('/moss 指令：没写 worker 时按更具体的 Policy 关键词推断（后端优先于前端）', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })
  const r = await handle({ agent: { id: 'session-cmd-2' }, rawInput: ' 给后端接口加导出字段', commandId: 'cmd-2' })
  assert.equal(r.kind, 'success')
  assert.equal(e.ticket('tkt-1').worker, 'backend')
})

test('/moss 指令：无法判断 Worker 时保存为候选不丢消息；resolveWorker 可兜底自动派工', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })
  const bad = await handle({ agent: { id: 'session-cmd-3' }, rawInput: ' 随便聊聊', commandId: 'cmd-3' })
  assert.equal(bad.kind, 'success')
  assert.match(bad.text, /已保存为候选/)
  assert.equal(e.tickets().length, 0)
  assert.equal(e.state().triggers['cmd:cmd-3'].disposition.status, 'candidate')

  const handleWithRouter = createMossCommandHandler({
    engine: e,
    resolveWorker: async () => 'backend',
  })
  const picked = await handleWithRouter({ agent: { id: 'session-cmd-3b' }, rawInput: ' 我需要你看金蝶迁移代码并符合开发规范', commandId: 'cmd-3b' })
  assert.equal(picked.kind, 'success')
  assert.match(picked.text, /→ backend（自动判断）/)
  assert.equal(e.ticket('tkt-1').worker, 'backend')
  assert.equal(e.state().triggers['cmd:cmd-3b'].kind, 'command')

  const status = await handle({ agent: { id: 'session-cmd-3' }, rawInput: '', commandId: 'cmd-4' })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /mode=observe/)

  const help = await handle({ agent: { id: 'session-cmd-3' }, rawInput: ' help', commandId: 'cmd-5' })
  assert.equal(help.kind, 'success')
  assert.match(help.text, /\/moss/)
})

test('/moss 指令：stop 与 fix（父工单关联）', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })

  const parent = await handle({ agent: { id: 'session-cmd-4' }, rawInput: ' 验收 验收采购订单页面', commandId: 'cmd-6' })
  assert.equal(parent.kind, 'success')
  assert.match(parent.text, /tkt-1/)

  const fix = await handle({ agent: { id: 'session-cmd-4' }, rawInput: ' fix tkt-1 backend 修复接口缺陷', commandId: 'cmd-7' })
  assert.equal(fix.kind, 'success')
  assert.match(fix.text, /tkt-2/)
  const fixTicket = e.ticket('tkt-2')
  assert.equal(fixTicket.parentTicketId, 'tkt-1')
  assert.equal(fixTicket.kind, 'fix')
  assert.equal(fixTicket.worker, 'backend')
  assert.equal(e.ticket('tkt-1').fixRound, 1)
  assert.deepEqual(e.ticket('tkt-1').waitingOn, ['tkt-2'])

  const stop = await handle({ agent: { id: 'session-cmd-4' }, rawInput: ' stop tkt-2 用户取消', commandId: 'cmd-8' })
  assert.equal(stop.kind, 'success')
  assert.equal(e.ticket('tkt-2').stage, 'ended/stopped')
})

test('/moss 指令：forceNew —— 即使同线程有 person/answer 工单，也建新工单不吞成 follow-up', async () => {
  const e = createEngine({ state: emptyState() })
  const handle = createMossCommandHandler({ engine: e })

  await handle({ agent: { id: 'session-cmd-5' }, rawInput: ' 验收 验收采购订单页面', commandId: 'cmd-9' })
  e.report('tkt-1', { status: 'blocked', summary: '未登录', question: '请登录后继续' })
  assert.equal(e.ticket('tkt-1').stage, 'person/answer')

  const second = await handle({ agent: { id: 'session-cmd-5' }, rawInput: ' 后端 后端接口加导出字段', commandId: 'cmd-10' })
  assert.equal(second.kind, 'success')
  assert.match(second.text, /tkt-2/)
  assert.equal(e.ticket('tkt-1').stage, 'person/answer')
  assert.equal(e.tickets().length, 2)
  assert.equal(e.ticket('tkt-2').worker, 'backend')
})
