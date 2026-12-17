/**
 * lneoi-moss · Watchdog / Passes
 *
 * 每轮 pass：
 *  1. 读峰谷 Pause Gate（只读，不复制峰谷判断）；
 *  2. 峰期：不启动新 Assignment（pending 保持 pending）；
 *  3. 谷期 / 无闸门可信信号：把 pending Assignment 交给 Executor 适配器派发；
 *  4. 派发失败：标记 Assignment 失败并转为人工 attention。
 *
 * 一轮内只处理当前 pending 列表；同一个 pass 不允许并发重入。
 */

/**
 * 工单来源主会话：优先用工单记录的 originSessionId（moss_trigger/moss_route 调用方主会话，
 * 自定义 threadId 如 `chat:voucher-push-record-table-ddl-20261217` 时也准确）；
 * 旧工单没有 originSessionId 时再从 threadId 提取 session-<uuid> / chat:<sessionId>。
 */
function originSessionIdOf(ticket) {
  const explicit = String(ticket?.originSessionId ?? '').trim()
  if (explicit) return explicit
  const threadId = String(ticket?.threadId ?? '')
  const match = /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(threadId)
  if (match) return match[0]
  return threadId.startsWith('chat:') ? threadId.slice(5) : null
}

/**
 * 任务发起的主对话在峰期选了「梭哈放行」(policy == 'pass') 时，该工单不随全局峰期闸门暂停。
 * 其它策略（ask / defer / 未知）仍按全局峰期暂停处理。
 */
function inheritedPassFor(ticket, pauseGate) {
  if (typeof pauseGate?.sessionPolicy !== 'function') return false
  const sessionId = originSessionIdOf(ticket)
  if (!sessionId) return false
  try {
    return pauseGate.sessionPolicy(sessionId) === 'pass'
  } catch {
    return false
  }
}

export function createWatchdog({
  engine,
  pauseGate,
  executor = null,
  now = () => Date.now(),
} = {}) {
  if (!engine) throw new Error('watchdog requires engine')
  if (!pauseGate) throw new Error('watchdog requires pauseGate')

  const health = {
    passes: 0,
    launched: 0,
    skipped: 0,
    lastPassAt: null,
    lastError: null,
    lastPause: null,
    lastResult: null,
    running: false,
  }
  let inFlight = null

  async function runPass() {
    const pendingBefore = engine.pendingAssignments()
    let pause
    try {
      pause = pauseGate.check()
    } catch (error) {
      pause = {
        paused: false, phase: 'unknown', stale: true, usable: false,
        reason: 'pause_gate_error', error: error instanceof Error ? error.message : String(error),
      }
    }

    health.lastPause = pause
    health.lastPassAt = new Date(now()).toISOString()

    const launched = []
    const skipped = []
    const inherited = []
    // 同一 Worker 角色同一时间只跑一个 Assignment（一个持久会话），其余 pending 等它结束。
    const busyWorkers = new Set((typeof engine.runningAssignments === 'function' ? engine.runningAssignments() : [])
      .map((a) => a.worker))
    for (const assignment of pendingBefore) {
      const ticket = engine.ticket(assignment.ticketId)
      const passedByOrigin = pause.paused && inheritedPassFor(ticket, pauseGate)
      if (pause.paused && !passedByOrigin) {
        skipped.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, reason: 'tariff_paused' })
        health.skipped += 1
        continue
      }
      if (passedByOrigin) inherited.push({ ticketId: assignment.ticketId, reason: 'origin_session_pass' })
      if (!executor) {
        skipped.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, reason: 'no_executor' })
        health.skipped += 1
        continue
      }
      if (busyWorkers.has(assignment.worker)) {
        skipped.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, reason: 'worker_busy' })
        health.skipped += 1
        continue
      }
      const start = engine.launch(assignment.ticketId)
      if (!start.ok) {
        skipped.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, reason: start.error ?? 'launch_failed' })
        health.skipped += 1
        continue
      }
      try {
        await executor.dispatch({ assignment: start, ticket })
        launched.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, worker: assignment.worker })
        busyWorkers.add(assignment.worker)
        health.launched += 1
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        engine.launchFailed(assignment.ticketId, message)
        health.lastError = message
        skipped.push({ ticketId: assignment.ticketId, assignmentId: assignment.id, reason: 'dispatch_failed', error: message })
        health.skipped += 1
      }
    }
    return {
      at: health.lastPassAt,
      paused: Boolean(pause.paused),
      pause,
      launched,
      skipped,
      inherited,
      pending: pendingBefore.length,
    }
  }

  function pass() {
    if (inFlight) return inFlight
    inFlight = (async () => {
      health.passes += 1
      health.running = true
      try {
        const result = await runPass()
        health.lastResult = result
        return result
      } catch (error) {
        health.lastError = error instanceof Error ? error.message : String(error)
        return { error: health.lastError, paused: false, launched: [], skipped: [] }
      } finally {
        health.running = false
        inFlight = null
      }
    })()
    return inFlight
  }

  function snapshot() {
    return {
      ...health,
      lastPause: health.lastPause ? { ...health.lastPause } : null,
      lastResult: health.lastResult ? { ...health.lastResult } : null,
    }
  }

  return { pass, snapshot }
}
