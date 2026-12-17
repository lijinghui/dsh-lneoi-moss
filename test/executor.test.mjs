import test from 'node:test'
import assert from 'node:assert/strict'

import { createEngine, emptyState } from '../lib/engine.js'
import { createWatchdog } from '../lib/watchdog.js'
import { createDshExecutor } from '../lib/executor.js'

const valley = { paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' }

function makeFakeCtx() {
  const createCalls = []
  const resumeCalls = []
  const renameCalls = []
  const policyCalls = []
  const sessionPolicies = new Map()
  const messages = []
  const mountCalls = []
  const permissionCalls = []
  const live = new Map()
  const persisted = new Set()

  function makeHandle(sessionId) {
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { agentPreset: 'standard' } },
      followup(message) {
        messages.push({ sessionId, message })
      },
    }
    return { agent, dispose: async () => { live.delete(sessionId) } }
  }

  const services = {
    agents: {
      async create(options) {
        const { sessionId, meta, setup } = options
        createCalls.push({ sessionId, meta, options })
        const handle = makeHandle(sessionId)
        live.set(sessionId, handle.agent)
        persisted.add(sessionId)
        if (typeof setup === 'function') await setup({ kind: 'agentCtx' }, handle.agent)
        return handle
      },
      get(id) {
        return live.get(id)
      },
      async resume(options) {
        const { resumeSessionId, setup } = options
        resumeCalls.push(resumeSessionId)
        if (!persisted.has(resumeSessionId)) throw new Error(`no session ${resumeSessionId}`)
        const handle = makeHandle(resumeSessionId)
        live.set(resumeSessionId, handle.agent)
        if (typeof setup === 'function') await setup({ kind: 'agentCtx' }, handle.agent)
        return handle
      },
    },
    sessionTitle: {
      rename(session, title) {
        renameCalls.push({ sessionId: session.id, title })
      },
    },
    tariffGate: {
      setSessionPolicy(session, action) {
        policyCalls.push({ session, action })
        sessionPolicies.set(session, action)
        return { ok: true, session, policy: action }
      },
      sessionPolicy(session) {
        return sessionPolicies.get(session) ?? 'ask'
      },
    },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1',
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }),
    },
    agentPresets: {
      async mount(agentCtx, id) {
        mountCalls.push(id)
        return { id }
      },
      presetForSession(session) {
        return session?.header?.agentPreset ?? null
      },
    },
    permissionPresets: {
      set(session, name) {
        permissionCalls.push({ sessionId: session.id, name })
      },
    },
  }

  return {
    ctx: { get: (name) => services[name] },
    createCalls,
    resumeCalls,
    renameCalls,
    policyCalls,
    sessionPolicies,
    messages,
    mountCalls,
    permissionCalls,
    persisted,
    live,
  }
}

function acceptTicket(e, { thread, text, worker = 'frontend' }) {
  e.receive({ id: `${thread}-t`, source: 'chat', threadId: thread, text })
  const routed = e.route([{ action: 'accept', triggerId: `${thread}-t`, worker }]).results[0]
  return routed.ticketId
}

