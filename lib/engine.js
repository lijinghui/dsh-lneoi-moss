/**
 * lneoi-moss · 领域内核（纯逻辑，不依赖 DSH）
 *
 * 依据 dsh-superagent-prototype 的 000-003 号文档，保留一条可运行的闭环：
 *
 *   Trigger ─(gate)→ Eval/Decision ─(accept)→ Mandate + Ticket ─→ Assignment
 *        ↑                                    │                        │
 *        │                                    ▼                        ▼
 *    Thread/Subscription  ←── follow-up ── Ticket   ←── Report（progress/waiting/ready/blocked/failed/dropped）
 *
 * 验收 → 修复 → 复验：
 *   acceptance 工单 ready + findings → 每个 finding 生成一个 worker/finding Trigger
 *   → 按 accept mode 处理（observe 只记录 would accept；auto 建修复工单）
 *   → 修复工单 ready → 给验收工单投 retest Input → 同一 Mandate 下复验
 *   → fixRound 超过 maxFixRounds 就停在 person/blocked 等人工处理。
 *
 * 仍属简化（在 docs/DESIGN.md 说明）：
 *  - 推断型 assessment 用关键词 / 结构化 finding 规则代替 Router 模型研判；
 *  - 没有 effect 队列重试、Eval 超时、Source 轮询与面板（由插件/后续阶段补）。
 */

import {
  DEFAULT_POLICY,
  WORKERS,
  gate,
  looksLikeGateConfirmation,
  looksLikeQuestion,
  looksLikeRoutingDirective,
  looksLikeStatusConfirmation,
  matchRuleScores,
  matchRules,
  workerHintFromText,
} from './policy.js'

/** Assignment 可以报告的状态。 */
export const REPORT_STATUSES = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']

/** 空状态。 */
export function emptyState(policy = DEFAULT_POLICY) {
  return {
    schema: 2,
    policy: structuredClone(policy),
    triggers: {},
    threads: {},
    decisions: [],
    tickets: {},
    assignments: {},
    outbox: [],
    workers: {},
    sources: {},
    counters: { trg: 0, dec: 0, tkt: 0, asg: 0, inp: 0, rpt: 0, out: 0, fnd: 0 },
  }
}

function hasHumanSince(ticket, report) {
  // 用逻辑序号判断「报告之后是否有用户消息」，避免同一毫秒内的时间戳相等误判。
  return Boolean(ticket.lastHumanInputSeq) && ticket.lastHumanInputSeq > (report.seq ?? 0)
}

/**
 * 工单阶段（对应官方 003 Execution 的阶段表，按从上到下第一个匹配）。
 * @param {object} state
 * @param {object} ticket
 */
export function ticketStage(state, ticket) {
  if (!ticket) return 'unknown'
  if (ticket.ended) return `ended/${ticket.ended.outcome}`

  const r = ticket.latestReport
  if (r && r.question && !hasHumanSince(ticket, r)) return 'person/answer'
  if (ticket.waitingOn && ticket.waitingOn.length > 0) return 'working/queued'
  if (ticket.childBlocked) return 'person/blocked'

  const assignment = ticket.currentAssignmentId ? state.assignments[ticket.currentAssignmentId] : null
  if (assignment && assignment.status === 'running') return 'working'
  if (assignment && assignment.status === 'pending') return 'working/queued'

  if (r) {
    if (r.status === 'ready' && !hasHumanSince(ticket, r)) return 'person/review'
    if ((r.status === 'blocked' || r.status === 'failed') && !hasHumanSince(ticket, r)) {
      return `person/${r.status}`
    }
    if (r.status === 'waiting') return 'idle'
  }
  return 'idle'
}

function titleOf(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean === '') return '未命名工单'
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean
}

/** 用代码默认规则补齐旧 state 中缺失的规则（按默认顺序排前，自定义规则保留在后）。 */
const RETIRED_RULE_KEYWORDS = {
  // 「回归」太宽泛：后端的代码同步 + 回归测试也会命中，曾把 backend 任务误派给验收。
  acceptance: ['回归'],
  // 裸「需求」会命中 plan 文案里的「需求原型 / 需求覆盖矩阵」，让 requirement 参与抢单。
  'requirement-analysis': ['需求'],
  // 架构通用词 / 子串误伤词：曾让 plan 任务因 Controller/Service/表名等描述被判给 backend；
  // `bo` 会被 about 命中（tkt-11）。这些词不再作为 backend 的评分依据。
  'backend-api': ['bo', 'controller', 'service', '表名', '数据表'],
}

function mergeDefaultRules(policy) {
  const existing = Array.isArray(policy.rules) ? policy.rules : []
  const byId = new Map(existing.filter((rule) => rule && rule.id).map((rule) => [rule.id, rule]))
  const defaults = DEFAULT_POLICY.rules ?? []
  const defaultIds = new Set(defaults.map((rule) => rule.id))
  const merged = defaults.map((rule) => {
    const current = byId.get(rule.id)
    if (!current) return structuredClone(rule)
    // 同 id 规则保留已有定制，但把代码新增的关键词并进来（如 backend 的「实体/表名」）。
    if (Array.isArray(rule.keywords) && rule.keywords.length > 0) {
      current.keywords = Array.isArray(current.keywords) ? current.keywords : []
      const retired = RETIRED_RULE_KEYWORDS[rule.id] ?? []
      if (retired.length > 0) {
        current.keywords = current.keywords.filter((keyword) => !retired.includes(keyword))
      }
      for (const keyword of rule.keywords) {
        if (!current.keywords.includes(keyword)) current.keywords.push(keyword)
      }
    }
    return current
  })
  for (const rule of existing) {
    if (!rule || !rule.id || !defaultIds.has(rule.id)) merged.push(rule)
  }
  policy.rules = merged
}

