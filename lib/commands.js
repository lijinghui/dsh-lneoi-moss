/**
 * lneoi-moss · 人类斜杠指令 `/moss`
 *
 * 指令是人类的显式授权：handler 直接创建 Trigger 并 accept 成工单，
 * 不唤醒主 AI（不消耗 Router 的模型回合），由 Watchdog 交给对应 Worker 会话。
 *
 *   /moss <requirement|plan|frontend|backend|acceptance|hop> <任务描述>
 *   /moss <任务描述>                 （按 Policy 关键词推断 Worker）
 *   /moss fix <parentTicketId> [worker] <任务描述>
 *   /moss stop <ticketId> [原因]
 *   /moss status                     （=/moss）
 *   /moss help
 */

import { WORKERS, matchRuleScores, workerHintFromText } from './policy.js'

export const WORKER_ALIASES = {
  requirement: 'requirement', 需求: 'requirement', 需求分析: 'requirement', 需求原型: 'requirement', 原型: 'requirement',
  plan: 'plan', 计划: 'plan', 开发计划: 'plan', 表设计: 'plan', dba: 'plan',
  frontend: 'frontend', 前端: 'frontend', 页面: 'frontend', front: 'frontend', ui: 'frontend',
  backend: 'backend', 后端: 'backend', 接口: 'backend', 服务: 'backend',
  acceptance: 'acceptance', 验收: 'acceptance', 黑盒: 'acceptance',
  hop: 'hop', 管道: 'hop', 工作流: 'hop', 报表: 'hop',
}

export function resolveWorkerToken(token) {
  const key = String(token ?? '').trim().toLowerCase()
  return WORKER_ALIASES[key] ?? null
}

export function mossUsage() {
  return [
    '用法：',
    '/moss <requirement|plan|frontend|backend|acceptance|hop> <任务描述>',
    '/moss <任务描述>        （按关键词 / 模型自动判断 Worker）',
    '/moss fix <parentTicketId> [worker] <任务描述>',
    '/moss stop <ticketId> [原因]',
    '/moss status            （或直接 /moss）',
  ].join('\n')
}

/** 解析 rawInput（指令名之后的全部文本）。 */
export function parseMossInput(rawInput) {
  const raw = String(rawInput ?? '').trim()
  if (raw === '' || raw.toLowerCase() === 'status') return { subcommand: 'status' }
  if (raw.toLowerCase() === 'help' || raw === '?' || raw === '--help') return { subcommand: 'help' }

  const tokens = raw.split(/\s+/)
  const first = tokens[0].toLowerCase()

  if (first === 'stop') {
    const ticketId = tokens[1]
    if (!ticketId) return { subcommand: 'error', message: '用法：/moss stop <ticketId> [原因]' }
    return {
      subcommand: 'stop',
      ticketId,
      reason: tokens.slice(2).join(' ') || '用户通过 /moss stop 停止',
    }
  }

  if (first === 'fix') {
    const parentTicketId = tokens[1]
    if (!parentTicketId) return { subcommand: 'error', message: '用法：/moss fix <parentTicketId> [worker] <任务描述>' }
    let index = 2
    const worker = resolveWorkerToken(tokens[index])
    if (worker) index += 1
    const text = tokens.slice(index).join(' ').trim()
    if (text === '') return { subcommand: 'error', message: '用法：/moss fix <parentTicketId> [worker] <任务描述>' }
    return { subcommand: 'fix', parentTicketId, worker, text }
  }

  const worker = resolveWorkerToken(tokens[0])
  const text = worker ? tokens.slice(1).join(' ').trim() : raw
  if (text === '') return { subcommand: 'error', message: `用法：/moss <worker> <任务描述>` }
  return { subcommand: 'dispatch', worker, text }
}

