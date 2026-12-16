import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { createAttentionNotifier } from '../lib/notifier.js'

function blockedTicket({ threadId = 'chat:session-main' } = {}) {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 't1', source: 'chat', threadId, text: '验收采购订单页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(ticketId, { status: 'blocked', summary: '未登录', question: '请在 [RPA] 标签组登录后继续' })
  return { e, ticketId }
}

function fakeCtx(bySession) {
  return {
    get(name) {
      if (name !== 'agents') return undefined
      return {
        get(id) {
          return bySession[id]
        },
      }
    },
  }
}

test('attention 提醒：blocked+question 自动 wake 主会话，投递后不重复', () => {
  const { e, ticketId } = blockedTicket()
  const sent = []
  const ctx = fakeCtx({
    'session-main': { followup(message) { sent.push(message) } },
  })
  const notifier = createAttentionNotifier({ ctx, engine: e })
  notifier.notifyPending()
  assert.equal(sent.length, 1)
  const text = sent[0].content[0].text
  assert.match(text, /【lneoi-moss · 需要你决定】/)
  assert.match(text, new RegExp(ticketId))
  assert.match(text, /请在 \[RPA\] 标签组登录后继续/)
  assert.equal(sent[0].source.kind, 'lneoi-moss-notice')
  const attention = e.outbox().find((m) => m.kind === 'attention' && m.ticketId === ticketId)
  assert.equal(attention.status, 'delivered')
  assert.equal(notifier.snapshot().delivered, 1)

  notifier.notifyPending()
  assert.equal(sent.length, 1, '已投递的 attention 不应重复提醒')
})

test('attention 提醒：非 chat 线程回退 lastChatSessionId；主会话离线则保留 queued', () => {
  const { e, ticketId } = blockedTicket({ threadId: 'chat:session-temp' })
  // 模拟来自定时/待办的工单线程，并记录最近主会话
  e.state().tickets[ticketId].threadId = 'schedule:weekly'
  e.state().sources.lastChatSessionId = 'session-fallback'

  // 第一次：主会话不在线 → 不投递，保持 queued
  const offline = createAttentionNotifier({ ctx: fakeCtx({}), engine: e })
  offline.notifyPending()
  let item = e.outbox().find((m) => m.kind === 'attention' && m.ticketId === ticketId)
  assert.equal(item.status, 'queued')

  // 第二次：在线 → 投递到 fallback 会话
  const sent = []
  const online = createAttentionNotifier({
    ctx: fakeCtx({ 'session-fallback': { followup(message) { sent.push(message) } } }),
    engine: e,
  })
  online.notifyPending()
  assert.equal(sent.length, 1)
  item = e.outbox().find((m) => m.kind === 'attention' && m.ticketId === ticketId)
  assert.equal(item.status, 'delivered')
})

function readyTicket({ threadId = 'chat:session-main', summary = '交付完成：doc/out.md', worker = 'backend' } = {}) {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 't1', source: 'chat', threadId, text: '实现需求' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker }]).results[0]
  e.report(ticketId, { status: 'ready', summary })
  return { e, ticketId }
}

test('result 交付提醒：ready 自动投递到工单 chat 线程、保留产物路径、不重复', () => {
  const { e, ticketId } = readyTicket({ summary: '交付完成：doc/亚马逊凭证推送维护/迁移.sql（274 行）' })
  const sent = []
  const notifier = createAttentionNotifier({
    ctx: fakeCtx({ 'session-main': { followup(message) { sent.push(message) } } }),
    engine: e,
  })
  notifier.notifyPending()
  assert.equal(sent.length, 1)
  const text = sent[0].content[0].text
  assert.match(text, /【lneoi-moss · 交付】/)
  assert.match(text, new RegExp(ticketId))
  assert.match(text, /迁移\.sql/)
  assert.equal(sent[0].source.kind, 'lneoi-moss-notice')
  const item = e.outbox().find((m) => m.kind === 'result' && m.ticketId === ticketId)
  assert.equal(item.status, 'delivered')
  assert.equal(notifier.snapshot().resultDelivered, 1)

  notifier.notifyPending()
  assert.equal(sent.length, 1, '已投递的交付结果不应重复提醒')
})

test('result 交付提醒：同工单只投最新一条；已结束工单旧结果不补发', () => {
  const { e, ticketId } = readyTicket({ summary: '第一版交付' })
  e.state().outbox.push({
    id: 'out-latest-test',
    ticketId,
    kind: 'result',
    text: '「backend」交付待验收：第二版交付 doc/final.sql',
    at: new Date().toISOString(),
    status: 'queued',
  })
  const sent = []
  const notifier = createAttentionNotifier({
    ctx: fakeCtx({ 'session-main': { followup(message) { sent.push(message) } } }),
    engine: e,
  })
  notifier.notifyPending()
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /第二版交付/)
  const results = e.outbox().filter((m) => m.kind === 'result' && m.ticketId === ticketId)
  assert.equal(results.filter((m) => m.status === 'suppressed').length, 1)
  assert.equal(results.filter((m) => m.status === 'delivered').length, 1)

  const ended = readyTicket({ threadId: 'chat:session-dead', summary: '旧交付' })
  ended.e.route([{ action: 'stop', ticketId: ended.ticketId, reason: '已关闭' }])
  const sentEnded = []
  const endedNotifier = createAttentionNotifier({
    ctx: fakeCtx({ 'session-dead': { followup(message) { sentEnded.push(message) } } }),
    engine: ended.e,
  })
  endedNotifier.notifyPending()
  assert.equal(sentEnded.length, 0)
  const endedItem = ended.e.outbox().find((m) => m.kind === 'result' && m.ticketId === ended.ticketId)
  assert.equal(endedItem.status, 'suppressed')
})

test('result 交付提醒：离线保留 queued，非 chat 线程抑制，可关闭', () => {
  const { e, ticketId } = readyTicket({ threadId: 'chat:session-offline', summary: '离线交付 doc/a.sql' })
  const offline = createAttentionNotifier({ ctx: fakeCtx({}), engine: e })
  offline.notifyPending()
  assert.equal(e.outbox().find((m) => m.kind === 'result' && m.ticketId === ticketId).status, 'queued')

  const sent = []
  const online = createAttentionNotifier({
    ctx: fakeCtx({ 'session-offline': { followup(message) { sent.push(message) } } }),
    engine: e,
  })
  online.notifyPending()
  assert.equal(sent.length, 1)
  assert.equal(e.outbox().find((m) => m.kind === 'result' && m.ticketId === ticketId).status, 'delivered')

  const nonChat = readyTicket({ threadId: 'schedule:weekly', summary: '定时交付' })
  const sentNonChat = []
  const nonChatNotifier = createAttentionNotifier({
    ctx: fakeCtx({ 'session-main': { followup(message) { sentNonChat.push(message) } } }),
    engine: nonChat.e,
  })
  nonChatNotifier.notifyPending()
  assert.equal(sentNonChat.length, 0)
  assert.equal(nonChat.e.outbox().find((m) => m.kind === 'result' && m.ticketId === nonChat.ticketId).status, 'suppressed')

  const disabled = readyTicket({ summary: '关闭交付' })
  const disabledNotifier = createAttentionNotifier({
    ctx: fakeCtx({ 'session-main': { followup() {} } }),
    engine: disabled.e,
    resultEnabled: false,
  })
  disabledNotifier.notifyPending()
  assert.equal(disabled.e.outbox().find((m) => m.kind === 'result' && m.ticketId === disabled.ticketId).status, 'queued')
})
