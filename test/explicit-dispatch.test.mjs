import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { mossTools } from '../lib/tools.js'
import { createMossCommandHandler } from '../lib/commands.js'
import { looksLikeRoutingDirective } from '../lib/policy.js'

function explicitState() {
  const state = emptyState()
  state.policy.explicitDispatchOnly = true
  state.policy.autoDispatchChat = false
  return state
}

test('显式派工模式：普通聊天/提问/状态确认不建候选、不派工', () => {
  const e = createEngine({ state: explicitState() })
  const inputs = [
    ['m1', '帮我改前端页面加导出按钮'],
    ['m2', '后端接口加导出字段'],
    ['q1', '我的子智能体不能用我主AI一样的权限吗？'],
    ['s1', 'tkt-8 验收完成吧，已经有新的任务开始运行了'],
    ['g1', '【lneoi-erp4-前端智能体】用户已确认按前端智能体流程开发：先 frontend_refs() 找同类参考页。'],
  ]
  for (const [id, text] of inputs) {
    const r = e.receive({ id, source: 'chat', threadId: 'chat:' + id, text })
    assert.equal(r.outcome, 'ignored', text)
    assert.equal(r.reason, 'explicit_dispatch_only', text)
  }
  assert.equal(e.tickets().length, 0, '普通聊天不得消耗 Worker')
  assert.equal(e.candidates().length, 0, '普通聊天不进入候选队列')
  assert.ok(e.decisions().every((d) => d.outcome === 'ignore' && d.reason === 'explicit_dispatch_only'))
})

test('显式派工模式：明确派工指令仍是候选，可被 Router 接单', () => {
  const e = createEngine({ state: explicitState() })
  assert.equal(looksLikeRoutingDirective('派给 backend 修复接口异常'), true)
  assert.equal(looksLikeRoutingDirective('用 moss 派工：前端改页面'), true)
  assert.equal(looksLikeRoutingDirective('派个工单给后端修接口'), true)
  assert.equal(looksLikeRoutingDirective('帮我改前端页面'), false)

  const r = e.receive({ id: 'd1', source: 'chat', threadId: 'chat:directive', text: '派给 backend 修复接口异常' })
  assert.equal(r.outcome, 'candidate')
  assert.equal(e.candidates().length, 1)
  const routed = e.route([{ action: 'accept', triggerId: 'd1', worker: 'backend' }]).results[0]
  assert.equal(routed.worker, 'backend')
  assert.equal(e.tickets().length, 1)
})

test('显式派工模式：/moss 指令照常派工；/moss 无法判断 worker 时仍保存候选（manual）', async () => {
  const e = createEngine({ state: explicitState() })
  const handle = createMossCommandHandler({ engine: e })
  const explicit = await handle({ agent: { id: 's-cmd' }, rawInput: ' backend 给接口加字段', commandId: 'c1' })
  assert.equal(explicit.kind, 'success')
  assert.match(explicit.text, /已建单 tkt-1 → backend/)
  const inferred = await handle({ agent: { id: 's-cmd' }, rawInput: ' 给后端接口加导出字段', commandId: 'c2' })
  assert.equal(inferred.kind, 'success')
  assert.equal(e.ticket('tkt-2').worker, 'backend')

  const fallback = await handle({ agent: { id: 's-cmd' }, rawInput: ' 随便聊聊', commandId: 'c3' })
  assert.equal(fallback.kind, 'success')
  assert.match(fallback.text, /已保存为候选/)
  assert.equal(e.tickets().length, 2, '无法判断 worker 的 /moss 不派工')
  assert.equal(e.candidates().length, 1, '/moss 显式指令产生的候选保留')
})

test('显式派工模式：Router 手动 moss_trigger 仍为候选，且不自动派工；accept 后才建单', async () => {
  const e = createEngine({ state: explicitState() })
  const tools = Object.fromEntries(mossTools(e).map((tool) => [tool.name, tool]))
  const exec = { agent: { id: 'session-custom' } }
  const r = await tools.moss_trigger.execute({
    source: 'chat', threadId: 'custom-thread', text: '保存类代码优化',
  }, exec)
  assert.equal(r.ok, true)
  assert.equal(r.data.outcome, 'candidate')
  assert.equal(e.tickets().length, 0)
  const routed = await tools.moss_route.execute({
    decisions: [{ action: 'accept', triggerId: 'trg-1', worker: 'plan' }],
  }, exec)
  assert.equal(routed.ok, true)
  assert.equal(e.ticket('tkt-1').worker, 'plan')
})

test('显式派工模式：follow-up 必须带工单号且非疑问/状态确认；普通聊天不恢复 Worker', () => {
  const e = createEngine({ state: explicitState() })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:fu', text: '派给 frontend 改页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'frontend' }]).results[0]
  e.report(ticketId, { status: 'ready', summary: '页面完成 doc/a.md' })
  assert.equal(e.ticket(ticketId).stage, 'person/review')

  const ordinary = e.receive({ id: 'f1', source: 'chat', threadId: 'chat:fu', text: '随便聊聊' })
  assert.equal(ordinary.outcome, 'ignored')
  assert.equal(e.ticket(ticketId).stage, 'person/review')
  assert.equal(e.ticket(ticketId).inputs.length, 0)

  const question = e.receive({ id: 'f2', source: 'chat', threadId: 'chat:fu', text: `${ticketId} 完成了？` })
  assert.equal(question.outcome, 'ignored')
  assert.equal(e.ticket(ticketId).inputs.length, 0)

  const status = e.receive({ id: 'f3', source: 'chat', threadId: 'chat:fu', text: `${ticketId} 验收完成吧` })
  assert.equal(status.outcome, 'ignored')
  assert.equal(e.ticket(ticketId).inputs.length, 0)

  const follow = e.receive({ id: 'f4', source: 'chat', threadId: 'chat:fu', text: `${ticketId} 请按审查意见继续修订` })
  assert.equal(follow.followUp, true)
  assert.equal(follow.ticketId, ticketId)
  assert.equal(e.ticket(ticketId).inputs.length, 1)
  assert.equal(e.ticket(ticketId).stage, 'working')
})

test('显式派工模式：旧候选不可被 accept（explicit_dispatch_only）；推断型即使 mode=auto 也只 observe', () => {
  const state = emptyState()
  const e = createEngine({ state })
  // 旧模式（explicitDispatchOnly=false）下产生的普通聊天候选
  e.receive({ id: 'old1', source: 'chat', threadId: 'chat:legacy', text: '帮我改前端页面加导出按钮' })
  assert.equal(e.candidates().length, 1)
  e.state().policy.explicitDispatchOnly = true
  const refused = e.route([{ action: 'accept', triggerId: 'old1', worker: 'frontend' }]).results[0]
  assert.equal(refused.refused, true)
  assert.match(refused.reason, /explicit_dispatch_only/)
  assert.equal(e.tickets().length, 0)
  const ignored = e.route([{ action: 'ignore', triggerId: 'old1', reason: '不会自动派工' }]).results[0]
  assert.equal(ignored.kind, 'ignore')

  const s2 = explicitState()
  s2.policy.mode = 'auto'
  const e2 = createEngine({ state: s2 })
  const inferred = e2.receive({ id: 'todo-1', source: 'schedule', threadId: 'schedule:weekly', text: '每周巡检后端报表接口 SQL' })
  assert.equal(inferred.outcome, 'would_accept', '显式派工模式下推断型最高只记录 would accept')
  assert.equal(e2.tickets().length, 0)
})
