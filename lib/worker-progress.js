import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit', 'str_replace_editor'])

export function clipText(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
}

function parseArgs(value) {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(String(value ?? '')) } catch { return {} }
}

function baseName(file) {
  return String(file ?? '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
}

function toolPhase(name, args) {
  if (name === 'kimi_ask') return { key: 'review', label: 'Kimi 独立审查' }
  if (name === 'moss_report') {
    const status = String(args.status ?? '')
    if (status === 'blocked' || status === 'failed') return { key: 'blocked', label: '等待用户处理' }
    if (status === 'ready') return { key: 'ready', label: '交付待验收' }
    return { key: 'report', label: '阶段汇报' }
  }
  const command = `${args.command ?? ''} ${args.description ?? ''}`.toLowerCase()
  if (/(?:mvn|node\s+--test|npm\s+test|pnpm\s+test|vue-tsc|test\/|test\\|build-test|compile)/.test(command)) return { key: 'test', label: '运行测试 / 检查' }
  if (name === 'requirement_write' || name === 'plan_write') return { key: 'document', label: '编写文档 / 计划' }
  if (WRITE_TOOLS.has(name)) {
    const file = String(args.file_path ?? args.filePath ?? args.path ?? args.patch ?? '')
    if (/\.md(?:\s|$)/i.test(file) || /需求原型|开发计划|README/i.test(file)) return { key: 'document', label: '编写文档 / 计划' }
    return { key: 'edit', label: '编辑代码' }
  }
  if (['read', 'grep', 'glob', 'backend_refs', 'frontend_refs', 'backend_guide', 'frontend_guide', 'hop_docs'].includes(name)) return { key: 'inspect', label: '阅读与检索' }
  return { key: 'tool', label: `执行 ${name || '工具'}` }
}

function toolSummary(event) {
  const name = String(event?.data?.name ?? '')
  const args = parseArgs(event?.data?.arguments)
  const phase = toolPhase(name, args)
  let detail = ''
  if (name === 'pwsh' || name === 'bash') detail = clipText(args.description || args.command, 110)
  else if (name === 'kimi_ask') detail = clipText(args.task, 110)
  else if (WRITE_TOOLS.has(name)) {
    const file = args.file_path || args.filePath || args.path || ''
    const patchFile = !file && typeof args.patch === 'string' ? /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)$/m.exec(args.patch)?.[1] : ''
    detail = baseName(file || patchFile)
  } else if (name === 'requirement_write' || name === 'plan_write') detail = clipText(args.feature || args.kind, 80)
  else if (name === 'moss_report') detail = clipText(args.summary, 110)
  else detail = clipText(args.description || args.path || args.query || args.topic || '', 80)
  return { name, phase, summary: `${name || '工具'}${detail ? ` · ${detail}` : ''}`, callId: String(event?.data?.callId ?? '') }
}

/** 解压多帧 zstd；尾部不完整帧会跳过，不阻塞整个面板。 */
export function decodeZstdFrames(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const positions = []
  let index = 0
  while ((index = buffer.indexOf(ZSTD_MAGIC, index)) !== -1) {
    positions.push(index)
    index += 4
  }
  positions.push(buffer.length)
  const output = []
  let cursor = 0
  while (cursor < positions.length - 1) {
    let next = cursor + 1
    let decoded = false
    for (let tries = 0; tries < 8 && next < positions.length; tries += 1, next += 1) {
      try {
        output.push(zlib.zstdDecompressSync(buffer.subarray(positions[cursor], positions[next])))
        decoded = true
        break
      } catch {
        // 压缩数据里也可能出现魔数；延长到下一个候选位置再试。
      }
    }
    cursor = decoded ? next : cursor + 1
  }
  return Buffer.concat(output).toString('utf8')
}

/** 与 DSH 的 cwd slug 对齐：ASCII 路径折线化，非 ASCII 码点写 ~HEX~。 */
export function sessionCwdSlug(cwd) {
  const resolved = path.resolve(String(cwd ?? ''))
  let slug = ''
  for (const char of resolved) {
    if (/^[A-Za-z0-9_.-]$/.test(char)) slug += char
    else if (['/', '\\', ':', ' '].includes(char)) slug += '-'
    else slug += `~${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}~`
  }
  return `--${slug.replace(/-+/g, '-').replace(/^-|-$/g, '')}--`
}

export function findSessionLog({ dshHome, sessionId, cwd = '' }) {
  const safeId = String(sessionId ?? '')
  if (!/^[A-Za-z0-9_-]+$/.test(safeId)) return null
  const sessionsRoot = path.join(dshHome, 'sessions')
  const candidate = cwd ? path.join(sessionsRoot, sessionCwdSlug(cwd), safeId, 'session.v4.jsonl.zstd') : ''
  if (candidate && fs.existsSync(candidate)) return candidate
  try {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = path.join(sessionsRoot, entry.name, safeId, 'session.v4.jsonl.zstd')
      if (fs.existsSync(file)) return file
    }
  } catch {
    // sessions 目录不存在或不可读，按无日志降级。
  }
  return null
}

