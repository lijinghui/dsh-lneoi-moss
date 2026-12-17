import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createEngine, emptyState } from '../lib/engine.js'
import { buildPanelData, escapeHtml, panelDataRevision, registerPanelRoutes, renderPanelHtml } from '../lib/page.js'

function makeState() {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 't1', source: 'chat', threadId: 'chat:panel', text: '验收采购订单页面' })
  const { ticketId } = e.route([{ action: 'accept', triggerId: 't1', worker: 'acceptance' }]).results[0]
  e.report(ticketId, { status: 'blocked', summary: '未登录', question: '请登录后继续' })
  // 推断型 observe：would accept
  e.receive({ id: 't2', source: 'schedule', threadId: 'schedule:panel', text: '每周生成前端页面报表' })
  // XSS 文本（也是 inferred observe）
  e.receive({ id: 't3', source: 'group', threadId: 'group:panel', text: '<img src=x onerror=alert(1)> 前端页面' })
  return { e, ticketId }
}

const health = {
  passes: 2,
  launched: 1,
  skipped: 0,
  running: false,
  lastPassAt: '2026-12-14T12:00:00.000Z',
  lastError: null,
  lastPause: { paused: false, phase: 'valley', stale: false, usable: true, reason: 'ok' },
  sources: { chat: { seen: 1 }, todo: null, schedule: { scans: 1 } },
  workers: { frontend: { sessionId: 'session-w' } },
}

test('panel：escapeHtml 转义', () => {
  assert.equal(escapeHtml('<script>&"\'</script>'), '&lt;script&gt;&amp;&quot;&#39;&lt;/script&gt;')
})

test('panel：稳定数据指纹不受 generatedAt 影响，刷新脚本不含整页 reload', () => {
  const { e } = makeState()
  const first = buildPanelData({ engine: e, getHealth: () => health })
  const second = { ...first, generatedAt: '2099-01-01T00:00:00.000Z' }
  assert.equal(panelDataRevision(first), panelDataRevision(second))
  const html = renderPanelHtml(first)
  assert.ok(!html.includes('location.reload'))
  assert.ok(html.includes('/plugins/lneoi-moss/fragment'))
  assert.ok(html.includes('x-panel-revision'))
  assert.ok(html.includes('new DOMParser().parseFromString'))
  assert.ok(html.includes('replaceWith(next)'))
  assert.ok(html.includes('window.getSelection()'))
  assert.ok(html.includes('captureAnchor()'))
  assert.ok(html.includes('syncPausedControl()'), 'patch 后需恢复暂停态按钮文案')
  assert.ok(html.includes('var filterValue'), 'patch 前需捕获工单过滤值')
  assert.ok(html.includes('nextFilter.value = hasOption ? filterValue'), 'patch 后需回填工单过滤值')
  assert.ok(html.includes("kind: 'detail'"), '阅读锚点需带区块/视图/序号，避免同名 details 取错')
  assert.ok(html.includes('anchor.key.index'), 'restoreAnchor 需按序号恢复同名锚点')
  assert.ok(html.includes('visibilitychange'))
  assert.ok(html.includes('pagehide'))
  assert.ok(html.includes('refresh-toggle'))
})

test('panel：数据与 Engine 状态一致，包含待人工 / wouldAccept / 健康', () => {
  const { e, ticketId } = makeState()
  const data = buildPanelData({ engine: e, getHealth: () => health })
  assert.equal(data.mode, 'observe')
  assert.equal(data.counts.waitingForHuman, 1)
  assert.ok(data.waitingForHuman.some((t) => t.id === ticketId && t.stage === 'person/answer'))
  assert.equal(data.tickets.length, e.tickets().length)
  assert.deepEqual(data.tickets.map((t) => t.id), e.tickets().map((t) => t.id))
  assert.ok(data.decisions.some((d) => d.wouldAccept === true))
  assert.ok(data.triggers.some((t) => t.id === 't2' && t.source === 'schedule'))
  assert.deepEqual(data.health, health)
})

test('panel：HTML 渲染包含工单/待人工/would accept，且转义 XSS 文本', () => {
  const { e, ticketId } = makeState()
  const html = renderPanelHtml(buildPanelData({ engine: e, getHealth: () => health }))
  assert.match(html, /lneoi-moss/)
  assert.match(html, new RegExp(ticketId))
  assert.match(html, /需要人工处理/)
  assert.match(html, /would accept/)
  assert.match(html, /person\/answer/)
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'))
  assert.ok(html.includes('&quot;passes&quot;: 2'))
})

