/**
 * lneoi-moss · Source 适配器
 *
 * 把外部事件翻译成 Trigger 并交给 Engine.receive（幂等由 Trigger id 保证）：
 *  - 当前对话：监听 session/event 的 user/message（只收 source.kind==='user' 的真人类消息）；
 *  - 工作群 @：配置 groupSessionIds 里的会话（例如 lneoi-工作群 的前端 AI 会话）作为 inferred 记录，
 *    避免在 ai-group 尚未改为经 Router 派发前产生重复执行；
 *  - 待办队列：只读 $DSH_HOME/todo-queue/state.json 的 pending 条目；
 *  - 定时任务：通过 hosts 的 schedule 服务读 catalog / history（只读，不改 schedule）。
 */

import fs from 'node:fs'

/** 从 UserMessage 的 content blocks 里抽文本。 */
export function extractUserText(content) {
  const parts = []
  for (const block of content ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * 会话消息 Source。
 * @param {{engine:object, groupSessionIds?:string[], isWorkerSession?:(id:string)=>boolean}} options
 */
export function createSessionEventSource({ engine, groupSessionIds = [], isWorkerSession = () => false } = {}) {
  if (!engine) throw new Error('session source requires engine')
  const groupSet = new Set(groupSessionIds.map(String))
  const stats = { seen: 0, triggers: 0, skipped: 0, lastAt: null, lastError: null }

  function handleSessionEvent(session, event) {
    try {
      if (!event || event.type !== 'user/message') return null
      const data = event.data ?? {}
      if (data.source?.kind !== 'user') return null
      const text = extractUserText(data.content)
      if (text === '') return null

      const sessionId = String(session?.id ?? session?.header?.id ?? '')
      if (!sessionId) return null
      stats.seen += 1

      // 子代理 / 委派深度 > 0 的会话不是人类直接对话入口。
      if (session?.header?.origin === 'subagent' || (session?.header?.delegationDepth ?? 0) > 0) {
        stats.skipped += 1
        return null
      }

      const isGroup = groupSet.has(sessionId)
      if (!isGroup && isWorkerSession(sessionId)) {
        stats.skipped += 1
        return null
      }

      const source = isGroup ? 'group' : 'chat'
      const result = engine.receive({
        id: `${source}:${sessionId}:${event.seq}`,
        source,
        threadId: `${source}:${sessionId}`,
        text: text.length > 8000 ? text.slice(0, 8000) : text,
        actor: 'user',
        // chat 是直接对主 AI 说话；工作群先按 inferred 记录（ai-group 仍会直接派给其内部会话，
        // 等 ai-group 改为经 Router 派发后再由配置切为 explicit）。
        addressed: !isGroup,
        kind: 'message',
      })
      stats.triggers += 1
      stats.lastAt = new Date().toISOString()
      return result
    } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      return null
    }
  }

  return {
    handleSessionEvent,
    snapshot: () => ({ ...stats, groupSessionIds: [...groupSet] }),
  }
}

/**
 * 待办队列 Source：只读 todo-queue 的 state.json 的 pending 条目。
 * 不改写 todo-queue 的任何状态。
 */
export function createTodoSource({ engine, stateFile } = {}) {
  if (!engine) throw new Error('todo source requires engine')
  const stats = { ticks: 0, triggers: 0, lastAt: null, lastError: null }

  async function tick() {
    stats.ticks += 1
    try {
      if (!stateFile || !fs.existsSync(stateFile)) return { triggers: 0, skipped: 'missing' }
      const raw = fs.readFileSync(stateFile, 'utf8')
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        stats.lastError = 'invalid_json'
        return { triggers: 0, error: 'invalid_json' }
      }
      const items = Array.isArray(data?.items) ? data.items : []
      let count = 0
      for (const item of items) {
        if (!item || typeof item.id !== 'string' || item.id === '') continue
        if (item.status !== 'pending') continue
        const text = [item.title, item.task]
          .filter((part) => typeof part === 'string' && part.trim() !== '')
          .join('\n')
          .slice(0, 8000)
        if (text === '') continue
        const result = engine.receive({
          id: `todo:${item.id}`,
          source: 'todo',
          threadId: `todo:${item.id}`,
          text,
          actor: 'system',
          addressed: false,
          kind: 'todo',
        })
        if (result.stored === 'stored') count += 1
      }
      stats.triggers += count
      stats.lastAt = new Date().toISOString()
      return { triggers: count, total: items.length }
    } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      return { triggers: 0, error: stats.lastError }
    }
  }

  return { tick, snapshot: () => ({ ...stats }) }
}

/**
 * 定时任务 Source：读 DSH 的 schedule 服务（catalog + history），只读不改。
 * 只取 startedAt 之后实际投递过的记录（schedule 完成交付后 history 里才有记录）。
 * @param {{engine:object, getSchedule:()=>any, startedAt?:string, scanMs?:number, limit?:number, now?:()=>number}} options
 */
export function createScheduleSource({
  engine,
  getSchedule,
  startedAt = new Date().toISOString(),
  scanMs = 30_000,
  limit = 10,
  now = () => Date.now(),
} = {}) {
  if (!engine) throw new Error('schedule source requires engine')
  const stats = { scans: 0, triggers: 0, lastAt: null, lastError: null, lastResult: null }
  let lastScan = 0

  async function tick({ force = false } = {}) {
    try {
      const t = now()
      if (!force && t - lastScan < scanMs) return { skipped: 'throttled' }
      const schedule = typeof getSchedule === 'function' ? getSchedule() : null
      if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.history !== 'function') {
        return { skipped: 'no_schedule_service' }
      }
      lastScan = t
      stats.scans += 1
      const entries = await schedule.catalog()
      let count = 0
      for (const entry of entries ?? []) {
        if (!entry || !entry.id) continue
        let hist
        try {
          hist = await schedule.history({ id: entry.id, limit })
        } catch {
          continue
        }
        const records = Array.isArray(hist?.records) ? hist.records : []
        for (const rec of records) {
          const deliveredAt = String(rec?.deliveredAt ?? '')
          if (deliveredAt === '' || deliveredAt < startedAt) continue
          const text = [entry.title, entry.prompt, rec.prompt]
            .filter((part) => typeof part === 'string' && part.trim() !== '')
            .join('\n')
            .slice(0, 8000)
          if (text === '') continue
          const id = `schedule:${entry.id}:${rec.messageId ?? deliveredAt}`
          const result = engine.receive({
            id,
            source: 'schedule',
            threadId: `schedule:${entry.id}`,
            text,
            actor: 'system',
            addressed: false,
            kind: 'schedule',
          })
          if (result.stored === 'stored') count += 1
        }
      }
      stats.triggers += count
      stats.lastAt = new Date().toISOString()
      stats.lastResult = { entries: Array.isArray(entries) ? entries.length : 0, triggers: count }
      return stats.lastResult
    } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      return { triggers: 0, error: stats.lastError }
    }
  }

  return { tick, snapshot: () => ({ ...stats }) }
}