test('executor：派发创建持久 Worker 会话、注入 producer 消息并设置 tariff defer', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  const ticketId = acceptTicket(e, { thread: 'chat:exec-1', text: '前端页面加导出' })
  const fake = makeFakeCtx()
  const executor = createDshExecutor({
    ctx: fake.ctx,
    engine: e,
    cwdFor: () => 'D:/code/ts-erp4',
    agentPreset: 'standard',
  })
  const watchdog = createWatchdog({ engine: e, pauseGate: { check: () => valley }, executor })
  const result = await watchdog.pass()
  assert.equal(result.launched.length, 1)

  assert.equal(fake.createCalls.length, 1)
  assert.equal(fake.createCalls[0].meta.cwd, 'D:/code/ts-erp4')
  assert.equal(fake.createCalls[0].meta.agentPreset, 'standard')
  assert.ok(typeof fake.createCalls[0].options.setup === 'function', 'Worker 必须带 setup 挂载 Agent 预设')
  assert.ok(fake.mountCalls.includes('standard'), 'Worker 会话要挂 standard 预设才能拿到读写/pwsh 工具')
  assert.ok(
    fake.permissionCalls.some((call) => call.sessionId === e.workerOf('frontend')?.sessionId && call.name === 'danger-full-access'),
    'Worker 会话权限预设应与主 AI 对齐',
  )
  assert.deepEqual(fake.createCalls[0].options.agentOptions, {
    provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
  })
  const worker = e.workerOf('frontend')
  assert.ok(worker.sessionId)
  assert.equal(worker.title, 'lneoi-moss · 前端 AI')
  assert.equal(fake.renameCalls[0].title, 'lneoi-moss · 前端 AI')
  assert.equal(e.ticket(ticketId).stage, 'working')

  assert.equal(fake.messages.length, 1)
  const sent = fake.messages[0]
  assert.equal(sent.sessionId, worker.sessionId)
  assert.equal(sent.message.source.kind, 'lneoi-moss')
  assert.match(sent.message.content[0].text, /【lneoi-moss 派工】/)
  assert.match(sent.message.content[0].text, new RegExp(ticketId))
  assert.match(sent.message.content[0].text, /关键阶段低频调用 moss_report/)
  assert.ok(fake.policyCalls.length >= 1)
  assert.ok(fake.policyCalls.every((p) => p.action === 'defer' && p.session === worker.sessionId))
})

test('executor：同一角色复用同一 Worker 会话；pending 时同一 Worker 只派一个', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  const t1 = acceptTicket(e, { thread: 'chat:exec-2a', text: '前端页面加导出' })
  const t2 = acceptTicket(e, { thread: 'chat:exec-2b', text: '前端页面加筛选' })
  const fake = makeFakeCtx()
  const executor = createDshExecutor({ ctx: fake.ctx, engine: e, cwdFor: () => 'D:/repo' })
  const watchdog = createWatchdog({ engine: e, pauseGate: { check: () => valley }, executor })

  const first = await watchdog.pass()
  assert.equal(first.launched.length, 1)
  assert.equal(first.skipped.some((s) => s.reason === 'worker_busy'), true)
  assert.equal(e.ticket(t1).stage, 'working')
  assert.equal(e.ticket(t2).stage, 'working/queued')

  e.report(t1, { status: 'ready', summary: '完成' })
  const second = await watchdog.pass()
  assert.equal(second.launched.length, 1)
  assert.equal(e.ticket(t2).stage, 'working')
  assert.equal(fake.createCalls.length, 1, '同一角色复用会话，不重复创建')
  assert.equal(fake.messages.length, 2)
  assert.equal(fake.messages[0].sessionId, fake.messages[1].sessionId)
})

test('executor：已有 worker 记录但会话不在 live 时走 resume', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  e.setWorker('backend', { sessionId: 'session-old', title: 'lneoi-moss · 后端 AI', cwd: 'D:/repo' })
  const ticketId = acceptTicket(e, { thread: 'chat:exec-3', text: '后端接口加字段', worker: 'backend' })
  const fake = makeFakeCtx()
  fake.persisted.add('session-old')
  const executor = createDshExecutor({ ctx: fake.ctx, engine: e, cwdFor: () => 'D:/repo' })
  const watchdog = createWatchdog({ engine: e, pauseGate: { check: () => valley }, executor })
  await watchdog.pass()
  assert.equal(fake.createCalls.length, 0)
  assert.deepEqual(fake.resumeCalls, ['session-old'])
  assert.ok(fake.mountCalls.includes('standard'), '恢复 Worker 会话时也要挂 Agent 预设')
  assert.ok(fake.permissionCalls.some((call) => call.sessionId === 'session-old' && call.name === 'danger-full-access'))
  assert.equal(e.workerOf('backend').sessionId, 'session-old')
  assert.equal(fake.messages[0].sessionId, 'session-old')
  assert.match(fake.messages[0].message.content[0].text, new RegExp(ticketId))
})

