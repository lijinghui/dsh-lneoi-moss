import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createEngine, emptyState } from '../lib/engine.js'
import {
  createScheduleSource,
  createSessionEventSource,
  createTodoSource,
  extractUserText,
} from '../lib/sources.js'

function userEvent(seq, text, source = { kind: 'user' }) {
  return {
    type: 'user/message',
    seq,
    data: { role: 'user', source, content: [{ type: 'text', text }] },
  }
}

function session(id, extra = {}) {
  return { id, header: { id, ...extra } }
}

test('extractUserText：只抽 text block', () => {
  assert.equal(extractUserText([
    { type: 'text', text: '第一行' },
    { type: 'image', attachment: {} },
    { type: 'text', text: '第二行' },
  ]), '第一行\n第二行')
  assert.equal(extractUserText(undefined), '')
})

test('chat Source：人类消息自动成为候选；非人类 / 子代理 / Worker 会话消息被忽略', () => {
  const e = createEngine({ state: emptyState() })
  const source = createSessionEventSource({ engine: e })
  const r = source.handleSessionEvent(session('session-main'), userEvent(1, '前端页面加导出'))
  assert.equal(r.outcome, 'candidate')
  const trigger = e.state().triggers['chat:session-main:1']
  assert.equal(trigger.source, 'chat')
  assert.equal(trigger.addressed, true)
  assert.equal(trigger.threadId, 'chat:session-main')

  // 插件 / system-prompt / goal 等注入消息不是人类消息
  assert.equal(source.handleSessionEvent(session('session-main'), userEvent(2, 'reminder', { kind: 'system-prompt' })), null)
  assert.equal(source.handleSessionEvent(session('session-main'), userEvent(3, 'goal', { kind: 'goal' })), null)
  // subagent 会话忽略
  assert.equal(source.handleSessionEvent(session('session-main', { origin: 'subagent' }), userEvent(4, '子代理消息')), null)
  // worker 会话忽略
  const withWorker = createSessionEventSource({ engine: e, isWorkerSession: (id) => id === 'session-worker' })
  assert.equal(withWorker.handleSessionEvent(session('session-worker'), userEvent(1, '内部消息')), null)
  assert.equal(Object.keys(e.state().triggers).length, 1)
})

test('chat Source：同线程等待人工回答时，下一条人类消息成为该工单的 follow-up', () => {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:session-main', text: '验收采购订单页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(ticketId, { status: 'blocked', summary: '未登录', question: '请登录后继续' })
  assert.equal(e.ticket(ticketId).stage, 'person/answer')

  const source = createSessionEventSource({ engine: e })
  const r = source.handleSessionEvent(session('session-main'), userEvent(2, '已登录，继续'))
  assert.equal(r.followUp, true)
  assert.equal(r.ticketId, ticketId)
  assert.equal(e.ticket(ticketId).stage, 'working')
})

test('group Source：配置的工作群会话按 inferred 记录（observe 不重复执行）', () => {
  const e = createEngine({ state: emptyState() })
  const source = createSessionEventSource({
    engine: e,
    groupSessionIds: ['session-front'],
    isWorkerSession: (id) => id === 'session-front',
  })
  const r = source.handleSessionEvent(session('session-front'), userEvent(1, '前端页面加导出按钮'))
  assert.equal(r.outcome, 'would_accept')
  const trigger = e.state().triggers['group:session-front:1']
  assert.equal(trigger.source, 'group')
  assert.equal(trigger.addressed, false)
  assert.equal(e.tickets().length, 0)
  assert.ok(e.decisions().some((d) => d.triggerId === 'group:session-front:1' && d.wouldAccept === true))
})

test('todo Source：只读 pending 条目，幂等且幂等后不再重复触发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-todo-'))
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    items: [
      { id: 'item-1', title: '前端页面加导出', task: '给采购订单列表加导出按钮', status: 'pending' },
      { id: 'item-done', title: '已完成的', task: '不该进来', status: 'done' },
    ],
  }), 'utf8')

  const e = createEngine({ state: emptyState() })
  const source = createTodoSource({ engine: e, stateFile })
  const first = await source.tick()
  assert.equal(first.triggers, 1)
  assert.equal(first.total, 2)
  const trigger = e.state().triggers['todo:item-1']
  assert.ok(trigger)
  assert.equal(trigger.source, 'todo')
  assert.equal(trigger.actor, 'system')
  assert.equal(e.state().triggers['todo:item-done'], undefined)
  assert.equal(e.tickets().length, 0, 'observe 下不建工单')

  const second = await source.tick()
  assert.equal(second.triggers, 0, '同一待办条目不能重复触发')
  assert.equal(Object.keys(e.state().triggers).length, 1)

  const missing = await createTodoSource({ engine: e, stateFile: path.join(dir, 'nope.json') }).tick()
  assert.equal(missing.skipped, 'missing')
})

test('schedule Source：只取 startedAt 之后实际投递的记录，幂等且可无服务降级', async () => {
  const tasks = [{ id: 'sch-1', title: '每周报表', prompt: '生成 Hop 报表', status: 'active' }]
  const history = {
    'sch-1': [
      { messageId: 'm-old', deliveredAt: '2026-12-14T09:00:00.000Z', prompt: '生成 Hop 报表' },
      { messageId: 'm-new', deliveredAt: '2026-12-14T12:00:00.000Z', prompt: '生成 Hop 报表' },
    ],
  }
  const fake = {
    async catalog() { return tasks },
    async history({ id, limit }) {
      return { id, records: (history[id] ?? []).slice(0, limit) }
    },
  }
  const e = createEngine({ state: emptyState() })
  const source = createScheduleSource({
    engine: e,
    getSchedule: () => fake,
    startedAt: '2026-12-14T10:00:00.000Z',
    scanMs: 30_000,
    now: () => 1_000,
  })
  const first = await source.tick({ force: true })
  assert.equal(first.entries, 1)
  assert.equal(first.triggers, 1)
  assert.equal(e.state().triggers['schedule:sch-1:m-old'], undefined)
  const trigger = e.state().triggers['schedule:sch-1:m-new']
  assert.ok(trigger)
  assert.equal(trigger.source, 'schedule')
  assert.equal(trigger.actor, 'system')
  assert.equal(e.tickets().length, 0)

  const throttled = await source.tick()
  assert.equal(throttled.skipped, 'throttled')
  const second = await source.tick({ force: true })
  assert.equal(second.triggers, 0)
  assert.equal(Object.keys(e.state().triggers).length, 1)

  const noService = createScheduleSource({ engine: e, getSchedule: () => undefined })
  assert.equal((await noService.tick({ force: true })).skipped, 'no_schedule_service')
})
