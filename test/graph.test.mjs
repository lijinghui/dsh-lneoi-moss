import test from 'node:test'
import assert from 'node:assert/strict'

import { buildWorkModeGraph, edgeGeometry } from '../lib/graph.js'
import { createEngine, emptyState } from '../lib/engine.js'
import { renderGraphHtml } from '../lib/page.js'

function engineWithData() {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:graph', text: '给前端页面加导出' })
  e.route([{ action: 'accept', triggerId: 't1', worker: 'frontend' }])
  return e
}

test('工作模式图谱：包含全部 Agent / 插件节点（含 Kimi、雪花 ID、峰谷、规则库、MySQL、Chrome）', () => {
  const engine = engineWithData()
  const graph = buildWorkModeGraph({
    engine,
    getHealth: () => ({
      lastPause: { phase: 'valley', paused: false, source: 'service' },
      workers: { frontend: { sessionId: 'session-worker-1' } },
    }),
  })
  const ids = new Set(graph.nodes.map((n) => n.id))
  for (const id of [
    'user', 'ai-group', 'kimi', 'todo-queue', 'schedule', 'moss',
    'frontend', 'backend', 'acceptance', 'hop',
    'tariff-gate', 'snowflake-gate', 'mysql-readonly', 'rule-hub', 'chrome-bridge',
  ]) {
    assert.ok(ids.has(id), `缺少节点 ${id}`)
  }
  const byId = Object.fromEntries(graph.nodes.map((n) => [n.id, n]))
  assert.match(byId['snowflake-gate'].desc, /snowflake_gate/)
  assert.match(byId['snowflake-gate'].desc, /19~20/)
  assert.match(byId['backend'].desc, /mvn/)
  assert.match(byId.moss.live, /mode=observe/)
  assert.match(byId.frontend.live, /工单 1/)
  assert.match(byId['tariff-gate'].live, /phase=valley|当前 valley/)
  assert.equal(byId.kimi.pkg, 'dsh-kimi-agent')
  assert.match(byId.kimi.desc, /kimi-coding\/k3\.1-pro/)
  assert.match(byId.kimi.desc, /主动点名/)
  assert.match(byId.kimi.desc, /独立第二方案/)
  assert.match(byId.kimi.desc, /~\/\.dsh\/kimi-agent\//)
  assert.match(byId.kimi.desc, /不经过 lneoi-moss Worker 派工/)
  assert.equal(byId.kimi.worker, undefined)
  assert.match(byId['rule-hub'].desc, /Kimi/)
  assert.match(graph.notes.join('\n'), /默认不自动双写 deposits/)
})

test('工作模式图谱：边（使用关系）覆盖派工 / 回报 / 修复 / 雪花 ID / 探针 / 规则库', () => {
  const graph = buildWorkModeGraph({ engine: createEngine({ state: emptyState() }) })
  const has = (from, to) => graph.edges.some((e) => e.from === from && e.to === to)
  assert.ok(has('moss', 'frontend'))
  assert.ok(has('moss', 'backend'))
  assert.ok(has('moss', 'acceptance'))
  assert.ok(has('moss', 'hop'))
  assert.ok(has('acceptance', 'backend'))
  assert.ok(has('acceptance', 'chrome-bridge'))
  assert.ok(has('backend', 'snowflake-gate'))
  assert.ok(has('backend', 'mysql-readonly'))
  assert.ok(has('backend', 'rule-hub'))
  assert.ok(has('hop', 'rule-hub'))
  assert.ok(has('moss', 'tariff-gate'))
  assert.ok(has('user', 'kimi'))
  assert.ok(has('review-req', 'kimi'))
  assert.ok(has('review-plan', 'kimi'))
  assert.ok(!has('moss', 'kimi'), 'Kimi 不应由 moss 派工')
  assert.ok(has('kimi', 'rule-hub'), 'Kimi 规则/经验应实时汇总到统一 rule-hub（只读聚合）')
  const snowflake = graph.edges.find((e) => e.from === 'backend' && e.to === 'snowflake-gate')
  assert.match(snowflake.label, /设备码/)
})

test('工作模式图谱：edgeGeometry 给每条边算出起止点与路径', () => {
  const graph = buildWorkModeGraph({ engine: createEngine({ state: emptyState() }) })
  const map = Object.fromEntries(graph.nodes.map((n) => [n.id, n]))
  for (const edge of graph.edges) {
    const geo = edgeGeometry(edge, map)
    assert.ok(geo, `边无几何信息：${edge.from}->${edge.to}`)
    assert.match(geo.d, /^M .+ Q .+ .+$/)
  }
})

test('工作模式图谱：Kimi → rule-hub 独立通道不穿过任何节点卡片内部', () => {
  const graph = buildWorkModeGraph({ engine: createEngine({ state: emptyState() }) })
  const map = Object.fromEntries(graph.nodes.map((n) => [n.id, n]))
  const edge = graph.edges.find((e) => e.from === 'kimi' && e.to === 'rule-hub')
  const geo = edgeGeometry(edge, map)
  assert.ok(Array.isArray(geo.points) && geo.points.length >= 4)
  const intersects = (a, b, node) => {
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) * 2))
    for (let index = 0; index <= steps; index += 1) {
      const t = index / steps
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      if (x > node.x && x < node.x + node.w && y > node.y && y < node.y + node.h) return true
    }
    return false
  }
  for (let index = 0; index + 1 < geo.points.length; index += 1) {
    for (const node of graph.nodes) assert.equal(intersects(geo.points[index], geo.points[index + 1], node), false, `${edge.from} → ${edge.to} 穿过 ${node.id}`)
  }
})

test('工作模式图谱：HTML 渲染内嵌节点/边与交互数据', () => {
  const graph = buildWorkModeGraph({ engine: engineWithData() })
  const html = renderGraphHtml(graph)
  assert.match(html, /lneoi-moss 工作模式图谱/)
  assert.match(html, /雪花 ID 门禁/)
  assert.match(html, /dsh-snowflake-gate/)
  assert.match(html, /data-id="moss"/)
  assert.match(html, /data-id="kimi"/)
  assert.match(html, /kimi-coding\/k3\.1-pro/)
  assert.match(html, /id="graph-data"/)
  assert.match(html, /select\('moss'\)/)
  assert.ok(html.includes('/plugins/lneoi-moss/graph.json'))
})
