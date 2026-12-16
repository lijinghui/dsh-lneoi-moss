import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { createEngine, emptyState } from '../lib/engine.js'
import { createAttentionNotifier } from '../lib/notifier.js'
import { collectWorkerProgress, createWorkerProgressReader, sessionCwdSlug } from '../lib/worker-progress.js'

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-worker-progress-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

let ticketSequence = 0
function ticketWithWorker(e, worker = 'backend') {
  ticketSequence += 1
  const triggerId = `work-${ticketSequence}`
  e.receive({ id: triggerId, source: 'chat', threadId: 'chat:progress-main', text: '后端接口加字段', worker })
  const ticketId = e.route([{ action: 'accept', triggerId, worker }]).results[0].ticketId
  e.setWorker(worker, { sessionId: 'session-progress', cwd: 'D:/code/ts-erp4' })
  return ticketId
}

function writeFrames(file, events, start = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const frames = events.map((event, index) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: start + index + 1, time: 1700000000000 + (start + index) * 1000, ...event })}\n`)))
  fs.writeFileSync(file, Buffer.concat(frames))
}

function appendFrames(file, events, start) {
  const frames = events.map((event, index) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: start + index + 1, time: 1700000000000 + (start + index) * 1000, ...event })}\n`)))
  fs.appendFileSync(file, Buffer.concat(frames))
}

function assignment(ticketId) {
  return { type: 'user/message', data: { source: { kind: 'lneoi-moss' }, content: [{ type: 'text', text: `【lneoi-moss 派工】\n工单：${ticketId}｜后端接口加字段` }] } }
}

function fakeCtx(bySession) {
  return { get: (name) => name === 'agents' ? { get: (id) => bySession[id] } : undefined }
}

test('cwd slug 与 DSH 会话目录一致', () => {
  assert.equal(sessionCwdSlug('D:\\code\\ts-erp4'), '--D-code-ts-erp4--')
  assert.equal(sessionCwdSlug('C:\\Users\\alice\\.dsh'), '--C-Users-alice-.dsh--')
})

test('多帧日志：当前工单切片、工具/助手摘要、等待返回、mtime 缓存与缺文件降级', (t) => {
  const dshHome = temp(t)
  const e = createEngine({ state: emptyState() })
  const ticketId = ticketWithWorker(e)
  const file = path.join(dshHome, 'sessions', sessionCwdSlug('D:/code/ts-erp4'), 'session-progress', 'session.v4.jsonl.zstd')
  writeFrames(file, [
    assignment(ticketId),
    { type: 'tool/call', data: { callId: 'write-1', name: 'write', arguments: JSON.stringify({ file_path: 'D:/code/plan.md' }) } },
    { type: 'tool/result', data: { message: { toolCallId: 'write-1', content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '计划已完成 <img src=x onerror=alert(1)>' }] } } },
    { type: 'tool/call', data: { callId: 'test-1', name: 'pwsh', arguments: JSON.stringify({ description: 'Run backend tests', command: 'mvn test' }) } },
  ])
  const reader = createWorkerProgressReader({ dshHome, tailBytes: 4096 })
  const first = collectWorkerProgress({ engine: e, reader })[ticketId]
  assert.equal(first.available, true)
  assert.equal(first.phase, 'test')
  assert.equal(first.waitingTool.name, 'pwsh')
  assert.match(first.summary, /Run backend tests/)
  assert.match(first.assistant, /计划已完成/)
  assert.equal(reader.stats().decompressions, 1)

  const cached = collectWorkerProgress({ engine: e, reader })[ticketId]
  assert.equal(cached.phase, 'test')
  assert.equal(reader.stats().decompressions, 1, 'mtime/size 未变时不能重复解压')
  assert.ok(reader.stats().hits >= 1)

  appendFrames(file, [{ type: 'tool/result', data: { message: { toolCallId: 'test-1', content: [{ type: 'text', text: 'passed' }] } } }], 5)
  const changed = collectWorkerProgress({ engine: e, reader })[ticketId]
  assert.equal(reader.stats().decompressions, 2)
  assert.equal(changed.waitingTool, null)

  const missing = createWorkerProgressReader({ dshHome: path.join(dshHome, 'missing') })
  assert.equal(missing.readSession({ sessionId: 'session-none', cwd: 'D:/code/ts-erp4' }).available, false)
})