export function createMossCommandHandler({ engine, logger = () => {}, resolveWorker = null } = {}) {
  if (!engine) throw new Error('moss command requires engine')

  function inferWorker(text) {
    const rules = engine.state().policy?.rules ?? []
    const hint = workerHintFromText(text)
    if (WORKERS.includes(hint)) return hint
    const scored = matchRuleScores(text, rules).filter((entry) => WORKERS.includes(entry.rule.worker))
    const top = scored[0]
    const second = scored[1]
    const policy = engine.state().policy ?? {}
    const minScore = Number(policy.autoDispatchMinScore ?? 4)
    const minMargin = Number(policy.autoDispatchMinMargin ?? 2)
    if (top && top.score >= minScore && (!second || top.score - second.score >= minMargin)) return top.rule.worker
    return null
  }

  async function handle({ agent, rawInput, commandId }) {
    try {
      const parsed = parseMossInput(rawInput)
      if (parsed.subcommand === 'error') {
        return { kind: 'error', text: `${parsed.message}\n${mossUsage()}` }
      }
      if (parsed.subcommand === 'help') return { kind: 'success', text: mossUsage() }
      if (parsed.subcommand === 'status') {
        const o = engine.overview()
        const lines = [
          `lneoi-moss 状态（mode=${o.mode}｜policy=${o.policyVersion}）`,
          `- triggers=${o.counts.triggers}｜candidates=${o.counts.candidates}｜tickets=${o.counts.tickets}`
          + `（open ${o.counts.openTickets}）｜待人工=${o.counts.waitingForHuman}｜pending派工=${o.counts.pendingAssignments}`,
          ...o.waitingForHuman.map((t) => `- 待人工 [${t.id}] ${t.stage}｜${t.worker}｜${t.title}｜${t.report}`),
        ]
        return { kind: 'success', text: lines.join('\n') }
      }
      if (parsed.subcommand === 'stop') {
        const routed = engine.route([{ action: 'stop', ticketId: parsed.ticketId, reason: parsed.reason }])
        const result = routed.results[0]
        if (result?.refused) return { kind: 'error', text: `停止失败：${result.reason}` }
        return { kind: 'success', text: `已停止工单 ${parsed.ticketId}` }
      }

      const sessionId = String(agent?.id ?? '')
      if (sessionId === '') return { kind: 'error', text: '无法识别当前会话' }
      let worker = parsed.worker || inferWorker(parsed.text)
      let routedBy = parsed.worker ? 'explicit' : (worker ? 'rules' : '')
      if ((!worker || !WORKERS.includes(worker)) && typeof resolveWorker === 'function') {
        try {
          const picked = await resolveWorker(parsed.text, { sessionId })
          if (picked && WORKERS.includes(String(picked))) {
            worker = String(picked)
            routedBy = 'llm'
          }
        } catch (error) {
          logger(`/moss worker 路由失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (!worker || !WORKERS.includes(worker)) {
        if (parsed.subcommand === 'fix') {
          return { kind: 'error', text: `/moss fix 无法判断要派给哪个 Worker（请写 requirement/plan/前端/后端/验收/hop）。\n${mossUsage()}` }
        }
        // 不再把用户的话丢掉：先保存为候选，让主 AI Router 或用户后续指定 Worker。
        const fallbackId = `cmd:${String(commandId ?? Date.now())}`
        const saved = engine.receive({
          id: fallbackId,
          source: 'chat',
          threadId: `chat:${sessionId}`,
          text: parsed.text,
          actor: 'user',
          addressed: true,
          kind: 'message',
          manual: true,
          forceNew: true,
        })
        if (saved.outcome === 'accepted' && saved.ticketId) {
          return {
            kind: 'success',
            text: `已建单 ${saved.ticketId} → ${saved.worker}（自动判断），当前阶段 ${engine.ticket(saved.ticketId)?.stage ?? saved.stage}`,
          }
        }
        return {
          kind: 'success',
          text: '无法自动判断 Worker，任务已保存为候选（未派工）。请用 /moss <requirement|plan|frontend|backend|acceptance|hop> <任务> 重新派工，或让主 AI 指派。',
        }
      }

      const triggerId = `cmd:${String(commandId ?? Date.now())}`
      const received = engine.receive({
        id: triggerId,
        source: 'chat',
        threadId: `chat:${sessionId}`,
        text: parsed.text,
        actor: 'user',
        addressed: true,
        kind: 'command',
        forceNew: true,
      })
      if (received.outcome !== 'candidate') {
        return { kind: 'error', text: `建单失败：${received.reason ?? received.outcome ?? received.stored}` }
      }
      // 用户显式写了 /moss <worker> 时以用户指令为准（trusted）；自动推断出的 worker 仍受冲突校验约束。
      const decision = {
        action: 'accept',
        triggerId,
        worker,
        title: parsed.text.slice(0, 60),
        dispatch: 'command',
        trusted: Boolean(parsed.worker),
      }
      if (parsed.subcommand === 'fix') decision.parentTicketId = parsed.parentTicketId
      const routed = engine.route([decision])
      const result = routed.results[0]
      if (!result || result.refused) return { kind: 'error', text: `派工失败：${result?.reason ?? 'unknown'}` }
      const ticket = engine.ticket(result.ticketId)
      logger(`/moss → ${result.ticketId} (${worker})`)
      return {
        kind: 'success',
        text: `已建单 ${result.ticketId} → ${worker}${routedBy === 'llm' ? '（自动判断）' : ''}`
          + `${parsed.subcommand === 'fix' ? `（修复父工单 ${parsed.parentTicketId}）` : ''}`
          + `，当前阶段 ${ticket?.stage ?? result.stage}`,
      }
    } catch (error) {
      return { kind: 'error', text: `lneoi-moss 指令失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  return handle
}
