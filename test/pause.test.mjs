import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_TARIFF_STATE_MAX_AGE_MS,
  createTariffPauseGate,
  evaluateTariffState,
} from '../lib/pause.js'
import { createWatchdog } from '../lib/watchdog.js'
import { createEngine, emptyState } from '../lib/engine.js'

const T0 = Date.parse('2026-12-14T12:00:00.000Z')

function stateText(phase, atIso = new Date(T0).toISOString()) {
  return JSON.stringify({ plugin: 'tariff-gate', phase, lastTick: { at: atIso, phase, goals: 0 } })
}

function engineWithPending(threadId = 'chat:watch-1', text = '前端页面加导出') {
  const e = createEngine({ state: emptyState(), autoStart: false })
  e.receive({ id: `${threadId}-t1`, source: 'chat', threadId, text })
  const routed = e.route([{ action: 'accept', triggerId: `${threadId}-t1` }]).results[0]
  return { e, ticketId: routed.ticketId }
}

test('pause gate：谷期 / 峰期 / 陈旧 / 非法内容的纯函数判定', () => {
  const valley = evaluateTariffState(stateText('valley', new Date(T0 - 30_000).toISOString()), { nowMs: T0 })
  assert.equal(valley.paused, false)
  assert.equal(valley.phase, 'valley')
  assert.equal(valley.usable, true)
  assert.equal(valley.stale, false)

  const peak = evaluateTariffState(stateText('peak', new Date(T0 - 30_000).toISOString()), { nowMs: T0 })
  assert.equal(peak.paused, true)
  assert.equal(peak.phase, 'peak')
  assert.equal(peak.usable, true)

  const stale = evaluateTariffState(
    stateText('peak', new Date(T0 - DEFAULT_TARIFF_STATE_MAX_AGE_MS - 1).toISOString()),
    { nowMs: T0 },
  )
  assert.equal(stale.paused, false)
  assert.equal(stale.stale, true)
  assert.equal(stale.usable, false)
  assert.equal(stale.reason, 'stale')

  assert.equal(evaluateTariffState('{bad json', { nowMs: T0 }).reason, 'invalid_json')
  assert.equal(evaluateTariffState(JSON.stringify({ phase: 'night' }), { nowMs: T0 }).reason, 'invalid_phase')
  assert.equal(evaluateTariffState(JSON.stringify({ phase: 'peak' }), { nowMs: T0 }).reason, 'missing_timestamp')
})

test('pause gate：缺失文件按无闸门处理，不阻塞全部工作', () => {
  const gate = createTariffPauseGate({
    stateFile: 'missing.json',
    now: () => T0,
    readFile: () => {
      throw new Error('ENOENT')
    },
  })
  const r = gate.check()
  assert.equal(r.paused, false)
  assert.equal(r.stale, true)
  assert.equal(r.reason, 'read_error')
})

test('pause gate：半写 / 损坏时短暂复用最近的新鲜好状态（峰期不误放行）', () => {
  const reads = [
    stateText('peak', new Date(T0 - 10_000).toISOString()),
    '{half-written',
    stateText('valley', new Date(T0).toISOString()),
  ]
  let i = 0
  let nowMs = T0
  const gate = createTariffPauseGate({
    stateFile: 'x.json',
    maxAgeMs: 90_000,
    now: () => nowMs,
    readFile: () => reads[i++],
  })
  const first = gate.check()
  assert.equal(first.paused, true)
  const second = gate.check()
  assert.equal(second.paused, true, '半写瞬间应沿用上一次的峰期判断，避免误放行')
  assert.equal(second.degraded, true)
  assert.equal(second.reason, 'reused_last_good_on_error')
  const third = gate.check()
  assert.equal(third.paused, false)
  assert.equal(third.phase, 'valley')
})

