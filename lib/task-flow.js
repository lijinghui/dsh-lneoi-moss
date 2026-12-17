/** 只读派生 Worker 任务链；不修改 Engine state。 */

export const WORKER_LABELS = Object.freeze({
  requirement: '需求分析智能体',
  plan: '开发计划+DBA智能体',
  frontend: '前端智能体',
  backend: 'Java 后端智能体',
  acceptance: '验收助手',
  hop: 'Apache Hop 智能体',
})

export function workerLabel(worker) {
  const slug = String(worker ?? '')
  return WORKER_LABELS[slug] ?? (slug || '未分配 Worker')
}

export function clipFlowText(value, max = 600) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function normalizeTitle(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function cleanArtifact(value) {
  let text = String(value ?? '').trim()
  text = text.replace(/^["'`“”‘’(<\[{]+/, '').replace(/[>"'`“”‘’,;:!?，。；：、)\]}〉》]+$/g, '')
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/**
 * 提取真实路径/URL，不接受没有文件形态的名词。引号内路径允许空格；裸路径遇空白/中文标点截止。
 */
export function extractArtifacts(value) {
  const text = String(value ?? '')
  const candidates = []
  const quoted = /["'`“”‘’]([^"'`“”‘’]*(?:[A-Za-z]:[\\/]|doc\/|docs\/|https?:\/\/)[^"'`“”‘’]+?)["'`“”‘’]/g
  for (const match of text.matchAll(quoted)) {
    if (/\.(?:sql|md|xlsx|java|vue|ts|json|hpl|hwf|xml|ya?ml|properties|csv|pdf|png|jpe?g)(?![\p{L}\p{N}_.])(?:[?#]|$)/iu.test(match[1]) || /^https?:\/\//i.test(match[1])) candidates.push(match[1])
  }
  const patterns = [
    /https?:\/\/[^\s<>"'`，。；：、（(【「）)】\]]+/gi,
    /[A-Za-z]:[\\/][^\s<>"'`，。；：、（(【「）)】\]]+/g,
    /(?:doc|docs)\/[^\s<>"'`，。；：、（(【「）)】\]]+/gi,
    /(?:ts-erp[\w.-]*[\\/])?[\p{L}\p{N}_.@#$%+~=-]+(?:[\\/][\p{L}\p{N}_.@#$%+~=-]+)*\.(?:sql|md|xlsx|java|vue|ts|json|hpl|hwf|xml|ya?ml|properties|csv|pdf|png|jpe?g)(?![\p{L}\p{N}_.])(?:[?#][^\s<>"'`，。；：、（(【「）)】\]]*)?/giu,
  ]
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) candidates.push(match[0])
  const seen = new Set()
  const output = []
  const cleaned = candidates.map(cleanArtifact).filter(Boolean).sort((a, b) => b.length - a.length)
  for (const candidate of cleaned) {
    const value = cleanArtifact(candidate)
    if (!value) continue
    // 仅接受 URL、绝对/相对文件路径或明确的带扩展名文件，过滤一般英文句子片段。
    if (!/^https?:\/\//i.test(value) && !/\.(?:sql|md|xlsx|java|vue|ts|json|hpl|hwf|xml|ya?ml|properties|csv|pdf|png|jpe?g)(?![\p{L}\p{N}_.])(?:[?#]|$)/iu.test(value)) continue
    const key = value.replace(/\\/g, '/')
    if ([...seen].some((existing) => existing.endsWith(`/${key}`))) continue // 长路径优先，去掉同一路径的短后缀误报。
    if (seen.has(key)) continue
    seen.add(key)
    output.push(value)
  }
  return output
}

function reportsOf(ticket) {
  const reports = Array.isArray(ticket.reports) ? ticket.reports.slice() : []
  if (reports.length === 0 && ticket.latestReport) reports.push(ticket.latestReport)
  return reports.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? '')))
}

function artifactsOf(reports) {
  const output = []
  const seen = new Set()
  for (const report of reports) {
    if (report.status !== 'ready') continue
    const texts = [report.summary ?? '']
    for (const finding of report.findings ?? []) texts.push(finding.evidence ?? '', finding.route ?? '', finding.detail ?? '', finding.title ?? '')
    for (const text of texts) {
      for (const value of extractArtifacts(text)) {
        const key = value.replace(/\\/g, '/')
        if (seen.has(key)) continue
        seen.add(key)
        output.push({ value, kind: /^https?:\/\//i.test(value) ? 'url' : 'file', reportId: report.id ?? '' })
      }
    }
  }
  return output
}

function buildStep(ticket, stage, previousWorkers) {
  const reports = reportsOf(ticket)
  const ready = reports.filter((report) => report.status === 'ready')
  const preferred = ticket.latestReport ?? ready.at(-1) ?? reports.at(-1) ?? null
  const artifacts = artifactsOf(reports)
  const summary = clipFlowText(preferred?.summary || '尚无 Worker 报告', 700)
  return {
    ticketId: ticket.id,
    title: clipFlowText(ticket.title, 160),
    worker: ticket.worker,
    workerLabel: workerLabel(ticket.worker),
    status: preferred?.status ?? stage ?? 'pending',
    stage: stage ?? '',
    time: preferred?.at ?? ticket.createdAt ?? '',
    createdAt: ticket.createdAt ?? '',
    summary,
    fullSummary: clipFlowText(preferred?.summary || '尚无 Worker 报告', 1400),
    reports: reports.slice(-6).map((report) => ({
      id: report.id ?? '', status: report.status ?? '', at: report.at ?? '', summary: clipFlowText(report.summary, 420),
    })),
    reportCount: reports.length,
    readyReportCount: ready.length,
    assignmentCount: Array.isArray(ticket.assignmentIds) ? ticket.assignmentIds.length : 0,
    artifacts: artifacts.slice(0, 12),
    artifactTotal: artifacts.length,
    artifactsTruncated: artifacts.length > 12,
    previousWorkers: previousWorkers.map((worker) => ({ worker, workerLabel: workerLabel(worker) })),
  }
}

/**
 * 分组规则：parent/child 强关联 + 同线程同标题续作；不因同 threadId 就假设任务相关。
 */
export function buildTaskFlows(ticketsValue, options = {}) {
  const tickets = Array.isArray(ticketsValue) ? ticketsValue : Object.values(ticketsValue ?? {})
  const stageById = options.stageById ?? {}
  const byId = Object.fromEntries(tickets.map((ticket) => [ticket.id, ticket]))
  const parent = new Map()
  const find = (id) => {
    let current = id
    const seen = new Set()
    while (parent.get(current) && parent.get(current) !== current && !seen.has(current)) {
      seen.add(current)
      current = parent.get(current)
    }
    return current
  }
  const union = (left, right) => {
    if (!left || !right) return
    const a = find(left)
    const b = find(right)
    if (a !== b) parent.set(b, a)
  }
  for (const ticket of tickets) {
    parent.set(ticket.id, ticket.id)
    if (ticket.parentTicketId && byId[ticket.parentTicketId]) union(ticket.id, ticket.parentTicketId)
    for (const child of ticket.childTicketIds ?? []) if (byId[child]) union(ticket.id, child)
  }
  const sameTitle = new Map()
  for (const ticket of tickets) {
    const title = normalizeTitle(ticket.title)
    if (!title) continue
    const key = `${ticket.threadId}|${title}`
    if (sameTitle.has(key)) union(ticket.id, sameTitle.get(key))
    else sameTitle.set(key, ticket.id)
  }

  const components = new Map()
  for (const ticket of tickets) {
    const root = find(ticket.id)
    if (!components.has(root)) components.set(root, [])
    components.get(root).push(ticket)
  }
  const timeOf = (ticket) => String(ticket.createdAt ?? ticket.latestReport?.at ?? '')
  const activityOf = (ticket) => String(ticket.latestReport?.at ?? ticket.createdAt ?? '')
  const flows = [...components.values()].map((members, index) => {
    const steps = members.sort((a, b) => timeOf(a).localeCompare(timeOf(b)) || a.id.localeCompare(b.id, undefined, { numeric: true }))
    const threadId = steps[0]?.threadId ?? ''
    const uniqueWorkers = []
    const renderedSteps = []
    for (const ticket of steps) {
      renderedSteps.push(buildStep(ticket, stageById[ticket.id], uniqueWorkers.slice()))
      if (!uniqueWorkers.includes(ticket.worker)) uniqueWorkers.push(ticket.worker)
    }
    const hasParentChild = steps.some((ticket) => ticket.parentTicketId || (ticket.childTicketIds ?? []).length)
    return {
      id: `flow-${index + 1}`,
      threadId,
      title: clipFlowText(steps[0]?.title || '未命名任务', 160),
      threadSummary: clipFlowText(steps.map((ticket) => ticket.title).filter((title, i, all) => all.indexOf(title) === i).join(' / '), 240),
      relation: hasParentChild ? 'parent-child + continuation' : steps.length > 1 ? 'same-thread + same-title continuation' : 'single-ticket',
      groupRule: hasParentChild ? '父子修复链 / 同标题续作' : steps.length > 1 ? '同线程同标题续作（不是按线程强行串联）' : '单张工单；同线程其它任务不强行关联',
      ticketIds: steps.map((ticket) => ticket.id),
      steps: renderedSteps,
      workers: uniqueWorkers.map((worker) => ({ worker, workerLabel: workerLabel(worker) })),
      startedAt: timeOf(steps[0]),
      lastActivityAt: steps.map(activityOf).sort().at(-1) ?? '',
      stepCount: steps.length,
      artifactTotal: renderedSteps.reduce((total, step) => total + step.artifactTotal, 0),
    }
  })
  return flows.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id, undefined, { numeric: true })).map((flow, index) => ({ ...flow, id: `flow-${index + 1}` }))
}

/**
 * 会话线程时间线：按 threadId 聚合实际工单，只表达时间先后，不推断任务因果。
 * 空 threadId 不合并不同工单，避免把 unknown 当成一条虚假任务链。
 */
export function buildThreadFlows(ticketsValue, options = {}) {
  const tickets = Array.isArray(ticketsValue) ? ticketsValue : Object.values(ticketsValue ?? {})
  const stageById = options.stageById ?? {}
  const groups = new Map()
  for (const ticket of tickets) {
    const hasThread = String(ticket.threadId ?? '').trim() !== ''
    const key = hasThread ? String(ticket.threadId) : `__single__:${ticket.id}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(ticket)
  }
  const timeOf = (ticket) => String(ticket.createdAt ?? ticket.latestReport?.at ?? '')
  const activityOf = (ticket) => String(ticket.latestReport?.at ?? ticket.createdAt ?? '')
  const flows = [...groups.values()].map((members) => {
    const steps = members.sort((a, b) => timeOf(a).localeCompare(timeOf(b)) || a.id.localeCompare(b.id, undefined, { numeric: true }))
    const threadId = String(steps[0]?.threadId ?? '').trim() || `unknown:${steps[0]?.id ?? 'ticket'}`
    const workers = []
    const renderedSteps = []
    for (const ticket of steps) {
      renderedSteps.push(buildStep(ticket, stageById[ticket.id], workers.slice()))
      if (!workers.includes(ticket.worker)) workers.push(ticket.worker)
    }
    const latestTicket = steps.at(-1)
    return {
      threadId,
      title: clipFlowText(latestTicket?.title || steps[0]?.title || '未命名线程', 160),
      threadSummary: clipFlowText(steps.map((ticket) => ticket.title).filter((title, index, all) => all.indexOf(title) === index).join(' / '), 240),
      relation: 'thread-timeline',
      groupRule: '会话线程时间线：同一线程可能包含多个任务，按工单创建时间排序，不代表因果链',
      ticketIds: steps.map((ticket) => ticket.id),
      steps: renderedSteps,
      workers: workers.map((worker) => ({ worker, workerLabel: workerLabel(worker) })),
      startedAt: timeOf(steps[0]),
      lastActivityAt: steps.map(activityOf).sort().at(-1) ?? '',
      stepCount: steps.length,
      artifactTotal: renderedSteps.reduce((total, step) => total + step.artifactTotal, 0),
    }
  })
  return flows.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.threadId.localeCompare(b.threadId)).map((flow, index) => ({ ...flow, id: `thread-${index + 1}` }))
}