export function createWorkerProgressReader({ dshHome, tailBytes = 2 * 1024 * 1024, maxEvents = 300 } = {}) {
  if (!dshHome) throw new Error('worker progress reader requires dshHome')
  const cache = new Map()
  const stats = { hits: 0, misses: 0, reads: 0, decompressions: 0 }

  function readSession({ sessionId, cwd = '' }) {
    const file = findSessionLog({ dshHome, sessionId, cwd })
    if (!file) return { available: false, events: [], file: '', error: 'log_not_found' }
    let stat
    try { stat = fs.statSync(file) } catch { return { available: false, events: [], file, error: 'log_unreadable' } }
    const cached = cache.get(file)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      stats.hits += 1
      return { ...cached }
    }
    stats.misses += 1
    try {
      const start = Math.max(0, stat.size - Math.max(1024, Number(tailBytes) || 2 * 1024 * 1024))
      const length = Math.max(0, stat.size - start)
      const buffer = Buffer.alloc(length)
      const fd = fs.openSync(file, 'r')
      let bytesRead = 0
      try { bytesRead = fs.readSync(fd, buffer, 0, length, start); stats.reads += 1 } finally { fs.closeSync(fd) }
      stats.decompressions += 1
      const text = decodeZstdFrames(buffer.subarray(0, bytesRead))
      const events = []
      const lines = text.split(/\r?\n/).slice(-Math.max(50, Number(maxEvents) || 300))
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const event = JSON.parse(line)
          if (event && typeof event.type === 'string') events.push(event)
        } catch {
          // 尾部事件可能尚未写完，忽略半行。
        }
      }
      const result = { available: events.length > 0, events, file, mtimeMs: stat.mtimeMs, size: stat.size, error: events.length ? '' : 'no_complete_frame' }
      cache.set(file, result)
      return { ...result }
    } catch (error) {
      return { available: false, events: [], file, mtimeMs: stat.mtimeMs, size: stat.size, error: error?.message ?? String(error) }
    }
  }

  return { readSession, stats: () => ({ ...stats, cachedFiles: cache.size }) }
}

function summarizeEvents(events, ticket, assignment) {
  let boundary = 0
  let latestAssignmentAt = 0
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event.type !== 'user/message') continue
    const text = contentText(event.data?.content)
    if (!text.includes('【lneoi-moss 派工】')) continue
    latestAssignmentAt = Math.max(latestAssignmentAt, Number(event.time) || 0)
    if (text.includes(`工单：${ticket.id}`)) boundary = index + 1
  }
  const startedAt = assignment?.startedAt ?? ticket.createdAt ?? null
  const startedMs = startedAt ? Date.parse(startedAt) : 0
  // 角色复用会话时，晚到的其它派工证明当前尾部属于别的工单；不要仅凭 startedAt 误认领。
  const belongsToLaterAssignment = boundary === 0 && startedMs > 0 && latestAssignmentAt > startedMs
  const scoped = belongsToLaterAssignment ? [] : events.slice(boundary).filter((event) => {
    if (boundary > 0 || !startedMs || !Number.isFinite(startedMs)) return true
    return !event.time || Number(event.time) >= startedMs - 1000
  })
  const returned = new Set()
  for (const event of scoped) {
    if (event.type !== 'tool/result') continue
    const message = event.data?.message ?? {}
    const id = String(message.toolCallId ?? message.source?.callId ?? '')
    if (id) returned.add(id)
  }
  let lastTool = null
  let waitingTool = null
  let assistant = ''
  let lastActivityAt = null
  let lastEventKey = ''
  for (const event of scoped) {
    if (event.time) {
      const date = new Date(Number(event.time))
      if (!Number.isNaN(date.getTime())) lastActivityAt = date.toISOString()
    }
    if (event.seq !== undefined) lastEventKey = String(event.seq)
    if (event.type === 'tool/call') {
      lastTool = toolSummary(event)
      if (lastTool.callId && !returned.has(lastTool.callId)) waitingTool = lastTool
    } else if (event.type === 'assistant/message') {
      assistant = clipText(contentText(event.data?.message?.content), 220) || assistant
    }
  }
  const phase = lastTool?.phase ?? (assistant ? { key: 'assistant', label: '整理方案' } : { key: 'start', label: '已接单，等待 Worker 开始' })
  return {
    available: true,
    phase: phase.key,
    phaseLabel: phase.label,
    summary: lastTool?.summary ?? (assistant || '已接单，等待 Worker 开始'),
    assistant,
    lastActivityAt,
    lastEventKey: lastEventKey || (lastTool?.callId ?? ''),
    waitingTool,
    startedAt,
  }
}

export function collectWorkerProgress({ engine, reader }) {
  const state = typeof engine.state === 'function' ? engine.state() : {}
  const tickets = typeof engine.tickets === 'function' ? engine.tickets() : []
  const output = {}
  const sessionCache = new Map()
  for (const ticket of tickets) {
    if (String(ticket.stage).startsWith('ended/') || !ticket.worker) continue
    const worker = state.workers?.[ticket.worker]
    if (!worker?.sessionId) {
      output[ticket.id] = { available: false, phase: 'offline', phaseLabel: '等待 Worker 会话', summary: 'Worker 会话尚未创建', assistant: '', lastActivityAt: null, lastEventKey: '', waitingTool: null }
      continue
    }
    const cacheKey = `${worker.sessionId}|${worker.cwd ?? ''}`
    if (!sessionCache.has(cacheKey)) sessionCache.set(cacheKey, reader.readSession(worker))
    const log = sessionCache.get(cacheKey)
    if (!log.available) {
      output[ticket.id] = { available: false, phase: 'offline', phaseLabel: '等待会话日志', summary: '会话日志尚未落盘或不可用', assistant: '', lastActivityAt: null, lastEventKey: '', waitingTool: null, logPath: log.file ?? '', error: log.error ?? '' }
      continue
    }
    const fullTicket = typeof engine.ticket === 'function' ? (engine.ticket(ticket.id) ?? ticket) : ticket
    const assignment = state.assignments?.[fullTicket.currentAssignmentId]
    output[ticket.id] = { ...summarizeEvents(log.events, fullTicket, assignment), logPath: log.file }
  }
  return output
}