function normalizeFindings(input, nextId) {
  if (!Array.isArray(input)) return []
  return input
    .map((raw) => ({
      id: raw && raw.id ? String(raw.id) : nextId('fnd'),
      title: String(raw && raw.title ? raw.title : '').trim(),
      detail: String(raw && raw.detail ? raw.detail : ''),
      owner: raw && WORKERS.includes(raw.owner) ? raw.owner : null,
      evidence: String(raw && raw.evidence ? raw.evidence : ''),
      route: String(raw && raw.route ? raw.route : ''),
      severity: String(raw && raw.severity ? raw.severity : ''),
    }))
    .filter((finding) => finding.title !== '')
}

/**
 * 创建引擎。state 可以直接传入并会被原地修改；persist 在每条命令结束后调用。
 * @param {object} options
 * @param {boolean} [options.autoStart=true] true：创建 Assignment 后直接 running（纯逻辑/测试用）；
 *   false：Assignment 为 pending，由 Executor 适配器调用 launch() 启动（真实 Worker 用）。
 */
export function createEngine({
  state,
  persist = () => {},
  now = () => new Date().toISOString(),
  autoStart = true,
} = {}) {
  const s = state ?? emptyState()
  s.schema = 2
  s.policy ??= structuredClone(DEFAULT_POLICY)
  // 旧 state.json 里的 policy 只存了当时的规则；代码新增的默认规则（如 requirement / plan）
  // 若不补进来，关键词派工会一直按旧规则匹配。这里按 DEFAULT_POLICY 顺序补缺，保留已有规则的定制。
  mergeDefaultRules(s.policy)
  s.triggers ??= {}
  s.threads ??= {}
  s.decisions ??= []
  s.tickets ??= {}
  s.assignments ??= {}
  s.outbox ??= []
  s.workers ??= {}
  s.sources ??= {}
  s.seq ??= 0
  s.counters ??= {}
  for (const key of ['trg', 'dec', 'tkt', 'asg', 'inp', 'rpt', 'out', 'fnd']) {
    if (!Number.isFinite(s.counters[key])) s.counters[key] = 0
  }

  const policy = s.policy
  if (!Number.isFinite(policy.maxFixRounds)) policy.maxFixRounds = 3
  if (!Number.isFinite(policy.autoDispatchMinScore)) policy.autoDispatchMinScore = DEFAULT_POLICY.autoDispatchMinScore
  if (!Number.isFinite(policy.autoDispatchMinMargin)) policy.autoDispatchMinMargin = DEFAULT_POLICY.autoDispatchMinMargin

  const nextId = (prefix) => {
    s.counters[prefix] += 1
    return `${prefix}-${s.counters[prefix]}`
  }
  const nowIso = () => now()
  const save = () => persist(s)
  const nextSeq = () => {
    s.seq += 1
    return s.seq
  }

  function thread(threadId) {
    if (!s.threads[threadId]) s.threads[threadId] = { id: threadId, triggers: [], ticketIds: [] }
    return s.threads[threadId]
  }

  function recordDecision(fields) {
    const decision = { id: nextId('dec'), at: nowIso(), ...fields }
    s.decisions.push(decision)
    return decision
  }

  function notify(ticket, kind, text, meta = {}) {
    const id = nextId('out')
    s.outbox.push({ ...meta, id, ticketId: ticket?.id ?? null, kind, text, at: nowIso(), status: 'queued' })
    return id
  }

  /** 自动进度只追加 outbox，不写 latestReport、不改变 Assignment / 工单阶段。 */
  function pushProgress(ticketId, summary, meta = {}) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const id = notify(ticket, 'progress', String(summary ?? '').slice(0, 800), { automatic: true, ...meta })
    save()
    return { ok: true, ticketId, outboxId: id, stage: ticketStage(s, ticket) }
  }

  /** 新建一个 Assignment；autoStart=false 时为 pending，等 Executor launch。 */
  function startAssignment(ticket) {
    const id = nextId('asg')
    s.assignments[id] = {
      id,
      ticketId: ticket.id,
      worker: ticket.worker,
      status: autoStart ? 'running' : 'pending',
      startedAt: autoStart ? nowIso() : null,
      endedAt: null,
    }
    ticket.assignmentIds.push(id)
    ticket.currentAssignmentId = id
    return s.assignments[id]
  }

  function endAssignment(ticket) {
    const a = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (a && (a.status === 'running' || a.status === 'pending')) {
      a.status = 'ended'
      a.endedAt = nowIso()
    }
  }

  /** Executor 适配器领取一个 pending Assignment 并启动它。 */
  function launch(ticketId) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const a = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (!a || a.status !== 'pending') return { ok: false, error: 'no_pending_assignment' }
    a.status = 'running'
    a.startedAt = nowIso()
    save()
    return { ok: true, ticketId, assignmentId: a.id, worker: a.worker, stage: ticketStage(s, ticket) }
  }

  function pendingAssignments() {
    return Object.values(s.assignments)
      .filter((a) => a.status === 'pending' && s.tickets[a.ticketId] && !s.tickets[a.ticketId].ended)
      .map((a) => ({ ...a }))
  }

  function runningAssignments() {
    return Object.values(s.assignments)
      .filter((a) => a.status === 'running' && s.tickets[a.ticketId] && !s.tickets[a.ticketId].ended)
      .map((a) => ({ ...a }))
  }

  function findRunningAssignmentByWorker(worker) {
    return runningAssignments().find((a) => a.worker === worker) ?? null
  }

  /** Worker 执行被暂停 / 中断：结束当前 Assignment，新建 pending Assignment，谷期再由 Watchdog 派发。 */
  function requeueAssignment(ticketId, reason = 'interrupted') {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const a = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (!a || a.status !== 'running') return { ok: false, error: 'no_running_assignment' }
    a.status = 'ended'
    a.endedAt = nowIso()
    a.endReason = String(reason)
    ticket.recoveryReason = String(reason)
    ticket.latestReport = {
      id: nextId('rpt'),
      ticketId,
      assignmentId: a.id,
      status: 'waiting',
      summary: `执行被暂停（${reason}），等待恢复`,
      question: null,
      findings: [],
      at: nowIso(),
      seq: nextSeq(),
    }
    startAssignment(ticket)
    save()
    return {
      ok: true,
      ticketId,
      newAssignmentId: ticket.currentAssignmentId,
      stage: ticketStage(s, ticket),
    }
  }

  /** 取一次恢复原因（取后清空），供 Executor 在下次派工消息里带恢复说明。 */
  function takeRecovery(ticketId) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return null
    const reason = ticket.recoveryReason ?? null
    if (reason !== null) {
      ticket.recoveryReason = null
      save()
    }
    return reason
  }

  function workerOf(role) {
    return s.workers?.[role] ?? null
  }

  function setWorker(role, info) {
    s.workers ??= {}
    s.workers[role] = { ...(s.workers[role] ?? {}), ...info, updatedAt: nowIso() }
    save()
    return s.workers[role]
  }

  /** Executor 适配器派发失败：结束当前 Assignment，工单转 person/failed 并发 attention。 */
  function launchFailed(ticketId, message) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const a = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (a && (a.status === 'running' || a.status === 'pending')) {
      a.status = 'ended'
      a.endedAt = nowIso()
    }
    const r = {
      id: nextId('rpt'),
      ticketId,
      assignmentId: a ? a.id : null,
      status: 'failed',
      summary: `启动失败：${message}`,
      question: null,
      findings: [],
      at: nowIso(),
      seq: nextSeq(),
    }
    ticket.reports.push(r)
    ticket.latestReport = r
    if (ticket.kind === 'fix' && ticket.parentTicketId) syncParentOnReport(ticket, 'failed', r)
    notify(ticket, 'attention', `启动失败（${ticket.worker}）：${message}`)
    save()
    return { ok: true, ticketId, stage: ticketStage(s, ticket) }
  }

  /** Worker 回合执行失败（模型/网络错误等）：结束 Assignment → person/failed + attention。 */
  function assignmentFailed(ticketId, message) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const a = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (a && (a.status === 'running' || a.status === 'pending')) {
      a.status = 'ended'
      a.endedAt = nowIso()
    }
    const r = {
      id: nextId('rpt'),
      ticketId,
      assignmentId: a ? a.id : null,
      status: 'failed',
      summary: `执行失败：${message}`,
      question: null,
      findings: [],
      at: nowIso(),
      seq: nextSeq(),
    }
    ticket.reports.push(r)
    ticket.latestReport = r
    if (ticket.kind === 'fix' && ticket.parentTicketId) syncParentOnReport(ticket, 'failed', r)
    notify(ticket, 'attention', `执行失败（${ticket.worker}）：${message}`)
    save()
    return { ok: true, ticketId, stage: ticketStage(s, ticket) }
  }

  function createTicket({
    trigger,
    worker,
    strength,
    ruleIds,
    matchedRuleIds = [],
    workerHint = '',
    dispatch = 'route',
    title,
    parentTicketId = null,
    kind = 'work',
    originSessionId = '',
  }) {
    const id = nextId('tkt')
    const parent = parentTicketId ? s.tickets[parentTicketId] : null
    // 通知回投目标：优先调用方主会话（moss_trigger/moss_route 的 exec.agent.id），
    // 其次父工单继承、chat 线程推导；自定义 threadId 不再丢失回投会话。
    const chatSession = String(trigger.threadId ?? '').startsWith('chat:') ? String(trigger.threadId).slice('chat:'.length) : ''
    const resolvedOriginSessionId = String(
      originSessionId
      || trigger.meta?.originSessionId
      || parent?.originSessionId
      || chatSession
      || ''
    ).trim()
    const ticket = {
      id,
      title: title ?? titleOf(trigger.text),
      source: trigger.source,
      threadId: trigger.threadId,
      originTriggerId: trigger.id,
      originSessionId: resolvedOriginSessionId,
      worker,
      kind,
      parentTicketId: parent ? parent.id : null,
      childTicketIds: [],
      waitingOn: [],
      fixRound: 0,
      childBlocked: false,
      mandate: {
        policyVersion: policy.version,
        strength,
        sender: trigger.actor,
        worker,
        ruleIds,
        matchedRuleIds,
        workerHint,
        dispatch,
        grantedAt: nowIso(),
        revokedAt: null,
      },
      createdAt: nowIso(),
      ended: null,
      stopped: false,
      latestReport: null,
      inputs: [],
      reports: [],
      assignmentIds: [],
      currentAssignmentId: null,
      lastHumanInputAt: null,
      lastHumanInputSeq: 0,
      recoveryReason: null,
    }
    s.tickets[id] = ticket
    const t = thread(trigger.threadId)
    if (!t.ticketIds.includes(id)) t.ticketIds.push(id)
    if (parent) {
      if (kind === 'fix') parent.fixRound = (parent.fixRound ?? 0) + 1
      if (!parent.childTicketIds.includes(id)) parent.childTicketIds.push(id)
      if (!parent.waitingOn.includes(id)) parent.waitingOn.push(id)
      parent.childBlocked = false
    }
    startAssignment(ticket)
    return ticket
  }

  /** 追加一条 Input；没有活着的 Assignment 就新起一个（跟随 autoStart）。 */
  function addInput(ticket, fields) {
    const input = {
      id: nextId('inp'),
      at: nowIso(),
      seq: nextSeq(),
      status: 'delivered',
      ...fields,
    }
    ticket.inputs.push(input)
    const active = ticket.currentAssignmentId
      && ['running', 'pending'].includes(s.assignments[ticket.currentAssignmentId]?.status)
    if (!active) startAssignment(ticket)
    return input
  }

  /**
   * 选择当前线程上可接收 follow-up 的工单：
   *  1) 文本里显式写了工单 id（如 tkt-3）且该工单在本线程、未 stop 过；
   *  2) 本线程上正处于 person/*（等人回答 / 验收 / 处理）的工单（取最新的一个）。
   * 不自动把「进行中 / 已结束」的工单当作 follow-up —— 否则同一对话里的新请求会被吞进旧工单。
   */
  function findFollowUpTicket(threadId, trigger) {
    const t = s.threads[threadId]
    if (!t) return null
    const list = t.ticketIds.map((id) => s.tickets[id]).filter(Boolean)
    if (list.length === 0) return null

    const mentioned = /\b(tkt-\d+)\b/.exec(String(trigger?.text ?? ''))
    if (mentioned) {
      const ticket = s.tickets[mentioned[1]]
      if (ticket && ticket.threadId === threadId && (ticket.ended ? !ticket.stopped && ticket.ended.outcome !== 'stopped' : true)) {
        return ticket
      }
    }

    const waiting = [...list].reverse().find((x) => {
      if (x.ended) return false
      const stage = ticketStage(s, x)
      return stage.startsWith('person/') && !stage.startsWith('person/delivery')
    })
    return waiting ?? null
  }

  function deliverFollowUp(ticket, trigger, g) {
    const wasEnded = Boolean(ticket.ended)
    // 同 Mandate 下恢复；复核就是「发送者仍在 allowedSenders」（Gate 已保证）。
    if (wasEnded) ticket.ended = null
    // 兼容旧工单：自定义 threadId 的工单首次收到新工具的 follow-up 时，补记主会话，后续通知才能回投。
    if (!ticket.originSessionId) {
      const chatSession = String(trigger.threadId ?? '').startsWith('chat:') ? String(trigger.threadId).slice('chat:'.length) : ''
      const originSessionId = String(trigger.meta?.originSessionId || chatSession || '').trim()
      if (originSessionId) ticket.originSessionId = originSessionId
    }
    const input = addInput(ticket, {
      triggerId: trigger.id,
      text: trigger.text,
      kind: 'followup',
    })
    ticket.lastHumanInputAt = input.at
    ticket.lastHumanInputSeq = input.seq
    trigger.disposition = { status: 'followup', ticketId: ticket.id, strength: g.strength }
    return {
      followUp: true,
      ticketId: ticket.id,
      resumed: wasEnded,
      stage: ticketStage(s, ticket),
    }
  }

  function rulesForTrigger(trigger) {
    if (trigger.kind === 'finding') {
      return (policy.rules ?? []).filter((rule) => rule.kind === 'fix-loop')
    }
    return matchRules(trigger.text, policy.rules)
  }

  /**
   * 推断型触发的统一处理：accept mode + 规则判定。
   * 返回 { outcome, ... }；disposition 与 decision 由本函数写入。
   */
  function processInferred(trigger) {
    const matched = rulesForTrigger(trigger)
    // 显式派工模式下推断型最多 observe（记录 would accept），不允许 auto 自动建单。
    const mode = policy.mode === 'off' ? 'off' : (policy.explicitDispatchOnly === true ? 'observe' : policy.mode)

    if (mode === 'off' || matched.length === 0) {
      const reason = mode === 'off' ? 'accept_mode_off' : 'no_rule_matched'
      trigger.disposition = { status: 'ignored', reason }
      const d = recordDecision({ triggerId: trigger.id, outcome: 'ignore', reason, strength: 'inferred' })
      return { stored: 'stored', triggerId: trigger.id, outcome: 'ignored', reason, decisionId: d.id }
    }

    // finding：先校验归属、父工单、循环上限（observe 也不该把无效/超限的判成 would accept）。
    let parent = null
    if (trigger.kind === 'finding') {
      parent = trigger.meta?.parentTicketId ? s.tickets[trigger.meta.parentTicketId] : null
      const owner = trigger.meta?.owner ?? null
      const refuse = (reason, message) => {
        trigger.disposition = { status: 'ignored', reason }
        const d = recordDecision({ triggerId: trigger.id, outcome: 'ignore', reason, strength: 'inferred' })
        return { stored: 'stored', triggerId: trigger.id, outcome: 'ignored', reason, decisionId: d.id, message }
      }
      if (!parent || parent.ended) return refuse('parent_ticket_missing')
      if (!WORKERS.includes(owner)) return refuse('unknown_owner')
      if ((parent.fixRound ?? 0) >= (policy.maxFixRounds ?? 3)) {
        if (mode === 'auto') {
          notify(parent, 'attention', `修复轮次已达上限（${policy.maxFixRounds}），缺陷：${trigger.meta?.finding?.title ?? trigger.text}`)
        }
        return refuse('fix_round_limit')
      }
    }

    if (mode === 'observe') {
      trigger.disposition = { status: 'observed' }
      const d = recordDecision({
        triggerId: trigger.id,
        outcome: 'ignore',
        wouldAccept: true,
        reason: 'observe',
        strength: 'inferred',
        ruleIds: matched.map((r) => r.id),
      })
      return {
        stored: 'stored',
        triggerId: trigger.id,
        outcome: 'would_accept',
        reason: 'observe',
        decisionId: d.id,
        ruleIds: d.ruleIds,
      }
    }

    // mode === 'auto'
    const rule = matched[0]
    const worker = rule.worker === 'owner' ? trigger.meta?.owner : rule.worker
    if (!WORKERS.includes(worker)) {
      trigger.disposition = { status: 'ignored', reason: 'unknown_worker' }
      const d = recordDecision({ triggerId: trigger.id, outcome: 'ignore', reason: 'unknown_worker', strength: 'inferred' })
      return { stored: 'stored', triggerId: trigger.id, outcome: 'ignored', reason: 'unknown_worker', decisionId: d.id }
    }

    const isFinding = trigger.kind === 'finding'
    const ticket = createTicket({
      trigger,
      worker,
      strength: 'inferred',
      ruleIds: [rule.id],
      matchedRuleIds: matched.map((r) => r.id),
      workerHint: workerHintFromText(trigger.text),
      dispatch: 'auto',
      title: isFinding ? `修复：${trigger.meta?.finding?.title ?? titleOf(trigger.text)}` : undefined,
      parentTicketId: isFinding ? parent.id : null,
      kind: isFinding ? 'fix' : 'work',
    })
    const decision = recordDecision({
      triggerId: trigger.id,
      outcome: 'accept',
      reason: isFinding ? 'acceptance-fix-loop' : 'auto',
      strength: 'inferred',
      ticketId: ticket.id,
      worker,
      ruleIds: matched.map((r) => r.id),
    })
    trigger.disposition = { status: 'accepted', ticketId: ticket.id, decisionId: decision.id }
    notify(
      ticket,
      'ack',
      isFinding
        ? `已按验收修复规则派给「${worker}」：${ticket.title}`
        : `收到，已按规则自动接单（${worker}）：${ticket.title}`,
    )
    return {
      stored: 'stored',
      triggerId: trigger.id,
      outcome: 'accepted',
      ticketId: ticket.id,
      decisionId: decision.id,
      worker,
    }
  }

  /**
   * Source 的触发入口：存一次 Trigger，判断去向。
   * 返回：duplicate / not_admitted / candidate / followUp / would_accept / ignored / accepted。
   */
  function receive(input = {}) {
    const id = input.id || nextId('trg')
    if (s.triggers[id]) return { stored: 'duplicate', triggerId: id }

    const trigger = {
      id,
      source: input.source,
      threadId: input.threadId,
      actor: input.actor ?? (['todo', 'schedule', 'worker'].includes(input.source) ? 'system' : 'user'),
      text: String(input.text ?? ''),
      addressed: input.addressed ?? (input.source === 'chat'),
      kind: input.kind ?? 'message',
      meta: {
        ...(input.meta ?? {}),
        ...(input.manual === true ? { manual: true } : {}),
      },
      at: input.at ?? nowIso(),
    }
    if (!trigger.source) throw new Error('trigger.source 必填')
    if (!trigger.threadId) throw new Error('trigger.threadId 必填')

    const g = gate(trigger, policy)
    s.triggers[id] = trigger
    thread(trigger.threadId).triggers.push(id)

    if (g.strength === 'not_admitted') {
      trigger.disposition = { status: 'not_admitted', reason: g.reason }
      const d = recordDecision({ triggerId: id, outcome: 'ignore', reason: g.reason, strength: g.strength })
      save()
      return { stored: 'stored', triggerId: id, outcome: 'not_admitted', reason: g.reason, decisionId: d.id }
    }

    const explicitOnly = policy.explicitDispatchOnly === true
    // 显式派工模式下，follow-up 必须带工单号且不是疑问/状态确认语，避免普通聊天误恢复 Worker 消耗额度。
    const allowFollowUp = !explicitOnly || (
      /\btkt-\d+\b/.test(trigger.text)
      && !looksLikeQuestion(trigger.text)
      && !looksLikeStatusConfirmation(trigger.text)
    )
    // 人类消息落在已有工单的线程上 → 由该工单的 Executor 决定（follow-up / resume），不再新起 Eval。
    if (
      input.forceNew !== true
      &&
      allowFollowUp
      &&
      (trigger.source === 'chat' || trigger.source === 'group')
      && (policy.allowedSenders ?? []).includes(trigger.actor)
    ) {
      const existing = findFollowUpTicket(trigger.threadId, trigger)
      if (existing) {
        const result = deliverFollowUp(existing, trigger, g)
        save()
        return { stored: 'stored', triggerId: id, ...result }
      }
    }

    if (g.strength === 'explicit') {
      // 显式派工模式（默认开启）：只有 /moss 指令（kind=command）、Router 手动 moss_trigger
      // （meta.manual）或明确派工指令（派给/交给 X、用 moss 派工…）才进入候选。
      // 普通聊天不建候选、不派工，避免 Agent 额度被无意消耗。
      if (explicitOnly && trigger.kind !== 'command' && trigger.meta?.manual !== true && !looksLikeRoutingDirective(trigger.text)) {
        trigger.disposition = { status: 'ignored', reason: 'explicit_dispatch_only' }
        const d = recordDecision({ triggerId: id, outcome: 'ignore', reason: 'explicit_dispatch_only', strength: g.strength })
        save()
        return { stored: 'stored', triggerId: id, outcome: 'ignored', reason: 'explicit_dispatch_only', decisionId: d.id }
      }
      trigger.disposition = { status: 'candidate' }
      // 自动派工：显式聊天消息命中 Policy 规则时直接建单并 accept；
      // 由插件配置 autoDispatchChat 控制（默认关闭，lneoi-moss 配置默认开启）。
      const isControlOrPrompt = looksLikeRoutingDirective(trigger.text) || looksLikeGateConfirmation(trigger.text)
      // 手动补录（moss_trigger）由 Router 显式 moss_route accept，不走自动派工；
      // 状态确认语（tkt-8 验收完成吧 / 确认没问题）也不是新任务。
      if (
        policy.autoDispatchChat === true
        && input.manual !== true
        && trigger.kind === 'message'
        && !isControlOrPrompt
        && !looksLikeQuestion(trigger.text)
        && !looksLikeStatusConfirmation(trigger.text)
      ) {
        // 1) 显式角色提示（任务标题标签 / 派给 X）优先；2) 否则按关键词得分 + 置信门槛。
        const hint = workerHintFromText(trigger.text)
        let worker = WORKERS.includes(hint) ? hint : ''
        if (worker === '') {
          const scored = matchRuleScores(trigger.text, policy.rules).filter((entry) => WORKERS.includes(entry.rule.worker))
          const top = scored[0]
          const second = scored[1]
          const minScore = Number(policy.autoDispatchMinScore ?? DEFAULT_POLICY.autoDispatchMinScore)
          const minMargin = Number(policy.autoDispatchMinMargin ?? DEFAULT_POLICY.autoDispatchMinMargin)
          if (top && top.score >= minScore && (!second || top.score - second.score >= minMargin)) {
            worker = top.rule.worker
          }
        }
        if (worker) {
          const picked = accept({ triggerId: trigger.id, worker, dispatch: 'auto' })
          if (!picked.refused) {
            save()
            return {
              stored: 'stored',
              triggerId: id,
              outcome: 'accepted',
              auto: true,
              worker: picked.worker,
              ruleId: picked.ruleId,
              ticketId: picked.ticketId,
              decisionId: picked.decisionId,
              stage: picked.stage,
              title: s.tickets[picked.ticketId]?.title ?? trigger.text.slice(0, 60),
            }
          }
        }
      }
      save()
      return { stored: 'stored', triggerId: id, outcome: 'candidate', strength: 'explicit' }
    }

    const result = processInferred(trigger)
    save()
    return result
  }

  function accept(d) {
    const trigger = d.triggerId ? s.triggers[d.triggerId] : null
    if (!trigger) return { refused: true, reason: 'trigger_not_found' }
    if (
      policy.explicitDispatchOnly === true
      && trigger.kind !== 'command'
      && trigger.meta?.manual !== true
      && !looksLikeRoutingDirective(trigger.text)
    ) {
      return { refused: true, reason: 'explicit_dispatch_only: 普通聊天不能派工；请使用 /moss <worker> <任务> 或明确「派给 X」指令' }
    }
    if (trigger.disposition?.status !== 'candidate') {
      return { refused: true, reason: `trigger_not_routable:${trigger.disposition?.status ?? 'unknown'}` }
    }
    const g = gate(trigger, policy)
    if (g.strength !== 'explicit') return { refused: true, reason: 'inferred_needs_auto_mode' }

    let parent = null
    if (d.parentTicketId) {
      parent = s.tickets[d.parentTicketId]
      if (!parent) return { refused: true, reason: 'parent_ticket_not_found' }
      if (parent.ended) return { refused: true, reason: 'parent_ticket_ended' }
      if ((parent.fixRound ?? 0) >= (policy.maxFixRounds ?? 3)) {
        return { refused: true, reason: 'fix_round_limit' }
      }
    }

    const matched = matchRules(trigger.text, policy.rules)
    const hint = workerHintFromText(trigger.text)
    // accept 显式指定 Worker 与文本里的角色提示冲突时拒绝（除非来自用户显式 /moss <worker> 指令）。
    // 例：文案写「开发计划+DBA 任务」却 accept backend、或「派给 backend」却 accept acceptance。
    if (d.worker && hint && d.worker !== hint && d.trusted !== true) {
      return { refused: true, reason: `worker_conflict: 任务文本指向 ${hint}，但 accept 指定 ${d.worker}；请改 worker 或省略以按文本提示选择` }
    }
    const worker = d.worker || hint || (parent ? null : matched[0]?.worker) || 'frontend'
    if (!WORKERS.includes(worker)) return { refused: true, reason: 'unknown_worker' }
    const selectedRule = matched.find((rule) => rule.worker === worker) || null
    const ruleIds = parent
      ? ['acceptance-fix-loop', ...(selectedRule ? [selectedRule.id] : [])]
      : (selectedRule ? [selectedRule.id] : [])
    const dispatch = d.dispatch || 'route'

    const ticket = createTicket({
      trigger,
      worker,
      strength: 'explicit',
      ruleIds,
      matchedRuleIds: matched.map((rule) => rule.id),
      workerHint: hint,
      dispatch,
      title: d.title,
      parentTicketId: parent ? parent.id : null,
      kind: parent ? 'fix' : 'work',
      originSessionId: d.originSessionId || trigger.meta?.originSessionId || '',
    })
    const decision = recordDecision({
      triggerId: trigger.id,
      outcome: 'accept',
      reason: parent ? 'explicit_fix' : 'explicit',
      strength: 'explicit',
      ticketId: ticket.id,
      worker,
      ruleId: selectedRule?.id ?? null,
      ruleIds,
      matchedRuleIds: matched.map((rule) => rule.id),
      workerHint: hint || null,
      dispatch,
    })
    trigger.disposition = { status: 'accepted', ticketId: ticket.id, decisionId: decision.id }
    notify(ticket, 'ack', `收到，已交给「${worker}」：${ticket.title}`)
    return {
      kind: 'accept',
      triggerId: trigger.id,
      ticketId: ticket.id,
      worker,
      ruleId: selectedRule?.id ?? null,
      matchedRuleIds: matched.map((rule) => rule.id),
      workerHint: hint || null,
      dispatch,
      parentTicketId: parent ? parent.id : null,
      decisionId: decision.id,
      stage: ticketStage(s, ticket),
    }
  }

  function ignore(d) {
    const trigger = d.triggerId ? s.triggers[d.triggerId] : null
    if (!trigger) return { refused: true, reason: 'trigger_not_found' }
    if (trigger.disposition?.status !== 'candidate') {
      return { refused: true, reason: `trigger_not_routable:${trigger.disposition?.status ?? 'unknown'}` }
    }
    const decision = recordDecision({
      triggerId: trigger.id,
      outcome: 'ignore',
      reason: d.reason || 'router_ignored',
      strength: 'explicit',
    })
    trigger.disposition = { status: 'ignored', decisionId: decision.id }
    return { kind: 'ignore', triggerId: trigger.id, decisionId: decision.id }
  }

  function stopTicket(ticketId, reason = 'manual stop') {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { refused: true, reason: 'ticket_not_found' }
    if (ticket.ended) return { refused: true, reason: 'ticket_already_ended' }
    endAssignment(ticket)
    const at = nowIso()
    ticket.ended = { at, by: 'person', reason: String(reason), outcome: 'stopped' }
    ticket.stopped = true
    ticket.mandate.revokedAt = at
    if (ticket.parentTicketId) {
      const parent = s.tickets[ticket.parentTicketId]
      if (parent) {
        parent.waitingOn = (parent.waitingOn ?? []).filter((id) => id !== ticket.id)
        parent.childBlocked = true
        notify(parent, 'attention', `修复单 ${ticket.id} 被停止：${reason}`)
      }
    }
    return { kind: 'stop', ticketId, outcome: 'stopped' }
  }

  /** Router 的批量决定：每条独立处理，一条失败不影响其它条。 */
  function route(decisions = []) {
    if (!Array.isArray(decisions)) throw new Error('decisions 必须是数组')
    const results = decisions.map((d) => {
      try {
        if (d?.action === 'accept') return accept(d)
        if (d?.action === 'ignore') return ignore(d)
        if (d?.action === 'stop') return stopTicket(d.ticketId, d.reason)
        return { refused: true, reason: `unsupported_action:${d?.action ?? ''}` }
      } catch (error) {
        return { refused: true, reason: error instanceof Error ? error.message : String(error) }
      }
    })
    save()
    return { results }
  }

  /** 验收 ready + findings：为每条 finding 生成一个 finding Trigger 并走推断型判定。 */
  function handleFindings(ticket, report) {
    for (const finding of report.findings) {
      const trigger = {
        id: nextId('trg'),
        source: 'worker',
        threadId: ticket.threadId,
        actor: ticket.worker,
        text: `${finding.title}${finding.detail ? `：${finding.detail}` : ''}`,
        addressed: false,
        kind: 'finding',
        meta: {
          parentTicketId: ticket.id,
          findingId: finding.id,
          owner: finding.owner,
          finding,
        },
        at: nowIso(),
      }
      s.triggers[trigger.id] = trigger
      thread(trigger.threadId).triggers.push(trigger.id)
      processInferred(trigger)
    }
  }

  /** 修复单 ready → 生成 retest Trigger + 给父工单投 Input（同一 Mandate 下复验）。 */
  function deliverRetest(parent, fixTicket, report) {
    const text = `修复单 ${fixTicket.id} 已完成，请复验：${report.summary}`
    const trigger = {
      id: nextId('trg'),
      source: 'worker',
      threadId: parent.threadId,
      actor: 'system',
      text,
      addressed: false,
      kind: 'retest',
      meta: { parentTicketId: parent.id, fixTicketId: fixTicket.id },
      at: nowIso(),
      disposition: { status: 'followup', ticketId: parent.id },
    }
    s.triggers[trigger.id] = trigger
    thread(parent.threadId).triggers.push(trigger.id)
    parent.childBlocked = false
    addInput(parent, {
      kind: 'retest',
      triggerId: trigger.id,
      fromTicketId: fixTicket.id,
      text,
    })
  }

  function syncParentOnReport(ticket, status, report) {
    const parent = ticket.parentTicketId ? s.tickets[ticket.parentTicketId] : null
    if (!parent) return
    if (status === 'ready') {
      parent.waitingOn = (parent.waitingOn ?? []).filter((id) => id !== ticket.id)
      if (!parent.ended) deliverRetest(parent, ticket, report)
      return
    }
    if (status === 'failed' || status === 'dropped') {
      parent.waitingOn = (parent.waitingOn ?? []).filter((id) => id !== ticket.id)
      parent.childBlocked = true
      if (!parent.ended) notify(parent, 'attention', `修复单 ${ticket.id} ${status}：${report.summary}`)
    }
    // blocked：子工单的 question 已经是 attention；父工单继续等待（waitingOn 保留）。
  }

  /** Worker 通过 Assignment 报告。 */
  function report(ticketId, input = {}) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    if (ticket.ended) return { ok: false, error: 'ticket_ended' }
    const assignment = ticket.currentAssignmentId ? s.assignments[ticket.currentAssignmentId] : null
    if (!assignment || assignment.status !== 'running') return { ok: false, error: 'no_running_assignment' }

    const status = input.status
    if (!REPORT_STATUSES.includes(status)) return { ok: false, error: 'invalid_status' }

    const findings = normalizeFindings(input.findings, nextId)
    const r = {
      id: nextId('rpt'),
      ticketId,
      assignmentId: assignment.id,
      status,
      summary: String(input.summary ?? ''),
      question: input.question ? String(input.question) : null,
      findings,
      at: nowIso(),
      seq: nextSeq(),
    }
    ticket.reports.push(r)
    ticket.latestReport = r

    if (['waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(status)) endAssignment(ticket)

    // 验收发现缺陷 → 生成 finding 事件（observe 只记录；auto 才真正派修复单）。
    if (status === 'ready' && ticket.worker === 'acceptance' && findings.length > 0) {
      handleFindings(ticket, r)
    }

    if (ticket.kind === 'fix' && ticket.parentTicketId) {
      syncParentOnReport(ticket, status, r)
    }

    if (status === 'ready') {
      const defectLine = findings.length > 0 ? `（发现 ${findings.length} 个缺陷）` : ''
      notify(ticket, 'result', `「${ticket.worker}」交付待验收${defectLine}：${r.summary}`)
    }
    if (status === 'progress') {
      notify(ticket, 'progress', r.summary, { automatic: false, reportId: r.id })
    }
    if (status === 'blocked' || status === 'failed') {
      notify(
        ticket,
        'attention',
        `需要你处理（${status}）：${r.summary}${r.question ? `\n问题：${r.question}` : ''}`,
      )
    }
    if (status === 'dropped') {
      ticket.ended = {
        at: nowIso(),
        by: 'executor',
        reason: r.summary || 'nothing to do',
        outcome: 'dropped',
      }
    }
    save()
    return {
      ok: true,
      ticketId,
      reportId: r.id,
      status,
      findings: findings.length,
      stage: ticketStage(s, ticket),
    }
  }

  function ack(ticketId) {
    const ticket = s.tickets[ticketId]
    if (!ticket) return { ok: false, error: 'ticket_not_found' }
    ticket.acknowledgedAt = nowIso()
    save()
    return { ok: true, ticketId }
  }

  /** 取出仍在排队的外发消息（默认 attention）。 */
  function queuedOutbox(kinds = ['attention']) {
    const set = new Set(kinds)
    return s.outbox.filter((item) => item.status === 'queued' && set.has(item.kind))
  }

  /** 标记一条外发消息已投递（或其它状态）。 */
  function markOutbox(id, status = 'delivered') {
    const item = s.outbox.find((entry) => entry.id === id)
    if (!item) return false
    item.status = status
    item.deliveredAt = nowIso()
    save()
    return true
  }

  function candidates() {
    return Object.values(s.triggers)
      .filter((t) => t.disposition?.status === 'candidate')
      .map((t) => ({
        triggerId: t.id,
        source: t.source,
        threadId: t.threadId,
        actor: t.actor,
        text: t.text,
        at: t.at,
        strength: 'explicit',
      }))
  }

  function tickets() {
    return Object.values(s.tickets).map((t) => ({
      id: t.id,
      title: t.title,
      worker: t.worker,
      kind: t.kind,
      parentTicketId: t.parentTicketId,
      childTicketIds: t.childTicketIds,
      waitingOn: t.waitingOn,
      fixRound: t.fixRound,
      source: t.source,
      threadId: t.threadId,
      stage: ticketStage(s, t),
      mandate: t.mandate,
      latestReport: t.latestReport
        ? {
          status: t.latestReport.status,
          summary: t.latestReport.summary,
          question: t.latestReport.question,
          findings: t.latestReport.findings,
          at: t.latestReport.at,
        }
        : null,
    }))
  }

  function ticket(id) {
    const t = s.tickets[id]
    if (!t) return null
    return { ...t, stage: ticketStage(s, t) }
  }

  function overview() {
    const allTickets = Object.values(s.tickets)
    const open = allTickets.filter((t) => !t.ended)
    const attention = allTickets.filter((t) => !t.ended && ticketStage(s, t).startsWith('person/'))
    return {
      mode: policy.mode,
      policyVersion: policy.version,
      maxFixRounds: policy.maxFixRounds ?? 3,
      workers: WORKERS,
      counts: {
        triggers: Object.keys(s.triggers).length,
        candidates: candidates().length,
        tickets: allTickets.length,
        openTickets: open.length,
        waitingForHuman: attention.length,
        pendingAssignments: pendingAssignments().length,
        decisions: s.decisions.length,
        outbox: s.outbox.length,
      },
      waitingForHuman: attention.map((t) => ({
        id: t.id,
        title: t.title,
        worker: t.worker,
        stage: ticketStage(s, t),
        report: t.latestReport?.summary ?? '',
      })),
      recentDecisions: s.decisions.slice(-5),
    }
  }

  return {
    receive,
    route,
    report,
    ack,
    stopTicket,
    launch,
    launchFailed,
    assignmentFailed,
    requeueAssignment,
    takeRecovery,
    pendingAssignments,
    runningAssignments,
    pushProgress,
    findRunningAssignmentByWorker,
    workerOf,
    setWorker,
    candidates,
    tickets,
    ticket,
    overview,
    decisions: () => s.decisions.slice(),
    outbox: () => s.outbox.slice(),
    queuedOutbox,
    markOutbox,
    state: () => s,
  }
}
