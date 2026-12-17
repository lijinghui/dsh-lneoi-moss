/**
 * lneoi-moss · 可观测面板（HTTP 页面 + JSON 接口）
 *
 *   GET /plugins/lneoi-moss/      HTML 面板（每 4s 自动刷新）
 *   GET /plugins/lneoi-moss/data  JSON 数据：overview / tickets / decisions / triggers / outbox / health
 *
 * 与 dsh-rule-hub 的做法一致：只注册 exact 路由，不改 DSH 自带页面。
 * 数据直接来自 Engine 的只读查询与插件健康快照，不持有第二份状态。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import { buildWorkModeGraph, edgeGeometry } from './graph.js'
import { buildTaskFlows, buildThreadFlows, clipFlowText, workerLabel } from './task-flow.js'
import { buildCompletionCards } from './completion-cards.js'

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** 排除 generatedAt 的稳定内容指纹；数据未变化时客户端不做 DOM 重绘。 */
export function panelDataRevision(data) {
  const { generatedAt, ...stable } = data
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16)
}

export function buildPanelData({ engine, getHealth, getWorkerProgress, limit = 50 } = {}) {
  if (!engine) throw new Error('panel requires engine')
  const overview = engine.overview()
  const state = typeof engine.state === 'function' ? engine.state() : {}
  const tickets = engine.tickets()
  let rawProgress = {}
  if (typeof getWorkerProgress === 'function') {
    try { rawProgress = getWorkerProgress() ?? {} } catch { rawProgress = {} }
  }
  const workerProgress = Object.fromEntries(tickets
    .filter((ticket) => !String(ticket.stage).startsWith('ended/') && ticket.worker && rawProgress[ticket.id])
    .map((ticket) => [ticket.id, { ...rawProgress[ticket.id], latestReport: ticket.latestReport }]))
  const triggers = Object.values(state.triggers ?? {})
    .slice(-limit)
    .map((t) => ({
      id: t.id,
      source: t.source,
      kind: t.kind,
      actor: t.actor,
      addressed: t.addressed,
      text: String(t.text ?? '').slice(0, 300),
      disposition: t.disposition ?? null,
      at: t.at,
    }))
  return {
    generatedAt: new Date().toISOString(),
    mode: overview.mode,
    policyVersion: overview.policyVersion,
    maxFixRounds: overview.maxFixRounds,
    workers: overview.workers,
    counts: overview.counts,
    waitingForHuman: overview.waitingForHuman,
    tickets,
    workerProgress,
    taskFlows: buildTaskFlows(state.tickets, { stageById: Object.fromEntries(tickets.map((ticket) => [ticket.id, ticket.stage])) }),
    threadFlows: buildThreadFlows(state.tickets, { stageById: Object.fromEntries(tickets.map((ticket) => [ticket.id, ticket.stage])) }),
    decisions: engine.decisions().slice(-limit),
    outbox: engine.outbox().slice(-limit),
    triggers,
    health: typeof getHealth === 'function' ? getHealth() : null,
  }
}