test('panel 进度数据合并 latestReport（面板 XSS 在 panel.test 覆盖）', (t) => {
  const dshHome = temp(t)
  const e = createEngine({ state: emptyState() })
  const ticketId = ticketWithWorker(e)
  e.report(ticketId, { status: 'progress', summary: '已开始实现' })
  const file = path.join(dshHome, 'sessions', sessionCwdSlug('D:/code/ts-erp4'), 'session-progress', 'session.v4.jsonl.zstd')
  writeFrames(file, [assignment(ticketId), { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在实现' }] } } }])
  const reader = createWorkerProgressReader({ dshHome })
  const progress = collectWorkerProgress({ engine: e, reader })[ticketId]
  assert.equal(progress.phase, 'assistant')
  assert.equal(progress.summary, '正在实现')
  assert.equal(e.ticket(ticketId).stage, 'working')
})

test('复用 Worker 会话：旧派工已滚出尾部时不误认领其它工单活动', (t) => {
  const dshHome = temp(t)
  const e = createEngine({ state: emptyState() })
  const oldTicket = ticketWithWorker(e)
  const currentTicket = ticketWithWorker(e)
  for (const id of [oldTicket, currentTicket]) {
    const assignmentId = e.ticket(id).currentAssignmentId
    e.state().assignments[assignmentId].startedAt = '2023-11-13T00:00:00.000Z'
  }
  const file = path.join(dshHome, 'sessions', sessionCwdSlug('D:/code/ts-erp4'), 'session-progress', 'session.v4.jsonl.zstd')
  writeFrames(file, [
    assignment(currentTicket),
    { type: 'tool/call', data: { callId: 'edit-current', name: 'edit', arguments: JSON.stringify({ file_path: 'D:/code/current.js' }) } },
  ])
  const progress = collectWorkerProgress({ engine: e, reader: createWorkerProgressReader({ dshHome }) })
  assert.equal(progress[oldTicket].phase, 'start')
  assert.equal(progress[oldTicket].summary, '已接单，等待 Worker 开始')
  assert.equal(progress[oldTicket].assistant, '')
  assert.equal(progress[currentTicket].phase, 'edit')
  assert.match(progress[currentTicket].summary, /current\.js/)
})

test('progress outbox：在线投递、重复抑制、最短间隔、离线保留且 Assignment 不结束', () => {
  const e = createEngine({ state: emptyState() })
  const ticketId = ticketWithWorker(e)
  let now = 1700000000000
  e.report(ticketId, { status: 'progress', summary: '开始实现' })
  const sent = []
  const notifier = createAttentionNotifier({
    ctx: fakeCtx({ 'progress-main': { followup: (message) => sent.push(message) } }),
    engine: e,
    progressEnabled: true,
    minProgressMs: 30000,
    now: () => now,
  })
  notifier.notifyPending()
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /【lneoi-moss · 进度】/)
  assert.equal(sent[0].source.kind, 'lneoi-moss-notice')

  e.report(ticketId, { status: 'progress', summary: '开始实现' })
  notifier.notifyPending()
  assert.equal(sent.length, 1, '相同摘要不能重复推送')
  assert.ok(e.outbox().some((item) => item.kind === 'progress' && item.status === 'suppressed'))

  e.report(ticketId, { status: 'progress', summary: '代码完成，准备测试' })
  notifier.notifyPending()
  assert.equal(sent.length, 1, '最短间隔内保留 queued 而不是刷屏')
  now += 31000
  notifier.notifyPending()
  assert.equal(sent.length, 2)

  const assignment = e.state().assignments[e.ticket(ticketId).currentAssignmentId]
  assert.equal(assignment.status, 'running', 'progress 报告与通知不能结束 Assignment')
  assert.equal(e.ticket(ticketId).stage, 'working')

  const offlineTicket = ticketWithWorker(e)
  e.report(offlineTicket, { status: 'progress', summary: '离线时的新进度' })
  const offline = createAttentionNotifier({ ctx: fakeCtx({}), engine: e, progressEnabled: true, now: () => now })
  offline.notifyPending()
  const queued = e.outbox().filter((item) => item.ticketId === offlineTicket && item.kind === 'progress').at(-1)
  assert.equal(queued.status, 'queued', '主会话不在线时必须保留 queued')
})

test('自动里程碑：开始、阶段变化与 idle 去重，连续相同状态不推', () => {
  const e = createEngine({ state: emptyState() })
  const ticketId = ticketWithWorker(e)
  let now = 1700000000000
  const progress = {
    [ticketId]: {
      available: true, phase: 'edit', phaseLabel: '编辑代码', summary: 'write · demo.js', lastEventKey: 'e1',
      lastActivityAt: new Date(now).toISOString(), startedAt: new Date(now).toISOString(),
    },
  }
  const sent = []
  const notifier = createAttentionNotifier({
    ctx: fakeCtx({ 'progress-main': { followup: (message) => sent.push(message) } }),
    engine: e,
    progressEnabled: true,
    getProgress: () => progress,
    minProgressMs: 0,
    idleMs: 1000,
    now: () => now,
  })
  notifier.notifyPending()
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /已开始：编辑代码/)
  notifier.notifyPending()
  assert.equal(sent.length, 1, '相同阶段和事件不能重复推')

  progress[ticketId].phase = 'test'
  progress[ticketId].phaseLabel = '运行测试 / 检查'
  progress[ticketId].summary = 'pwsh · node --test'
  progress[ticketId].lastEventKey = 'e2'
  progress[ticketId].lastActivityAt = new Date(now + 2000).toISOString()
  now += 2000
  notifier.notifyPending()
  assert.equal(sent.length, 2)
  assert.match(sent[1].content[0].text, /运行测试/)

  progress[ticketId].lastActivityAt = new Date(now - 5000).toISOString()
  now += 2000
  notifier.notifyPending()
  assert.equal(sent.length, 3)
  assert.match(sent[2].content[0].text, /无新活动/)
  notifier.notifyPending()
  assert.equal(sent.length, 3, '同一 idle 周期不能重复推')
  assert.equal(e.ticket(ticketId).stage, 'working')
  assert.equal(e.ticket(ticketId).latestReport, null, '自动里程碑不得伪造 latestReport')
})