test('panel：实时进度显示工具动作、等待返回、latestReport，并转义日志 XSS', () => {
  const { e, ticketId } = makeState()
  const xss = '<img src=x onerror=alert(1)> 正在编辑'
  const data = buildPanelData({
    engine: e,
    getHealth: () => health,
    getWorkerProgress: () => ({
      [ticketId]: {
        available: true,
        phase: 'edit',
        phaseLabel: '编辑代码',
        summary: xss,
        assistant: xss,
        waitingTool: { name: 'pwsh<script>', summary: xss },
        lastActivityAt: '2026-12-14T12:00:00.000Z',
      },
    }),
  })
  assert.equal(data.workerProgress[ticketId].latestReport.status, 'blocked')
  const html = renderPanelHtml(data)
  assert.match(html, /实时进度/)
  assert.match(html, /编辑代码/)
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt; 正在编辑'))
  assert.ok(!html.includes(xss))
  assert.ok(html.includes('等待 pwsh&lt;script&gt; 返回'))
  assert.match(html, /最近报告：blocked/)
})

test('panel：任务流展示中文 Worker 链、真实产物与可折叠报告并转义 XSS', () => {
  const e = createEngine({ state: emptyState() })
  e.receive({ id: 'flow-plan', source: 'chat', threadId: 'chat:flow-panel', text: '同一个迁移任务' })
  const planId = e.route([{ action: 'accept', triggerId: 'flow-plan', worker: 'plan' }]).results[0].ticketId
  e.report(planId, { status: 'ready', summary: '交付 doc/迁移/计划.md' })
  e.receive({ id: 'flow-backend', source: 'chat', threadId: 'chat:flow-panel', text: '同一个迁移任务', forceNew: true })
  const backendId = e.route([{ action: 'accept', triggerId: 'flow-backend', worker: 'backend' }]).results[0].ticketId
  e.report(backendId, { status: 'ready', summary: '实现 D:\\code\\Demo.java <img src=x onerror=alert(1)>' })
  const data = buildPanelData({ engine: e, getHealth: () => health })
  assert.equal(data.taskFlows.length, 1)
  assert.equal(data.threadFlows.length, 1)
  assert.deepEqual(data.threadFlows[0].steps.map((step) => step.workerLabel), ['开发计划+DBA智能体', 'Java 后端智能体'])
  assert.equal(data.threadFlows[0].relation, 'thread-timeline')
  assert.deepEqual(data.taskFlows[0].steps.map((step) => step.workerLabel), ['开发计划+DBA智能体', 'Java 后端智能体'])
  assert.equal(data.taskFlows[0].steps[1].previousWorkers[0].worker, 'plan')
  assert.doesNotThrow(() => JSON.stringify(data))
  const html = renderPanelHtml(data)
  assert.match(html, /任务流程 \/ Worker 链路/)
  assert.match(html, /开发计划\+DBA智能体/)
  assert.match(html, /Java 后端智能体/)
  assert.match(html, /开发计划\+DBA智能体 → Java 后端智能体/)
  assert.ok(html.includes('doc/迁移/计划.md'))
  assert.ok(html.includes('D:\\code\\Demo.java'))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'))
  assert.ok(html.includes('id="flow-ticket-filter"'))
  assert.ok(html.includes('<details class="flow-report" data-long-key='))
  assert.ok(html.includes('data-flow-view="task"'))
  assert.ok(html.includes('data-count="2"'))
  assert.ok(html.includes('data-flow-view="thread"'))
  assert.ok(html.includes('data-view-container="task"'))
  assert.ok(html.includes('data-view-container="thread" hidden'))
  assert.ok(html.includes('thread-timeline'))
  assert.ok(html.includes('function setFlowView(view)'))
  assert.ok(html.includes('不代表因果链'))
})

test('panel：长报告默认摘要可展开、单票双列标记、区块导航与宽表首列吸附', () => {
  const { e, ticketId } = makeState()
  e.state().tickets[ticketId].latestReport.summary = `很长的报告`.repeat(70) + '<img src=x onerror=alert(1)>'
  const html = renderPanelHtml(buildPanelData({ engine: e, getHealth: () => health }))
  assert.ok(html.includes('class="long-copy"'))
  assert.ok(html.includes('展开完整内容'))
  assert.ok(html.includes('data-count="1"'))
  assert.ok(html.includes('class="section-nav"'))
  assert.ok(html.includes('data-long-key'))
  assert.ok(html.includes("sessionStorage.setItem(panelUiKey, JSON.stringify(panelUi))"))
  assert.ok(html.includes('href="#tickets"'))
  assert.ok(html.includes('.tickets th:first-child,.tickets td:first-child { position:sticky; left:0'))
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'))
})

