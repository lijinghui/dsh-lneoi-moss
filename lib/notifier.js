/**
 * lneoi-moss · 主会话通知器
 *
 * - attention：沿用原逻辑，blocked/failed 需要用户决定；自定义线程优先 ticket.originSessionId，
 *   否则允许 lastChatSessionId fallback。
 * - progress：Worker 主动 progress + 会话日志自动里程碑；投递目标优先级：
 *   chat:<sessionId> → ticket.originSessionId（moss_trigger/moss_route 调用方会话）→
 *   旧 chat 来源自定义线程回退 lastChatSessionId；非 chat 来源仍不投。
 *   同工单合并 queued、同摘要去重、默认 30s 节流，主会话离线保留 queued。
 * - result：Worker 交付（ready）结果。resultEnabled=true 时按旧行为投递到主会话；
 *   插件默认 resultEnabled=false（完成卡片模式）：不向主会话发消息，只把最新一条 result
 *   出站标记为 `card`（右侧完成卡片/抽屉读取工单数据展示），旧条目 suppressed。
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'

const WORKER_LABELS = {
  requirement: '需求 Worker',
  plan: '计划 Worker',
  frontend: '前端 Worker',
  acceptance: '验收 Worker',
  hop: 'Hop Worker',
  backend: '后端 Worker',
}

function labelOf(ticket) {
  return ticket?.worker ? (WORKER_LABELS[ticket.worker] || ticket.worker) : ''
}

function fingerprintOf(item) {
  return String(item.fingerprint ?? item.text ?? '').replace(/\s+/g, ' ').trim()
}

function durationText(ms) {
  const minutes = Math.max(1, Math.floor(ms / 60000))
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${minutes} 分钟`
}

export function createAttentionNotifier({
  ctx,
  engine,
  log = () => {},
  attentionEnabled = true,
  progressEnabled = false,
  resultEnabled = true,
  getProgress = null,
  minProgressMs = 30000,
  idleMs = 300000,
  now = () => Date.now(),
} = {}) {
  if (!ctx) throw new Error('attention notifier requires ctx')
  if (!engine) throw new Error('attention notifier requires engine')
  const stats = { ticks: 0, delivered: 0, skipped: 0, progressDelivered: 0, resultDelivered: 0, resultCarded: 0, suppressed: 0, automatic: 0, lastError: null, lastAt: null }
  const service = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const progressDelivered = new Map()
  const resultDelivered = new Map()
  const automaticStates = new Map()
  const nowMs = () => Number(now())

  function ticketOf(item) {
    return typeof engine.ticket === 'function' && item.ticketId ? engine.ticket(item.ticketId) : null
  }

  function originSessionOf(ticket) {
    // 系统线程（定时/待办/工作群/Worker）不走“回投创建会话”语义；仅自定义 chat 任务线程使用 originSessionId。
    const threadId = String(ticket?.threadId ?? '')
    if (/^(?:schedule|todo|group|worker):/.test(threadId)) return ''
    return String(ticket?.originSessionId ?? '').trim()
  }

  function attentionSessionId(ticket) {
    // 优先使用工单记录的发起主会话：自定义线程 chat:<标签> 不能当 sessionId（否则回投到不存在的会话）。
    const origin = originSessionOf(ticket)
    if (origin) return origin
    const threadId = String(ticket?.threadId ?? '')
    if (threadId.startsWith('chat:')) return threadId.slice('chat:'.length)
    const fallback = engine.state()?.sources?.lastChatSessionId
    return fallback ? String(fallback) : ''
  }

  function progressSessionId(ticket) {
    // 同上：自定义线程优先回 originSessionId；旧工单（无 originSessionId）才回退到 threadId/sessionId。
    const origin = originSessionOf(ticket)
    if (origin) return origin
    const threadId = String(ticket?.threadId ?? '')
    if (threadId.startsWith('chat:')) return threadId.slice('chat:'.length)
    // 兼容升级前的旧工单：来源是 chat、但 threadId 是自定义任务线程（非 chat:）时，
    // 回退最近主会话；定时/待办/工作群等系统线程仍不走 progress/result 自动投递。
    if (String(ticket?.source ?? '') === 'chat' && !/^(?:schedule|todo|group|worker):/.test(threadId)) {
      const fallback = engine.state()?.sources?.lastChatSessionId
      if (fallback) return String(fallback)
    }
    return ''
  }

  function suppress(item) {
    engine.markOutbox(item.id, 'suppressed')
    stats.suppressed += 1
  }

  function send(ticket, item, kind) {
    const sessionId = kind === 'attention' ? attentionSessionId(ticket) : progressSessionId(ticket)
    if (!sessionId) return false
    const agents = service('agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (!agent || typeof agent.followup !== 'function') return false
    const worker = labelOf(ticket)
    const lines = kind === 'attention'
      ? [
          '【lneoi-moss · 需要你决定】',
          `工单：${ticket?.id ?? item.ticketId ?? '?'}${ticket?.title ? `《${ticket.title}》` : ''}`,
          worker ? `Worker：${worker}` : '',
          `事项：${String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000)}`,
          '请用一两句话把这个问题转告用户，提醒用户在对话里回答（建议带上工单号）；不要替用户做决定，不要派新工单。',
        ]
      : kind === 'result'
        ? [
            `【lneoi-moss · 交付】${ticket?.id ?? item.ticketId ?? '?'}${ticket?.title ? `《${ticket.title}》` : ''}`,
            worker ? `Worker：${worker}` : '',
            String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 3000),
            '请用一两句话把这条交付结果和产物路径转告用户（路径要保留）；不要替用户做决定，不要重复实现这个任务。',
          ]
        : [
            `【lneoi-moss · 进度】${ticket?.id ?? item.ticketId ?? '?'}${ticket?.title ? `《${ticket.title}》` : ''}`,
            worker ? `Worker：${worker}` : '',
            String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000),
            '请用一两句话把这条进度转告用户；不要替用户做决定，不要重复实现这个任务。',
          ]
    const text = lines.filter(Boolean).join('\n')
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'lneoi-moss-notice', form: 'snapshot', sections: [{ name: kind, text }] },
    }))
    stats.lastAt = new Date(nowMs()).toISOString()
    return true
  }

  function queueAutomatic() {
    if (!progressEnabled || typeof getProgress !== 'function') return
    let progress
    try { progress = getProgress() ?? {} } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      log(`进度日志读取失败：${stats.lastError}`)
      return
    }
    const time = nowMs()
    for (const [ticketId, item] of Object.entries(progress)) {
      const ticket = typeof engine.ticket === 'function' ? engine.ticket(ticketId) : null
      if (!ticket || ticket.ended || !String(ticket.stage).startsWith('working') || item?.available !== true) continue
      const phase = String(item.phase || 'start')
      const activityKey = String(item.lastEventKey || '')
      let state = automaticStates.get(ticketId)
      if (!state) {
        state = { phase, activityKey, lastIdleAt: 0 }
        automaticStates.set(ticketId, state)
        engine.pushProgress(ticketId, `已开始：${item.phaseLabel}；${item.summary}`, {
          fingerprint: `auto:start:${activityKey || phase}`,
          phase,
        })
        stats.automatic += 1
        continue
      }
      if (phase !== state.phase) {
        state.phase = phase
        state.activityKey = activityKey
        // 文档 / 编辑 / 测试 / Kimi 审查 / 整理方案是里程碑；普通检索与 ready/blocked 已有其它通知。
        if (['document', 'edit', 'test', 'review', 'assistant'].includes(phase)) {
          engine.pushProgress(ticketId, `${item.phaseLabel}：${item.summary}`, {
            fingerprint: `auto:${phase}:${activityKey}`,
            phase,
          })
          stats.automatic += 1
        }
      } else if (activityKey !== state.activityKey) {
        state.activityKey = activityKey
      }
      const lastActivityMs = Date.parse(item.lastActivityAt ?? item.startedAt ?? '')
      const idleThreshold = Math.max(1000, Number(idleMs) || 300000)
      if (Number.isFinite(lastActivityMs) && lastActivityMs > 0 && time - lastActivityMs >= idleThreshold && time - (state.lastIdleAt || 0) >= idleThreshold) {
        engine.pushProgress(ticketId, `已 ${durationText(time - lastActivityMs)} 无新活动；最近：${item.summary}`, {
          fingerprint: `idle:${Math.floor(time / idleThreshold)}`,
          phase: 'idle',
        })
        state.lastIdleAt = time
        stats.automatic += 1
      }
    }
  }

  function notifyPending() {
    stats.ticks += 1
    if (typeof engine.queuedOutbox !== 'function') return
    queueAutomatic()
    const agents = service('agents')

    if (attentionEnabled) {
      for (const item of engine.queuedOutbox(['attention'])) {
        try {
          const ticket = ticketOf(item)
          const sessionId = attentionSessionId(ticket)
          if (!sessionId || !agents || typeof agents.get !== 'function') {
            stats.skipped += 1
            continue
          }
          if (!send(ticket, item, 'attention')) {
            stats.skipped += 1
            continue
          }
          engine.markOutbox(item.id, 'delivered')
          stats.delivered += 1
        } catch (error) {
          stats.lastError = error instanceof Error ? error.message : String(error)
          log(`attention 投递失败：${stats.lastError}`)
        }
      }
    }

    if (progressEnabled) {
      const latestByTicket = new Map()
      for (const item of engine.queuedOutbox(['progress'])) {
        const key = String(item.ticketId ?? '')
        if (latestByTicket.has(key)) suppress(latestByTicket.get(key))
        latestByTicket.set(key, item)
      }
      for (const item of latestByTicket.values()) {
        try {
          const ticketId = String(item.ticketId ?? '')
          const ticket = ticketOf(item)
          if (!ticket || ticket.ended || !progressSessionId(ticket)) {
            // 非 chat 线程不支持自动进度通知，避免每 2s 重试一个永远不合法的目标。
            // 已结束工单的旧 queued 进度直接归档，避免修复回投目标后把历史进度批量发给主会话。
            suppress(item)
            stats.skipped += 1
            continue
          }
          const fingerprint = fingerprintOf(item)
          const previous = progressDelivered.get(ticketId)
          if (previous?.fingerprint === fingerprint) {
            suppress(item)
            continue
          }
          if (previous && nowMs() - previous.at < Math.max(0, Number(minProgressMs) || 0)) {
            stats.skipped += 1
            continue // 未到最短间隔，保留 queued，下一批再试。
          }
          if (!agents || typeof agents.get !== 'function') {
            stats.skipped += 1
            continue
          }
          if (!send(ticket, item, 'progress')) {
            stats.skipped += 1
            continue
          }
          engine.markOutbox(item.id, 'delivered')
          progressDelivered.set(ticketId, { fingerprint, at: nowMs() })
          stats.progressDelivered += 1
        } catch (error) {
          stats.lastError = error instanceof Error ? error.message : String(error)
          log(`progress 投递失败：${stats.lastError}`)
        }
      }
    }

    // 同一工单只保留最新一条 queued result；旧交付直接 suppressed。
    {
      const latestResultByTicket = new Map()
      for (const item of engine.queuedOutbox(['result'])) {
        const key = String(item.ticketId ?? '')
        if (latestResultByTicket.has(key)) suppress(latestResultByTicket.get(key))
        latestResultByTicket.set(key, item)
      }
      for (const item of latestResultByTicket.values()) {
        try {
          const ticketId = String(item.ticketId ?? '')
          const ticket = ticketOf(item)
          if (!resultEnabled) {
            // 完成卡片模式：不发主会话消息；只消费 outbox（标记 card），卡片 UI 直接读工单数据。
            if (!ticket || ticket.ended) {
              suppress(item)
              stats.skipped += 1
              continue
            }
            engine.markOutbox(item.id, 'card')
            resultDelivered.set(ticketId, { fingerprint: fingerprintOf(item), at: nowMs() })
            stats.resultCarded += 1
            continue
          }
          if (!ticket || ticket.ended || !progressSessionId(ticket)) {
            suppress(item)
            stats.skipped += 1
            continue
          }
          const fingerprint = fingerprintOf(item)
          const previous = resultDelivered.get(ticketId)
          if (previous?.fingerprint === fingerprint) {
            suppress(item)
            continue
          }
          if (!agents || typeof agents.get !== 'function') {
            stats.skipped += 1
            continue
          }
          if (!send(ticket, item, 'result')) {
            stats.skipped += 1
            continue
          }
          engine.markOutbox(item.id, 'delivered')
          resultDelivered.set(ticketId, { fingerprint, at: nowMs() })
          stats.resultDelivered += 1
        } catch (error) {
          stats.lastError = error instanceof Error ? error.message : String(error)
          log(`result 处理失败：${stats.lastError}`)
        }
      }
    }
  }

  return { notifyPending, snapshot: () => ({ ...stats }) }
}
