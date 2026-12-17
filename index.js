/**
 * dsh-lneoi-moss · Host 插件（POC，未安装）
 *
 * 注册 5 个工具：moss_read / moss_route / moss_trigger / moss_report / moss_ack
 * 并注入一段简短的 Router 提示。
 *
 * 默认状态文件：$DSH_HOME/lneoi-moss/state.json
 * 默认 Policy：observe（推断型只记录 "would accept"，不执行）
 */

import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { createEngine, emptyState } from './lib/engine.js'
import { createJsonStore } from './lib/store.js'
import { mossTools } from './lib/tools.js'
import { createTariffPauseGate } from './lib/pause.js'
import { createWatchdog } from './lib/watchdog.js'
import { createScheduleSource, createSessionEventSource, createTodoSource } from './lib/sources.js'
import { createDshExecutor } from './lib/executor.js'
import { registerPanelRoutes } from './lib/page.js'
import { createMossCommandHandler } from './lib/commands.js'
import { createAttentionNotifier } from './lib/notifier.js'
import { createWorkerClassifier } from './lib/worker-router.js'
import { collectWorkerProgress, createWorkerProgressReader } from './lib/worker-progress.js'

export const name = 'lneoi-moss'
export const inject = ['tools', 'timer']

export const Config = z.object({
  /** 总开关。 */
  enabled: z.boolean().default(true),
  /** 状态文件；留空用 $DSH_HOME/lneoi-moss/state.json。 */
  stateFile: z.string().default(''),
  /** 覆盖 accept mode：'off' | 'observe' | 'auto'；留空沿用状态文件里的 Policy。 */
  mode: z.string().default(''),
  /** 是否注入 Router 提示。 */
  promptHint: z.boolean().default(true),
  /** 提示排序。 */
  promptOrder: z.number().default(930),
  /** 是否启动 Watchdog pass（每 watchdogMs 一次）。 */
  watchdog: z.boolean().default(true),
  /** Watchdog pass 间隔（毫秒）。 */
  watchdogMs: z.number().default(2000),
  /** dsh-tariff-gate 状态文件；留空用 $DSH_HOME/tariff-gate-state.json。 */
  tariffStateFile: z.string().default(''),
  /** tariff 状态新鲜度阈值（毫秒），超过视为 stale（不暂停、只标健康告警）。 */
  tariffStateMaxAgeMs: z.number().default(90000),
  /** 是否启用「当前对话」Source（监听人类 user/message）。 */
  sourceChat: z.boolean().default(true),
  /** 是否启用待办队列 Source（只读 todo-queue state.json 的 pending 条目）。 */
  sourceTodo: z.boolean().default(true),
  /** 是否启用定时任务 Source（只读 DSH schedule 服务的 catalog/history）。 */
  sourceSchedule: z.boolean().default(true),
  /** 工作群会话 id 列表（这些会话里的用户消息按 group 推断型记录，默认 observe 不重复执行）。 */
  groupSessionIds: z.array(z.string()).default([]),
  /** 待办队列状态文件；留空用 $DSH_HOME/todo-queue/state.json。 */
  todoStateFile: z.string().default(''),
  /** Source 轮询间隔（毫秒），用于待办 / 定时。 */
  sourcePollMs: z.number().default(10000),
  /** 定时任务 Source 扫描间隔（毫秒）。 */
  scheduleScanMs: z.number().default(30000),
  /** 是否把 pending Assignment 真正派给 Worker 会话（关掉后只体检、不派工）。 */
  workerDispatch: z.boolean().default(true),
  /** Worker 会话默认 cwd（各角色未单独配置时用它）。 */
  workerRoot: z.string().default('D:\\code\\ts-erp4'),
  /** 各 Worker 角色 cwd 覆盖；留空用 workerRoot。 */
  requirementCwd: z.string().default(''),
  planCwd: z.string().default(''),
  frontendCwd: z.string().default(''),
  acceptanceCwd: z.string().default(''),
  hopCwd: z.string().default(''),
  backendCwd: z.string().default(''),
  /** Worker 会话使用的 agent preset。 */
  workerAgentPreset: z.string().default('standard'),
  /** Worker 会话的权限预设（默认与主 AI 同档 danger-full-access；设为 '' 不覆盖 DSH 默认）。 */
  workerPermissionPreset: z.string().default('danger-full-access'),
  /** 是否注册只读观测面板（/plugins/lneoi-moss/ 与 /data）。 */
  panel: z.boolean().default(true),
  /** Worker 报 blocked/failed(需要人决定) 时，是否自动在目标主会话提醒（wakeup 主 AI 转告用户）。 */
  notifyAttention: z.boolean().default(true),
  /** Attention 提醒的扫描间隔（毫秒）。 */
  notifyMs: z.number().default(2000),
  /** 面板 /data 是否读取 Worker 会话日志，以及是否生成日志自动里程碑。 */
  liveProgress: z.boolean().default(true),
  /** 是否把 Worker progress 与自动里程碑投递到对应主会话。 */
  progressNotice: z.boolean().default(true),
  /**
   * 是否把 Worker 交付（ready）结果投递到对应主会话。默认 false（完成卡片模式）：
   * 不发主会话消息，outbox 最新 result 标为 card，改由界面右侧「完成卡片」+ 抽屉展示。
   * 设为 true 可恢复旧行为（主对话收到【lneoi-moss · 交付】消息）。
   */
  resultNotice: z.boolean().default(false),
  /** 同一工单两条不同进度通知的最短间隔（毫秒）。 */
  progressNoticeMinMs: z.number().default(30000),
  /** 无新活动多久后发送一次 idle 提醒（毫秒）。 */
  progressIdleMs: z.number().default(300000),
  /** 每次最多读取会话日志尾部的字节数（mtime/size 未变时命中缓存）。 */
  progressLogTailBytes: z.number().default(2097152),
  /** 显式聊天消息命中 Policy 规则时，自动建单并派给对应 Worker。默认关闭：需显式 /moss 或明确派工指令。 */
  autoDispatchChat: z.boolean().default(false),
  /**
   * 显式派工模式（默认开启）：只有 /moss 指令、明确派工指令（派给/交给 X、用 moss 派工…）或
   * Router 手动 moss_trigger 才可建单/恢复 Worker；普通聊天不建候选、不派工，follow-up 需带工单号。
   * 关闭后恢复「普通聊天进入候选」的旧行为（仍受 autoDispatchChat 控制自动派工）。
   */
  explicitDispatchOnly: z.boolean().default(true),
  /** /moss 未指定 Worker 且规则未命中时，调用默认模型分类 Worker 的超时（毫秒）。 */
  workerRouterTimeoutMs: z.number().default(20000),
})

