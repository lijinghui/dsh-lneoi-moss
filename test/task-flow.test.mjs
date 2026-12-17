import test from 'node:test'
import assert from 'node:assert/strict'

import { buildTaskFlows, buildThreadFlows, extractArtifacts, workerLabel } from '../lib/task-flow.js'

function ticket(id, worker, title, createdAt, extra = {}) {
  return {
    id, worker, title, threadId: 'chat:flow-main', createdAt,
    parentTicketId: null, childTicketIds: [], assignmentIds: [`asg-${id}`], reports: [], latestReport: null,
    ...extra,
  }
}

function report(id, status, summary, at, findings = []) {
  return { id, status, summary, at, findings }
}

test('同标题续作 + parent/child 才串联；同线程不相关任务保持独立', () => {
  const first = ticket('tkt-1', 'plan', '迁移任务', '2026-01-01T00:00:00.000Z', {
    latestReport: report('r1', 'ready', '交付 doc/迁移/a.md', '2026-01-01T01:00:00.000Z'),
  })
  first.reports = [first.latestReport]
  const second = ticket('tkt-2', 'backend', '迁移任务', '2026-01-02T00:00:00.000Z', {
    assignmentIds: ['a1', 'a2', 'a3'],
    latestReport: report('r2', 'ready', '实现 D:\\code\\fms\\Demo.java，同时引用 doc/迁移/a.md 与 doc/迁移/a.md', '2026-01-02T01:00:00.000Z'),
  })
  second.reports = [second.latestReport]
  const child = ticket('tkt-3', 'acceptance', '验收并修复导出', '2026-01-03T00:00:00.000Z', {
    parentTicketId: 'tkt-2',
    latestReport: report('r3', 'ready', '复验完成', '2026-01-03T01:00:00.000Z', [{ evidence: '证据 D:\\tmp\\导出.xlsx', route: 'sale/list' }]),
  })
  child.reports = [child.latestReport]
  second.childTicketIds = ['tkt-3']
  const unrelated = ticket('tkt-4', 'frontend', '另一个打包问题', '2026-01-04T00:00:00.000Z')
  const flows = buildTaskFlows([unrelated, child, second, first])
  const chain = flows.find((flow) => flow.ticketIds.includes('tkt-1'))
  assert.deepEqual(chain.ticketIds, ['tkt-1', 'tkt-2', 'tkt-3'])
  assert.deepEqual(chain.workers.map((item) => item.workerLabel), ['开发计划+DBA智能体', 'Java 后端智能体', '验收助手'])
  assert.equal(chain.steps[1].assignmentCount, 3, '同 worker 多次 Assignment 仍是一张工单节点')
  assert.deepEqual(chain.steps[2].previousWorkers.map((item) => item.worker), ['plan', 'backend'])
  assert.equal(chain.steps[1].artifacts.filter((item) => item.value === 'doc/迁移/a.md').length, 1)
  assert.ok(chain.steps[1].artifacts.some((item) => item.value.endsWith('Demo.java')))
  assert.ok(chain.steps[2].artifacts.some((item) => item.value.endsWith('导出.xlsx')))
  assert.ok(flows.some((flow) => flow.ticketIds.length === 1 && flow.ticketIds[0] === 'tkt-4'), '不同标题不能因同线程被伪造为后续任务')
})

test('latestReport 决定当前状态，ready 历史只用于产物；空 state 与无报告安全降级', () => {
  assert.deepEqual(buildTaskFlows({}), [])
  const item = ticket('tkt-empty', 'backend', '无报告任务', '2026-01-01T00:00:00.000Z')
  const flows = buildTaskFlows([item])
  assert.equal(flows[0].steps[0].summary, '尚无 Worker 报告')
  assert.deepEqual(flows[0].steps[0].artifacts, [])

  item.reports = [report('old', 'ready', '旧交付 doc/old.md', '2026-01-01T01:00:00.000Z')]
  item.latestReport = report('new', 'blocked', '当前等待用户确认', '2026-01-02T01:00:00.000Z')
  const current = buildTaskFlows([item])[0].steps[0]
  assert.equal(current.status, 'blocked')
  assert.equal(current.fullSummary, '当前等待用户确认')
  assert.ok(current.artifacts.some((artifact) => artifact.value === 'doc/old.md'))
})

