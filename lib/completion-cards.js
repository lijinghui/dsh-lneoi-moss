/**
 * 完成卡片（completion cards）· 只读派生
 *
 * 交付（ready）结果不再投递到主对话；改为在当前会话右侧显示「完成卡片」：
 * 一个任务（工单）一张卡片，摘要「完成了什么」；点击卡片在右侧抽屉展示完整交付结果。
 *
 * 数据来源：open 且阶段为 `person/review` 的工单 + 最新 ready 报告；
 * 产物只从 ready 报告的 summary / findings 中提取真实路径/URL，不根据标题猜测。
 */

import { ticketStage } from './engine.js'
import { extractArtifacts, workerLabel } from './task-flow.js'

const ARTIFACT_LIMIT = 60
const REPORT_HISTORY_LIMIT = 8

function compact(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text
}

/** 卡片上的一行摘要：去掉开头「请主对话审查：」等流程前缀，保留结果本身。 */
export function shortSummary(value, max = 140) {
  let text = compact(value)
  text = text.replace(/^(?:请主对话审查|请主对话验收|请主对话处理)\s*[：:]\s*/, '')
  if (text === '') return '（交付报告未填写摘要）'
  return clip(text, max)
}

function readyReports(ticket) {
  const list = Array.isArray(ticket?.reports) ? ticket.reports.filter((report) => report && report.status === 'ready') : []
  if (list.length === 0 && ticket?.latestReport?.status === 'ready') list.push(ticket.latestReport)
  return list.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? '')))
}

function artifactsOfTicket(ticket, reports) {
  const seen = new Set()
  const output = []
  // 最新交付优先展示；同一路径去重。
  for (const report of [...reports].reverse()) {
    const texts = [report.summary ?? '']
    for (const finding of report.findings ?? []) {
      texts.push(finding.evidence ?? '', finding.route ?? '', finding.detail ?? '', finding.title ?? '')
    }
    for (const text of texts) {
      for (const value of extractArtifacts(text)) {
        const key = value.replace(/\\/g, '/')
        if (seen.has(key)) continue
        seen.add(key)
        output.push({ value, kind: /^https?:\/\//i.test(value) ? 'url' : 'file' })
      }
    }
  }
  return { artifacts: output.slice(0, ARTIFACT_LIMIT), artifactTotal: output.length }
}

/**
 * 派生某个会话的完成卡片。
 * @param {{engine:object, sessionId?:string, limit?:number}} options
 * @returns {{cards:Array<object>, cardCount:number, sessionId:string}}
 */
export function buildCompletionCards({ engine, sessionId = '', limit = 20 } = {}) {
  if (!engine) throw new Error('completion cards require engine')
  const state = typeof engine.state === 'function' ? engine.state() : {}
  const sid = String(sessionId ?? '').trim()
  const max = Math.max(1, Math.min(60, Number(limit) || 20))
  const cards = []

  for (const ticket of Object.values(state.tickets ?? {})) {
    if (!ticket || ticket.ended) continue
    const stage = ticketStage(state, ticket)
    if (!stage.startsWith('person/review')) continue
    const latest = ticket.latestReport
    if (!latest || latest.status !== 'ready') continue
    const origin = String(ticket.originSessionId ?? '').trim()
    const threadId = String(ticket.threadId ?? '')
    // 当前会话：chat:<sessionId> 线程，或 moss_trigger/moss_route 记录的原会话（自定义任务线程）。
    if (sid !== '' && origin !== sid && threadId !== `chat:${sid}`) continue

    const reports = readyReports(ticket)
    const { artifacts, artifactTotal } = artifactsOfTicket(ticket, reports)
    cards.push({
      id: ticket.id,
      title: ticket.title,
      worker: ticket.worker,
      workerLabel: workerLabel(ticket.worker),
      stage,
      readyAt: latest.at ?? '',
      createdAt: ticket.createdAt ?? '',
      summaryShort: shortSummary(latest.summary),
      summaryFull: String(latest.summary ?? ''),
      artifacts,
      artifactTotal,
      reports: reports.slice(-REPORT_HISTORY_LIMIT).reverse().map((report) => ({
        id: report.id ?? '',
        at: report.at ?? '',
        status: report.status,
        summary: String(report.summary ?? ''),
      })),
      reportCount: reports.length,
      threadId,
      originSessionId: origin,
    })
  }

  cards.sort((a, b) => String(b.readyAt).localeCompare(String(a.readyAt)) || String(b.id).localeCompare(String(a.id), undefined, { numeric: true }))
  return { cards: cards.slice(0, max), cardCount: cards.length, sessionId: sid }
}
