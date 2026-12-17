/**
 * lneoi-moss · DSH Executor 适配器
 *
 * 把 Engine 的 Assignment 落到真实的 DSH Worker 会话：
 *  - 每个角色（requirement / plan / frontend / acceptance / hop / backend）一个持久会话，创建后记入
 *    engine.state().workers[role]；重启/重载后优先 get()/resume() 复用；
 *  - Assignment 消息以 producer kind = 'lneoi-moss' 注入（不是 user 消息，
 *    Source 不会把它当人类请求，tariff-gate 也不会把它当 human text 去弹问）；
 *  - 派发前通过 tariffGate 服务（或 dsh-tariff-gate 的 HTTP 路由回退）把该
 *    Worker 会话策略设为 defer：峰期自动停、不弹 A/B/C/D；峰期被停住的
 *    Assignment 由插件侧 requeue，谷期重新派发并带恢复说明。
 */

import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { WORKERS } from './policy.js'

/** 每个角色的持久 Worker 会话标题。 */
export const WORKER_TITLES = {
  requirement: 'lneoi-moss · 需求 AI',
  plan: 'lneoi-moss · 计划 AI',
  frontend: 'lneoi-moss · 前端 AI',
  acceptance: 'lneoi-moss · 验收 AI',
  hop: 'lneoi-moss · Hop AI',
  backend: 'lneoi-moss · 后端 AI',
}

/** 组装派工消息正文。 */
export function buildAssignmentText({ engine, ticket, recovery = null, role }) {
  const state = engine.state()
  const trigger = state.triggers?.[ticket.originTriggerId]
  const finding = trigger?.meta?.finding
  const lines = []
  lines.push('【lneoi-moss 派工】')
  lines.push(`工单：${ticket.id}｜${ticket.title}`)
  lines.push(
    `Worker：${role}${WORKER_TITLES[role] ? `（${WORKER_TITLES[role]}）` : ''}`
    + `｜类型：${ticket.kind}${ticket.parentTicketId ? `｜父工单：${ticket.parentTicketId}` : ''}`,
  )
  lines.push(
    `授权：strength=${ticket.mandate?.strength ?? '?'}｜policy=${ticket.mandate?.policyVersion ?? '?'}`
    + `｜规则=${(ticket.mandate?.ruleIds ?? []).join(',') || '（无）'}`,
  )
  if (trigger?.text) lines.push(`原始请求：\n${String(trigger.text).slice(0, 1500)}`)
  if (finding) {
    if (finding.evidence) lines.push(`证据：${finding.evidence}`)
    if (finding.route) lines.push(`位置：${finding.route}`)
    if (finding.severity) lines.push(`严重程度：${finding.severity}`)
    if (finding.detail) lines.push(`细节：${String(finding.detail).slice(0, 1000)}`)
  }
  if (ticket.inputs?.length) {
    const recent = ticket.inputs.slice(-3)
    lines.push(`已附输入（最新 ${recent.length} 条）：`)
    for (const input of recent) lines.push(`- ${String(input.text ?? '').slice(0, 800)}`)
  }
  if (recovery) {
    lines.push(
      `⚠ 上次执行被中断（${recovery}）。请先检查当前会话/目录里已有的改动与状态，`
      + '避免重复外部操作，再继续本工单。',
    )
  }
  lines.push('执行与回报要求：')
  lines.push(`- 只处理这一张工单（${ticket.id}）；完成后调用 moss_report(ticketId="${ticket.id}", status="ready", summary="…") 回报。`)
  lines.push('- 进度用 status="progress"；暂无事用 waiting；受阻用 blocked 并在 question 里写需要用户回答的具体问题；失败用 failed；无需处理用 dropped。')
  lines.push('- 请在关键阶段低频调用 moss_report(status="progress")：开始执行、文档/计划完成、开始长审查或改代码、测试完成后。summary 用一句话写「当前进展 + 下一步」；不要逐条命令汇报，不要重复相同进度。ready/blocked/failed 规则不受影响。')
  if (role === 'acceptance') {
    lines.push('- status="ready" 时必须给出 findings 数组：每条 {id,title,detail,owner:"frontend"|"backend"|"hop",evidence,route,severity}；没有缺陷则 findings=[]。')
  }
  if (role === 'requirement') {
    lines.push('- 你是需求分析智能体：先写需求原型（doc/<feature>/<feature>-需求原型.md），requirement_check 自查后 requirement_report(stage="prototype")；若收到「计划已完成」的工单，则读需求原型与开发计划做反向交叉校验，requirement_write(kind="crosscheck") + requirement_report(stage="reverse-check")。')
    lines.push('- status="ready" 的 summary 必须明确写「请主对话审查」以及需求原型/交叉校验产物路径、待确认问题、审查重点；不要自己写开发计划、表设计 DDL，不要派开发。')
  }
  if (role === 'plan') {
    lines.push('- 你是开发计划+DBA 智能体：先读需求原型，plan_write(kind="coverage") 写需求覆盖矩阵，再 plan_write(kind="plan") 写开发计划；涉及数据结构变更时写表设计/DDL 草案（只交付不执行），无变更写明「本次无表结构变更，DBA 跳过」；plan_check 后 plan_report。')
    lines.push('- status="ready" 的 summary 必须明确写「请主对话审查」以及开发计划/覆盖矩阵/表设计路径、DBA 结论、待确认问题、审查重点；并请主对话派 requirement Worker 做反向交叉校验。不要自己开始编码或执行 SQL/DDL。')
  }
  if (ticket.kind === 'fix') {
    lines.push('- 修复单 ready 时写清改动与复验方式；系统会自动把修复完成转回父验收工单复验。')
  }
  lines.push('- 不要调用 moss_route，不要接别的工单，不要直接问用户（需要人回答写进 question）。')
  return lines.join('\n')
}