function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

const WORKER_LABELS = {
  requirement: '需求 Worker',
  plan: '计划 Worker',
  frontend: '前端 Worker',
  acceptance: '验收 Worker',
  hop: 'Hop Worker',
  backend: '后端 Worker',
}

export function apply(ctx, config) {
  const cfg = Config(config ?? {})
  if (!cfg.enabled) {
    console.log('[lneoi-moss] 已通过 config.enabled=false 禁用')
    return
  }

  const stateFile = cfg.stateFile
    ? path.resolve(cfg.stateFile)
    : path.join(resolveDshHome(), 'lneoi-moss', 'state.json')
  const store = createJsonStore(stateFile)
  const loaded = store.load()
  const state = loaded ?? emptyState()
  if (cfg.mode) {
    if (!['off', 'observe', 'auto'].includes(cfg.mode)) {
      throw new Error(`lneoi-moss: config.mode 必须是 off / observe / auto，收到 ${JSON.stringify(cfg.mode)}`)
    }
    state.policy.mode = cfg.mode
  }
  const autoDispatch = cfg.autoDispatchChat === true
  const autoDispatchChanged = state.policy.autoDispatchChat !== autoDispatch
  state.policy.autoDispatchChat = autoDispatch
  const explicitDispatchOnly = cfg.explicitDispatchOnly !== false
  const explicitDispatchChanged = state.policy.explicitDispatchOnly !== explicitDispatchOnly
  state.policy.explicitDispatchOnly = explicitDispatchOnly
  if (!loaded || autoDispatchChanged || explicitDispatchChanged) store.save(state)

  // 真实插件：Assignment 先 pending，由 Watchdog 在谷期交给 Executor 派发。
  const engine = createEngine({ state, persist: (next) => store.save(next), autoStart: false })

  // 显式派工模式首次启用：把历史候选归档为 ignored（不删除触发记录），避免旧候选被误 accept 自动花钱。
  if (explicitDispatchOnly && state.sources && !state.sources.explicitDispatchOnlyArchived) {
    try {
      const legacy = engine.candidates().map((candidate) => candidate.triggerId ?? candidate.id).filter(Boolean)
      if (legacy.length > 0) {
        engine.route(legacy.map((triggerId) => ({
          action: 'ignore',
          triggerId,
          reason: 'explicit_dispatch_only: 历史候选归档；派工请使用 /moss 或明确派工指令',
        })))
      }
      state.sources.explicitDispatchOnlyArchived = true
      store.save(state)
      console.log(`[lneoi-moss] 显式派工模式：已归档 ${legacy.length} 条历史候选（不自动派工）`)
    } catch (error) {
      console.log(`[lneoi-moss] 归档历史候选失败：${String(error?.message || error)}`)
    }
  }

  // 暴露 Worker 会话识别服务，供其它插件（如 dsh-ts-erp4-frontend 的闸门）判断
  // 某个会话是否是 lneoi-moss 托管的 Worker，从而无人值守地走「已同意」路径。
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('lneoiMoss', {
        isWorkerSession: (sessionId) => Object.values(state.workers ?? {})
          .some((worker) => worker?.sessionId === String(sessionId ?? '')),
        workerRoleOf: (sessionId) => Object.entries(state.workers ?? {})
          .find(([, worker]) => worker?.sessionId === String(sessionId ?? ''))?.[0] ?? null,
      })
    } catch (error) {
      console.log(`[lneoi-moss] provide lneoiMoss service 失败（不影响原功能）: ${String(error)}`)
    }
  }

  const tariffStateFile = cfg.tariffStateFile
    ? path.resolve(cfg.tariffStateFile)
    : path.join(resolveDshHome(), 'tariff-gate-state.json')
  const filePauseGate = createTariffPauseGate({
    stateFile: tariffStateFile,
    maxAgeMs: Number(cfg.tariffStateMaxAgeMs ?? 90000),
  })
  // 优先使用 dsh-tariff-gate 暴露的只读服务（实时、无文件轮询延迟）；没有则回退状态文件。
  const pauseGate = {
    maxAgeMs: filePauseGate.maxAgeMs,
    stateFile: filePauseGate.stateFile,
    check: () => {
      const service = typeof ctx.get === 'function' ? ctx.get('tariffGate') : undefined
      if (service && typeof service.paused === 'function') {
        try {
          const paused = Boolean(service.paused())
          const phase = typeof service.phase === 'function' ? service.phase() : (paused ? 'peak' : 'valley')
          return {
            paused, phase, stale: false, usable: true, reason: 'service',
            source: 'service', checkedAt: new Date().toISOString(),
          }
        } catch {
          // 服务异常时回退状态文件
        }
      }
      return { ...filePauseGate.check(), source: 'file' }
    },
    /** 读取某会话的峰谷策略（pass / ask / defer）；供 watchdog 判断任务发起会话是否「梭哈放行」。 */
    sessionPolicy: (sessionId) => {
      const service = typeof ctx.get === 'function' ? ctx.get('tariffGate') : undefined
      if (service && typeof service.sessionPolicy === 'function') {
        try {
          return service.sessionPolicy(sessionId)
        } catch {
          return null
        }
      }
      return null
    },
  }

  const executor = cfg.workerDispatch
    ? createDshExecutor({
      ctx,
      engine,
      cwdFor: (role) => ({
        requirement: cfg.requirementCwd,
        plan: cfg.planCwd,
        frontend: cfg.frontendCwd,
        acceptance: cfg.acceptanceCwd,
        hop: cfg.hopCwd,
        backend: cfg.backendCwd,
      }[role] || cfg.workerRoot || undefined),
      agentPreset: cfg.workerAgentPreset || 'standard',
      permissionPreset: cfg.workerPermissionPreset ?? 'danger-full-access',
      pluginName: 'lneoi-moss',
      log: (line) => console.log(`[lneoi-moss] ${line}`),
    })
    : null
  const progressReader = cfg.liveProgress
    ? createWorkerProgressReader({ dshHome: resolveDshHome(), tailBytes: Number(cfg.progressLogTailBytes ?? 2097152) })
    : null
  const getWorkerProgress = () => (progressReader ? collectWorkerProgress({ engine, reader: progressReader }) : {})
  // 始终创建：即使 attention/progress 全关，完成卡片模式仍需把 queued result 标为 card。
  const notifier = createAttentionNotifier({
    ctx,
    engine,
    log: (line) => console.log(`[lneoi-moss] ${line}`),
    attentionEnabled: cfg.notifyAttention,
    progressEnabled: cfg.progressNotice,
    resultEnabled: cfg.resultNotice,
    getProgress: progressReader ? getWorkerProgress : null,
    minProgressMs: Number(cfg.progressNoticeMinMs ?? 30000),
    idleMs: Number(cfg.progressIdleMs ?? 300000),
  })
  const workerClassifier = createWorkerClassifier({
    ctx,
    timeoutMs: Number(cfg.workerRouterTimeoutMs ?? 20000),
    logger: (line) => console.log(`[lneoi-moss] ${line}`),
  })
  /** sessionId → 最近自动派工通知（在下一轮主 AI pre-step 注入，避免主 AI 重复实现）。 */
  const autoNotices = new Map()
  let watchdog = null
  if (cfg.watchdog) {
    watchdog = createWatchdog({
      engine,
      pauseGate,
      executor,
    })
  }

  // ── Sources ─────────────────────────────────────────────────────────────
  state.sources ??= {}
  if (!state.sources.scheduleStartedAt) {
    state.sources.scheduleStartedAt = new Date().toISOString()
    store.save(state)
  }
  const workerSessionIds = () => new Set(
    Object.values(state.workers ?? {}).map((worker) => worker?.sessionId).filter(Boolean),
  )
  const sessionSource = cfg.sourceChat
    ? createSessionEventSource({
      engine,
      groupSessionIds: cfg.groupSessionIds ?? [],
      isWorkerSession: (id) => workerSessionIds().has(id),
    })
    : null
  // 会话事件：① chat/group Source；② Worker 回合被峰谷闸门停住时重排 Assignment。
  ctx.on('session/event', (session, event) => {
    if (sessionSource && event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const sid = String(session?.id ?? '')
      const isGroup = (cfg.groupSessionIds ?? []).includes(sid)
      if (sid !== '' && !isGroup && !workerSessionIds().has(sid)) {
        state.sources.lastChatSessionId = sid
        store.save(state)
      }
    }
    const sourceResult = sessionSource ? sessionSource.handleSessionEvent(session, event) : null
    if (sourceResult && sourceResult.auto === true && sourceResult.ticketId) {
      const sid = String(session?.id ?? '')
      if (sid !== '') {
        const list = autoNotices.get(sid) ?? []
        list.push({
          ticketId: sourceResult.ticketId,
          worker: sourceResult.worker,
          title: sourceResult.title ?? '',
          ruleId: sourceResult.ruleId ?? '',
        })
        autoNotices.set(sid, list.slice(-5))
        console.log(`[lneoi-moss] 自动派工：${sourceResult.ticketId} → ${sourceResult.worker}（rule=${sourceResult.ruleId ?? '?'}）`)
      }
    }
    if (!executor || event?.type !== 'turn/end') return
    const reasonKind = event.data?.reason?.kind
    if (reasonKind !== 'blocked' && reasonKind !== 'interrupted' && reasonKind !== 'error') return
    const sessionId = String(session?.id ?? '')
    const role = Object.entries(state.workers ?? {})
      .find(([, worker]) => worker?.sessionId === sessionId)?.[0]
    if (!role) return
    const running = typeof engine.findRunningAssignmentByWorker === 'function'
      ? engine.findRunningAssignmentByWorker(role)
      : null
    if (!running) return
    if (reasonKind === 'error') {
      const message = event.data?.reason?.error?.message ?? 'worker turn error'
      const failed = engine.assignmentFailed(running.ticketId, String(message))
      console.log(`[lneoi-moss] Worker ${role} 的工单 ${running.ticketId} 执行失败：${message}`)
      return failed
    }
    const pause = pauseGate.check()
    if (!pause.paused && reasonKind !== 'interrupted') return
    const result = engine.requeueAssignment(running.ticketId, pause.paused ? 'tariff_paused' : 'interrupted')
    console.log(`[lneoi-moss] Worker ${role} 的工单 ${running.ticketId} 被中断，已重排：${JSON.stringify(result)}`)
  })

  const todoStateFile = cfg.todoStateFile
    ? path.resolve(cfg.todoStateFile)
    : path.join(resolveDshHome(), 'todo-queue', 'state.json')
  const todoSource = cfg.sourceTodo ? createTodoSource({ engine, stateFile: todoStateFile }) : null
  const scheduleSource = cfg.sourceSchedule
    ? createScheduleSource({
      engine,
      getSchedule: () => (typeof ctx.get === 'function' ? ctx.get('schedule') : undefined),
      startedAt: state.sources.scheduleStartedAt,
      scanMs: Number(cfg.scheduleScanMs ?? 30000),
    })
    : null

  async function tickSources() {
    if (todoSource) await todoSource.tick().catch((error) => console.error('[lneoi-moss] todo source 失败:', String(error)))
    if (scheduleSource) await scheduleSource.tick().catch((error) => console.error('[lneoi-moss] schedule source 失败:', String(error)))
  }

  const getHealth = () => ({
    ...(watchdog ? watchdog.snapshot() : {}),
    tariffStateFile,
    tariffStateMaxAgeMs: filePauseGate.maxAgeMs,
    workers: state.workers ?? {},
    notifier: notifier ? notifier.snapshot() : null,
    progressLogs: progressReader ? progressReader.stats() : null,
    autoDispatchChat: state.policy.autoDispatchChat === true,
    explicitDispatchOnly: state.policy.explicitDispatchOnly === true,
    sources: {
      chat: sessionSource ? sessionSource.snapshot() : null,
      todo: todoSource ? todoSource.snapshot() : null,
      schedule: scheduleSource ? scheduleSource.snapshot() : null,
    },
  })

  for (const def of mossTools(engine, { getHealth, getWorkerProgress: progressReader ? getWorkerProgress : undefined })) {
    ctx.effect(() => ctx.tools.register(defineTool(def)))
  }

  // ── 斜杠指令 /moss ──────────────────────────────────────────────────────
  const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
  if (commands && typeof commands.register === 'function') {
    const handleMossCommand = createMossCommandHandler({
      engine,
      logger: (line) => console.log(`[lneoi-moss] ${line}`),
      resolveWorker: async (text) => {
        const picked = await workerClassifier.chooseWorker(text)
        return picked ? picked.worker : null
      },
    })
    ctx.effect(() => commands.register({
      name: 'moss',
      description: 'lneoi-moss 派工：/moss [worker] <任务>；status / stop / fix',
      input: { hint: '[requirement|plan|frontend|backend|acceptance|hop] <任务描述> | status | stop <ticketId> | fix <parentTicketId> [worker] <任务>' },
      handler: handleMossCommand,
    }))
    console.log('[lneoi-moss] 指令已注册：/moss')
  } else {
    console.log('[lneoi-moss] commands 服务不可用，/moss 指令未注册（工具仍可用）')
  }

  // ── 只读观测面板 ────────────────────────────────────────────────────────
  if (cfg.panel) {
    const setupPanel = (webCtx) => {
      const hostCtx = webCtx && typeof webCtx.get === 'function' ? webCtx : ctx
      const webServer = (webCtx && webCtx.webServer)
        || (typeof hostCtx.get === 'function' ? hostCtx.get('webServer') : undefined)
      if (!webServer || typeof webServer.register !== 'function') {
        console.log('[lneoi-moss] webServer 不可用，面板路由跳过（工具仍可用）')
        return
      }
      const effectHost = webCtx && typeof webCtx.effect === 'function' ? webCtx : ctx
      effectHost.effect(() => registerPanelRoutes({
        webServer,
        engine,
        getHealth,
        getWorkerProgress: progressReader ? getWorkerProgress : undefined,
        getDesktopFiles: () => {
          try {
            return typeof ctx.get === 'function' ? ctx.get('desktopFiles') : undefined
          } catch {
            return undefined
          }
        },
        logger: (line) => console.log(`[lneoi-moss] ${line}`),
      }))
      console.log('[lneoi-moss] 面板已注册：/plugins/lneoi-moss/ 、/plugins/lneoi-moss/data')
    }
    // 关键：插件可能先于 webServer 激活（重启时实测 get('webServer') 为 undefined，
    // 路由会被静默跳过，顶部任务追踪胶囊只能显示"状态不可用"）。等到 webServer 就绪再注册。
    if (typeof ctx.inject === 'function') ctx.inject(['webServer'], setupPanel)
    else setupPanel(ctx)
  }

  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (cfg.promptHint && systemPrompt) {
    ctx.effect(() => systemPrompt.section({
      name: 'lneoi-moss/hint',
      order: Number(cfg.promptOrder ?? 930),
      text: [
        '【lneoi-moss】',
        '· 收到带「【lneoi-moss 派工】」的工单消息时，你是 Worker：只处理该工单，用 moss_report(ticketId, status, summary, findings?) 回报；不要调用 moss_route，不要接别的工单。',
        '· 否则你是 Router（主 AI）：默认不自动派工，普通聊天不会建单，也不会启动 Worker；不要替 Worker 做具体实现。',
        '· 只有用户明确使用 `/moss ...` 指令，或明确说「派给/交给 X 做…」「用 moss 派工」等派工指令时，才允许建单/派工；普通聊天、提问、状态确认只作为对话处理，不要调用 moss_trigger，也不要主动 moss_route accept。',
        '· 只有显式派工指令会产生 candidates；若 moss_read(candidates) 看到候选但用户没有明确派工要求，请 ignore 或先问用户，不要主动 accept 消耗额度。',
        '· 工单线程里的后续消息需带上工单号（如 `tkt-8 请按审查意见继续`）才会作为 follow-up 恢复 Worker；没有工单号的普通聊天不会触发 Worker。',
        '· Worker 角色：requirement = 需求分析智能体（需求原型 + 需求↔计划反向交叉校验）、plan = 开发计划+DBA 智能体（开发计划 + 条件性表设计/DDL 草案）、frontend = 前端 AI、acceptance = 验收助手、hop = Apache Hop 助手、backend = 后端智能体。派工时在 moss_route 的 worker 字段指定。',
        '· 需求流程：主对话派 requirement 写需求原型并审查 → 派 plan 写开发计划+覆盖矩阵+（必要时）DBA 表设计 → 再派 requirement 做反向交叉校验 → 主对话最终审查后才进入开发；任何「请主对话审查」都必须由主对话审查，不得跳过。',
        '· 推断型触发（待办 / 定时 / 未 @ 的消息）默认 observe：只记录「本来会接什么」（would accept），不会自动建工单。',
        '· Worker 报告状态：progress / waiting / ready / blocked / failed / dropped；需要人回答的问题写进 question；验收 ready 时用 findings 结构化缺陷（owner: frontend/backend/hop）。',
        '· 如果收到【lneoi-moss · 需要你决定】提醒：用一两句话把工单/问题转告用户并等待回答；不要替用户做决定，也不要派新工单。',
      ].join('\n'),
    }))
  }

  if (watchdog) {
    ctx.effect(() => {
      void watchdog.pass().catch((error) => console.error('[lneoi-moss] watchdog 首次 pass 失败:', String(error)))
      return ctx.interval(() => {
        void watchdog.pass().catch((error) => console.error('[lneoi-moss] watchdog pass 失败:', String(error)))
      }, Math.max(500, Number(cfg.watchdogMs ?? 2000)))
    })
  }

  if (todoSource || scheduleSource) {
    ctx.effect(() => {
      void tickSources()
      return ctx.interval(() => {
        void tickSources()
      }, Math.max(1000, Number(cfg.sourcePollMs ?? 10000)))
    })
  }

  if (notifier) {
    ctx.effect(() => {
      try { notifier.notifyPending() } catch (error) { console.error('[lneoi-moss] attention 提醒首次扫描失败:', String(error)) }
      return ctx.interval(() => {
        try { notifier.notifyPending() } catch (error) { console.error('[lneoi-moss] attention 提醒扫描失败:', String(error)) }
      }, Math.max(500, Number(cfg.notifyMs ?? 2000)))
    })
  }

  // 自动派工后给主会话注入一句提示，避免主 AI 和 Worker 重复实现同一个任务。
  ctx.effect(() => {
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      const downstream = await next()
      try {
        const sid = String(payload?.agent?.id ?? '')
        const notes = autoNotices.get(sid)
        if (!notes || notes.length === 0) return downstream
        const hasHuman = Array.isArray(payload?.messages)
          && payload.messages.some((message) => message?.source?.kind === 'user')
        if (!hasHuman) return downstream
        autoNotices.delete(sid)
        const lines = [
          '【lneoi-moss · 已自动派工】',
          ...notes.map((n) => `- 工单 ${n.ticketId} → ${WORKER_LABELS[n.worker] || n.worker}：${n.title}`),
          '用户的消息已由 lneoi-moss 自动建单并派给 Worker。请只向用户确认已派工/工单号并等待 Worker 回报，不要自己重复实现这个任务。',
        ]
        const notice = {
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text: lines.join('\n') }],
          source: { kind: 'lneoi-moss', form: 'notice', summary: '已自动派工' },
        }
        const extras = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []
        return { ...(downstream ?? {}), additionalContexts: [notice, ...extras] }
      } catch (error) {
        console.log(`[lneoi-moss] 自动派工提醒注入失败：${String(error)}`)
        return downstream
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  })

  console.log(`[lneoi-moss] 已启动 | mode=${state.policy.mode} | 自动派工=${state.policy.autoDispatchChat === true ? 'on' : 'off'} | 显式派工=${state.policy.explicitDispatchOnly === true ? 'on' : 'off'} | 状态文件=${stateFile} | 峰谷=${tariffStateFile} | watchdog=${cfg.watchdog ? `on/${cfg.watchdogMs}ms` : 'off'} | workerDispatch=${executor ? 'on' : 'off'} | notifyAttention=${notifier ? 'on' : 'off'} | sources=${[sessionSource && 'chat', todoSource && 'todo', scheduleSource && 'schedule'].filter(Boolean).join('+') || 'off'} | 工具 moss_read/moss_route/moss_trigger/moss_report/moss_ack`)
}