test('产物提取覆盖盘符、doc、URL、引号内空格路径与去重，不编造普通文本', () => {
  const input = [
    '交付 doc/迁移/a.sql；再次 doc/迁移/a.sql',
    'D:\\code\\ts-erp4\\doc\\设计.md',
    '“D:\\My Files\\demo.sql”',
    'https://example.test/result.xlsx?download=1',
    'e2.ts_auth_system_menu_261215192557.txt',
    '-Dsonar.java...',
    '普通句子没有文件产物',
  ].join('；')
  const values = extractArtifacts(input)
  assert.equal(values.filter((value) => value === 'doc/迁移/a.sql').length, 1)
  assert.ok(values.includes('D:\\code\\ts-erp4\\doc\\设计.md'))
  assert.ok(values.includes('D:\\My Files\\demo.sql'))
  assert.ok(values.includes('https://example.test/result.xlsx?download=1'))
  assert.ok(values.every((value) => !value.includes('普通句子')))
  assert.ok(!values.includes('e2.ts'))
  assert.ok(!values.includes('sonar.java'))
  assert.ok(!values.includes('-Dsonar.java'))
})

test('长摘要、超量产物和 worker 中文名有界且 JSON 可序列化', () => {
  const longSummary = `交付 ${'很长的报告'.repeat(500)}`
  const manyPaths = Array.from({ length: 20 }, (_, index) => `doc/p${index}.md`).join('、')
  const item = ticket('tkt-long', 'hop', '长报告', '2026-01-01T00:00:00.000Z', {
    latestReport: report('long', 'ready', `${longSummary} ${manyPaths}`, '2026-01-01T01:00:00.000Z'),
  })
  item.reports = [item.latestReport]
  const step = buildTaskFlows([item])[0].steps[0]
  assert.equal(step.fullSummary.length, 1401)
  assert.equal(step.artifacts.length, 12)
  assert.equal(step.artifactTotal, 20)
  assert.equal(step.artifactsTruncated, true)
  assert.equal(workerLabel('hop'), 'Apache Hop 智能体')
  assert.equal(workerLabel('backend'), 'Java 后端智能体')
  assert.doesNotThrow(() => JSON.stringify(step))
})

test('会话线程时间线按创建时间排序并记录真实 previousWorkers，不改变严格任务分组', () => {
  const backend = ticket('tkt-15', 'backend', '后端同步旧表名', '2026-01-02T00:00:00.000Z', { threadId: 'chat:aee' })
  const plan = ticket('tkt-14', 'plan', '计划 DBA 收尾', '2026-01-01T00:00:00.000Z', {
    threadId: 'chat:aee',
    latestReport: report('plan-ready', 'ready', '交付 doc/迁移/表设计.md', '2026-01-01T01:00:00.000Z'),
  })
  plan.reports = [plan.latestReport]
  const acceptance = ticket('tkt-16', 'acceptance', '验收复验', '2026-01-03T00:00:00.000Z', { threadId: 'chat:aee' })
  const other = ticket('tkt-other', 'frontend', '其它线程任务', '2026-01-04T00:00:00.000Z', { threadId: 'chat:other' })
  const flows = buildThreadFlows([backend, acceptance, other, plan])
  const thread = flows.find((flow) => flow.threadId === 'chat:aee')
  assert.deepEqual(thread.ticketIds, ['tkt-14', 'tkt-15', 'tkt-16'])
  assert.deepEqual(thread.workers.map((item) => item.worker), ['plan', 'backend', 'acceptance'])
  assert.deepEqual(thread.steps[2].previousWorkers.map((item) => item.worker), ['plan', 'backend'])
  assert.ok(thread.steps[0].artifacts.some((item) => item.value === 'doc/迁移/表设计.md'))
  assert.equal(thread.relation, 'thread-timeline')
  assert.match(thread.groupRule, /不代表因果链/)
  const strict = buildTaskFlows([backend, acceptance, plan])
  assert.equal(strict.length, 3, '严格任务流仍不得按同线程合并不同标题')
})

test('空 threadId 不把不同工单合并成 unknown 假因果链，线程流按最后活跃排序', () => {
  const older = ticket('tkt-empty-1', 'backend', '空线程一', '2026-01-01T00:00:00.000Z', { threadId: '' })
  const newer = ticket('tkt-empty-2', 'plan', '空线程二', '2026-01-02T00:00:00.000Z', {
    threadId: '',
    latestReport: report('new-ready', 'ready', '完成', '2026-01-03T00:00:00.000Z'),
  })
  newer.reports = [newer.latestReport]
  const flows = buildThreadFlows([older, newer])
  assert.equal(flows.length, 2)
  assert.equal(flows[0].ticketIds[0], 'tkt-empty-2')
  assert.equal(flows[0].threadId, 'unknown:tkt-empty-2')
  assert.equal(flows[1].threadId, 'unknown:tkt-empty-1')
})
