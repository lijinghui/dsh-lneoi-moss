/**
 * lneoi-moss · 顶部任务追踪胶囊（客户端半边）
 * ─────────────────────────────────────────
 * 仿照 dsh-tariff-gate 的 HeaderChip：注册到
 * `conversation.session.header.actions`，在会话标题行右侧显示一个可点击的小胶囊；
 * 点开是浮层（portal 到 body），展示：
 *   - 当前 open / 待人工 / 进行中 / 待派工 / 候选 计数；
 *   - 进行中的工单 + 实时进度（阶段、最近动作、最近输出、等待工具、最后活跃）；
 *   - 待人工处理的工单 + 最近报告摘要；
 *   - 其他开放工单。
 * 数据只读：每 5 秒 GET /plugins/lneoi-moss/data；失败只显示错误，不影响聊天。
 *
 * 客户端契约：window.__ModuleLoader__.load({ id: '<package>', factory: (require) => ({ name, inject, apply }) })
 */
;(function () {
  window.__ModuleLoader__.load({
    id: 'dsh-lneoi-moss',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useRef = React.useRef

      // 会话头部容器会裁剪 overflow，浮层必须 portal 到 body；老宿主没有 react-dom 时退回普通渲染。
      var ReactDOM = null
      try {
        ReactDOM = require('react-dom')
      } catch (error) {
        ReactDOM = null
      }

      function portal(node) {
        try {
          if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function') {
            return ReactDOM.createPortal(node, document.body)
          }
        } catch (error) {
          /* 退回普通渲染 */
        }
        return node
      }

      var ROUTE = '/plugins/lneoi-moss/data'
      var POLL_MS = 5000
      var PANEL_ID = 'lneoi-moss-panel'
      var WORKER_LABELS = {
        requirement: '需求',
        plan: '计划',
        frontend: '前端',
        backend: '后端',
        acceptance: '验收',
        hop: 'Hop',
      }

      function clockText() {
        try {
          return new Date().toLocaleTimeString('zh-CN', { hour12: false })
        } catch (error) {
          return ''
        }
      }

      function ago(value) {
        var ms = Date.parse(value || '')
        if (!Number.isFinite(ms)) return ''
        var seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000))
        if (seconds < 60) return seconds + ' 秒前'
        if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟前'
        if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时前'
        return Math.floor(seconds / 86400) + ' 天前'
      }

      function clip(value, max) {
        var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
        if (text.length <= max) return text
        return text.slice(0, Math.max(1, max - 1)) + '…'
      }

      function workerLabel(worker) {
        return WORKER_LABELS[worker] || worker || '?'
      }

      function isOpen(ticket) {
        return !String((ticket && ticket.stage) || '').startsWith('ended/')
      }

      function splitTickets(data) {
        var tickets = Array.isArray(data && data.tickets) ? data.tickets : []
        var waiting = Array.isArray(data && data.waitingForHuman) ? data.waitingForHuman : []
        var waitingIds = {}
        waiting.forEach(function (item) {
          if (item && item.id) waitingIds[item.id] = true
        })
        var working = tickets.filter(function (ticket) {
          return ticket && isOpen(ticket) && String(ticket.stage || '').startsWith('working') && !waitingIds[ticket.id]
        })
        var otherOpen = tickets.filter(function (ticket) {
          return ticket && isOpen(ticket) && !waitingIds[ticket.id] && !String(ticket.stage || '').startsWith('working')
        })
        return { waiting: waiting, working: working, otherOpen: otherOpen }
      }

      /** 轮询只读数据；保留上次成功数据，网络抖动时不让面板瞬间空白。 */
      function useMossData() {
        var state = useState({ data: null, error: '', updatedAt: '' })
        var snapshot = state[0]
        var setSnapshot = state[1]
        var refreshRef = useRef(null)
        useEffect(function () {
          var alive = true
          var tick = function () {
            fetch(ROUTE, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
              .then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status)
                return res.json()
              })
              .then(function (json) {
                if (alive) setSnapshot({ data: json, error: '', updatedAt: clockText() })
              })
              .catch(function (error) {
                if (!alive) return
                setSnapshot(function (previous) {
                  return {
                    data: previous && previous.data ? previous.data : null,
                    error: String(error && error.message ? error.message : error),
                    updatedAt: clockText(),
                  }
                })
              })
          }
          refreshRef.current = tick
          tick()
          var timer = setInterval(tick, POLL_MS)
          return function () {
            alive = false
            clearInterval(timer)
            refreshRef.current = null
          }
        }, [])
        return {
          snapshot: snapshot,
          refresh: function () {
            if (refreshRef.current) refreshRef.current()
          },
        }
      }

      var PILL = {
        display: 'inline-block',
        padding: '0 6px',
        borderRadius: 999,
        fontSize: 10.5,
        lineHeight: '18px',
        fontWeight: 600,
        border: '1px solid rgba(127,127,127,0.35)',
        whiteSpace: 'nowrap',
      }
      var TONES = {
        run: { borderColor: 'rgba(129,140,248,0.55)', background: 'rgba(129,140,248,0.16)', color: '#c7d2fe' },
        wait: { borderColor: 'rgba(251,191,36,0.55)', background: 'rgba(251,191,36,0.14)', color: '#fde68a' },
        done: { borderColor: 'rgba(52,211,153,0.5)', background: 'rgba(52,211,153,0.14)', color: '#a7f3d0' },
        idle: { borderColor: 'rgba(127,127,127,0.35)', background: 'rgba(127,127,127,0.12)', color: 'inherit' },
      }
      var CARD = {
        border: '1px solid rgba(127,127,127,0.22)',
        borderRadius: 10,
        padding: '8px 10px',
        marginBottom: 8,
        background: 'rgba(127,127,127,0.06)',
      }
      var ROW_HEAD = {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 6,
        marginBottom: 4,
      }
      var TITLE = { fontWeight: 600, fontSize: 12.5, margin: '2px 0 4px', lineHeight: 1.45 }
      var MUTED = { color: 'rgba(229,231,235,0.68)', fontSize: 11.5, lineHeight: 1.55 }
      var ACTION = { fontSize: 12, lineHeight: 1.55, margin: '2px 0 3px', color: '#e5e7eb' }
      var ASSISTANT = {
        fontSize: 11.5,
        lineHeight: 1.55,
        color: 'rgba(229,231,235,0.78)',
        borderLeft: '2px solid rgba(129,140,248,0.55)',
        paddingLeft: 8,
        margin: '4px 0',
        whiteSpace: 'pre-wrap',
      }

      function pill(text, tone) {
        return h('span', { style: Object.assign({}, PILL, TONES[tone] || TONES.idle) }, text)
      }

      function stageTone(stage) {
        var value = String(stage || '')
        if (value.startsWith('working')) return 'run'
        if (value.startsWith('person/')) return 'wait'
        if (value.startsWith('ended/')) return 'idle'
        return 'idle'
      }

      function sectionTitle(label, count, tone) {
        return h(
          'div',
          { key: 'sec:' + label, style: { display: 'flex', alignItems: 'center', gap: 6, margin: '10px 0 6px' } },
          h('strong', { key: 'label', style: { fontSize: 12 } }, label),
          count === undefined ? null : pill(String(count), tone || 'idle'),
        )
      }

      function emptyLine(text) {
        return h('div', { key: 'empty:' + text, style: { fontSize: 11.5, color: 'rgba(229,231,235,0.52)', padding: '2px 0 6px' } }, text)
      }

      function workingCard(ticket, progress) {
        var children = [
          h('div', { key: 'head', style: ROW_HEAD }, [
            h('span', { key: 'id', style: { fontWeight: 700, fontSize: 12 } }, ticket.id),
            pill(workerLabel(ticket.worker), 'run'),
            pill('进行中', 'run'),
          ]),
          h('div', { key: 'title', style: TITLE }, clip(ticket.title, 110)),
        ]
        if (progress && progress.available !== false) {
          children.push(
            h('div', { key: 'phase', style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', margin: '2px 0 4px' } }, [
              pill(progress.phaseLabel || '实时进度', 'run'),
              progress.waitingTool
                ? pill('等待 ' + progress.waitingTool.name + ' 返回…', 'wait')
                : null,
            ]),
          )
          if (progress.summary) {
            children.push(h('div', { key: 'action', style: ACTION }, '最近动作：' + clip(progress.summary, 190)))
          }
          if (progress.assistant) {
            children.push(h('div', { key: 'assistant', style: ASSISTANT }, clip(progress.assistant, 260)))
          }
          children.push(
            h('div', { key: 'foot', style: Object.assign({}, MUTED, { display: 'flex', gap: 10, flexWrap: 'wrap' }) }, [
              h('span', { key: 'at' }, progress.lastActivityAt ? ago(progress.lastActivityAt) : '暂无活动时间'),
              progress.latestReport
                ? h('span', { key: 'report' }, '最近报告：' + progress.latestReport.status)
                : null,
            ]),
          )
        } else {
          children.push(h('div', { key: 'wait', style: MUTED }, progress && progress.summary ? progress.summary : '等待 Worker 会话活动…'))
        }
        return h('div', { key: 'w-' + ticket.id, style: CARD }, children)
      }

      function waitingCard(item, progress) {
        var report = item.report || (item.latestReport && item.latestReport.summary) || ''
        var children = [
          h('div', { key: 'head', style: ROW_HEAD }, [
            h('span', { key: 'id', style: { fontWeight: 700, fontSize: 12 } }, item.id),
            pill(workerLabel(item.worker), 'wait'),
            pill(item.stage || 'person/review', 'wait'),
            progress && progress.available !== false && progress.phaseLabel
              ? pill(progress.phaseLabel, 'idle')
              : null,
          ]),
          h('div', { key: 'title', style: TITLE }, clip(item.title, 130)),
        ]
        if (report) {
          children.push(h('div', { key: 'report', style: Object.assign({}, MUTED, { margin: '3px 0 4px' }) }, '最近报告：' + clip(report, 260)))
        }
        if (progress && progress.lastActivityAt) {
          children.push(h('div', { key: 'at', style: MUTED }, '最近 Worker 活动：' + ago(progress.lastActivityAt)))
        }
        children.push(
          h('div', { key: 'hint', style: Object.assign({}, MUTED, { marginTop: 4, color: 'rgba(253,230,138,0.8)' }) },
            '处理：在原对话回复「' + item.id + ' …」继续，或 /moss stop ' + item.id + ' 关闭'),
        )
        return h('div', { key: 'r-' + item.id, style: CARD }, children)
      }

      function otherCard(ticket) {
        var report = ticket.latestReport && ticket.latestReport.summary
        return h(
          'div',
          { key: 'o-' + ticket.id, style: CARD },
          [
            h('div', { key: 'head', style: ROW_HEAD }, [
              h('span', { key: 'id', style: { fontWeight: 700, fontSize: 12 } }, ticket.id),
              pill(workerLabel(ticket.worker), 'idle'),
              pill(ticket.stage || 'idle', stageTone(ticket.stage)),
            ]),
            h('div', { key: 'title', style: TITLE }, clip(ticket.title, 130)),
            report ? h('div', { key: 'report', style: MUTED }, '最近报告：' + clip(report, 220)) : null,
          ].filter(Boolean),
        )
      }

      /** 会话头部（标题行右侧）的内联任务追踪胶囊。 */
      function HeaderChip(props) {
        var snapshot = useMossData()
        var data = snapshot.snapshot.data
        var error = snapshot.snapshot.error
        var goPanel = props && props.goPanel
        var openState = useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var anchorState = useState(null)
        var anchor = anchorState[0]
        var setAnchor = anchorState[1]
        var rootRef = useRef(null)
        var dropdownRef = useRef(null)

        useEffect(function () {
          if (!open) return
          var place = function () {
            try {
              var rect = rootRef.current.getBoundingClientRect()
              var margin = 8
              var width = Math.min(680, Math.max(280, window.innerWidth - margin * 2))
              var left = Math.round(rect.right - width)
              if (left < margin) left = margin
              if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin
              setAnchor({ top: Math.round(rect.bottom + 6), left: left, width: width })
            } catch (error) {
              /* 量不到就不显示浮层 */
            }
          }
          var onScroll = function (event) {
            try {
              var node = dropdownRef.current
              if (node && event && event.target && node.contains(event.target)) return
            } catch (error) {
              /* 按外部滚动处理 */
            }
            place()
          }
          place()
          window.addEventListener('resize', place)
          window.addEventListener('scroll', onScroll, true)
          return function () {
            window.removeEventListener('resize', place)
            window.removeEventListener('scroll', onScroll, true)
          }
        }, [open])

        useEffect(function () {
          if (!open) return
          var onDoc = function (event) {
            try {
              var insideChip = rootRef.current !== null && rootRef.current.contains(event.target)
              var insideDropdown = dropdownRef.current !== null && dropdownRef.current.contains(event.target)
              if (!insideChip && !insideDropdown) setOpen(false)
            } catch (error) {
              setOpen(false)
            }
          }
          document.addEventListener('mousedown', onDoc)
          return function () {
            document.removeEventListener('mousedown', onDoc)
          }
        }, [open])

        var groups = splitTickets(data)
        var counts = (data && data.counts) || {}
        var waitingCount = groups.waiting.length || Number(counts.waitingForHuman) || 0
        var workingCount = groups.working.length
        var pendingCount = Number(counts.pendingAssignments) || 0
        var openCount = Number(counts.openTickets) || 0
        var tone = 'idle'
        var chipText = 'moss 空闲'
        if (!data && error) {
          tone = 'error'
          chipText = 'moss 状态不可用'
        } else if (!data) {
          chipText = 'moss 加载中…'
        } else if (waitingCount > 0 || pendingCount > 0) {
          tone = 'wait'
          chipText = 'moss 待人工 ' + waitingCount
          if (workingCount > 0) chipText += ' · 运行 ' + workingCount
          else if (pendingCount > 0) chipText += ' · 待派工 ' + pendingCount
        } else if (workingCount > 0) {
          tone = 'run'
          chipText = 'moss 运行中 ' + workingCount
        } else if (openCount > 0) {
          chipText = 'moss 待收尾 ' + openCount
        }
        var chipStyle = {
          height: 24,
          padding: '0 8px',
          borderRadius: 12,
          border: '1px solid ' + (tone === 'wait'
            ? 'rgba(251,191,36,0.6)'
            : tone === 'run'
              ? 'rgba(129,140,248,0.6)'
              : tone === 'error'
                ? 'rgba(248,81,73,0.6)'
                : 'rgba(127,127,127,0.35)'),
          background: tone === 'wait'
            ? 'rgba(251,191,36,0.12)'
            : tone === 'run'
              ? 'rgba(129,140,248,0.14)'
              : tone === 'error'
                ? 'rgba(248,81,73,0.12)'
                : open
                  ? 'rgba(127,127,127,0.16)'
                  : 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          fontSize: 12,
          lineHeight: '22px',
          whiteSpace: 'nowrap',
          fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        }
        var tip = [
          'lneoi-moss 任务追踪',
          'open ' + openCount + ' · 待人工 ' + waitingCount + ' · 进行中 ' + workingCount + ' · 待派工 ' + pendingCount + ' · 候选 ' + (Number(counts.candidates) || 0),
          error ? '刷新失败：' + error : '',
        ].filter(Boolean).join('\n')

        function openFullPanel() {
          if (typeof goPanel === 'function') {
            try {
              if (goPanel(PANEL_ID) !== false) {
                setOpen(false)
                return
              }
            } catch (error) {
              /* 回退新窗口 */
            }
          }
          try {
            window.open('/plugins/lneoi-moss/', '_blank', 'noopener')
          } catch (error) {
            /* 忽略 */
          }
          setOpen(false)
        }

        var body = []
        if (data) {
          body.push(
            h(
              'div',
              { key: 'summary', style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5, color: 'rgba(229,231,235,0.75)' } },
              [
                h('span', { key: 'mode' }, 'mode=' + (data.mode || '?')),
                h('span', { key: 'open' }, 'open ' + openCount),
                h('span', { key: 'wait' }, '待人工 ' + waitingCount),
                h('span', { key: 'work' }, '进行中 ' + workingCount),
                h('span', { key: 'pend' }, '待派工 ' + pendingCount),
                h('span', { key: 'cand' }, '候选 ' + (Number(counts.candidates) || 0)),
              ],
            ),
          )
        }
        if (error) {
          body.push(h('div', { key: 'error', style: { marginTop: 6, fontSize: 11.5, color: '#fca5a5' } }, '读取 /plugins/lneoi-moss/data 失败：' + error))
        }
        if (data) {
          body.push(sectionTitle('进行中', groups.working.length, 'run'))
          if (groups.working.length === 0) {
            body.push(emptyLine('当前没有运行中的工单'))
          } else {
            groups.working.forEach(function (ticket) {
              body.push(workingCard(ticket, data.workerProgress && data.workerProgress[ticket.id]))
            })
          }
          body.push(sectionTitle('需要人工处理', waitingCount, 'wait'))
          if (groups.waiting.length === 0) {
            body.push(emptyLine('当前没有待人工处理'))
          } else {
            groups.waiting.forEach(function (item) {
              body.push(waitingCard(item, data.workerProgress && data.workerProgress[item.id]))
            })
          }
          if (groups.otherOpen.length > 0) {
            body.push(sectionTitle('其他开放工单', groups.otherOpen.length, 'idle'))
            groups.otherOpen.forEach(function (ticket) {
              body.push(otherCard(ticket))
            })
          }
        } else if (!error) {
          body.push(emptyLine('正在读取 lneoi-moss 状态…'))
        }

        return h(
          'span',
          { ref: rootRef, style: { position: 'relative', display: 'inline-flex' } },
          h(
            'button',
            {
              type: 'button',
              title: tip,
              'aria-label': 'lneoi-moss 任务追踪 ' + chipText,
              'aria-expanded': open,
              onClick: function () {
                setOpen(!open)
              },
              style: chipStyle,
            },
            chipText,
          ),
          open && anchor
            ? portal(
                h(
                  'div',
                  {
                    ref: dropdownRef,
                    style: {
                      position: 'fixed',
                      top: anchor.top,
                      left: anchor.left,
                      zIndex: 2147483000,
                      width: anchor.width,
                      maxWidth: 'calc(100vw - 16px)',
                      maxHeight: '64vh',
                      overflow: 'auto',
                      background: 'rgba(11,17,26,0.98)',
                      color: '#edf2fb',
                      border: '1px solid rgba(129,140,248,0.3)',
                      borderRadius: 12,
                      padding: '12px 14px',
                      boxShadow: '0 12px 32px rgba(0,0,0,0.5)',
                      font: '12.5px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
                      overflowWrap: 'anywhere',
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, flexWrap: 'wrap' } },
                    [
                      h('strong', { key: 'title', style: { fontSize: 13 } }, 'lneoi-moss · 任务追踪'),
                      h(
                        'span',
                        {
                          key: 'refresh',
                          style: { marginLeft: 'auto', fontSize: 11, opacity: 0.85, cursor: 'pointer' },
                          title: '立即重新读取任务状态（平时每 5 秒自动刷新）',
                          onClick: function () {
                            snapshot.refresh()
                          },
                        },
                        '⟳ 刷新' + (snapshot.snapshot.updatedAt ? ' · ' + snapshot.snapshot.updatedAt : ''),
                      ),
                      h(
                        'span',
                        {
                          key: 'panel',
                          style: { fontSize: 11, opacity: 0.85, cursor: 'pointer', textDecoration: 'underline' },
                          title: '打开 lneoi-moss 完整控制台',
                          onClick: openFullPanel,
                        },
                        '整页面板 ↗',
                      ),
                      h(
                        'a',
                        {
                          key: 'graph',
                          href: '/plugins/lneoi-moss/graph',
                          target: '_blank',
                          rel: 'noreferrer',
                          style: { fontSize: 11, opacity: 0.85, color: '#a5b4fc' },
                          title: '打开工作模式图谱（新窗口）',
                        },
                        '图谱 ↗',
                      ),
                    ],
                  ),
                  body,
                  h(
                    'div',
                    { style: { marginTop: 10, paddingTop: 8, borderTop: '1px solid rgba(127,127,127,0.22)', fontSize: 11, color: 'rgba(229,231,235,0.55)', lineHeight: 1.55 } },
                    '只读 · 每 5 秒刷新 · 数据来自 /plugins/lneoi-moss/data',
                  ),
                ),
              )
            : null,
        )
      }

      class Guard extends React.Component {
        constructor(props) {
          super(props)
          this.state = { failed: false }
        }
        static getDerivedStateFromError() {
          return { failed: true }
        }
        componentDidCatch(error) {
          try {
            console.warn('[lneoi-moss] 顶部任务追踪渲染异常（已隔离）', error)
          } catch (inner) {
            /* 忽略 */
          }
        }
        render() {
          return this.state.failed
            ? h(
                'span',
                {
                  title: 'lneoi-moss 任务追踪渲染异常（按 F12 看 Console 里的 [lneoi-moss] 日志）',
                  style: { fontSize: 11, opacity: 0.85, padding: '0 6px' },
                },
                '⚠ moss 任务追踪异常',
              )
            : this.props.children
        }
      }

      function isolate(Component) {
        return function Isolated(props) {
          return h(Guard, null, h(Component, props))
        }
      }

      function apply(ctx) {
        ctx.slots.inject('conversation.session.header.actions', function* () {
          yield ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'lneoi-moss-tracker',
              order: 0,
              label: 'lneoi-moss 任务追踪',
              inject: function () {
                var layout = ctx.get('layout')
                return {
                  goPanel: function (id) {
                    try {
                      if (layout && typeof layout.selectPanel === 'function') {
                        layout.selectPanel(id)
                        return true
                      }
                    } catch (error) {
                      console.warn('[lneoi-moss] selectPanel 失败', error)
                    }
                    return false
                  },
                }
              },
            },
            isolate(HeaderChip),
          )
        })
      }

      return { name: 'lneoi-moss-panel', inject: ['slots'], apply: apply }
    },
  })
})()
