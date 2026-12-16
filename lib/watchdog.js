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

    if (pause.paused) {
      const skipped = pendingBefore.map((a) => ({
        ticketId: a.ticketId, assignmentId: a.id, reason: 'tariff_paused',
      }))
      health.skipped += skipped.length
      return { at: health.lastPassAt, paused: true, pause, launched: [], skipped, pending: pendingBefore.length }
    }

    const launched = []
    const skipped = []
    // 同一 Worker 角色同一时间只跑一个 Assignment（一个持久会话），其余 pending 等它结束。
    const busyWorkers = new Set((typeof engine.runningAssignments === 'function' ? engine.runningAssignments() : [])
      .map((a) => a.worker))
    for (const assignment of pendingBefore) {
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
        const ticket = engine.ticket(assignment.ticketId)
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
    return { at: health.lastPassAt, paused: false, pause, launched, skipped, pending: pendingBefore.length }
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