test('executor：发起会话峰期 pass(梭哈) 时 Worker 也设 pass 并可在峰期派发', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  const ticketId = acceptTicket(e, { thread: 'chat:exec-pass', text: '前端页面加导出' })
  const fake = makeFakeCtx()
  fake.sessionPolicies.set('exec-pass', 'pass')
  const peak = { paused: true, phase: 'peak', stale: false, usable: true, reason: 'ok' }
  const executor = createDshExecutor({ ctx: fake.ctx, engine: e, cwdFor: () => 'D:/repo' })
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: {
      check: () => peak,
      sessionPolicy: (sid) => fake.sessionPolicies.get(sid) ?? 'ask',
    },
    executor,
  })
  const result = await watchdog.pass()
  assert.equal(result.launched.length, 1)
  assert.equal(e.ticket(ticketId).stage, 'working')
  const worker = e.workerOf('frontend')
  assert.equal(fake.sessionPolicies.get(worker.sessionId), 'pass', 'Worker 会话应继承 pass 而非 defer')
  assert.equal(fake.policyCalls.at(-1).action, 'pass')
  assert.equal(fake.messages.length, 1)
})

test('executor：自定义 chat:<标签> 线程按 originSessionId 继承峰期 pass（tkt-44/45 回归）', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  const origin = 'session-aee0c32f-c997-4fcb-82b4-47219d16f9ef'
  e.receive({ id: 'custom-origin-t', source: 'chat', threadId: 'chat:voucher-push-record-table-ddl-20261217', text: '查 Kafka 原生头传递链路' })
  const ticketId = e.route([{
    action: 'accept', triggerId: 'custom-origin-t', worker: 'plan', originSessionId: origin,
  }]).results[0].ticketId
  assert.equal(e.ticket(ticketId).originSessionId, origin)
  const fake = makeFakeCtx()
  fake.sessionPolicies.set(origin, 'pass')
  const peak = { paused: true, phase: 'peak', stale: false, usable: true, reason: 'ok' }
  const executor = createDshExecutor({ ctx: fake.ctx, engine: e, cwdFor: () => 'D:/repo' })
  const watchdog = createWatchdog({
    engine: e,
    pauseGate: {
      check: () => peak,
      sessionPolicy: (sid) => fake.sessionPolicies.get(sid) ?? 'ask',
    },
    executor,
  })
  const result = await watchdog.pass()
  assert.equal(result.launched.length, 1)
  assert.equal(e.ticket(ticketId).stage, 'working')
  const worker = e.workerOf('plan')
  assert.equal(fake.sessionPolicies.get(worker.sessionId), 'pass', 'Worker 会话应按 originSessionId 继承 pass 而非 defer')
  assert.equal(fake.policyCalls.at(-1).action, 'pass')
  assert.equal(fake.messages.length, 1)
})

test('executor：被峰谷中断的 Assignment 重排后，下次派发带恢复说明', async () => {
  const e = createEngine({ state: emptyState(), autoStart: false })
  const ticketId = acceptTicket(e, { thread: 'chat:exec-4', text: '前端页面加导出' })
  const fake = makeFakeCtx()
  const executor = createDshExecutor({ ctx: fake.ctx, engine: e, cwdFor: () => 'D:/repo' })
  // 第一次派发（模拟谷期）
  const watchdog = createWatchdog({ engine: e, pauseGate: { check: () => valley }, executor })
  await watchdog.pass()
  assert.equal(e.ticket(ticketId).stage, 'working')

  // 峰期 Worker 回合被 tariff 闸门停住 → requeue
  const requeued = e.requeueAssignment(ticketId, 'tariff_paused')
  assert.equal(requeued.ok, true)
  assert.equal(e.ticket(ticketId).stage, 'working/queued')
  assert.equal(e.pendingAssignments().length, 1)
  assert.equal(e.ticket(ticketId).recoveryReason, 'tariff_paused')

  await watchdog.pass()
  assert.equal(fake.messages.length, 2)
  assert.match(fake.messages[1].message.content[0].text, /上次执行被中断（tariff_paused）/)
  assert.equal(e.ticket(ticketId).recoveryReason, null)
  assert.equal(e.ticket(ticketId).stage, 'working')
  assert.equal(fake.createCalls.length, 1, '恢复时复用同一个 Worker 会话')
})