test('watchdog：谷期派发 pending Assignment，峰期不派发，谷期恢复后派发', async () => {
  const { e, ticketId } = engineWithPending()
  let current = { paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }
  const dispatched = []
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: { check: () => current },
    executor: {
      async dispatch({ assignment, ticket }) {
        dispatched.push({ assignmentId: assignment.assignmentId, ticketId: ticket.id })
      },
    },
  })

  // 先把状态改成峰期：已有 pending 不能被派发
  current = { paused: true, phase: 'peak', stale: false, usable: true, reason: 'ok' }
  const peakPass = await watchdog.pass()
  assert.equal(peakPass.paused, true)
  assert.equal(dispatched.length, 0)
  assert.equal(peakPass.skipped[0].reason, 'tariff_paused')
  assert.equal(e.ticket(ticketId).stage, 'working/queued')

  // 到谷期：下一轮 pass 派发
  current = { paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }
  const valleyPass = await watchdog.pass()
  assert.equal(valleyPass.paused, false)
  assert.equal(valleyPass.launched.length, 1)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].ticketId, ticketId)
  assert.equal(e.ticket(ticketId).stage, 'working')
  assert.equal(e.pendingAssignments().length, 0)
  assert.equal(watchdog.snapshot().launched, 1)
})

test('watchdog：真实状态文件从谷期 → 峰期 → 谷期', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-watch-'))
  const stateFile = path.join(dir, 'tariff-gate-state.json')
  const write = (phase) => fs.writeFileSync(
    stateFile,
    stateText(phase, new Date().toISOString()),
    'utf8',
  )
  write('valley')

  const { e, ticketId } = engineWithPending('chat:watch-file')
  const dispatched = []
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: createTariffPauseGate({ stateFile, maxAgeMs: 90_000 }),
    executor: {
      async dispatch({ ticket }) {
        dispatched.push(ticket.id)
      },
    },
  })
  await watchdog.pass()
  assert.equal(dispatched.length, 1, '谷期应先派发已有工单')
  assert.equal(e.ticket(ticketId).stage, 'working')

  // 新建一张 pending 工单，此时把状态改成峰期
  e.receive({ id: 'chat:watch-file-t2', source: 'chat', threadId: 'chat:watch-file-2', text: '后端接口修复' })
  const second = e.route([{ action: 'accept', triggerId: 'chat:watch-file-t2', worker: 'backend' }]).results[0]
  assert.equal(e.ticket(second.ticketId).stage, 'working/queued')
  write('peak')
  const peakPass = await watchdog.pass()
  assert.equal(peakPass.paused, true)
  assert.equal(dispatched.length, 1)
  assert.equal(e.ticket(second.ticketId).stage, 'working/queued')

  write('valley')
  await watchdog.pass()
  assert.equal(dispatched.length, 2)
  assert.equal(e.ticket(second.ticketId).stage, 'working')
})

test('watchdog：没有 executor 时保持 pending 并说明原因', async () => {
  const { e, ticketId } = engineWithPending('chat:watch-2')
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: { check: () => ({ paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }) },
    executor: null,
  })
  const result = await watchdog.pass()
  assert.equal(result.launched.length, 0)
  assert.equal(result.skipped[0].reason, 'no_executor')
  assert.equal(e.ticket(ticketId).stage, 'working/queued')
  assert.equal(e.pendingAssignments().length, 1)
})

test('watchdog：Executor 派发失败 → 工单转 person/failed + attention', async () => {
  const { e, ticketId } = engineWithPending('chat:watch-3')
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: { check: () => ({ paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }) },
    executor: {
      async dispatch() {
        throw new Error('worker session unavailable')
      },
    },
  })
  const result = await watchdog.pass()
  assert.equal(result.skipped[0].reason, 'dispatch_failed')
  assert.equal(e.ticket(ticketId).stage, 'person/failed')
  assert.match(e.ticket(ticketId).latestReport.summary, /worker session unavailable/)
  assert.ok(e.outbox().some((m) => m.kind === 'attention' && m.ticketId === ticketId))
  assert.equal(watchdog.snapshot().lastError, 'worker session unavailable')
})