function fakeServer() {
  const routes = []
  return {
    routes,
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    call(path, method = 'GET') {
      const route = routes.find((r) => r.path === path || r.path === String(path).split('?')[0])
      assert.ok(route, `route not registered: ${path}`)
      const response = { status: null, headers: {}, body: '' }
      route.handler(
        { method, url: path },
        {
          writeHead(status, headers) {
            response.status = status
            response.headers = headers
          },
          end(body) {
            response.body = body === undefined ? '' : String(body)
          },
        },
      )
      return response
    },
  }
}

async function settleResponse(response) {
  for (let index = 0; index < 500 && response.status === null; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.notEqual(response.status, null, 'route did not settle in time')
  return response
}

test('panel：路由注册 / 跳转 / HTML / JSON / 405 / HEAD', () => {
  const { e } = makeState()
  const fake = fakeServer()
  const dispose = registerPanelRoutes({
    webServer: fake.webServer,
    engine: e,
    getHealth: () => health,
  })
  assert.deepEqual(fake.routes.map((r) => r.path).sort(), [
    '/plugins/lneoi-moss',
    '/plugins/lneoi-moss/',
    '/plugins/lneoi-moss/completions',
    '/plugins/lneoi-moss/data',
    '/plugins/lneoi-moss/fragment',
    '/plugins/lneoi-moss/graph',
    '/plugins/lneoi-moss/graph.json',
    '/plugins/lneoi-moss/graph/open',
  ])

  const redirect = fake.call('/plugins/lneoi-moss')
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/plugins/lneoi-moss/')

  const page = fake.call('/plugins/lneoi-moss/')
  assert.equal(page.status, 200)
  assert.match(page.headers['content-type'], /text\/html/)
  assert.match(page.body, /lneoi-moss/)

  const json = fake.call('/plugins/lneoi-moss/data')
  assert.equal(json.status, 200)
  assert.match(json.headers['content-type'], /application\/json/)
  const parsed = JSON.parse(json.body)
  assert.equal(parsed.counts.waitingForHuman, 1)
  assert.equal(parsed.health.passes, 2)

  const fragment = fake.call('/plugins/lneoi-moss/fragment')
  assert.equal(fragment.status, 200)
  assert.match(fragment.headers['content-type'], /text\/html/)
  assert.ok(fragment.headers['x-panel-revision'])
  assert.match(fragment.body, /data-panel-revision/)
  assert.equal(fake.call('/plugins/lneoi-moss/fragment', 'POST').status, 405)

  const completions = fake.call('/plugins/lneoi-moss/completions?sessionId=session-panel')
  assert.equal(completions.status, 200)
  assert.match(completions.headers['content-type'], /application\/json/)
  const cards = JSON.parse(completions.body)
  assert.equal(cards.ok, true)
  assert.equal(cards.sessionId, 'session-panel')
  assert.ok(Array.isArray(cards.cards))
  assert.equal(cards.cardCount, 0, '当前 fixture 没有 ready/open 工单')
  assert.equal(fake.call('/plugins/lneoi-moss/completions', 'POST').status, 405)

  const post = fake.call('/plugins/lneoi-moss/data', 'POST')
  assert.equal(post.status, 405)

  const head = fake.call('/plugins/lneoi-moss/', 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, '')

  const graphPage = fake.call('/plugins/lneoi-moss/graph')
  assert.equal(graphPage.status, 200)
  assert.match(graphPage.headers['content-type'], /text\/html/)
  assert.match(graphPage.body, /lneoi-moss 工作模式图谱/)
  assert.match(graphPage.body, /雪花 ID 门禁/)
  assert.match(graphPage.body, /dsh-snowflake-gate/)
  assert.match(graphPage.body, /session-w/, '普通图谱页保留 Worker 会话标识')

  const graphJson = fake.call('/plugins/lneoi-moss/graph.json')
  assert.equal(graphJson.status, 200)
  const graph = JSON.parse(graphJson.body)
  assert.ok(graph.nodes.some((n) => n.id === 'snowflake-gate'))
  assert.ok(graph.edges.some((e) => e.from === 'backend' && e.to === 'snowflake-gate'))

  assert.doesNotThrow(() => dispose())
})

test('panel：浏览器查看会导出独立 HTML 并调用 desktopFiles.open', async () => {
  const { e } = makeState()
  const fake = fakeServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-open-'))
  const opened = []
  const dispose = registerPanelRoutes({
    webServer: fake.webServer,
    engine: e,
    getHealth: () => health,
    dshHome: tmp,
    getDesktopFiles: () => ({ open: async (request) => { opened.push(request.path) } }),
  })
  try {
    const response = fake.call('/plugins/lneoi-moss/graph/open', 'POST')
    for (let i = 0; i < 100 && response.status === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(response.status, 200)
    const json = JSON.parse(response.body)
    assert.equal(json.ok, true)
    assert.equal(json.opened, true)
    assert.equal(opened.length, 1)
    assert.equal(opened[0], json.path)
    assert.ok(fs.existsSync(json.path))
    const html = fs.readFileSync(json.path, 'utf8')
    assert.match(html, /lneoi-moss 工作模式图谱/)
    assert.ok(!html.includes('/plugins/lneoi-moss/graph.json'), '独立 HTML 不应带相对 DSH 路由的 JSON 链接')
    assert.ok(!html.includes('session-w'), '独立 HTML 不应包含 Worker 会话标识')
    assert.ok(html.includes('Worker 会话 [已脱敏]'))

    const get = fake.call('/plugins/lneoi-moss/graph/open', 'GET')
    assert.equal(get.status, 405)
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel：desktopFiles 不可用时仍返回可读导出文件与原因', async () => {
  const { e } = makeState()
  const fake = fakeServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-open-unavailable-'))
  const dispose = registerPanelRoutes({ webServer: fake.webServer, engine: e, getHealth: () => health, dshHome: tmp })
  try {
    const response = await settleResponse(fake.call('/plugins/lneoi-moss/graph/open', 'POST'))
    assert.equal(response.status, 200)
    const json = JSON.parse(response.body)
    assert.equal(json.ok, true)
    assert.equal(json.opened, false)
    assert.match(json.reason, /不可用/)
    assert.ok(fs.existsSync(json.path))
    assert.match(fs.readFileSync(json.path, 'utf8'), /lneoi-moss 工作模式图谱/)
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel：desktopFiles.open 抛错时回退到已导出 HTML', async () => {
  const { e } = makeState()
  const fake = fakeServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-open-failure-'))
  const dispose = registerPanelRoutes({
    webServer: fake.webServer,
    engine: e,
    getHealth: () => health,
    dshHome: tmp,
    getDesktopFiles: () => ({ open: async () => { throw new Error('mock-open-failure') } }),
  })
  try {
    const response = await settleResponse(fake.call('/plugins/lneoi-moss/graph/open', 'POST'))
    assert.equal(response.status, 200)
    const json = JSON.parse(response.body)
    assert.equal(json.ok, true)
    assert.equal(json.opened, false)
    assert.equal(json.reason, 'mock-open-failure')
    assert.ok(fs.existsSync(json.path))
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel：desktopFiles.open 超时 abort 后回退并保留 HTML', async () => {
  const { e } = makeState()
  const fake = fakeServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-open-timeout-'))
  const dispose = registerPanelRoutes({
    webServer: fake.webServer,
    engine: e,
    getHealth: () => health,
    dshHome: tmp,
    openTimeoutMs: 5,
    getDesktopFiles: () => ({
      open: (_request, signal) => new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('mock-did-not-abort')), 1000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('mock-abort'))
        })
      }),
    }),
  })
  try {
    const response = await settleResponse(fake.call('/plugins/lneoi-moss/graph/open', 'POST'))
    assert.equal(response.status, 200)
    const json = JSON.parse(response.body)
    assert.equal(json.ok, true)
    assert.equal(json.opened, false)
    assert.equal(json.reason, 'mock-abort')
    assert.ok(fs.existsSync(json.path))
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel：并发 POST 各自导出并打开唯一文件且均已脱敏', async () => {
  const { e } = makeState()
  const fake = fakeServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-open-concurrent-'))
  const opened = []
  const dispose = registerPanelRoutes({
    webServer: fake.webServer,
    engine: e,
    getHealth: () => health,
    dshHome: tmp,
    getDesktopFiles: () => ({
      open: async (request) => {
        opened.push(request.path)
        await new Promise((resolve) => setTimeout(resolve, 15))
      },
    }),
  })
  try {
    const responses = await Promise.all([
      settleResponse(fake.call('/plugins/lneoi-moss/graph/open', 'POST')),
      settleResponse(fake.call('/plugins/lneoi-moss/graph/open', 'POST')),
    ])
    const json = responses.map((response) => JSON.parse(response.body))
    assert.equal(opened.length, 2)
    assert.equal(new Set(opened).size, 2, '并发请求必须使用不同文件')
    for (const item of json) {
      assert.equal(item.ok, true)
      assert.equal(item.opened, true)
      assert.ok(opened.includes(item.path), 'desktopFiles.open 必须打开本次请求自己的文件')
      assert.ok(fs.existsSync(item.path))
      assert.ok(!fs.readFileSync(item.path, 'utf8').includes('session-w'))
    }
    assert.notEqual(json[0].path, json[1].path)
  } finally {
    dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