function table(headers, rows, className = '') {
  if (!rows.length) return '<div class="table-empty"><span>∅</span>暂无记录</div>'
  return `<div class="table-scroll"><table class="data-table ${escapeHtml(className)}"><thead><tr>${headers.map((h) => `<th scope="col">${escapeHtml(h)}</th>`).join('')}</tr></thead>`
    + `<tbody>${rows.map((row) => `<tr>${row.map((cell, index) => `<td data-label="${escapeHtml(headers[index])}">${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}

export function renderPanelHtml(data) {
  const c = data.counts ?? {}
  const panelRevision = panelDataRevision(data)
  const generatedAtText = (() => {
    const d = new Date(data.generatedAt)
    return Number.isNaN(d.getTime()) ? String(data.generatedAt) : d.toLocaleString('zh-CN', { hour12: false })
  })()
  const metrics = [
    { label: '开放工单', en: 'OPEN TICKETS', value: c.openTickets ?? 0, tone: 'indigo', hint: '当前流转中' },
    { label: '等待人工', en: 'HUMAN ATTENTION', value: c.waitingForHuman ?? 0, tone: (c.waitingForHuman ?? 0) > 0 ? 'amber' : 'green', hint: '审查 / 回答' },
    { label: '待派工', en: 'PENDING ASSIGNMENT', value: c.pendingAssignments ?? 0, tone: 'cyan', hint: 'Assignment 队列' },
    { label: '候选触发', en: 'CANDIDATES', value: c.candidates ?? 0, tone: 'violet', hint: '等待 Router 研判' },
  ]
  const statCards = metrics.map((item) => `
    <article class="stat-card tone-${item.tone}">
      <div class="stat-top"><span>${escapeHtml(item.en)}</span><i></i></div>
      <div class="stat-value">${escapeHtml(item.value)}</div>
      <div class="stat-bottom"><span>${escapeHtml(item.label)}</span><span>${escapeHtml(item.hint)}</span></div>
    </article>`).join('')
  const telemetry = [
    ['TRIGGERS', c.triggers ?? 0],
    ['TOTAL TICKETS', c.tickets ?? 0],
    ['DECISIONS', c.decisions ?? 0],
    ['OUTBOX', c.outbox ?? 0],
    ['MAX FIX ROUNDS', data.maxFixRounds ?? 0],
  ].map(([label, value]) => `<span class="telemetry-item"><b>${escapeHtml(value)}</b>${escapeHtml(label)}</span>`).join('')

  const waitingItems = data.waitingForHuman ?? []
  const waitingCount = waitingItems.length
  const longText = (value, max = 220, key = '') => {
    const raw = String(value ?? '')
    if (raw.length <= max) return `<p>${escapeHtml(raw)}</p>`
    return `<div class="long-copy"><p class="long-preview">${escapeHtml(clipFlowText(raw, max))}</p><details data-long-key="${escapeHtml(key)}"><summary>展开完整内容</summary><p>${escapeHtml(raw)}</p></details></div>`
  }
  const waiting = waitingCount
    ? `<div class="attention-grid">${waitingItems.map((t) => `
      <article class="attention-card">
        <div class="attention-top"><span class="record-id">${escapeHtml(t.id)}</span><span class="pill warning">等待人工</span></div>
        <div class="attention-tags"><span class="pill">${escapeHtml(t.stage)}</span><span class="pill worker" title="${escapeHtml(t.worker)}">${escapeHtml(workerLabel(t.worker))}</span></div>
        <h3>${escapeHtml(t.title)}</h3>
        ${longText(t.report ?? '', 220, t.id)}
        <div class="attention-foot"><span>REVIEW REQUIRED</span><span>只读 · 请在主对话处理</span></div>
      </article>`).join('')}</div>`
    : '<div class="empty-state"><span class="empty-icon">✓</span><div><strong>人工队列已清空</strong><p>目前没有需要人工处理的工单。</p></div></div>'

  const flowByTicket = {}
  for (const flow of data.taskFlows ?? []) {
    flow.steps.forEach((step, index) => {
      flowByTicket[step.ticketId] = {
        flowId: flow.id,
        chain: flow.steps.slice(0, index + 1).map((item) => item.workerLabel).filter((label, i, all) => i === 0 || all[i - 1] !== label).join(' → '),
        stepCount: flow.stepCount,
      }
    })
  }
  const ticketRows = (data.tickets ?? []).map((t) => [
    t.id,
    t.title,
    `${workerLabel(t.worker)}${t.worker ? ` (${t.worker})` : ''}`,
    t.kind,
    t.stage,
    t.parentTicketId ?? '',
    (t.waitingOn ?? []).join(', '),
    t.fixRound ?? 0,
    t.latestReport ? `${t.latestReport.status}: ${t.latestReport.summary}` : '',
    flowByTicket[t.id]?.chain ?? '—',
  ])
  const decisionRows = (data.decisions ?? []).slice().reverse().map((d) => [
    d.id,
    d.outcome,
    d.wouldAccept ? 'would accept' : '',
    d.reason ?? '',
    (d.ruleIds ?? []).join(', '),
    d.ticketId ?? '',
    d.triggerId ?? d.at ?? '',
  ])
  const triggerRows = (data.triggers ?? []).slice().reverse().map((t) => [
    t.id,
    t.source,
    t.kind,
    t.addressed ? '@' : '',
    t.disposition?.status ?? '',
    t.disposition?.reason ?? '',
    t.text,
  ])
  const outboxRows = (data.outbox ?? []).slice().reverse().map((m) => [
    m.id,
    m.kind,
    m.ticketId ?? '',
    m.text,
  ])
  const health = data.health ?? {}
  const healthStats = [
    ['WATCHDOG', health.running ? 'RUNNING' : 'IDLE', health.running ? 'green' : 'slate'],
    ['峰谷阶段', health.lastPause?.phase ?? '—', 'cyan'],
    ['执行闸门', health.lastPause?.paused ? 'PAUSED' : 'READY', health.lastPause?.paused ? 'rose' : 'green'],
    ['WORKER 会话', Object.keys(health.workers ?? {}).length, 'indigo'],
    ['WATCHDOG PASSES', health.passes ?? 0, 'slate'],
    ['LAUNCHED / SKIPPED', `${health.launched ?? 0} / ${health.skipped ?? 0}`, 'slate'],
  ].map(([label, value, tone]) => `<div class="health-stat"><span>${escapeHtml(label)}</span><strong class="text-${escapeHtml(tone)}">${escapeHtml(value)}</strong></div>`).join('')
  const healthError = health.lastError
    ? `<div class="health-error"><strong>LAST ERROR</strong><span>${escapeHtml(health.lastError)}</span></div>`
    : ''

  const ticketById = Object.fromEntries((data.tickets ?? []).map((ticket) => [ticket.id, ticket]))
  const ageOf = (value) => {
    const ms = Date.parse(value ?? '')
    if (!Number.isFinite(ms)) return '暂无活动时间'
    const seconds = Math.max(0, Math.floor((Date.parse(data.generatedAt) - ms) / 1000))
    if (seconds < 60) return `${seconds} 秒前`
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
    return `${Math.floor(seconds / 3600)} 小时前`
  }
  const progressCards = Object.entries(data.workerProgress ?? {}).map(([ticketId, progress]) => {
    const ticket = ticketById[ticketId] ?? { id: ticketId, title: ticketId, worker: progress.worker ?? '' }
    return `
      <article class="progress-card${progress.available === false ? ' unavailable' : ''}">
        <div class="progress-top"><span class="record-id">${escapeHtml(ticketId)}</span><span class="pill worker" title="${escapeHtml(ticket.worker)}">${escapeHtml(workerLabel(ticket.worker))}</span><span class="pill progress-phase">${escapeHtml(progress.phaseLabel || '实时进度')}</span></div>
        <h3>${escapeHtml(ticket.title)}</h3>
        <div class="progress-action"><span>最近动作</span><strong>${escapeHtml(progress.summary || '等待 Worker 开始')}</strong></div>
        ${progress.waitingTool ? `<div class="waiting-tool">等待 ${escapeHtml(progress.waitingTool.name)} 返回…</div>` : ''}
        ${progress.assistant ? `<div class="progress-assistant">${escapeHtml(progress.assistant)}</div>` : ''}
        <div class="progress-foot"><span title="${escapeHtml(progress.lastActivityAt || '')}">${escapeHtml(ageOf(progress.lastActivityAt))}</span>${progress.latestReport ? `<details class="long-copy" data-long-key="${escapeHtml(ticketId)}"><summary>最近报告：${escapeHtml(progress.latestReport.status)} · ${escapeHtml(clipFlowText(progress.latestReport.summary, 110))}</summary><p>${escapeHtml(progress.latestReport.summary)}</p></details>` : '<span>尚无 Worker 主动报告</span>'}</div>
      </article>`
  }).join('')

  const renderFlowCards = (flows, viewPrefix) => flows.map((flow) => `
    <article class="task-flow ${flow.steps.length === 1 ? 'is-single' : 'is-multi'}" id="${escapeHtml(viewPrefix)}-${escapeHtml(flow.id)}" data-tickets=" ${escapeHtml(flow.ticketIds.join(' '))} " data-count="${flow.steps.length}">
      <header class="flow-header"><div><div class="flow-kicker">${escapeHtml(flow.relation)}</div><h3>${escapeHtml(flow.title)}</h3><div class="flow-thread" title="${escapeHtml(flow.threadId)}">${escapeHtml(flow.threadId)}</div></div><span class="pill">${escapeHtml(flow.groupRule)}</span></header>
      <div class="flow-steps">${flow.steps.map((step, index) => `
        ${index > 0 ? '<div class="flow-arrow" aria-hidden="true">→</div>' : ''}
        <section class="flow-step" id="${escapeHtml(viewPrefix)}-step-${escapeHtml(step.ticketId)}" data-worker="${escapeHtml(step.worker)}">
          <div class="flow-node-head"><span class="flow-node-index">${String(index + 1).padStart(2, '0')}</span><strong>${escapeHtml(step.workerLabel)}</strong><span class="flow-node-status">${escapeHtml(step.status)}</span></div>
          <div class="flow-node-meta"><span class="record-id">${escapeHtml(step.ticketId)}</span><span>${escapeHtml(step.time || '时间未知')}</span></div>
          <div class="flow-node-worker-slug">${escapeHtml(step.worker)} · ${escapeHtml(step.assignmentCount)} 次执行 · ${escapeHtml(step.reportCount)} 份报告</div>
          <div class="flow-previous">前置：${step.previousWorkers.length ? escapeHtml(step.previousWorkers.map((item) => item.workerLabel).join(' → ')) : '任务起点'}</div>
          <div class="flow-artifacts"><span>返回产物</span><div>${step.artifacts.length ? step.artifacts.map((artifact) => artifact.kind === 'url'
            ? `<a class="artifact-chip" href="${escapeHtml(artifact.value)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(artifact.value)}">${escapeHtml(clipFlowText(artifact.value, 58))}</a>`
            : `<code class="artifact-chip" title="${escapeHtml(artifact.value)}">${escapeHtml(clipFlowText(artifact.value, 58))}</code>`).join('') : '<em>未见文件产物</em>'}</div>${step.artifactsTruncated ? `<small>仅显示前 12 项，共 ${escapeHtml(step.artifactTotal)} 项</small>` : ''}</div>
          <details class="flow-report" data-long-key="${escapeHtml(viewPrefix)}-${escapeHtml(step.ticketId)}"><summary>报告摘要与交付说明</summary><p>${escapeHtml(step.fullSummary)}</p>${step.reports.length ? `<div class="flow-report-list">${step.reports.map((report) => `<div><b>${escapeHtml(report.status)}</b><span>${escapeHtml(report.at)}</span><p>${escapeHtml(report.summary)}</p></div>`).join('')}</div>` : '<p>尚无报告。</p>'}</details>
        </section>`).join('')}</div>
    </article>`).join('')
  const flowCards = renderFlowCards(data.taskFlows ?? [], 'task')
  const threadFlowCards = renderFlowCards(data.threadFlows ?? [], 'thread')
  const flowTicketOptions = (data.taskFlows ?? []).flatMap((flow) => flow.steps).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).map((step) => `<option value="${escapeHtml(step.ticketId)}">${escapeHtml(step.ticketId)} · ${escapeHtml(step.workerLabel)} · ${escapeHtml(clipFlowText(step.title, 54))}</option>`).join('')

  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>lneoi-moss · Control Tower</title>
<style>
  :root {
    color-scheme:dark;
    --bg:#080b11; --surface:#10161f; --surface-2:#131c29; --surface-3:#182334; --canvas:#0b111a;
    --text:#edf2fb; --muted:#97a4ba; --faint:#65728a; --line:#243044; --line-strong:#34435b;
    --indigo:#818cf8; --cyan:#22d3ee; --green:#34d399; --amber:#fbbf24; --rose:#fb7185; --violet:#c4b5fd;
    --row-hover:rgba(129,140,248,.05); --shadow:0 20px 55px rgba(0,0,0,.28);
    --aura-a:rgba(99,102,241,.13); --aura-b:rgba(6,182,212,.07);
  }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px 26px 42px; color:var(--text); background:radial-gradient(1000px 460px at 0% 0%,var(--aura-a),transparent 65%),radial-gradient(800px 420px at 100% 0%,var(--aura-b),transparent 62%),var(--bg); font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; font-variant-numeric:tabular-nums; }
  a { color:var(--indigo); }
  a:focus-visible { outline:2px solid var(--indigo); outline-offset:3px; }
  .app-shell { max-width:1960px; margin:0 auto; }
  .topbar { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:20px; }
  .brand { display:flex; align-items:flex-start; gap:14px; }
  .brand-mark { width:42px; height:42px; flex:0 0 auto; display:grid; grid-template-columns:repeat(2,1fr); gap:4px; padding:8px; color:#0b1020; background:var(--indigo); border-radius:13px; box-shadow:0 5px 20px rgba(99,102,241,.24); transform:rotate(-4deg); }
  .brand-mark i { border:1.5px solid currentColor; border-radius:3px; }
  .brand-mark i:nth-child(2),.brand-mark i:nth-child(3) { background:currentColor; }
  .eyebrow { color:var(--muted); font-size:11px; font-weight:750; letter-spacing:.17em; }
  h1 { margin:3px 0 0; font-size:32px; line-height:1.2; letter-spacing:-.03em; }
  .brand-sub { margin:6px 0 0; color:var(--muted); font-size:13px; }
  .readonly { display:inline-flex; align-items:center; margin-left:8px; padding:2px 6px; color:var(--green); background:rgba(52,211,153,.07); border:1px solid rgba(52,211,153,.22); border-radius:5px; font-size:11px; font-weight:700; letter-spacing:.08em; vertical-align:middle; }
  .top-actions { display:flex; align-items:center; gap:8px; padding-top:5px; }
  .btn { display:inline-flex; align-items:center; justify-content:center; min-height:40px; padding:8px 15px; color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:9px; font-size:12.5px; font-weight:600; text-decoration:none; transition:border-color .16s,transform .16s; }
  .btn:hover { border-color:var(--indigo); transform:translateY(-1px); }
  .btn.primary { color:#0b1020; background:var(--indigo); border-color:var(--indigo); }
  .status-deck { display:grid; grid-template-columns:minmax(280px,1.08fr) repeat(4,minmax(180px,.68fr)); gap:12px; }
  .mode-card,.stat-card { position:relative; min-height:166px; overflow:hidden; background:linear-gradient(145deg,var(--surface-2),var(--surface)); border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow); }
  .mode-card { display:flex; flex-direction:column; justify-content:space-between; padding:18px 20px; border-color:rgba(129,140,248,.35); }
  .mode-card:after { content:""; position:absolute; width:170px; height:170px; right:-70px; top:-85px; border:1px solid rgba(129,140,248,.17); border-radius:50%; box-shadow:0 0 0 28px rgba(129,140,248,.035),0 0 0 56px rgba(129,140,248,.025); pointer-events:none; }
  .mode-label { color:var(--indigo); font-size:11px; font-weight:800; letter-spacing:.15em; }
  .mode-value { margin:4px 0 1px; font-size:38px; font-weight:720; line-height:1.1; letter-spacing:-.035em; text-transform:uppercase; }
  .mode-policy { color:var(--muted); font:11.5px ui-monospace,SFMono-Regular,Consolas,monospace; }
  .mode-foot { display:flex; align-items:center; gap:7px; color:var(--muted); font-size:12px; }
  .live-dot { width:6px; height:6px; background:var(--green); border-radius:50%; box-shadow:0 0 0 4px rgba(52,211,153,.09); animation:live-pulse 2.4s ease-in-out infinite; }
  .stat-card { padding:15px 16px; }
  .stat-card:before { content:""; position:absolute; left:16px; right:16px; top:0; height:2px; background:var(--tone); opacity:.7; }
  .tone-indigo { --tone:var(--indigo); }
  .tone-amber { --tone:var(--amber); }
  .tone-green { --tone:var(--green); }
  .tone-cyan { --tone:var(--cyan); }
  .tone-violet { --tone:var(--violet); }
  .stat-top { display:flex; align-items:center; justify-content:space-between; gap:8px; color:var(--faint); font-size:11px; font-weight:700; letter-spacing:.08em; }
  .stat-top i { width:5px; height:5px; background:var(--tone); border-radius:50%; box-shadow:0 0 8px var(--tone); }
  .stat-value { margin:11px 0 10px; color:var(--text); font-size:42px; font-weight:680; line-height:1; letter-spacing:-.04em; }
  .stat-bottom { display:flex; flex-direction:column; gap:2px; color:var(--muted); font-size:13px; }
  .stat-bottom span:last-child { color:var(--faint); font-size:11px; }
  .telemetry-bar { display:flex; align-items:center; flex-wrap:wrap; gap:8px 20px; margin:13px 0 16px; padding:10px 13px; color:var(--faint); background:rgba(16,22,31,.7); border:1px solid var(--line); border-radius:11px; font-size:11px; letter-spacing:.05em; }
  .telemetry-item { display:inline-flex; align-items:center; gap:6px; }
  .telemetry-item b { color:var(--muted); font-size:12px; }
  .section-nav { position:sticky; top:0; z-index:20; display:flex; align-items:center; gap:5px; margin:0 0 15px; padding:7px 9px; overflow-x:auto; color:var(--faint); background:rgba(8,11,17,.88); border:1px solid var(--line); border-radius:11px; backdrop-filter:blur(16px); font-size:11px; scrollbar-width:thin; }
  .section-nav > span { padding:0 7px; color:var(--indigo); font-size:10px; font-weight:750; letter-spacing:.13em; }
  .section-nav a { flex:0 0 auto; padding:4px 8px; color:var(--muted); border-radius:6px; text-decoration:none; white-space:nowrap; }
  .section-nav a:hover { color:var(--text); background:var(--surface-3); }
  .refresh { display:inline-flex; align-items:center; gap:7px; margin-left:auto; color:var(--muted); letter-spacing:0; }
  .refresh-status { display:inline-flex; align-items:center; gap:5px; }
  .refresh-status[data-tone="pending"] { color:var(--amber); }
  .refresh-status[data-tone="error"] { color:var(--rose); }
  .refresh-button,.refresh-pending { padding:3px 8px; color:var(--muted); background:var(--surface-3); border:1px solid var(--line-strong); border-radius:6px; font:11px ui-sans-serif,system-ui,sans-serif; cursor:pointer; white-space:nowrap; }
  .refresh-button:hover { color:var(--text); border-color:var(--indigo); }
  .refresh-pending { color:var(--amber); background:rgba(251,191,36,.08); border-color:rgba(251,191,36,.28); }
  .refresh-pending[hidden] { display:none !important; }
  .refresh-track { width:38px; height:3px; overflow:hidden; background:var(--line); border-radius:99px; }
  .refresh-track i { display:block; width:100%; height:100%; background:var(--indigo); transform-origin:left; animation:refresh-progress 4s linear infinite; }
  .dashboard { display:grid; grid-template-columns:repeat(12,minmax(0,1fr)); gap:14px; }
  .panel { min-width:0; overflow:hidden; background:var(--surface); border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow); }
  .span-12 { grid-column:span 12; }
  .span-7 { grid-column:span 7; }
  .span-5 { grid-column:span 5; }
  .panel-head { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; padding:16px 18px; border-bottom:1px solid var(--line); background:rgba(19,28,41,.52); }
  .panel-heading { display:flex; align-items:flex-start; gap:10px; }
  .panel-index { margin-top:3px; color:var(--indigo); font:11px ui-monospace,SFMono-Regular,Consolas,monospace; }
  .panel-title { margin:0; color:var(--text); font-size:17px; font-weight:680; }
  .panel-sub { margin-top:4px; color:var(--faint); font-size:12px; }
  .count-pill { flex:0 0 auto; padding:3px 9px; color:var(--muted); background:var(--surface-3); border:1px solid var(--line-strong); border-radius:999px; font-size:11px; }
  .panel-body { padding:17px 18px; }
  .attention-panel { border-color:rgba(251,191,36,.20); }
  .attention-panel .panel-index { color:var(--amber); }
  .attention-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(310px,1fr)); gap:10px; }
  .attention-card { position:relative; padding:13px 14px 11px; background:linear-gradient(135deg,rgba(251,191,36,.055),var(--surface-2)); border:1px solid rgba(251,191,36,.25); border-left:3px solid var(--amber); border-radius:11px; }
  .attention-top,.attention-tags,.attention-foot { display:flex; align-items:center; flex-wrap:wrap; gap:7px; }
  .attention-top { justify-content:space-between; }
  .record-id { color:var(--cyan); font:12px ui-monospace,SFMono-Regular,Consolas,monospace; }
  .attention-tags { margin-top:8px; }
  .pill { display:inline-flex; padding:3px 7px; color:var(--muted); background:var(--surface-3); border:1px solid var(--line); border-radius:5px; font-size:11px; }
  .pill.warning { color:var(--amber); background:rgba(251,191,36,.07); border-color:rgba(251,191,36,.23); }
  .pill.worker { color:var(--violet); }
  .attention-card h3 { margin:11px 0 5px; color:var(--text); font-size:15px; font-weight:650; }
  .attention-card p { min-height:38px; margin:0; color:var(--muted); font-size:13px; line-height:1.65; white-space:pre-wrap; }
  .attention-foot { justify-content:space-between; margin-top:11px; padding-top:9px; color:var(--faint); border-top:1px solid rgba(251,191,36,.12); font-size:11px; }
  .attention-foot span:first-child { color:var(--amber); letter-spacing:.11em; }
  .empty-state { display:flex; align-items:center; justify-content:center; gap:12px; min-height:92px; color:var(--muted); }
  .empty-icon { width:34px; height:34px; display:flex; align-items:center; justify-content:center; color:var(--green); background:rgba(52,211,153,.07); border:1px solid rgba(52,211,153,.22); border-radius:50%; }
  .empty-state strong { color:var(--text); font-size:13px; }
  .empty-state p { margin:3px 0 0; color:var(--faint); font-size:12px; }
  .live-progress-panel { border-color:rgba(34,211,238,.22); }
  .live-progress-panel .panel-index { color:var(--cyan); }
  .progress-grid, .panel-body:has(> .progress-card) { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:12px; }
  .progress-card { min-width:0; padding:13px 14px 11px; background:linear-gradient(145deg,rgba(34,211,238,.045),var(--surface-2)); border:1px solid rgba(34,211,238,.20); border-radius:11px; }
  .progress-card.unavailable { border-color:var(--line); opacity:.82; }
  .progress-top { display:flex; align-items:center; flex-wrap:wrap; gap:7px; }
  .progress-phase { margin-left:auto; color:var(--cyan); border-color:rgba(34,211,238,.28); }
  .progress-card h3 { margin:10px 0 9px; color:var(--text); font-size:14px; font-weight:650; }
  .progress-action { display:flex; flex-direction:column; gap:4px; }
  .progress-action span { color:var(--faint); font-size:11px; }
  .progress-action strong { color:var(--text); font-size:13px; font-weight:550; line-height:1.55; word-break:break-word; }
  .waiting-tool { display:inline-flex; margin-top:9px; padding:3px 7px; color:var(--amber); background:rgba(251,191,36,.07); border:1px solid rgba(251,191,36,.20); border-radius:6px; font-size:11px; }
  .progress-assistant { margin-top:10px; padding:9px 10px; color:var(--muted); background:var(--canvas); border-left:2px solid var(--cyan); border-radius:0 7px 7px 0; font-size:12px; line-height:1.65; white-space:pre-wrap; word-break:break-word; }
  .progress-foot { display:flex; flex-direction:column; gap:4px; margin-top:11px; padding-top:8px; color:var(--faint); border-top:1px solid var(--line); font-size:11px; line-height:1.55; }
  .flow-toolbar { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:11px 17px; color:var(--faint); background:rgba(19,28,41,.32); border-bottom:1px solid var(--line); font-size:11px; }
  .flow-toolbar label { color:var(--muted); font-weight:650; }
  .flow-toolbar select { max-width:min(680px,100%); padding:7px 10px; color:var(--text); background:var(--canvas); border:1px solid var(--line-strong); border-radius:8px; font:11px ui-sans-serif,system-ui,sans-serif; }
  .flow-view-tabs { display:inline-flex; padding:3px; background:var(--canvas); border:1px solid var(--line); border-radius:9px; }
  .flow-view-tabs button { padding:5px 10px; color:var(--muted); background:transparent; border:0; border-radius:6px; font:600 11px ui-sans-serif,system-ui,sans-serif; cursor:pointer; }
  .flow-view-tabs button.active { color:#0b1020; background:var(--indigo); }
  .flow-view-tabs button:focus-visible { outline:2px solid var(--indigo); outline-offset:2px; }
  [data-view-container][hidden] { display:none !important; }
  .flow-panel-body { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; }
  .task-flow { overflow:hidden; background:var(--canvas); border:1px solid var(--line); border-radius:13px; }
  .task-flow.is-multi { grid-column:1/-1; }
  .task-flow.is-single .flow-steps { display:block; overflow:visible; }
  .task-flow.is-single .flow-step { width:auto; min-width:0; max-width:none; flex:none; }
  .task-flow.is-single .flow-arrow { display:none; }
  .flow-header { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; padding:12px 14px; border-bottom:1px solid var(--line); }
  .flow-header h3 { margin:3px 0; color:var(--text); font-size:14px; font-weight:650; }
  .flow-header > .pill { max-width:55%; line-height:1.5; }
  .flow-kicker { color:var(--cyan); font-size:11px; letter-spacing:.06em; text-transform:uppercase; }
  .flow-thread { overflow:hidden; color:var(--faint); font:11px ui-monospace,SFMono-Regular,Consolas,monospace; text-overflow:ellipsis; white-space:nowrap; }
  .flow-steps { display:flex; align-items:stretch; gap:10px; overflow-x:auto; padding:13px; scrollbar-gutter:stable; }
  .flow-step { min-width:285px; max-width:285px; flex:0 0 285px; padding:11px; background:var(--surface-2); border:1px solid var(--line-strong); border-radius:10px; }
  .flow-arrow { align-self:center; flex:0 0 auto; color:var(--indigo); font-size:21px; font-weight:500; }
  .flow-node-head { display:flex; align-items:center; gap:7px; }
  .flow-node-head strong { color:var(--text); font-size:13px; }
  .flow-node-index { color:var(--indigo); font:11px ui-monospace,monospace; }
  .flow-node-status { margin-left:auto; color:var(--green); font-size:11px; }
  .flow-node-meta { display:flex; flex-direction:column; gap:3px; margin-top:8px; color:var(--faint); font-size:11px; }
  .flow-node-worker-slug,.flow-previous { margin-top:7px; color:var(--faint); font-size:11px; line-height:1.55; }
  .flow-previous { color:var(--muted); }
  .flow-artifacts { margin-top:11px; }
  .flow-artifacts > span { display:block; margin-bottom:6px; color:var(--faint); font-size:11px; }
  .flow-artifacts > div { display:flex; flex-direction:column; align-items:flex-start; gap:5px; }
  .flow-artifacts em { color:var(--faint); font-size:11px; font-style:normal; }
  .flow-artifacts small { display:block; margin-top:5px; color:var(--faint); font-size:11px; }
  .artifact-chip { display:inline-block; max-width:100%; padding:3px 6px; overflow:hidden; color:var(--cyan); background:rgba(34,211,238,.055); border:1px solid rgba(34,211,238,.18); border-radius:5px; font:11px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace; text-overflow:ellipsis; white-space:nowrap; text-decoration:none; }
  .flow-report { margin-top:11px; padding-top:9px; border-top:1px solid var(--line); }
  .flow-report summary { color:var(--muted); font-size:11px; cursor:pointer; }
  .flow-report > p,.flow-report-list p { color:var(--muted); font-size:11px; line-height:1.65; white-space:pre-wrap; word-break:break-word; }
  .flow-report-list { max-height:240px; overflow:auto; }
  .flow-report-list > div { padding:7px 0; border-top:1px solid var(--line); }
  .flow-report-list b,.flow-report-list span { margin-right:7px; color:var(--faint); font-size:11px; }
  .long-copy { min-width:0; }
  .long-copy p { margin:7px 0 0; color:var(--muted); font-size:12px; line-height:1.7; white-space:pre-wrap; overflow-wrap:anywhere; }
  .long-copy .long-preview { margin:0; }
  .long-copy details { margin-top:7px; }
  .long-copy summary { color:var(--cyan); font-size:11px; line-height:1.55; cursor:pointer; overflow-wrap:anywhere; }
  .long-copy details[open] summary { margin-bottom:7px; color:var(--indigo); }
  .table-scroll { max-height:430px; overflow:auto; scrollbar-gutter:stable; }
  .tickets-wrap .table-scroll { max-height:510px; }
  .data-table { width:100%; min-width:860px; border-collapse:separate; border-spacing:0; }
  .data-table.tickets { min-width:1560px; }
  .data-table th { position:sticky; top:0; z-index:2; padding:11px 12px; color:var(--faint); background:#0d141f; border-bottom:1px solid var(--line-strong); font-size:11px; font-weight:700; letter-spacing:.07em; text-align:left; text-transform:uppercase; white-space:nowrap; }
  .data-table td { padding:11px 12px; color:var(--muted); border-bottom:1px solid var(--line); font-size:13px; line-height:1.6; vertical-align:top; word-break:break-word; }
  .data-table tbody tr { background:var(--surface); transition:background .14s; }
  .data-table tbody tr:nth-child(even) { background:rgba(19,28,41,.34); }
  .data-table tbody tr:hover { background:var(--row-hover); }
  .data-table tbody tr:last-child td { border-bottom:0; }
  .data-table td:first-child { color:var(--cyan); font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:12px; white-space:nowrap; }
  .tickets td:nth-child(2) { min-width:240px; color:var(--text); }
  .tickets td:nth-child(3) { min-width:190px; color:var(--violet); white-space:nowrap; }
  .tickets td:nth-child(4) { min-width:90px; white-space:nowrap; }
  .tickets td:nth-child(5) { min-width:140px; color:var(--indigo); white-space:nowrap; }
  .tickets td:nth-child(8) { text-align:center; font-family:ui-monospace,monospace; }
  .tickets td:nth-child(9) { min-width:300px; }
  .tickets td:nth-child(10) { min-width:240px; color:var(--cyan); }
  .tickets th:first-child,.tickets td:first-child { position:sticky; left:0; z-index:3; background:var(--surface); }
  .tickets th:first-child { z-index:4; background:#0d141f; }
  .tickets tbody tr:nth-child(even) td:first-child { background:#111925; }
  .tickets tbody tr:hover td:first-child { background:var(--surface-2); }
  .decisions td:nth-child(2) { color:var(--green); font-weight:650; }
  .decisions td:nth-child(3) { color:var(--amber); white-space:nowrap; }
  .decisions td:nth-child(4) { min-width:200px; }
  .triggers td:nth-child(2),.outbox td:nth-child(2) { color:var(--violet); }
  .triggers td:last-child { min-width:290px; color:var(--text); }
  .outbox { min-width:700px; }
  .outbox td:last-child { min-width:320px; }
  .table-empty { display:flex; align-items:center; justify-content:center; gap:8px; min-height:110px; color:var(--faint); font-size:12px; }
  .health-summary { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; padding:13px 14px 5px; }
  .health-stat { display:flex; flex-direction:column; gap:4px; padding:9px 10px; background:var(--canvas); border:1px solid var(--line); border-radius:9px; }
  .health-stat span { color:var(--faint); font-size:11px; letter-spacing:.06em; }
  .health-stat strong { font-size:14px; font-weight:650; }
  .text-green { color:var(--green); }
  .text-cyan { color:var(--cyan); }
  .text-rose { color:var(--rose); }
  .text-indigo { color:var(--indigo); }
  .text-slate { color:var(--muted); }
  .health-error { display:flex; flex-direction:column; gap:4px; margin:10px 14px 0; padding:9px 10px; color:var(--rose); background:rgba(251,113,133,.06); border:1px solid rgba(251,113,133,.22); border-radius:8px; font-size:12px; }
  .health-meta { display:flex; justify-content:space-between; gap:10px; margin:11px 14px 0; color:var(--faint); font-size:11px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; }
  pre { max-height:330px; overflow:auto; margin:10px 14px 14px; padding:12px; color:#a9b9d3; background:var(--canvas); border:1px solid var(--line); border-radius:10px; font:12px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace; white-space:pre-wrap; word-break:break-word; }
  .footer { display:flex; justify-content:space-between; gap:12px; margin-top:15px; padding:0 3px; color:var(--faint); font-size:11px; }
  @keyframes live-pulse { 50% { opacity:.35; } }
  @keyframes refresh-progress { from { transform:scaleX(0); } to { transform:scaleX(1); } }
  @media (max-width:1250px) {
    .status-deck { grid-template-columns:repeat(4,minmax(0,1fr)); }
    .mode-card { grid-column:span 4; }
    .stat-card { grid-column:span 1; }
    .span-7,.span-5 { grid-column:span 12; }
    .flow-panel-body { grid-template-columns:1fr; }
  }
  @media (max-width:820px) {
    body { padding:18px 14px 30px; }
    .topbar { flex-direction:column; }
    .status-deck { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .mode-card { grid-column:span 2; }
    .refresh { width:100%; margin-left:0; }
  }
  @media (max-width:520px) {
    .status-deck { grid-template-columns:1fr; }
    .mode-card { grid-column:span 1; }
    .top-actions { flex-wrap:wrap; }
    .attention-grid { grid-template-columns:1fr; }
    .progress-grid,.panel-body:has(> .progress-card) { grid-template-columns:1fr; }
    .flow-header { flex-direction:column; }
    .flow-header > .pill { max-width:100%; }
    .footer { flex-direction:column; }
  }
  @media (prefers-reduced-motion:reduce) {
    *,*:before,*:after { animation:none !important; transition:none !important; }
    .refresh-track i { transform:scaleX(1); }
  }
</style>
</head><body data-panel-revision="${escapeHtml(panelRevision)}">
<div class="app-shell">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
      <div>
        <div class="eyebrow">MOSS // SUPER-AGENT CONTROL TOWER</div>
        <h1>lneoi-moss<span class="readonly">READ ONLY</span></h1>
        <p class="brand-sub">编排、派工与回报的可观测控制面 · Router + Worker</p>
      </div>
    </div>
    <nav class="top-actions" aria-label="面板导航">
      <a class="btn" href="/plugins/lneoi-moss/data">{ } 原始 JSON</a>
      <a class="btn primary" href="/plugins/lneoi-moss/graph">工作模式图谱 ↗</a>
    </nav>
  </header>

  <section class="status-deck" aria-label="运行模式与关键指标">
    <article class="mode-card">
      <div>
        <div class="mode-label">ROUTER MODE / 当前模式</div>
        <div class="mode-value">${escapeHtml(data.mode)}</div>
        <div class="mode-policy">POLICY · ${escapeHtml(data.policyVersion)}</div>
      </div>
      <div class="mode-foot"><span class="live-dot"></span>引擎在线 · 数据来自 Engine 只读快照</div>
    </article>
    ${statCards}
  </section>
  <div class="telemetry-bar">
    ${telemetry}
    <span class="refresh"><span class="refresh-track"><i></i></span><span id="refresh-status" class="refresh-status" role="status">已更新 ${escapeHtml(generatedAtText)} · 自动刷新</span><button class="refresh-button" id="refresh-now" type="button" data-refresh-control>立即刷新</button><button class="refresh-button" id="refresh-toggle" type="button" data-refresh-control aria-pressed="false">暂停自动</button><button class="refresh-pending" id="refresh-pending" type="button" data-refresh-control hidden>有新数据 · 立即刷新</button></span>
  </div>
  <nav class="section-nav" aria-label="面板区块导航"><span>SECTIONS</span><a href="#attention">01 人工</a><a href="#live-progress">02 进度</a><a href="#task-flows">03 任务流</a><a href="#tickets">04 工单</a><a href="#decisions">05 决定</a><a href="#health">06 健康</a><a href="#triggers">07 触发</a><a href="#outbox">08 Outbox</a></nav>

  <main class="dashboard">
    <section class="panel span-12 attention-panel" id="attention">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">01</span><div><h2 class="panel-title">需要人工处理</h2><div class="panel-sub">HUMAN ATTENTION · 审查门与待回答问题优先展示</div></div></div><span class="count-pill">${escapeHtml(waitingCount)} 项</span></div>
      <div class="panel-body">${waiting}</div>
    </section>

    <section class="panel span-12 live-progress-panel" id="live-progress">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">02</span><div><h2 class="panel-title">实时进度</h2><div class="panel-sub">LIVE WORKER ACTIVITY · 只读会话日志，自动捕捉工具动作与最近输出</div></div></div><span class="count-pill">${escapeHtml(Object.keys(data.workerProgress ?? {}).length)} 张工单</span></div>
      <div class="panel-body">${progressCards || '<div class="empty-state"><span class="empty-icon">◎</span><div><strong>等待 Worker 活动</strong><p>Worker 会话产生新事件后，这里会自动显示进度；日志缺失不影响工单状态。</p></div></div>'}</div>
    </section>

    <section class="panel span-12 task-flow-panel" id="task-flows">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">03</span><div><h2 class="panel-title">任务流程 / Worker 链路</h2><div class="panel-sub">按任务=仅严格续作/父子关系；按会话线程=仅按时间展示同一会话的实际工单，不代表因果链。</div></div></div><span class="count-pill">${escapeHtml((data.taskFlows ?? []).length)} 任务 / ${escapeHtml((data.threadFlows ?? []).length)} 线程</span></div>
      <div class="flow-toolbar"><div class="flow-view-tabs" role="tablist" aria-label="任务流视图"><button type="button" class="active" data-flow-view="task" role="tab" aria-selected="true">按任务</button><button type="button" data-flow-view="thread" role="tab" aria-selected="false">按会话线程</button></div><label for="flow-ticket-filter">按工单查看</label><select id="flow-ticket-filter"><option value="">全部任务与 Worker 链路</option>${flowTicketOptions}</select><span>过滤同时作用于两种视图；工单表仍按严格任务关系展示。</span></div>
      <div class="panel-body flow-panel-body" data-view-container="task">${flowCards || '<div class="empty-state"><span class="empty-icon">◇</span><div><strong>暂无任务流</strong><p>工单创建后，这里会按实际 worker 与报告生成任务链。</p></div></div>'}</div>
      <div class="panel-body flow-panel-body" data-view-container="thread" hidden>${threadFlowCards || '<div class="empty-state"><span class="empty-icon">◇</span><div><strong>暂无会话线程</strong><p>同一会话产生工单后，这里会按时间展示 Worker 顺序。</p></div></div>'}</div>
    </section>

    <section class="panel span-12 tickets-wrap" id="tickets">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">04</span><div><h2 class="panel-title">工单</h2><div class="panel-sub">TICKET PIPELINE · 全部阶段、负责人、修复轮次与最近回报</div></div></div><span class="count-pill">${escapeHtml((data.tickets ?? []).length)} 条</span></div>
      ${table(['id', '标题', 'worker', '类型', '阶段', '父工单', '等待中', 'fixRound', '最近报告', 'Worker 链路'], ticketRows, 'tickets')}
    </section>

    <section class="panel span-7" id="decisions">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">05</span><div><h2 class="panel-title">决定记录</h2><div class="panel-sub">ROUTER DECISIONS · 含 would accept，最近 ${escapeHtml((data.decisions ?? []).length)} 条</div></div></div><span class="count-pill">DECISION LOG</span></div>
      ${table(['id', 'outcome', 'wouldAccept', 'reason', 'rules', 'ticket', 'trigger / at'], decisionRows, 'decisions')}
    </section>

    <section class="panel span-5 health-panel" id="health">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">06</span><div><h2 class="panel-title">健康状态</h2><div class="panel-sub">健康（watchdog / 峰谷 / sources / workers）</div></div></div><span class="count-pill">LIVE</span></div>
      <div class="health-summary">${healthStats}</div>
      ${healthError}
      <div class="health-meta"><span>LAST PASS</span><span class="mono">${escapeHtml(health.lastPassAt ?? '—')}</span></div>
      <pre class="mono">${escapeHtml(JSON.stringify(data.health ?? null, null, 2))}</pre>
    </section>

    <section class="panel span-7" id="triggers">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">07</span><div><h2 class="panel-title">触发</h2><div class="panel-sub">TRIGGER STREAM · 最近 ${escapeHtml((data.triggers ?? []).length)} 条输入与处置结果</div></div></div><span class="count-pill">INPUT</span></div>
      ${table(['id', 'source', 'kind', '@', 'disposition', 'reason', 'text'], triggerRows, 'triggers')}
    </section>

    <section class="panel span-5" id="outbox">
      <div class="panel-head"><div class="panel-heading"><span class="panel-index">08</span><div><h2 class="panel-title">Outbox</h2><div class="panel-sub">OUTBOUND MESSAGES · 最近 ${escapeHtml((data.outbox ?? []).length)} 条</div></div></div><span class="count-pill">OUTPUT</span></div>
      ${table(['id', 'kind', 'ticket', 'text'], outboxRows, 'outbox')}
    </section>
  </main>
  <footer class="footer"><span>lneoi-moss · 可观测、只读、无写操作</span><span>DATA SOURCE · Engine / Policy / Health Snapshot</span></footer>
</div>
<script>
  var panelUiKey = 'moss-panel-ui-v1'
  function readPanelUi() {
    try { return JSON.parse(sessionStorage.getItem(panelUiKey) || '{}') } catch { return {} }
  }
  var panelUi = readPanelUi()
  function savePanelUi() {
    try { sessionStorage.setItem(panelUiKey, JSON.stringify(panelUi)) } catch { /* 隐私模式下不阻断 */ }
  }
  var refreshState = {
    timer: null,
    controller: null,
    running: false,
    backoff: 4000,
    revision: document.body.getAttribute('data-panel-revision') || '',
    pendingHtml: '',
    pendingRevision: '',
    disposed: false,
  }
  function refreshStatus(text, tone) {
    var status = document.getElementById('refresh-status')
    if (!status) return
    status.textContent = text
    status.setAttribute('data-tone', tone || 'ok')
  }
  function syncPausedControl() {
    var toggle = document.getElementById('refresh-toggle')
    if (!toggle) return
    toggle.textContent = panelUi.paused ? '恢复自动' : '暂停自动'
    toggle.setAttribute('aria-pressed', panelUi.paused ? 'true' : 'false')
  }
  function pausedSuffix() {
    return panelUi.paused ? ' · 自动已暂停' : ''
  }
  function currentTime() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false })
  }
  function setFlowView(view) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-view-container]'), function (container) {
      container.hidden = container.getAttribute('data-view-container') !== view
    })
    Array.prototype.forEach.call(document.querySelectorAll('[data-flow-view]'), function (button) {
      var active = button.getAttribute('data-flow-view') === view
      button.classList.toggle('active', active)
      button.setAttribute('aria-selected', active ? 'true' : 'false')
    })
    panelUi.view = view
    savePanelUi()
  }
  function applyTicketFilter() {
    var flowTicketFilter = document.getElementById('flow-ticket-filter')
    var ticketId = flowTicketFilter ? flowTicketFilter.value : ''
    Array.prototype.forEach.call(document.querySelectorAll('.task-flow'), function (card) {
      card.hidden = Boolean(ticketId) && !String(card.getAttribute('data-tickets') || '').includes(' ' + ticketId + ' ')
    })
    panelUi.ticketId = ticketId
    savePanelUi()
  }
  function openDetailKeys() {
    var keys = []
    Array.prototype.forEach.call(document.querySelectorAll('details[data-long-key]'), function (detail) {
      if (detail.open) keys.push(detail.getAttribute('data-long-key'))
    })
    return keys
  }
  function restoreDetailKeys(keys) {
    Array.prototype.forEach.call(document.querySelectorAll('details[data-long-key]'), function (detail) {
      detail.open = keys.includes(detail.getAttribute('data-long-key'))
    })
  }
  function captureFocus() {
    var element = document.activeElement
    if (!element || element === document.body) return null
    if (element.id === 'refresh-pending') return null
    return { id: element.id || '', flowView: element.getAttribute('data-flow-view') || '' }
  }
  function restoreFocus(focus) {
    if (!focus) return
    var element = focus.id ? document.getElementById(focus.id) : (focus.flowView ? document.querySelector('[data-flow-view="' + focus.flowView + '"]') : null)
    if (element && typeof element.focus === 'function') {
      try { element.focus({ preventScroll: true }) } catch { element.focus() }
    }
  }
  function anchorKey(element) {
    // 同一工单会在待人工/实时进度/任务流多处出现相同的 data-long-key；
    // 锚点必须带「所在区块 + 视图 + 组内序号」，否则 restoreAnchor 会取到第一个同名节点，
    // 把阅读位置错误地拽回顶部（实测 tkt-34 在进度与任务流同时存在）。
    if (element.hasAttribute('data-long-key')) {
      var key = element.getAttribute('data-long-key')
      var section = element.closest('section[id]')
      var viewContainer = element.closest('[data-view-container]')
      var view = viewContainer ? (viewContainer.getAttribute('data-view-container') || '') : ''
      var scope = viewContainer || section || document
      var sameKey = []
      Array.prototype.forEach.call(scope.querySelectorAll('details[data-long-key="' + key + '"]'), function (node) {
        if (node.closest('[data-view-container]') === viewContainer) sameKey.push(node)
      })
      return {
        kind: 'detail',
        value: key,
        section: section ? section.id : '',
        view: view,
        index: Math.max(0, sameKey.indexOf(element)),
      }
    }
    if (element.id) return { kind: 'id', value: element.id }
    var record = element.querySelector('.record-id')
    if (!record) return null
    var ticketId = record.textContent.trim()
    var flowSection = element.closest('section[id]')
    var flowView = element.closest('[data-view-container]')
    var viewName = flowView ? (flowView.getAttribute('data-view-container') || '') : ''
    var flowScope = flowView || flowSection || document
    var steps = []
    Array.prototype.forEach.call(flowScope.querySelectorAll('.flow-step'), function (node) {
      var idNode = node.querySelector('.record-id')
      if (idNode && idNode.textContent.trim() === ticketId) steps.push(node)
    })
    return {
      kind: 'flow',
      value: ticketId,
      section: flowSection ? flowSection.id : '',
      view: viewName,
      index: Math.max(0, steps.indexOf(element)),
    }
  }
  function captureAnchor() {
    var center = window.innerHeight / 2
    var best = null
    Array.prototype.forEach.call(document.querySelectorAll('.panel,.flow-step,details[data-long-key]'), function (element) {
      var rect = element.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top > window.innerHeight) return
      var distance = Math.abs((rect.top + rect.bottom) / 2 - center)
      if (!best || distance < best.distance) {
        var key = anchorKey(element)
        if (key) best = { key, top: rect.top, distance }
      }
    })
    return best
  }
  function restoreAnchor(anchor) {
    if (!anchor) return
    var element = null
    if (anchor.key.kind === 'id') {
      element = document.getElementById(anchor.key.value)
    } else if (anchor.key.kind === 'detail' || anchor.key.kind === 'flow') {
      var section = anchor.key.section ? document.getElementById(anchor.key.section) : document
      var root = section || document
      if (anchor.key.view) root = root.querySelector('[data-view-container="' + anchor.key.view + '"]') || root
      if (anchor.key.kind === 'detail') {
        var detailMatches = root.querySelectorAll('details[data-long-key="' + anchor.key.value + '"]')
        element = detailMatches[anchor.key.index] || detailMatches[0] || null
      } else {
        var stepMatches = []
        Array.prototype.forEach.call(root.querySelectorAll('.flow-step'), function (node) {
          var idNode = node.querySelector('.record-id')
          if (idNode && idNode.textContent.trim() === anchor.key.value) stepMatches.push(node)
        })
        element = stepMatches[anchor.key.index] || stepMatches[0] || null
      }
    }
    if (!element) return
    var delta = element.getBoundingClientRect().top - anchor.top
    if (Math.abs(delta) > 1) window.scrollBy(0, delta)
  }
  function interference() {
    var selection = window.getSelection()
    if (selection && !selection.isCollapsed && String(selection).trim() !== '') return 'selection'
    var active = document.activeElement
    // 只对「正在输入」的控件延后；select/button 的更新由 patchDocument 保留值并恢复焦点，
    // 避免点过筛选或视图页签后自动刷新被永久挂起。
    if (active && active.matches('input,textarea,[contenteditable="true"]')) return 'operation'
    return ''
  }
  function showPending(html, revision) {
    refreshState.pendingHtml = html
    refreshState.pendingRevision = revision
    var pending = document.getElementById('refresh-pending')
    if (pending) pending.hidden = false
    refreshStatus('有新数据 · 立即刷新', 'pending')
  }
  function clearPending() {
    var pending = document.getElementById('refresh-pending')
    if (pending && document.activeElement === pending) pending.blur()
    refreshState.pendingHtml = ''
    refreshState.pendingRevision = ''
    if (pending) pending.hidden = true
  }
  function patchDocument(html, revision) {
    var parsed = new DOMParser().parseFromString(html, 'text/html')
    var open = openDetailKeys()
    var anchor = captureAnchor()
    var focus = captureFocus()
    var activeView = document.querySelector('[data-flow-view].active')
    var view = activeView ? activeView.getAttribute('data-flow-view') : (panelUi.view || 'task')
    // 过滤值在 patch 前捕获：新渲染的 select 没有 selected 状态，必须显式回填。
    var filterElement = document.getElementById('flow-ticket-filter')
    var filterValue = filterElement ? filterElement.value : (panelUi.ticketId || '')
    var selectors = [
      '.status-deck', '.telemetry-bar', '.attention-panel', '.live-progress-panel', '.task-flow-panel',
      '.tickets-wrap', '#decisions', '#health', '#triggers', '#outbox', '.footer',
    ]
    selectors.forEach(function (selector) {
      var current = document.querySelector(selector)
      var next = parsed.querySelector(selector)
      if (current && next) current.replaceWith(next)
    })
    var nextFilter = document.getElementById('flow-ticket-filter')
    if (nextFilter) {
      var hasOption = Array.prototype.some.call(nextFilter.options, function (option) { return option.value === filterValue })
      nextFilter.value = hasOption ? filterValue : ''
    }
    document.body.setAttribute('data-panel-revision', revision)
    refreshState.revision = revision
    restoreDetailKeys(open)
    setFlowView(view)
    applyTicketFilter()
    restoreFocus(focus)
    restoreAnchor(anchor)
    // telemetry-bar 也会被替换（内含刷新控件），恢复暂停态按钮文案/aria。
    syncPausedControl()
  }
  function scheduleRefresh(delay) {
    clearTimeout(refreshState.timer)
    if (panelUi.paused || refreshState.disposed) return
    refreshState.timer = setTimeout(function () { refreshNow({ manual: false }) }, Math.max(1000, delay || refreshState.backoff))
  }
  async function refreshNow(options) {
    if (refreshState.disposed || refreshState.running || (panelUi.paused && !options.manual)) return
    if (document.visibilityState === 'hidden' && !options.immediate) return
    refreshState.running = true
    var controller = new AbortController()
    refreshState.controller = controller
    refreshStatus('正在更新…')
    try {
      var response = await fetch('/plugins/lneoi-moss/fragment', {
        headers: { accept: 'text/html' }, cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      var html = await response.text()
      var revision = response.headers.get('x-panel-revision') || ''
      if (revision && revision === refreshState.revision) {
        refreshStatus('已校准 ' + currentTime() + pausedSuffix())
        refreshState.backoff = 4000
        return
      }
      if (interference()) { showPending(html, revision); return }
      patchDocument(html, revision)
      clearPending()
      refreshStatus('已更新 ' + currentTime() + pausedSuffix())
      refreshState.backoff = 4000
    } catch (error) {
      if (error && error.name === 'AbortError') return
      refreshStatus('更新失败 · 保留当前内容', 'error')
      refreshState.backoff = Math.min(60000, refreshState.backoff * 2)
    } finally {
      refreshState.running = false
      refreshState.controller = null
      scheduleRefresh(refreshState.backoff)
    }
  }
  function applyPending() {
    if (!refreshState.pendingHtml) return
    if (interference()) { refreshStatus('请先清除选区或完成当前操作', 'pending'); return }
    var html = refreshState.pendingHtml
    var revision = refreshState.pendingRevision
    clearPending()
    patchDocument(html, revision)
    refreshStatus('已更新 ' + currentTime() + pausedSuffix())
    refreshState.backoff = 4000
    scheduleRefresh(refreshState.backoff)
  }
  document.addEventListener('click', function (event) {
    var viewButton = event.target.closest('[data-flow-view]')
    if (viewButton) { setFlowView(viewButton.getAttribute('data-flow-view')); return }
    if (event.target.closest('#refresh-now')) { refreshNow({ manual: true }); return }
    if (event.target.closest('#refresh-pending')) { applyPending(); return }
    if (event.target.closest('#refresh-toggle')) {
      panelUi.paused = !panelUi.paused
      savePanelUi()
      syncPausedControl()
      if (panelUi.paused) {
        clearTimeout(refreshState.timer)
        refreshStatus('已暂停自动刷新')
      } else {
        refreshState.backoff = 4000
        refreshNow({ manual: true })
      }
    }
  })
  document.addEventListener('change', function (event) {
    if (event.target && event.target.id === 'flow-ticket-filter') applyTicketFilter()
  })
  document.addEventListener('toggle', function (event) {
    var key = event.target.getAttribute('data-long-key')
    if (!key) return
    var open = new Set(panelUi.open || [])
    if (event.target.open) open.add(key)
    else open.delete(key)
    panelUi.open = [...open]
    savePanelUi()
  })
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') refreshNow({ manual: false, immediate: true })
  })
  window.addEventListener('pagehide', function () {
    refreshState.disposed = true
    clearTimeout(refreshState.timer)
    if (refreshState.controller) refreshState.controller.abort()
  })
  setFlowView(panelUi.view || 'task')
  if (panelUi.ticketId) {
    var savedFilter = document.getElementById('flow-ticket-filter')
    if (savedFilter) {
      savedFilter.value = panelUi.ticketId
      savedFilter.dispatchEvent(new Event('change'))
    }
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-long-key]'), function (detail) {
    detail.open = (panelUi.open || []).includes(detail.getAttribute('data-long-key'))
  })
  syncPausedControl()
  if (panelUi.paused) {
    refreshStatus('已暂停自动刷新')
  }
  scheduleRefresh(refreshState.backoff)
</script>
</body></html>`
}

/** 工作模式图谱页面（Agent / 插件 / 支撑服务的关系图）。 */
export function renderGraphHtml(graph, options = {}) {
  const standalone = options.standalone === true
  if (standalone) {
    // 独立 file:// HTML 可脱离登录态传播：脱敏 Worker 会话标识，普通面板仍展示原值。
    graph = {
      ...graph,
      nodes: graph.nodes.map((node) => ({
        ...node,
        live: String(node.live ?? '').replace(/Worker 会话\s+[^｜\s]+/g, 'Worker 会话 [已脱敏]'),
      })),
    }
  }
  const nodeMap = Object.fromEntries(graph.nodes.map((n) => [n.id, n]))
  const kindGlyph = { human: '人', ui: '群', source: '源', core: '核', agent: '工', kimi: 'K', plugin: '件', external: '外' }
  const kindLabel = {
    human: '人类入口 / 审查门',
    ui: '工作群 UI',
    source: '外部触发来源',
    core: '编排 / 状态机',
    agent: '智能体 Worker',
    kimi: 'Kimi 独立第二方案',
    plugin: '基础 / 横切插件',
    external: '外围插件',
  }
  const subText = (n) => n.pkg
    ? n.pkg.replace(/^dsh-/, '')
    : (n.kind === 'external' ? 'PET / MONITOR / MARKET' : n.layer)
  const statusOf = (n) => {
    if (n.installed === false) return { cls: 'off', title: '未安装' }
    if (n.worker) {
      const online = Boolean(n.live && !n.live.includes('尚未创建'))
      return online ? { cls: 'on', title: '已有 Worker 会话' } : { cls: 'idle', title: 'Worker 会话尚未创建' }
    }
    return n.pkg ? { cls: 'on', title: '已安装' } : { cls: 'idle', title: '内置 / 外围' }
  }
  // SVG 不会自动省略文本；完整名称始终保留在 <title> 与详情面板。
  const fitText = (value, maxUnits) => {
    let used = 0
    let output = ''
    for (const ch of String(value ?? '')) {
      const unit = /^[\x00-\xff]$/.test(ch) ? 0.56 : 1
      if (used + unit > maxUnits) return `${output}…`
      used += unit
      output += ch
    }
    return output
  }
  const layerBands = [
    { y: 30, h: 126, index: '01', en: 'INPUT', label: '入口与第二方案', desc: '人类 / UI / 队列 / 定时 / 对抗', tag: '4 SOURCES + KIMI' },
    { y: 164, h: 126, index: '02', en: 'PIPELINE', label: '需求与计划主线', desc: '严格按阶段顺序推进', tag: '5 STAGES · LINEAR' },
    { y: 298, h: 252, index: '03', en: 'DELIVERY', label: '开发与验收', desc: '模块开发 · 验收闭环', tag: 'BUILD → VERIFY' },
    { y: 558, h: 122, index: '04', en: 'CONTROL', label: '控制面底座', desc: '贯穿全程 · 非并行步骤', tag: 'ORCHESTRATION' },
    { y: 690, h: 132, index: '05', en: 'CAPABILITY', label: '基础与横切能力', desc: '规则 / 数据 / 浏览器 / 外围', tag: 'SHARED SERVICES' },
  ]
  const bandSvg = layerBands.map((band) => `
    <g class="glane">
      <rect class="glane-bg" x="16" y="${band.y}" width="${graph.width - 32}" height="${band.h}" rx="20"></rect>
      <rect class="glane-rail" x="16" y="${band.y}" width="124" height="${band.h}" rx="20"></rect>
      <line class="glane-divider" x1="140" y1="${band.y + 16}" x2="140" y2="${band.y + band.h - 16}"></line>
      <text class="glane-index" x="38" y="${band.y + 36}">${band.index}</text>
      <text class="glane-en" x="38" y="${band.y + 57}">${band.en}</text>
      <text class="glane-label" x="38" y="${band.y + 80}">${escapeHtml(band.label)}</text>
      <text class="glane-desc" x="38" y="${band.y + 101}">${escapeHtml(fitText(band.desc, 12.5))}</text>
      <text class="glane-tag" x="${graph.width - 38}" y="${band.y + 25}" text-anchor="end">${band.tag}</text>
    </g>`).join('')
  const flowNodeIds = new Set(graph.edges.filter((e) => e.kind === 'flow').flatMap((e) => [e.from, e.to]))
  const nodeSvg = graph.nodes.map((n) => {
    const status = statusOf(n)
    const glyph = n.glyph || kindGlyph[n.kind] || '·'
    const titleClass = String(n.label).length > 10 ? 'gtitle long' : 'gtitle'
    const midY = n.y + n.h / 2
    const isGate = n.id === 'review-req' || n.id === 'review-plan'
    const ports = flowNodeIds.has(n.id)
      ? `<circle class="gport" cx="${n.x}" cy="${midY}" r="2.6"></circle><circle class="gport" cx="${n.x + n.w}" cy="${midY}" r="2.6"></circle>`
      : ''
    return `
    <g class="gnode kind-${escapeHtml(n.kind)}${isGate ? ' is-gate' : ''}" data-id="${escapeHtml(n.id)}" tabindex="0" role="button" aria-pressed="false" aria-label="${escapeHtml(n.label)}，${escapeHtml(status.title)}">
      <title>${escapeHtml(n.label)}${n.pkg ? ` · ${escapeHtml(n.pkg)}` : ''}</title>
      <rect class="gselect-ring" x="${n.x - 4}" y="${n.y - 4}" width="${n.w + 8}" height="${n.h + 8}" rx="19"></rect>
      <rect class="gcard" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="15"></rect>
      <rect class="gaccent" x="${n.x}" y="${n.y + 16}" width="3" height="${n.h - 32}" rx="1.5"></rect>
      <rect class="gicon-bg" x="${n.x + 16}" y="${midY - 17}" width="34" height="34" rx="11"></rect>
      <text class="gicon" x="${n.x + 33}" y="${midY + 5}" text-anchor="middle">${escapeHtml(glyph)}</text>
      <text class="${titleClass}" x="${n.x + 61}" y="${midY - 3}">${escapeHtml(fitText(n.label, n.w > 300 ? 27 : 12.5))}</text>
      <text class="gsub" x="${n.x + 61}" y="${midY + 19}">${escapeHtml(fitText(subText(n), n.w > 300 ? 32 : 14))}</text>
      <circle class="gstatus-ring ${status.cls}" cx="${n.x + n.w - 17}" cy="${n.y + 17}" r="6"></circle>
      <circle class="gstatus ${status.cls}" cx="${n.x + n.w - 17}" cy="${n.y + 17}" r="3.2"><title>${escapeHtml(status.title)}</title></circle>
      ${ports}
    </g>`
  }).join('')
  const edgeSvg = graph.edges.map((edge, index) => {
    const geo = edgeGeometry(edge, nodeMap)
    if (!geo) return ''
    const kind = edge.kind || 'support'
    const baseArrow = kind === 'flow' ? 'g-arrow-flow' : 'g-arrow'
    const fromLabel = nodeMap[edge.from]?.label || edge.from
    const toLabel = nodeMap[edge.to]?.label || edge.to
    const direction = edge.bidirectional ? '↔' : '→'
    const tip = `${fromLabel} ${direction} ${toLabel} · ${edge.label}`
    return `<path class="gedge kind-${escapeHtml(kind)}" data-edge="${index}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}" data-bidir="${edge.bidirectional ? '1' : '0'}" d="${geo.d}" marker-end="url(#${baseArrow})"${edge.bidirectional ? ' marker-start="url(#g-arrow-start)"' : ''}></path>
      <path class="gedge-hit" data-edge="${index}" d="${geo.d}"><title>${escapeHtml(tip)}</title></path>`
  }).join('')
  const flowSvg = graph.edges.map((edge, index) => {
    if (edge.kind !== 'flow') return ''
    const geo = edgeGeometry(edge, nodeMap)
    if (!geo) return ''
    return `<path class="gedge-anim" data-edge="${index}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}" d="${geo.d}"></path>`
  }).join('')
  const legend = graph.legend.map((item) => `<span class="lchip"><i class="k-${escapeHtml(item.kind)}"></i>${escapeHtml(item.label)}</span>`).join('')
  const notes = graph.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')
  const safeJson = JSON.stringify(graph).replaceAll('<', '\\u003c')
  const kindJson = JSON.stringify({ glyph: kindGlyph, label: kindLabel }).replaceAll('<', '\\u003c')
  const generatedAtText = (() => {
    const d = new Date(graph.generatedAt)
    return Number.isNaN(d.getTime()) ? String(graph.generatedAt) : d.toLocaleString('zh-CN', { hour12: false })
  })()

  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(graph.title)}</title>
<style>
  :root {
    color-scheme: light;
    --page:#f2f4f8; --panel:#ffffff; --panel-translucent:rgba(255,255,255,.90); --canvas:#f8fafc;
    --ink:#131a2a; --muted:#657089; --subtitle:#526079; --faint:#939db1; --line:#dfe5ef; --line-strong:#ccd6e5;
    --card:#ffffff; --card-border:#d7dfeb; --band:#eef2f7; --rail:#e8edf5; --grid:#d6deea;
    --core-a:#eef0ff; --core-b:#e4e9ff; --core-border:#a5b4fc;
    --flow:#6366f1; --control:#8793a9; --support:#bdc7d5; --focus:#e11d48; --focus-glow:rgba(225,29,72,.24);
    --primary:#4f46e5; --primary-text:#ffffff; --ok:#10b981; --bad:#f43f5e; --idle:#a1adbf;
    --live-bg:#ecfdf5; --live-border:#bbf7d0; --live-text:#047857; --live-dot:#10b981;
    --tag:#f2f5f9; --tooltip:#111827; --tooltip-text:#f8fafc; --shadow:0 18px 50px rgba(30,41,59,.08);
    --card-shadow:rgba(30,41,59,.12); --button-shadow:0 4px 14px rgba(79,70,229,.20);
    --aura-a:rgba(99,102,241,.10); --aura-b:rgba(6,182,212,.06);
    --c-human:#d97706; --c-ui:#0891b2; --c-source:#059669; --c-core:#4f46e5;
    --c-agent:#7c3aed; --c-kimi:#0d9488; --c-plugin:#db2777; --c-external:#64748b;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --page:#080b11; --panel:#10161f; --panel-translucent:rgba(16,22,31,.92); --canvas:#0b111a;
      --ink:#edf2fb; --muted:#97a4ba; --subtitle:#aab6ca; --faint:#65728a; --line:#243044; --line-strong:#34435b;
      --card:#121b28; --card-border:#2a3850; --band:#0f1723; --rail:#111c2b; --grid:#26334a;
      --core-a:#182044; --core-b:#111a35; --core-border:#6366f1;
      --flow:#818cf8; --control:#7c8aa5; --support:#53657f; --focus:#fb7185; --focus-glow:rgba(251,113,133,.30);
      --primary:#818cf8; --primary-text:#0b1020; --ok:#34d399; --bad:#fb7185; --idle:#65738b;
      --live-bg:#0c2828; --live-border:#155e57; --live-text:#8ff0d2; --live-dot:#34d399;
      --tag:#162131; --tooltip:#e7edf8; --tooltip-text:#111827; --shadow:0 22px 60px rgba(0,0,0,.34);
      --card-shadow:rgba(0,0,0,.38); --button-shadow:0 4px 18px rgba(99,102,241,.20);
      --aura-a:rgba(99,102,241,.13); --aura-b:rgba(6,182,212,.07);
      --c-human:#fbbf24; --c-ui:#22d3ee; --c-source:#34d399; --c-core:#a5b4fc;
      --c-agent:#c4b5fd; --c-kimi:#2dd4bf; --c-plugin:#f472b6; --c-external:#94a3b8;
    }
  }
  .kind-human { --accent:var(--c-human); }
  .kind-ui { --accent:var(--c-ui); }
  .kind-source { --accent:var(--c-source); }
  .kind-core { --accent:var(--c-core); }
  .kind-agent { --accent:var(--c-agent); }
  .kind-kimi { --accent:var(--c-kimi); }
  .kind-plugin { --accent:var(--c-plugin); }
  .kind-external { --accent:var(--c-external); }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; padding:26px 28px 42px; color:var(--ink); background:radial-gradient(1000px 460px at 0% 0%,var(--aura-a),transparent 65%),radial-gradient(800px 420px at 100% 0%,var(--aura-b),transparent 62%),var(--page); font:13px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; font-variant-numeric:tabular-nums; }
  button,a { -webkit-tap-highlight-color:transparent; }
  a { color:var(--primary); }
  button:focus-visible,a:focus-visible { outline:2px solid var(--primary); outline-offset:3px; }
  .hero { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:20px; }
  .hero-brand { display:flex; align-items:flex-start; gap:15px; min-width:0; }
  .brand-mark { width:43px; height:43px; flex:0 0 auto; display:grid; grid-template-columns:repeat(2,1fr); gap:4px; padding:8px; color:var(--primary-text); background:var(--primary); border-radius:14px; box-shadow:var(--button-shadow); transform:rotate(-4deg); }
  .brand-mark i { display:block; border:1.5px solid currentColor; border-radius:3px; opacity:.9; }
  .brand-mark i:nth-child(2),.brand-mark i:nth-child(3) { background:currentColor; }
  .eyebrow { display:flex; align-items:center; gap:7px; color:var(--muted); font-size:9.5px; font-weight:750; letter-spacing:.20em; text-transform:uppercase; }
  .eyebrow-dot { width:5px; height:5px; border-radius:50%; background:var(--ok); box-shadow:0 0 0 4px color-mix(in srgb,var(--ok) 12%,transparent); }
  h1 { margin:5px 0 0; font-size:29px; line-height:1.18; letter-spacing:-.035em; font-weight:760; }
  .subtitle { margin:7px 0 0; color:var(--subtitle); font-size:12.5px; }
  .hero-side { display:flex; flex-direction:column; align-items:flex-end; gap:12px; }
  .live-pill { display:inline-flex; align-items:center; gap:7px; color:var(--muted); font-size:9.5px; font-weight:700; letter-spacing:.12em; }
  .live-pill i { width:6px; height:6px; background:var(--ok); border-radius:50%; animation:live-pulse 2.4s ease-in-out infinite; }
  .live-pill b { color:var(--ink); font-weight:700; letter-spacing:0; }
  .hero-actions { display:flex; gap:8px; }
  .btn { appearance:none; display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:34px; padding:6px 14px; color:var(--ink); background:var(--panel); border:1px solid var(--line); border-radius:10px; font:600 11.5px/1 ui-sans-serif,system-ui,sans-serif; text-decoration:none; cursor:pointer; transition:transform .18s,border-color .18s,box-shadow .18s; }
  .btn:hover { border-color:var(--primary); transform:translateY(-1px); }
  .btn.primary { color:var(--primary-text); background:var(--primary); border-color:var(--primary); box-shadow:var(--button-shadow); }
  .toolbar { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:14px; }
  .legend { display:flex; align-items:center; flex-wrap:wrap; gap:5px 14px; }
  .lchip { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-size:10.5px; white-space:nowrap; }
  .lchip i { display:inline-block; width:7px; height:7px; border-radius:2px; background:var(--c-external); }
  .lchip i.k-human { background:var(--c-human); }
  .lchip i.k-ui { background:var(--c-ui); }
  .lchip i.k-source { background:var(--c-source); }
  .lchip i.k-core { background:var(--c-core); }
  .lchip i.k-agent { background:var(--c-agent); }
  .lchip i.k-kimi { background:var(--c-kimi); }
  .lchip i.k-plugin { background:var(--c-plugin); }
  .lchip i.eline { width:20px; height:0; border-radius:0; background:transparent; border-top:1.5px solid var(--control); }
  .lchip i.eline.flow { border-top:2.5px solid var(--flow); }
  .lchip i.eline.control { border-top-style:dotted; }
  .lchip i.eline.support { border-top-color:var(--support); }
  .legend-separator { width:1px; height:13px; background:var(--line); margin:0 2px; }
  .toolbar-meta { display:flex; align-items:center; gap:12px; color:var(--faint); font-size:10px; white-space:nowrap; }
  .metric b { color:var(--muted); font-size:11px; }
  .time { padding-left:12px; border-left:1px solid var(--line); }
  .wrap { display:grid; grid-template-columns:minmax(0,1fr) 360px; gap:18px; align-items:start; }
  .graph-shell { min-width:0; overflow:hidden; background:var(--canvas); border:1px solid var(--line); border-radius:22px; box-shadow:var(--shadow); }
  .canvas-bar { min-height:48px; display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 12px 8px 18px; background:var(--panel-translucent); border-bottom:1px solid var(--line); }
  .canvas-title { display:flex; align-items:center; gap:8px; color:var(--ink); font-size:9.5px; font-weight:750; letter-spacing:.14em; }
  .signal { width:7px; height:7px; border:2px solid var(--flow); border-radius:50%; box-shadow:0 0 0 3px color-mix(in srgb,var(--flow) 10%,transparent); }
  .canvas-divider { width:1px; height:12px; background:var(--line-strong); margin:0 3px; }
  .canvas-sub { color:var(--faint); font-weight:500; letter-spacing:0; }
  .canvas-actions { display:flex; align-items:center; gap:12px; }
  .canvas-help { color:var(--faint); font-size:10px; }
  .btn.small { min-height:28px; padding:4px 11px; border-radius:8px; font-size:10.5px; }
  .graph-scroll { position:relative; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; min-height:580px; max-height:calc(100vh - 218px); background:var(--canvas); }
  svg { display:block; width:100%; min-width:1280px; height:calc(100vh - 218px); min-height:580px; max-height:900px; }
  svg text { font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; user-select:none; }
  .gcanvas { fill:var(--canvas); }
  .ggrid-dot { fill:var(--grid); }
  .ggrid { opacity:.48; }
  .glane-bg { fill:var(--band); }
  .glane-rail { fill:var(--rail); }
  .glane-divider { stroke:var(--line); stroke-width:1; }
  .glane-index { fill:var(--ink); font-size:19px; font-weight:300; letter-spacing:.05em; }
  .glane-en { fill:var(--primary); font-size:8px; font-weight:800; letter-spacing:.18em; }
  .glane-label { fill:var(--muted); font-size:11px; font-weight:700; }
  .glane-desc { fill:var(--faint); font-size:8.5px; }
  .glane-tag { fill:var(--faint); font-size:8px; font-weight:650; letter-spacing:.16em; }
  .control-caption text { fill:var(--faint); font-size:9px; }
  .control-caption .control-title { fill:var(--c-core); font-size:9px; font-weight:800; letter-spacing:.17em; }
  .control-caption .control-copy { fill:var(--muted); font-size:12px; font-weight:650; }
  .gnode { cursor:pointer; outline:none; transform-box:fill-box; transform-origin:center; transition:opacity .20s,filter .20s,transform .20s; }
  .gcard { fill:var(--card); stroke:var(--card-border); stroke-width:1; filter:drop-shadow(0 3px 4px var(--card-shadow)); transition:stroke .18s,filter .18s; }
  .gnode.kind-core .gcard { fill:url(#g-core-gradient); stroke:var(--core-border); stroke-width:1.4; }
  .gnode.is-gate .gcard { stroke-dasharray:4 3; }
  .gselect-ring { fill:color-mix(in srgb,var(--accent) 6%,transparent); stroke:var(--accent); stroke-width:1.5; opacity:0; filter:drop-shadow(0 0 6px var(--accent)); transition:opacity .20s; }
  .gaccent { fill:var(--accent); }
  .gicon-bg { fill:color-mix(in srgb,var(--accent) 11%,transparent); stroke:color-mix(in srgb,var(--accent) 22%,transparent); }
  .gicon { fill:var(--accent); font-size:12px; font-weight:800; }
  .gtitle { fill:var(--ink); font-size:13px; font-weight:680; }
  .gtitle.long { font-size:12.2px; }
  .gsub { fill:var(--muted); font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:9px; letter-spacing:.01em; }
  .gstatus.on { fill:var(--ok); }
  .gstatus.off { fill:var(--bad); }
  .gstatus.idle { fill:var(--idle); }
  .gstatus-ring { opacity:.14; }
  .gstatus-ring.on { fill:var(--ok); }
  .gstatus-ring.off { fill:var(--bad); }
  .gstatus-ring.idle { fill:var(--idle); }
  .gport { fill:var(--canvas); stroke:var(--flow); stroke-width:1.2; opacity:.8; }
  .gnode:hover { transform:translateY(-2px); }
  .gnode:hover .gcard { stroke:var(--accent); filter:drop-shadow(0 6px 7px var(--card-shadow)); }
  .gnode.near .gcard { stroke:var(--accent); stroke-opacity:.7; }
  .gnode.selected .gselect-ring { opacity:.8; }
  .gnode.selected .gcard { stroke:var(--accent); stroke-width:1.8; }
  .gnode:focus-visible .gselect-ring { opacity:1; stroke:var(--focus); }
  .is-focus .gnode.dim { opacity:.13; filter:saturate(.25); }
  .is-focus .gnode.near { opacity:1; }
  .gedge { fill:none; stroke:var(--control); stroke-width:1.15; opacity:.46; pointer-events:none; vector-effect:non-scaling-stroke; transition:stroke .18s,opacity .18s,stroke-width .18s; }
  .gedge.kind-flow { stroke:var(--flow); stroke-width:2.2; opacity:.88; }
  .gedge.kind-control { stroke-dasharray:2 7; stroke-linecap:round; }
  .gedge.kind-support { stroke:var(--support); stroke-width:1; opacity:.38; }
  .is-focus .gedge.dim { opacity:.045; }
  .is-focus .gedge.kind-flow.dim { opacity:.12; }
  .is-focus .gedge.on,.gedge.is-hovered { stroke:var(--focus); stroke-width:2; opacity:1; filter:drop-shadow(0 0 3px var(--focus-glow)); }
  .gedge-hit { fill:none; stroke:transparent; stroke-width:15; pointer-events:stroke; cursor:help; vector-effect:non-scaling-stroke; }
  .gedge-anim { fill:none; stroke:var(--flow); stroke-width:3; stroke-linecap:round; stroke-dasharray:1 22; opacity:.32; pointer-events:none; vector-effect:non-scaling-stroke; animation:g-flow 3.2s linear infinite; }
  .is-focus .gedge-anim.dim { opacity:0; }
  .is-focus .gedge-anim.on { stroke:var(--focus); opacity:.85; }
  .garrow { fill:var(--control); }
  .garrow-flow { fill:var(--flow); }
  .garrow-hot { fill:var(--focus); }
  .edge-tooltip { position:fixed; z-index:50; max-width:min(390px,calc(100vw - 28px)); padding:10px 12px; color:var(--tooltip-text); background:var(--tooltip); border-radius:10px; box-shadow:var(--shadow); font-size:11px; line-height:1.65; white-space:pre-line; pointer-events:none; }
  .detail { position:sticky; top:16px; min-height:420px; max-height:calc(100vh - 32px); overflow:auto; scrollbar-gutter:stable; padding:20px; color:var(--ink); background:var(--panel-translucent); border:1px solid var(--line); border-radius:22px; box-shadow:var(--shadow); backdrop-filter:blur(18px); }
  .d-topline { display:flex; align-items:center; justify-content:space-between; margin-bottom:17px; color:var(--faint); font-size:8.5px; font-weight:750; letter-spacing:.18em; }
  .d-index { color:var(--accent); letter-spacing:.08em; }
  .d-head { display:flex; align-items:center; gap:12px; }
  .d-badge { width:44px; height:44px; flex:0 0 auto; display:flex; align-items:center; justify-content:center; color:var(--accent); background:color-mix(in srgb,var(--accent) 11%,transparent); border:1px solid color-mix(in srgb,var(--accent) 23%,transparent); border-radius:14px; font-size:16px; font-weight:800; }
  .d-title { font-size:17px; line-height:1.35; font-weight:750; letter-spacing:-.015em; }
  .d-sub { margin-top:3px; color:var(--muted); font-size:10.5px; }
  .d-tags { display:flex; flex-wrap:wrap; gap:6px; margin:16px 0 12px; }
  .tag { display:inline-flex; align-items:center; min-height:22px; padding:2px 8px; color:var(--muted); background:var(--tag); border:1px solid var(--line); border-radius:6px; font-size:9.5px; }
  .tag.ok { color:var(--ok); border-color:color-mix(in srgb,var(--ok) 28%,transparent); background:color-mix(in srgb,var(--ok) 7%,transparent); }
  .tag.bad { color:var(--bad); border-color:color-mix(in srgb,var(--bad) 28%,transparent); background:color-mix(in srgb,var(--bad) 7%,transparent); }
  .d-live { display:flex; align-items:flex-start; gap:9px; margin:12px 0; padding:10px 11px; color:var(--live-text); background:var(--live-bg); border:1px solid var(--live-border); border-radius:10px; font-size:10.5px; line-height:1.65; white-space:pre-wrap; }
  .d-live-dot { width:6px; height:6px; flex:0 0 auto; margin-top:5px; background:var(--live-dot); border-radius:50%; box-shadow:0 0 0 3px color-mix(in srgb,var(--live-dot) 12%,transparent); }
  .d-sec { display:flex; align-items:center; gap:7px; margin:20px 0 8px; color:var(--faint); font-size:9px; font-weight:800; letter-spacing:.16em; text-transform:uppercase; }
  .d-sec:after { content:""; height:1px; flex:1; background:var(--line); }
  .d-count { min-width:20px; padding:1px 6px; color:var(--muted); background:var(--tag); border:1px solid var(--line); border-radius:999px; font-size:9px; letter-spacing:0; text-align:center; }
  .d-desc { padding:12px 13px; color:var(--muted); background:var(--canvas); border:1px solid var(--line); border-left:3px solid var(--accent); border-radius:0 10px 10px 0; font-size:11.5px; line-height:1.8; }
  .d-conns { display:flex; flex-direction:column; }
  .conn { padding:12px 0; border-bottom:1px solid var(--line); }
  .conn:last-child { border-bottom:0; }
  .conn-meta { display:flex; align-items:center; gap:6px; margin-bottom:6px; color:var(--faint); font-size:8.5px; letter-spacing:.08em; }
  .conn-kind { padding:1px 5px; border-radius:4px; color:var(--control); background:var(--tag); }
  .conn-kind.kind-flow { color:var(--flow); }
  .conn-kind.kind-support { color:var(--muted); }
  .conn-line { display:flex; align-items:center; gap:7px; }
  .conn-dir { width:18px; flex:0 0 18px; color:var(--accent); font-size:14px; font-weight:700; text-align:center; }
  .conn-label { margin:6px 0 0 25px; color:var(--muted); font-size:10.5px; line-height:1.65; }
  .nchip { appearance:none; display:inline-flex; align-items:center; gap:6px; max-width:100%; padding:3px 9px 3px 4px; color:var(--ink); background:var(--card); border:1px solid var(--line-strong); border-radius:999px; font:550 10.5px/1.4 ui-sans-serif,system-ui,sans-serif; cursor:pointer; transition:border-color .16s,transform .16s; }
  .nchip:hover { border-color:var(--accent); transform:translateY(-1px); }
  .nchip-ico { width:19px; height:19px; flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; color:var(--accent); background:color-mix(in srgb,var(--accent) 11%,transparent); border-radius:50%; font-size:9px; font-weight:800; }
  .d-hint { margin-top:18px; padding-top:14px; color:var(--faint); border-top:1px solid var(--line); font-size:9.5px; line-height:1.8; }
  kbd { padding:1px 4px; color:var(--muted); background:var(--tag); border:1px solid var(--line-strong); border-radius:4px; font:9px ui-monospace,monospace; }
  .notes-panel { display:grid; grid-template-columns:150px 1fr; gap:24px; margin-top:18px; padding:18px 20px; background:var(--panel-translucent); border:1px solid var(--line); border-radius:18px; }
  .notes-title { color:var(--muted); font-size:9px; font-weight:800; letter-spacing:.16em; }
  .notes-title span { display:block; margin-top:5px; color:var(--faint); font-size:10px; font-weight:500; letter-spacing:0; }
  .notes { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px 28px; margin:0; padding:0; list-style:none; counter-reset:note; }
  .notes li { position:relative; padding-left:24px; color:var(--faint); font-size:10.5px; line-height:1.7; counter-increment:note; }
  .notes li:before { content:"0" counter(note); position:absolute; left:0; top:1px; color:var(--primary); font:8px ui-monospace,monospace; }
  @keyframes g-flow { to { stroke-dashoffset:-46; } }
  @keyframes live-pulse { 50% { opacity:.35; } }
  @media (max-width:1280px) {
    .wrap { grid-template-columns:minmax(0,1fr) 330px; }
    .toolbar-meta .metric { display:none; }
  }
  @media (max-width:1080px) {
    .wrap { grid-template-columns:1fr; }
    .detail { position:static; max-height:none; min-height:0; }
    .graph-scroll { max-height:none; }
    svg { height:auto; min-height:0; max-height:none; }
    .notes { grid-template-columns:1fr; }
  }
  @media (max-width:720px) {
    body { padding:18px 14px 28px; }
    .hero,.toolbar { align-items:flex-start; flex-direction:column; }
    .hero-side { align-items:flex-start; }
    h1 { font-size:24px; }
    .time { border:0; padding:0; }
    .canvas-help,.canvas-sub,.canvas-divider { display:none; }
    .notes-panel { grid-template-columns:1fr; gap:12px; }
  }
  @media (max-height:800px) and (min-width:1081px) { .graph-scroll,svg { min-height:480px; } }
  @media (prefers-reduced-motion:reduce) {
    *,*:before,*:after { scroll-behavior:auto !important; animation:none !important; transition:none !important; }
    .gedge-anim { display:none; }
    .gnode:hover,.btn:hover,.nchip:hover { transform:none; }
  }
</style>
</head><body>
<header class="hero">
  <div class="hero-brand">
    <div class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    <div>
      <div class="eyebrow"><span class="eyebrow-dot"></span>MOSS · OPERATING TOPOLOGY</div>
      <h1>${escapeHtml(graph.title)}</h1>
      <p class="subtitle">${escapeHtml(graph.subtitle)}</p>
    </div>
  </div>
  <div class="hero-side">
    <div class="live-pill"><i></i>LIVE SYSTEM MAP <b>/ 5 LAYERS</b></div>
    <div class="hero-actions">
      ${standalone ? '' : '<a class="btn" href="/plugins/lneoi-moss/">← 工单板</a>'}
      ${standalone ? '' : '<a class="btn" href="/plugins/lneoi-moss/graph.json">{ } JSON</a>'}
      ${standalone ? '' : '<button class="btn" id="open-browser" type="button" title="用系统默认浏览器打开全屏图谱（字体更大；导出含运行状态，Worker 会话标识脱敏）">浏览器查看 ↗</button>'}
      <a class="btn primary" href="javascript:location.reload()">刷新数据 ↻</a>
    </div>
  </div>
</header>
<section class="toolbar" aria-label="图例与图谱信息">
  <div class="legend">
    ${legend}
    <span class="legend-separator"></span>
    <span class="lchip"><i class="eline flow"></i>工作主线</span>
    <span class="lchip"><i class="eline control"></i>控制 / 派工</span>
    <span class="lchip"><i class="eline support"></i>基础支撑</span>
  </div>
  <div class="toolbar-meta">
    <span class="metric"><b>${graph.nodes.length}</b> NODES&nbsp;&nbsp; <b>${graph.edges.length}</b> EDGES</span>
    <span class="time">${escapeHtml(generatedAtText)}</span>
  </div>
</section>
<main class="wrap">
  <section class="graph-shell" aria-label="交互式工作模式拓扑">
    <div class="canvas-bar">
      <div class="canvas-title"><span class="signal"></span>SYSTEM TOPOLOGY<span class="canvas-divider"></span><span class="canvas-sub">五层协作图谱</span></div>
      <div class="canvas-actions"><span class="canvas-help">点击节点聚焦 · 悬停连线读说明</span><button class="btn small" id="overview-reset" type="button">⌂ 总览</button></div>
    </div>
    <div class="graph-scroll" id="graph-scroll">
      <svg id="graph-svg" viewBox="0 0 ${graph.width} ${graph.height}" preserveAspectRatio="xMidYMin meet" role="img" aria-label="${escapeHtml(graph.title)}">
        <desc>入口、需求与计划主线、开发验收、控制面、基础能力五层关系图。节点可点击或使用 Enter、Space 选择。</desc>
        <defs>
          <linearGradient id="g-core-gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--core-a)"></stop><stop offset="1" stop-color="var(--core-b)"></stop></linearGradient>
          <marker id="g-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path class="garrow" d="M1 1 L7 4 L1 7 Z"></path></marker>
          <marker id="g-arrow-flow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path class="garrow-flow" d="M1 1 L7 4 L1 7 Z"></path></marker>
          <marker id="g-arrow-start" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path class="garrow" d="M1 1 L7 4 L1 7 Z"></path></marker>
          <marker id="g-arrow-hot" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path class="garrow-hot" d="M1 1 L7 4 L1 7 Z"></path></marker>
          <marker id="g-arrow-start-hot" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path class="garrow-hot" d="M1 1 L7 4 L1 7 Z"></path></marker>
          <pattern id="g-grid" width="28" height="28" patternUnits="userSpaceOnUse"><circle class="ggrid-dot" cx="1" cy="1" r=".75"></circle></pattern>
        </defs>
        <rect class="gcanvas" x="0" y="0" width="${graph.width}" height="${graph.height}"></rect>
        <rect class="ggrid" x="0" y="0" width="${graph.width}" height="${graph.height}" fill="url(#g-grid)"></rect>
        ${bandSvg}
        <g class="control-caption" aria-hidden="true"><text class="control-title" x="170" y="606">CONTROL BUS</text><text class="control-copy" x="170" y="629">派工 / 回报 / 授权 / 复验</text><text x="170" y="652">贯穿所有阶段，不决定阶段顺序 ↑</text></g>
        <g id="edges">${edgeSvg}</g>
        <g id="flow-pulses" aria-hidden="true">${flowSvg}</g>
        <g id="nodes">${nodeSvg}</g>
      </svg>
    </div>
  </section>
  <aside class="detail kind-core" id="detail" aria-live="polite"></aside>
</main>
<footer class="notes-panel">
  <div class="notes-title">READING NOTES<span>如何阅读这张图</span></div>
  <ol class="notes">${notes}</ol>
</footer>
<div class="edge-tooltip" id="edge-tooltip" role="tooltip" hidden></div>
<script type="application/json" id="graph-data">${safeJson}</script>
<script>
(function () {
  var data = JSON.parse(document.getElementById('graph-data').textContent);
  var kinds = ${kindJson};
  var byId = {}; data.nodes.forEach(function (n) { byId[n.id] = n; });
  var svg = document.getElementById('graph-svg');
  var scroller = document.getElementById('graph-scroll');
  var panel = document.getElementById('detail');
  var reset = document.getElementById('overview-reset');
  var tooltip = document.getElementById('edge-tooltip');
  var hoverEdge = null;
  function esc(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function glyphOf(kind) { return (kinds.glyph && kinds.glyph[kind]) || '·'; }
  function glyphOfNode(n) { return (n && n.glyph) || glyphOf(n && n.kind); }
  function labelOf(kind) { return (kinds.label && kinds.label[kind]) || kind || '未知'; }
  function nodeChip(id) {
    var n = byId[id];
    if (!n) return '<span class="nchip">' + esc(id) + '</span>';
    return '<button type="button" class="nchip kind-' + esc(n.kind) + '" data-goto="' + esc(id) + '"><span class="nchip-ico">' + esc(glyphOfNode(n)) + '</span>' + esc(n.label) + '</button>';
  }
  function baseArrow(p) { return p.classList.contains('kind-flow') ? 'url(#g-arrow-flow)' : 'url(#g-arrow)'; }
  function paintArrow(p, hot) {
    var focusedHot = hot || (p.classList.contains('on') && svg.classList.contains('is-focus'));
    p.setAttribute('marker-end', focusedHot ? 'url(#g-arrow-hot)' : baseArrow(p));
    if (p.getAttribute('data-bidir') === '1') p.setAttribute('marker-start', focusedHot ? 'url(#g-arrow-start-hot)' : 'url(#g-arrow-start)');
  }
  function select(id) {
    var n = byId[id]; if (!n) return;
    hideEdgeTip();
    var related = {}; related[id] = true;
    data.edges.forEach(function (e) { if (e.from === id || e.to === id) { related[e.from] = true; related[e.to] = true; } });
    Array.prototype.forEach.call(svg.querySelectorAll('.gnode'), function (g) {
      var gid = g.getAttribute('data-id');
      g.classList.toggle('selected', gid === id);
      g.classList.toggle('near', gid !== id && related[gid] === true);
      g.classList.toggle('dim', related[gid] !== true);
      g.setAttribute('aria-pressed', gid === id ? 'true' : 'false');
    });
    Array.prototype.forEach.call(svg.querySelectorAll('.gedge'), function (p) {
      var on = p.getAttribute('data-from') === id || p.getAttribute('data-to') === id;
      p.classList.toggle('on', on);
      p.classList.toggle('dim', !on);
      paintArrow(p, false);
    });
    Array.prototype.forEach.call(svg.querySelectorAll('.gedge-anim'), function (p) {
      var on = p.getAttribute('data-from') === id || p.getAttribute('data-to') === id;
      p.classList.toggle('on', on);
      p.classList.toggle('dim', !on);
    });
    var edges = data.edges.filter(function (e) { return e.from === id || e.to === id; });
    var tags = [];
    tags.push('<span class="tag">' + esc(labelOf(n.kind)) + '</span>');
    if (n.pkg) tags.push('<span class="tag">' + esc(n.pkg) + '</span>');
    if (n.version) tags.push('<span class="tag">v' + esc(n.version) + '</span>');
    if (n.installed === false) tags.push('<span class="tag bad">未安装</span>');
    else if (n.pkg) tags.push('<span class="tag ok">● 已安装</span>');
    if (n.worker) tags.push('<span class="tag">WORKER / ' + esc(n.worker) + '</span>');
    var number = String(data.nodes.indexOf(n) + 1).padStart(2, '0');
    var html = [];
    html.push('<div class="d-topline"><span>NODE INSPECTOR</span><span class="d-index">NODE / ' + number + '</span></div>');
    html.push('<div class="d-head"><div class="d-badge">' + esc(glyphOfNode(n)) + '</div><div><div class="d-title">' + esc(n.label) + '</div><div class="d-sub">' + esc(n.layer) + '</div></div></div>');
    html.push('<div class="d-tags">' + tags.join('') + '</div>');
    if (n.live) html.push('<div class="d-live"><span class="d-live-dot"></span><span>' + esc(n.live) + '</span></div>');
    html.push('<div class="d-sec">ROLE / 它做什么</div>');
    html.push('<div class="d-desc">' + esc(n.desc) + '</div>');
    html.push('<div class="d-sec">CONNECTIONS / 相邻关系 <span class="d-count">' + edges.length + '</span></div>');
    html.push('<div class="d-conns">' + edges.map(function (e) {
      var otherId = e.from === id ? e.to : e.from;
      var dir = e.bidirectional ? '↔' : (e.from === id ? '→' : '←');
      var dirText = e.bidirectional ? '双向' : (e.from === id ? '输出' : '输入');
      var kind = e.kind || 'support';
      var kindName = kind === 'flow' ? '工作主线' : (kind === 'control' ? '控制派工' : '基础支撑');
      return '<div class="conn"><div class="conn-meta"><span class="conn-kind kind-' + esc(kind) + '">' + kindName + '</span><span>' + dirText + '</span></div><div class="conn-line"><span class="conn-dir">' + dir + '</span>' + nodeChip(otherId) + '</div><div class="conn-label">' + esc(e.label) + '</div></div>';
    }).join('') + '</div>');
    html.push('<div class="d-hint">点击相邻节点继续探索；按 <kbd>Enter</kbd> / <kbd>Space</kbd> 选择，<kbd>Esc</kbd> 返回总览。<br>悬停任意连线可读取完整输入 / 输出说明。</div>');
    panel.className = 'detail kind-' + n.kind;
    panel.setAttribute('data-selected', id);
    panel.innerHTML = html.join('');
  }
  function focusSelect(id) { svg.classList.add('is-focus'); select(id); }
  function overview() { svg.classList.remove('is-focus'); select('moss'); }
  function revealNode(id) {
    var n = byId[id]; if (!n) return;
    var rect = svg.getBoundingClientRect();
    var scale = Math.min(rect.width / data.width, rect.height / data.height);
    var offsetX = (rect.width - data.width * scale) / 2;
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    scroller.scrollTo({
      left: Math.max(0, offsetX + (n.x + n.w / 2) * scale - scroller.clientWidth / 2),
      top: Math.max(0, (n.y + n.h / 2) * scale - scroller.clientHeight / 2),
      behavior: reduced ? 'auto' : 'smooth',
    });
  }
  function moveEdgeTip(ev) {
    if (tooltip.hidden) return;
    var gap = 14;
    var x = ev.clientX + gap;
    var y = ev.clientY + gap;
    if (x + tooltip.offsetWidth > window.innerWidth - 10) x = ev.clientX - tooltip.offsetWidth - gap;
    if (y + tooltip.offsetHeight > window.innerHeight - 10) y = ev.clientY - tooltip.offsetHeight - gap;
    tooltip.style.left = Math.max(10, x) + 'px';
    tooltip.style.top = Math.max(10, y) + 'px';
  }
  function hideEdgeTip() {
    tooltip.hidden = true;
    if (hoverEdge) {
      hoverEdge.classList.remove('is-hovered');
      paintArrow(hoverEdge, false);
      hoverEdge = null;
    }
  }
  function showEdgeTip(hit, ev) {
    hideEdgeTip();
    var index = Number(hit.getAttribute('data-edge'));
    var edge = data.edges[index]; if (!edge) return;
    hoverEdge = svg.querySelector('.gedge[data-edge="' + index + '"]');
    if (hoverEdge) { hoverEdge.classList.add('is-hovered'); paintArrow(hoverEdge, true); }
    var from = byId[edge.from] ? byId[edge.from].label : edge.from;
    var to = byId[edge.to] ? byId[edge.to].label : edge.to;
    var kind = edge.kind === 'flow' ? '工作主线' : (edge.kind === 'control' ? '控制 / 派工' : '基础支撑');
    tooltip.textContent = kind + '  ·  ' + from + (edge.bidirectional ? ' ↔ ' : ' → ') + to + '\\n' + edge.label;
    tooltip.hidden = false;
    moveEdgeTip(ev);
  }
  svg.addEventListener('click', function (ev) {
    var g = ev.target && ev.target.closest ? ev.target.closest('.gnode') : null;
    if (g) focusSelect(g.getAttribute('data-id'));
  });
  svg.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') { ev.preventDefault(); overview(); return; }
    if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
    var g = ev.target && ev.target.closest ? ev.target.closest('.gnode') : null;
    if (g) { ev.preventDefault(); focusSelect(g.getAttribute('data-id')); }
  });
  svg.addEventListener('pointerover', function (ev) {
    var hit = ev.target && ev.target.closest ? ev.target.closest('.gedge-hit') : null;
    if (hit) showEdgeTip(hit, ev);
  });
  svg.addEventListener('pointermove', function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest('.gedge-hit')) moveEdgeTip(ev);
  });
  svg.addEventListener('pointerout', function (ev) {
    var hit = ev.target && ev.target.closest ? ev.target.closest('.gedge-hit') : null;
    var nextHit = ev.relatedTarget && ev.relatedTarget.closest ? ev.relatedTarget.closest('.gedge-hit') : null;
    if (hit && nextHit !== hit) hideEdgeTip();
  });
  panel.addEventListener('click', function (ev) {
    var chip = ev.target && ev.target.closest ? ev.target.closest('[data-goto]') : null;
    if (chip) { var id = chip.getAttribute('data-goto'); focusSelect(id); revealNode(id); }
  });
  reset.addEventListener('click', overview);
  var openBtn = document.getElementById('open-browser');
  if (openBtn) openBtn.addEventListener('click', function () {
    var oldText = openBtn.textContent;
    openBtn.disabled = true;
    openBtn.textContent = '打开中…';
    fetch('/plugins/lneoi-moss/graph/open', {
      method: 'POST',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var json = null;
          try { json = text ? JSON.parse(text) : null; } catch (e) {}
          if (!res.ok || !json || json.ok === false) throw new Error((json && json.error) || ('HTTP ' + res.status));
          return json;
        });
      })
      .then(function (json) {
        if (json.opened) {
          openBtn.textContent = '已打开浏览器 ↗';
          setTimeout(function () { openBtn.textContent = oldText; openBtn.disabled = false; }, 2000);
        } else {
          openBtn.textContent = oldText;
          openBtn.disabled = false;
          alert('已导出 HTML，但未能自动打开浏览器：\\n' + json.path + (json.reason ? '\\n' + json.reason : ''));
        }
      })
      .catch(function (error) {
        openBtn.textContent = oldText;
        openBtn.disabled = false;
        alert('打开浏览器失败：' + (error && error.message ? error.message : error));
      });
  });
  select('moss');
})();
</script>
</body></html>`
}

/**
 * 注册 HTTP 路由。返回一个 disposer（卸载插件时清理）。
 * @param {{webServer:any, engine:object, getHealth?:Function, getWorkerProgress?:Function, getDesktopFiles?:Function, dshHome?:string, openTimeoutMs?:number, base?:string, logger?:(s:string)=>void}} options
 */
export function registerPanelRoutes({
  webServer,
  engine,
  getHealth,
  getWorkerProgress,
  getDesktopFiles,
  dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  openTimeoutMs = 10000,
  base = '/plugins/lneoi-moss',
  logger = () => {},
} = {}) {
  if (!webServer || typeof webServer.register !== 'function') return () => {}
  const cleanBase = String(base).replace(/\/+$/, '')
  const send = (req, res, status, type, body) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
  const disposers = [
    webServer.register({
      kind: 'exact',
      path: cleanBase,
      handler(req, res) {
        res.writeHead(302, { location: `${cleanBase}/` })
        res.end()
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/`,
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        try {
          const data = buildPanelData({ engine, getHealth, getWorkerProgress })
          send(req, res, 200, 'text/html; charset=utf-8', renderPanelHtml(data))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger(`panel render failed: ${message}`)
          send(req, res, 500, 'text/plain; charset=utf-8', `lneoi-moss panel error: ${message}`)
        }
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/data`,
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        try {
          const data = buildPanelData({ engine, getHealth, getWorkerProgress })
          send(req, res, 200, 'application/json; charset=utf-8', JSON.stringify(data, null, 2))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger(`panel data failed: ${message}`)
          send(req, res, 500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: message }))
        }
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/completions`,
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        try {
          let sessionId = ''
          try {
            sessionId = new URL(String(req.url || ''), 'http://localhost').searchParams.get('sessionId') || ''
          } catch {
            sessionId = ''
          }
          const cards = buildCompletionCards({ engine, sessionId })
          send(req, res, 200, 'application/json; charset=utf-8', JSON.stringify({
            ok: true,
            generatedAt: new Date().toISOString(),
            ...cards,
          }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger(`completion cards failed: ${message}`)
          send(req, res, 500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: message }))
        }
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/graph`,
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        try {
          const graph = buildWorkModeGraph({ engine, getHealth })
          send(req, res, 200, 'text/html; charset=utf-8', renderGraphHtml(graph))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger(`graph render failed: ${message}`)
          send(req, res, 500, 'text/plain; charset=utf-8', `lneoi-moss graph error: ${message}`)
        }
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/graph.json`,
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        try {
          const graph = buildWorkModeGraph({ engine, getHealth })
          send(req, res, 200, 'application/json; charset=utf-8', JSON.stringify(graph, null, 2))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger(`graph data failed: ${message}`)
          send(req, res, 500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: message }))
        }
      },
    }),
    webServer.register({
      kind: 'exact',
      path: `${cleanBase}/graph/open`,
      handler(req, res) {
        if (req.method !== 'POST') {
          send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
          return
        }
        // 生成自包含 HTML（file:// 打开，无需 DSH 登录态）并交给宿主默认浏览器打开。
        void (async () => {
          try {
            const graph = buildWorkModeGraph({ engine, getHealth })
            const html = renderGraphHtml(graph, { standalone: true })
            // 每次请求独立文件，避免并发覆盖；历史导出由用户手动清理，不自动删除。
            const file = path.join(dshHome, 'lneoi-moss', 'exports', `work-mode-graph-${Date.now()}-${randomUUID()}.html`)
            fs.mkdirSync(path.dirname(file), { recursive: true })
            fs.writeFileSync(file, html, 'utf8')
            let opened = false
            let reason = ''
            const desktopFiles = typeof getDesktopFiles === 'function' ? getDesktopFiles() : undefined
            if (desktopFiles && typeof desktopFiles.open === 'function') {
              const controller = new AbortController()
              const timer = setTimeout(() => controller.abort(), Math.max(1, Number(openTimeoutMs) || 10000))
              try {
                await desktopFiles.open({ path: file }, controller.signal)
                opened = true
              } catch (error) {
                reason = error instanceof Error ? error.message : String(error)
              } finally {
                clearTimeout(timer)
              }
            } else {
              reason = 'desktopFiles 服务不可用'
            }
            if (opened) logger(`graph opened in browser: ${file}`)
            send(req, res, 200, 'application/json; charset=utf-8', JSON.stringify({
              ok: true,
              opened,
              path: file,
              ...(reason && !opened ? { reason } : {}),
            }))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger(`graph browser open failed: ${message}`)
            send(req, res, 500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: message }))
          }
        })()
      },
    }),
  ]
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${cleanBase}/fragment`,
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(req, res, 405, 'text/plain; charset=utf-8', 'method not allowed')
        return
      }
      try {
        const data = buildPanelData({ engine, getHealth, getWorkerProgress })
        const revision = panelDataRevision(data)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-panel-revision': revision,
        })
        res.end(req.method === 'HEAD' ? undefined : renderPanelHtml(data))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger(`panel fragment failed: ${message}`)
        send(req, res, 500, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: message }))
      }
    },
  }))
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 忽略清理失败
      }
    }
  }
}
