/**
 * Super-agent 最小原型 · 工具定义（纯对象，不 import @deepseek-ai/*）
 *
 * Router（主 AI）：moss_trigger（POC 的 Source 入口）/ moss_read / moss_route
 * Worker（需求/计划/前端/验收/Hop/后端）：moss_read / moss_ack / moss_report
 */

import { REPORT_STATUSES, ticketStage } from './engine.js'
import { WORKERS } from './policy.js'

function base(action) {
  return { ok: true, action, summary: '', data: null, error: '' }
}

function output() {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        action: { type: 'string', required: true },
        summary: { type: 'string', required: true },
        data: { type: 'json', required: true },
        error: { type: 'string', required: true },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  }
}

function failed(action, error) {
  const res = base(action)
  res.ok = false
  res.error = String(error)
  res.summary = `Super-agent：${error}`
  return res
}

function ticketLine(t) {
  const report = t.latestReport ? `｜最近报告：${t.latestReport.status} ${String(t.latestReport.summary).slice(0, 80)}` : ''
  const question = t.latestReport?.question ? `｜待回答：${t.latestReport.question}` : ''
  return `- [${t.id}] ${t.stage} ｜${t.worker}｜${t.title}${report}${question}`
}

function makeRead(engine, runtime = {}) {
  return {
    name: 'moss_read',
    description: '读取 Super-agent 工单状态：待主 AI 研判的候选（candidates）、工单（tickets / ticket）、决定记录（decisions）、外发消息（outbox）与总览（overview）。',
    parameters: {
      action: {
        type: 'string',
        enum: ['overview', 'candidates', 'tickets', 'ticket', 'decisions', 'outbox', 'health'],
        description: '要读取的内容，默认 overview。',
      },
      id: { type: 'string', description: 'action="ticket" 时的工单 id。' },
      limit: { type: 'integer', description: '最多返回条数，默认 20。' },
    },
    output: output(),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Super-agent 读取',
      kind: 'read',
      rawInput: { action: args?.action, id: args?.id },
    }),
    async execute(args = {}) {
      const action = String(args.action ?? 'overview')
      const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(200, Number(args.limit))) : 20
      const res = base('moss_read')
      try {
        if (action === 'health') {
          const health = typeof runtime.getHealth === 'function' ? runtime.getHealth() : null
          res.data = { health }
          res.summary = health
            ? [
              'lneoi-moss 健康：',
              `- watchdog passes=${health.passes} launched=${health.launched} skipped=${health.skipped} running=${health.running}`,
              `- lastPassAt=${health.lastPassAt ?? '—'}｜lastError=${health.lastError ?? '无'}`,
              `- tariff pause=${JSON.stringify(health.lastPause ?? null)}`,
              `- 自动派工：显式聊天命中规则自动建单=${health.autoDispatchChat === true ? 'on' : 'off'}`,
              health.notifier
                ? `- attention 提醒：delivered=${health.notifier.delivered ?? 0} skipped=${health.notifier.skipped ?? 0} lastError=${health.notifier.lastError ?? '无'}`
                : '- attention 提醒：未启用',
            ].join('\n')
            : '健康信息不可用（watchdog 未启用）。'
          return res
        }
        if (action === 'candidates') {
          const rows = engine.candidates().slice(0, limit)
          res.data = { candidates: rows }
          res.summary = rows.length
            ? ['等待主 AI 研判的候选：', ...rows.map((c) => `- [${c.triggerId}] ${c.source}｜线程=${c.threadId}｜${c.text}`)].join('\n')
            : '没有候选中待研判的触发。'
          return res
        }
        if (action === 'tickets') {
          const rows = engine.tickets().slice(0, limit)
          res.data = { tickets: rows }
          res.summary = rows.length ? ['工单：', ...rows.map(ticketLine)].join('\n') : '还没有工单。'
          return res
        }
        if (action === 'ticket') {
          const t = engine.ticket(String(args.id ?? ''))
          if (!t) return failed('moss_read', `ticket_not_found:${args.id ?? ''}`)
          const progress = typeof runtime.getWorkerProgress === 'function' ? runtime.getWorkerProgress()[t.id] : null
          res.data = { ticket: t, ...(progress ? { progress } : {}) }
          res.summary = [
            `工单 [${t.id}] ${t.title}`,
            `- 阶段：${t.stage}｜Worker：${t.worker}｜来源：${t.source}｜线程：${t.threadId}`,
            `- 授权：strength=${t.mandate.strength}｜policy=${t.mandate.policyVersion}｜规则=${t.mandate.ruleIds.join(',') || '（无）'}｜撤销=${t.mandate.revokedAt ?? '否'}`,
            t.latestReport ? `- 最近报告：${t.latestReport.status}｜${t.latestReport.summary}${t.latestReport.question ? `｜问题：${t.latestReport.question}` : ''}` : '- 最近报告：（无）',
            progress ? `- 实时进度：${progress.phaseLabel}｜${String(progress.summary).slice(0, 160)}${progress.waitingTool ? `｜等待 ${progress.waitingTool.name} 返回` : ''}${progress.lastActivityAt ? `｜${progress.lastActivityAt}` : ''}` : '',
            `- 输入（follow-up）：${t.inputs.length} 条`,
          ].filter(Boolean).join('\n')
          return res
        }
        if (action === 'decisions') {
          const rows = engine.decisions().slice(-limit)
          res.data = { decisions: rows }
          res.summary = rows.length
            ? ['最近决定：', ...rows.map((d) => `- [${d.id}] ${d.outcome}｜${d.strength ?? ''}｜${d.reason ?? ''}${d.wouldAccept ? '（would accept）' : ''}${d.ticketId ? `｜工单=${d.ticketId}` : ''}`)].join('\n')
            : '没有决定记录。'
          return res
        }
        if (action === 'outbox') {
          const rows = engine.outbox().slice(-limit)
          res.data = { outbox: rows }
          res.summary = rows.length
            ? ['外发消息：', ...rows.map((m) => `- [${m.id}] ${m.kind}｜${m.text}`)].join('\n')
            : '没有外发消息。'
          return res
        }
        if (action === 'overview') {
          const o = engine.overview()
          res.data = o
          res.summary = [
            `Super-agent 总览（mode=${o.mode}｜policy=${o.policyVersion}）`,
            `- triggers=${o.counts.triggers}｜candidates=${o.counts.candidates}｜tickets=${o.counts.tickets}（open ${o.counts.openTickets}）｜decisions=${o.counts.decisions}｜outbox=${o.counts.outbox}`,
            o.waitingForHuman.length
              ? ['需要人工处理：', ...o.waitingForHuman.map((t) => `- [${t.id}] ${t.stage}｜${t.worker}｜${t.title}｜${t.report}`)].join('\n')
              : '目前没有需要人工处理的工单。',
          ].join('\n')
          return res
        }
        return failed('moss_read', `unknown_action:${action}`)
      } catch (error) {
        return failed('moss_read', error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function makeRoute(engine) {
  return {
    name: 'moss_route',
    description: '主 AI（Router）对候选用一个批量调用做决定：accept（接单→建工单并派给指定 Worker）、ignore（忽略）、stop（停止某个工单）。每条决定独立处理；observe 模式下推断型候选不会出现在候选中，也不会被 accept。accept 可带 parentTicketId 创建修复工单（验收发现缺陷后，用户明确要求修复时使用，受 maxFixRounds 限制）。',
    parameters: {
      decisions: {
        type: 'array',
        required: true,
        description: '决定列表：{action:"accept", triggerId, worker?, title?, parentTicketId?} / {action:"ignore", triggerId, reason?} / {action:"stop", ticketId, reason?}',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['accept', 'ignore', 'stop'], required: true },
            triggerId: { type: 'string', description: 'accept / ignore 用。' },
            ticketId: { type: 'string', description: 'stop 用。' },
            worker: { type: 'string', enum: WORKERS, description: 'accept 时可指定 Worker；缺省按触发文本匹配规则，再退回 frontend。' },
            title: { type: 'string', description: 'accept 时可指定工单标题。' },
            parentTicketId: { type: 'string', description: 'accept 时可选：作为某个验收工单的修复单，建立父子关联并计入修复轮次。' },
            reason: { type: 'string', description: 'ignore / stop 的原因。' },
          },
        },
      },
    },
    output: output(),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Super-agent 路由',
      kind: 'other',
      rawInput: { count: args?.decisions?.length ?? 0 },
    }),
    async execute(args = {}) {
      const res = base('moss_route')
      try {
        if (!Array.isArray(args.decisions)) return failed('moss_route', 'decisions 必须是数组')
        const out = engine.route(args.decisions)
        res.data = out
        res.summary = out.results.length
          ? ['路由结果：', ...out.results.map((r) => {
            if (r.refused) return `- 被拒绝：${r.reason}`
            if (r.kind === 'accept') return `- 已接单：${r.ticketId}（${r.worker}，${r.stage}）`
            if (r.kind === 'ignore') return `- 已忽略：${r.triggerId}（${r.reason}）`
            if (r.kind === 'stop') return `- 已停止：${r.ticketId}`
            return `- ${JSON.stringify(r)}`
          })].join('\n')
          : '没有执行任何决定。'
        return res
      } catch (error) {
        return failed('moss_route', error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function makeTrigger(engine) {
  return {
    name: 'moss_trigger',
    description: '手动补录一条触发（一般不需要：当前对话、待办、定时、工作群已由 Source 自动记录）。chat 与 @ 是明确请求，进入候选取；todo / schedule 走 Policy 的 observe 或 auto 规则。同一 id 重复提交只会存一次；同一 threadId 上的人类消息在工单等人处理（person/*）或文本显式写了工单 id（如 tkt-3）时作为该工单的 follow-up；否则是新候选。',
    parameters: {
      source: { type: 'string', required: true, enum: ['chat', 'group', 'todo', 'schedule'], description: '触发来源。' },
      threadId: { type: 'string', required: true, description: '来源线程 / 会话 / 待办条目的唯一标识。' },
      text: { type: 'string', required: true, description: '触发文本（用户原话或待办/定时任务内容）。' },
      actor: { type: 'string', description: '发送者身份；默认 chat/group 为 user，todo/schedule 为 system。' },
      addressed: { type: 'boolean', description: '是否明确 @ 主 AI；chat 默认 true，group 默认 false。' },
      id: { type: 'string', description: '可选幂等键（外部事件 id）。' },
    },
    output: output(),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Super-agent 触发',
      kind: 'read',
      rawInput: { source: args?.source, threadId: args?.threadId },
    }),
    async execute(args = {}) {
      const res = base('moss_trigger')
      try {
        const result = engine.receive({
          id: args.id,
          source: args.source,
          threadId: args.threadId,
          text: args.text,
          actor: args.actor,
          addressed: args.addressed,
        })
        res.data = result
        res.summary = [
          `已记录触发 ${result.triggerId}（${result.stored}）`,
          `- 去向：${result.outcome ?? (result.followUp ? 'followUp' : result.resumed ? 'resumed' : 'unknown')}`,
          result.ticketId ? `- 工单：${result.ticketId}${result.resumed ? '（已恢复）' : ''}${result.stage ? `｜阶段：${result.stage}` : ''}` : '',
          result.reason ? `- 原因：${result.reason}` : '',
          result.ruleIds?.length ? `- 命中规则：${result.ruleIds.join(', ')}` : '',
        ].filter(Boolean).join('\n')
        return res
      } catch (error) {
        return failed('moss_trigger', error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function makeReport(engine) {
  return {
    name: 'moss_report',
    description: 'Worker（需求 / 计划 / 前端 / 验收 / Hop / 后端）向工单报告进展或结果：progress 继续中、waiting 暂时无事、ready 交付待验收、blocked 受阻、failed 失败、dropped 无需处理。需要人回答的问题放在 question（会被转成待人工处理）。验收发现缺陷时，在 status="ready" 的同时用 findings 结构化上报（每条带 owner：frontend / backend / hop），observe 下只会记录 would accept，auto 或用户明确要求修复才会派修复单。需求/计划 Worker ready 时请在 summary 明确写「请主对话审查」与产物路径。',
    parameters: {
      ticketId: { type: 'string', required: true, description: '工单 id。' },
      status: { type: 'string', required: true, enum: REPORT_STATUSES, description: '报告状态。' },
      summary: { type: 'string', required: true, description: '一句话进展或结果。' },
      question: { type: 'string', description: '需要用户回答的具体问题（blocked / failed 时用）。' },
      findings: {
        type: 'array',
        description: '验收发现的缺陷列表（仅验收助手使用；ready 时随报告提交）。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '稳定标识（同缺陷多轮复验用同一个 id 便于去重）。' },
            title: { type: 'string', required: true, description: '一句话缺陷标题。' },
            detail: { type: 'string', description: '复现步骤 / 期望与实际。' },
            owner: { type: 'string', enum: WORKERS, description: '建议修复者：页面/组件→frontend；接口/SQL/菜单→backend；管道/工作流→hop。' },
            evidence: { type: 'string', description: '截图路径、报告路径或日志位置。' },
            route: { type: 'string', description: '页面路由 / 接口路径。' },
            severity: { type: 'string', description: '严重程度（可选）。' },
          },
        },
      },
    },
    output: output(),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Super-agent 报告',
      kind: 'other',
      rawInput: { ticketId: args?.ticketId, status: args?.status },
    }),
    async execute(args = {}) {
      const res = base('moss_report')
      try {
        const result = engine.report(String(args.ticketId ?? ''), {
          status: args.status,
          summary: args.summary,
          question: args.question,
          findings: args.findings,
        })
        if (!result.ok) return failed('moss_report', result.error)
        res.data = result
        res.summary = `报告已记录：${result.ticketId} → ${result.status}（当前阶段 ${result.stage}${result.findings ? `，缺陷 ${result.findings} 条` : ''}）`
        return res
      } catch (error) {
        return failed('moss_report', error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function makeAck(engine) {
  return {
    name: 'moss_ack',
    description: 'Worker 确认已收到工单的 Assignment。',
    parameters: {
      ticketId: { type: 'string', required: true, description: '工单 id。' },
    },
    output: output(),
    presentCall: (args) => ({
      card: 'generic',
      title: 'Super-agent 确认',
      kind: 'other',
      rawInput: { ticketId: args?.ticketId },
    }),
    async execute(args = {}) {
      const res = base('moss_ack')
      try {
        const result = engine.ack(String(args.ticketId ?? ''))
        if (!result.ok) return failed('moss_ack', result.error)
        res.data = result
        res.summary = `已确认工单 ${result.ticketId}`
        return res
      } catch (error) {
        return failed('moss_ack', error instanceof Error ? error.message : String(error))
      }
    },
  }
}

/** 返回 lneoi-moss 的全部工具定义。 */
export function mossTools(engine, runtime = {}) {
  return [
    makeRead(engine, runtime),
    makeRoute(engine),
    makeTrigger(engine),
    makeReport(engine),
    makeAck(engine),
  ]
}

export { ticketStage }
