/**
 * Super-agent 最小原型 · 端到端演示脚本（内存状态，不连真实会话）
 *
 * 运行：node test/demo.mjs
 */

import { createEngine, emptyState } from '../lib/engine.js'

const e = createEngine({ state: emptyState() })

function print(title, value) {
  console.log(`\n== ${title} ==`)
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

// 1. 当前对话里用户明确派活 → explicit candidate
let r = e.receive({ id: 'demo-1', source: 'chat', threadId: 'chat:demo', text: '给采购订单列表加一个导出按钮' })
print('1. 用户派活（explicit）', r)
print('   候选', e.candidates())

// 2. Router 接单，派给前端 Worker
r = e.route([{ action: 'accept', triggerId: 'demo-1', worker: 'frontend', title: '采购订单列表导出按钮' }])
print('2. Router accept → 前端 Worker', r)
const frontTicket = r.results[0].ticketId
print('   外发 ack', e.outbox().at(-1))

// 3. Worker 报告 progress → ready
print('3. Worker 进度', e.report(frontTicket, { status: 'progress', summary: '已加工具栏按钮，正在自查' }))
print('   Worker 交付', e.report(frontTicket, { status: 'ready', summary: '已实现并通过 frontend_page_check' }))
print('   工单阶段', e.ticket(frontTicket).stage)

// 4. 用户 follow-up：验收 → 新派给验收 Worker（另一个明确候选）
r = e.receive({ id: 'demo-2', source: 'chat', threadId: 'chat:demo-2', text: '用验收助手黑盒验收采购订单导出按钮' })
print('4. 用户派验收（explicit）', r)
r = e.route([{ action: 'accept', triggerId: 'demo-2', worker: 'acceptance' }])
print('   Router accept → 验收 Worker', r)
const acceptTicket = r.results[0].ticketId

// 5. 验收 Worker 受阻并提问 → person/answer + attention
print('5. 验收受阻', e.report(acceptTicket, {
  status: 'blocked', summary: 'E2E 标签组未登录', question: '请在 Chrome 的 [RPA] 标签组装好登录态后回我「继续」',
}))
print('   待人工', e.overview().waitingForHuman)

// 6. 用户回答 → 同一工单 follow-up，恢复 working
print('6. 用户回答（follow-up）', e.receive({ id: 'demo-3', source: 'chat', threadId: 'chat:demo-2', text: '已登录，继续' }))
print('   工单阶段', e.ticket(acceptTicket).stage)
print('   验收完成', e.report(acceptTicket, { status: 'ready', summary: '搜索/分页/导出 13 项通过' }))

// 7. 定时任务触发的推断型：observe 只记录 would accept
print('7. 定时触发（inferred, observe）', e.receive({
  id: 'demo-4', source: 'schedule', threadId: 'schedule:weekly-report', text: '每周一生成采购报表（Hop 工作流）',
}))
print('   决定记录', e.decisions().at(-1))
print('   工单总数（应仍为 2）', e.tickets().length)

// 8. 停止一个工单
print('8. 停止前端工单', e.route([{ action: 'stop', ticketId: frontTicket, reason: '需求取消' }]))
print('   最终总览', e.overview())

// 9. 后端智能体作为第四个 Worker
r = e.receive({ id: 'demo-5', source: 'chat', threadId: 'chat:demo-3', text: '后端给报表接口补一个导出字段并配菜单权限' })
print('9. 用户派后端（explicit）', r)
r = e.route([{ action: 'accept', triggerId: 'demo-5', worker: 'backend' }])
print('   Router accept → 后端 Worker', r)
const backendTicket = r.results[0].ticketId
print('   后端交付', e.report(backendTicket, { status: 'ready', summary: '接口、Mapper 与菜单 SQL 已交付（SQL 只交付不执行）' }))
print('   后端工单阶段', e.ticket(backendTicket).stage)