/**
 * 创建 DSH Executor 适配器。
 * @param {object} options
 * @param {object} options.ctx 插件 Cordis 上下文（用 ctx.get('agents' | 'sessionTitle' | 'tariffGate' | 'webServer')）
 * @param {object} options.engine
 * @param {(role:string)=>string|object} [options.cwdFor]
 * @param {string} [options.agentPreset]
 * @param {string} [options.permissionPreset] Worker 会话的权限预设（如 danger-full-access；空串表示不设置）
 * @param {string} [options.pluginName]
 * @param {(line:string)=>void} [options.log]
 */
export function createDshExecutor({
  ctx,
  engine,
  cwdFor = () => undefined,
  agentPreset = 'standard',
  permissionPreset = 'danger-full-access',
  pluginName = 'lneoi-moss',
  log = () => {},
  now = () => new Date().toISOString(),
} = {}) {
  if (!ctx) throw new Error('executor requires ctx')
  if (!engine) throw new Error('executor requires engine')

  const handles = new Map()
  const service = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)

  /** 新 Worker 会话必须带 provider/model（否则 turn 会报 has no provider/model）。 */
  function defaultAgentOptions() {
    try {
      const svc = service('agentDefaultModel')
      const selection = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
      if (selection && selection.provider && selection.model) {
        return {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        }
      }
    } catch (error) {
      log(`读取默认模型失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return undefined
  }

  /** 工单来源主会话：优先用 ticket.originSessionId（自定义 threadId 也准确）；旧工单再从 threadId 提取。 */
  function originSessionIdOf(ticket) {
    const explicit = String(ticket?.originSessionId ?? '').trim()
    if (explicit) return explicit
    const threadId = String(ticket?.threadId ?? '')
    const match = /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(threadId)
    if (match) return match[0]
    return threadId.startsWith('chat:') ? threadId.slice(5) : null
  }

  /** 发起任务的主对话若在峰期选了「梭哈放行」(pass)，Worker 也继承 pass；否则默认 defer。 */
  function originSessionPass(ticket) {
    try {
      const gate = service('tariffGate')
      const sessionId = originSessionIdOf(ticket)
      if (!gate || !sessionId || typeof gate.sessionPolicy !== 'function') return false
      return gate.sessionPolicy(sessionId) === 'pass'
    } catch {
      return false
    }
  }

  /**
   * 设置 Worker 会话的峰谷策略：默认 defer（峰期自动停）；
   * 若工单来源主会话是 pass（梭哈放行），则设为 pass 让 Worker 跟着梭哈。
   */
  async function ensureTariffDefer(sessionId, ticket = null) {
    const action = originSessionPass(ticket) ? 'pass' : 'defer'
    try {
      const gate = service('tariffGate')
      if (gate && typeof gate.setSessionPolicy === 'function') {
        const result = gate.setSessionPolicy(sessionId, action)
        if (result && result.ok === false) log(`tariff ${action} 失败：${result.error ?? 'unknown'}`)
        return { via: 'service', ok: result?.ok !== false, action }
      }
      const webServer = service('webServer')
      const origin = webServer && typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : ''
      if (!origin || typeof fetch !== 'function') return { via: 'none', ok: false, action }
      const res = await fetch(`${String(origin).replace(/\/+$/, '')}/tariff-gate-tasks/policy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sessionId, action }),
      })
      if (!res.ok) log(`tariff ${action} HTTP ${res.status}`)
      return { via: 'http', ok: res.ok, action }
    } catch (error) {
      log(`设置 Worker tariff 策略失败：${error instanceof Error ? error.message : String(error)}`)
      return { via: 'error', ok: false, action }
    }
  }

  function titleOf(role, agent) {
    try {
      const titles = service('sessionTitle')
      if (titles && typeof titles.rename === 'function' && agent?.session) {
        titles.rename(agent.session, WORKER_TITLES[role] ?? `lneoi-moss · ${role}`)
        return true
      }
    } catch (error) {
      log(`设置 Worker 会话标题失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return false
  }

  /**
   * Worker 会话必须挂上 Agent 预设的 scoped 工具（read/write/pwsh/skill/web/...）。
   * 只传 meta.agentPreset 不会激活预设 composition：main 会话由 session controller 在 setup
   * 中调用 agentPresets.mount，lneoi-moss 直接 agents.create 时必须自己挂。
   */
  function workerSetup(requestedPreset) {
    return async (agentCtx, agent) => {
      const presets = service('agentPresets')
      if (!presets || typeof presets.mount !== 'function') {
        log('agentPresets 服务不可用：Worker 会话未挂载预设工具（读写/pwsh 等将不可用）')
        return
      }
      let recorded = null
      try {
        if (agent?.session && typeof presets.presetForSession === 'function') {
          recorded = presets.presetForSession(agent.session)
        }
      } catch {
        recorded = null
      }
      await presets.mount(agentCtx, recorded ?? requestedPreset ?? undefined)
    }
  }

  /** 让 Worker 会话的权限/沙箱与主 AI 对齐（默认 danger-full-access；设为空串则不覆盖）。 */
  function applyWorkerPermission(agent) {
    if (!permissionPreset || permissionPreset === '' || !agent?.session) return
    const presets = service('permissionPresets')
    if (!presets || typeof presets.set !== 'function') {
      log('permissionPresets 服务不可用：Worker 会话保持 DSH 默认权限预设')
      return
    }
    try {
      presets.set(agent.session, permissionPreset)
    } catch (error) {
      log(`设置 Worker 权限预设 ${permissionPreset} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function ensureWorker(role) {
    if (!WORKERS.includes(role)) throw new Error(`unknown worker role: ${role}`)
    const agents = service('agents')
    if (!agents || typeof agents.create !== 'function') throw new Error('agents service unavailable')

    const existing = typeof engine.workerOf === 'function' ? engine.workerOf(role) : null
    if (existing?.sessionId) {
      let agent = typeof agents.get === 'function' ? agents.get(existing.sessionId) : undefined
      if (!agent && typeof agents.resume === 'function') {
        try {
          const agentOptions = defaultAgentOptions()
          const handle = await agents.resume({
            resumeSessionId: existing.sessionId,
            ...(agentOptions ? { agentOptions } : {}),
            setup: workerSetup(agentPreset),
          })
          if (handle?.agent) {
            handles.set(existing.sessionId, handle)
            agent = handle.agent
          }
        } catch (error) {
          log(`恢复 ${role} Worker 会话失败，将新建：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (agent) {
        applyWorkerPermission(agent)
        await ensureTariffDefer(existing.sessionId)
        return { agent, sessionId: existing.sessionId, role, created: false }
      }
    }

    const sessionId = `session-${randomUUID()}`
    const configured = typeof cwdFor === 'function' ? cwdFor(role) : cwdFor?.[role]
    const cwd = typeof configured === 'string' && configured !== '' ? configured : undefined
    const agentOptions = defaultAgentOptions()
    const handle = await agents.create({
      sessionId,
      ...(agentOptions ? { agentOptions } : {}),
      meta: {
        ...(cwd ? { cwd } : {}),
        ...(agentPreset ? { agentPreset } : {}),
      },
      setup: workerSetup(agentPreset),
    })
    const agent = handle?.agent
    if (!agent) throw new Error('agents.create 没有返回 agent')
    applyWorkerPermission(agent)
    handles.set(sessionId, handle)
    titleOf(role, agent)
    if (typeof engine.setWorker === 'function') {
      engine.setWorker(role, {
        sessionId,
        title: WORKER_TITLES[role] ?? `lneoi-moss · ${role}`,
        cwd: cwd ?? '',
        createdAt: now(),
      })
    }
    await ensureTariffDefer(sessionId)
    return { agent, sessionId, role, created: true }
  }

  async function dispatch({ assignment, ticket }) {
    const role = assignment?.worker ?? ticket?.worker
    if (!WORKERS.includes(role)) throw new Error(`unknown worker role: ${role}`)
    const ensured = await ensureWorker(role)
    const ticketId = ticket?.id ?? assignment?.ticketId
    const current = typeof engine.ticket === 'function' ? (engine.ticket(ticketId) ?? ticket) : ticket
    const recovery = typeof engine.takeRecovery === 'function' ? engine.takeRecovery(ticketId) : null
    const text = buildAssignmentText({ engine, ticket: current, recovery, role })
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      // v4/v5 要求生产者自己的 kind；不能用 'plugin'（会被格式校验拒绝）。
      source: { kind: pluginName, form: 'snapshot', sections: [{ name: 'assignment', text }] },
    })
    if (typeof ensured.agent.followup !== 'function') throw new Error('Worker agent 不支持 followup')
    await ensureTariffDefer(ensured.sessionId, current)
    ensured.agent.followup(message)
    return {
      ok: true,
      sessionId: ensured.sessionId,
      role,
      created: ensured.created,
      assignmentId: assignment?.assignmentId ?? assignment?.id ?? null,
    }
  }

  async function dispose() {
    for (const handle of handles.values()) {
      try {
        if (handle && typeof handle.dispose === 'function') await handle.dispose()
      } catch {
        // 会话持久化在磁盘上；dispose 失败不影响下次 resume
      }
    }
    handles.clear()
  }

  return { dispatch, ensureWorker, ensureTariffDefer, dispose, handles }
}