test('watchdog：任务发起会话峰期 pass(梭哈放行) → 该工单不被全局峰期拦住；ask 会话仍暂停', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  e.receive({ id: 'pass-t', source: 'chat', threadId: 'chat:sess-pass', text: '前端页面加导出' })
  const t1 = e.route([{ action: 'accept', triggerId: 'pass-t' }]).results[0].ticketId
  e.receive({ id: 'ask-t', source: 'chat', threadId: 'chat:sess-ask', text: '前端页面加筛选' })
  const t2 = e.route([{ action: 'accept', triggerId: 'ask-t' }]).results[0].ticketId
  const peak = { paused: true, phase: 'peak', stale: false, usable: true, reason: 'ok' }
  const dispatched = []
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: {
      check: () => peak,
      sessionPolicy: (sid) => (sid === 'sess-pass' ? 'pass' : 'ask'),
    },
    executor: {
      async dispatch({ ticket }) {
        dispatched.push(ticket.id)
      },
    },
  })
  const result = await watchdog.pass()
  assert.equal(result.paused, true)
  assert.deepEqual(dispatched, [t1], '只有发起会话是 pass 的工单放行')
  assert.equal(result.inherited.length, 1)
  assert.equal(e.ticket(t1).stage, 'working')
  assert.equal(e.ticket(t2).stage, 'working/queued')
  assert.ok(result.skipped.some((s) => s.ticketId === t2 && s.reason === 'tariff_paused'))
})

test('watchdog：同一时刻只跑一轮 pass（并发调用复用在途 promise）', async () => {
  const { e } = engineWithPending('chat:watch-4')
  let calls = 0
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: { check: () => ({ paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }) },
    executor: {
      async dispatch() {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 20))
      },
    },
  })
  const p1 = watchdog.pass()
  const p2 = watchdog.pass()
  assert.equal(p1, p2)
  await Promise.all([p1, p2])
  assert.equal(calls, 1)
})

test('watchdog：自定义 chat:<标签> 线程按 originSessionId 继承主会话峰期 pass（tkt-44/45 回归）', async () => {
  const originPass = 'session-aee0c32f-c997-4fcb-82b4-47219d16f9ef'
  const originAsk = 'session-c98d0435-fe9b-4375-aa62-979b713866e2'
  const e = createEngine({ state: emptyState(), autoStart: false })
  e.receive({ id: 'custom-pass-t', source: 'chat', threadId: 'chat:voucher-push-record-table-ddl-20261217', text: '前端页面加导出' })
  const passTicket = e.route([{
    action: 'accept', triggerId: 'custom-pass-t', worker: 'frontend', originSessionId: originPass,
  }]).results[0].ticketId
  e.receive({ id: 'custom-ask-t', source: 'chat', threadId: 'chat:voucher-push-management-g1-20261217', text: '前端页面加筛选' })
  const askTicket = e.route([{
    action: 'accept', triggerId: 'custom-ask-t', worker: 'frontend', originSessionId: originAsk,
  }]).results[0].ticketId
  assert.equal(e.ticket(passTicket).threadId, 'chat:voucher-push-record-table-ddl-20261217')
  assert.equal(e.ticket(passTicket).originSessionId, originPass)

  const peak = { paused: true, phase: 'peak', stale: false, usable: true, reason: 'ok' }
  const dispatched = []
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: {
      check: () => peak,
      sessionPolicy: (sid) => (sid === originPass ? 'pass' : 'ask'),
    },
    executor: {
      async dispatch({ ticket }) {
        dispatched.push(ticket.id)
      },
    },
  })
  const result = await watchdog.pass()
  assert.deepEqual(dispatched, [passTicket], '自定义线程没有 session-<uuid> 时也必须按 originSessionId 放行')
  assert.equal(result.inherited.length, 1)
  assert.equal(e.ticket(passTicket).stage, 'working')
  assert.ok(result.skipped.some((s) => s.ticketId === askTicket && s.reason === 'tariff_paused'))
  assert.equal(e.ticket(askTicket).stage, 'working/queued')
})
