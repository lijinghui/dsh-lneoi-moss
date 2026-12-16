/**
 * lneoi-moss · Worker 自动路由
 *
 * 1) 先按 Policy 关键词规则判断（快、可预测）；
 * 2) 规则未命中时，用宿主默认模型做一次小分类（/moss 显式派工用），
 *    把自然语言任务映射到 6 个 Worker 之一。调用失败不丢消息，
 *    调用方会把它保存为候选交给 Router。
 */

import { WORKERS, matchRules } from './policy.js'

export const WORKER_HINTS = {
  requirement: '需求分析 / 需求原型 / 需求↔开发计划交叉校验',
  plan: '开发计划 / 技术方案 / 需求覆盖矩阵 / 条件性 DBA 表设计与 DDL 草案',
  frontend: 'ts-erp-ui 前端页面 / Vben Admin / ant-design-vue / vxe 表格 / 路由 / 菜单',
  acceptance: 'ts-erp4 黑盒验收 / 回归 / 截图 / 下载校验',
  hop: 'Apache Hop 管道 .hpl / 工作流 .hwf / Hop 插件与报表跑批',
  backend: 'ts-erp4 后端 Java / Spring / MyBatis / BO / 接口 / SQL / 菜单权限',
}

/** 用 Policy 规则选 Worker；找不到返回 null。 */
export function pickRuleWorker(text, policy) {
  const matched = matchRules(text, policy?.rules ?? []).filter((rule) => WORKERS.includes(rule.worker))
  return matched[0] ? { worker: matched[0].worker, ruleId: matched[0].id } : null
}

function safeGet(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

const ROUTER_SYSTEM = [
  '你是 lneoi-moss 的派工路由器。用户已经明确用 /moss 要求派工，请根据任务内容选择唯一最合适的 Worker。',
  '可选 Worker：',
  ...WORKERS.map((worker) => `- ${worker}：${WORKER_HINTS[worker]}`),
  '只返回一个 JSON 对象，不要解释：{"worker":"requirement|plan|frontend|acceptance|hop|backend","reason":"不超过40字"}',
  '必须从上面 6 个角色里选一个；拿不准时选最接近的。',
].join('\n')

function stripJsonFence(text) {
  const raw = String(text ?? '').replace(/```(?:json)?/gi, '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  return start >= 0 && end > start ? raw.slice(start, end + 1) : raw
}

export function parseWorkerPick(text) {
  try {
    const obj = JSON.parse(stripJsonFence(text))
    const worker = String(obj?.worker ?? '').trim()
    if (!WORKERS.includes(worker)) return null
    return { worker, reason: String(obj?.reason ?? '').trim().slice(0, 120) }
  } catch {
    return null
  }
}

/**
 * @param {{ctx:any, timeoutMs?:number, maxTokens?:number, logger?:(s:string)=>void}} options
 */
export function createWorkerClassifier({ ctx, timeoutMs = 20000, maxTokens = 160, logger = () => {} } = {}) {
  async function resolveRoute() {
    const llm = safeGet(ctx, 'llm')
    const agentDefaultModel = safeGet(ctx, 'agentDefaultModel')
    try {
      const selection = agentDefaultModel?.currentSelection?.()
      if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model }
    } catch {
      // 回落到 providers
    }
    if (!llm || typeof llm.listProviders !== 'function') return null
    try {
      const providers = await Promise.resolve(llm.listProviders())
      const provider = (providers.find((item) => item.id === 'deepseek-official') ?? providers[0])?.id
      if (!provider) return null
      const models = await Promise.resolve(llm.listModels(provider))
      const model = models?.[0]?.id
      if (!model) return null
      return { provider, model }
    } catch {
      return null
    }
  }

  async function callModel(route, text, signal) {
    const llm = safeGet(ctx, 'llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('llm 服务不可用')
    const chunks = llm.stream({
      provider: route.provider,
      model: route.model,
      system: ROUTER_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: `任务原文：\n${String(text ?? '').slice(0, 6000)}` }] }],
      maxTokens: Number(maxTokens ?? 160),
      signal,
    })
    let output = ''
    for await (const chunk of chunks) {
      if (chunk?.type === 'text-delta') output += String(chunk.text ?? '')
      if (chunk?.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          throw new Error(chunk.reason?.failure?.message ?? `模型调用结束：${kind}`)
        }
      }
    }
    return output
  }

  async function chooseWorker(text) {
    const route = await resolveRoute()
    if (!route) return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs ?? 20000)))
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const raw = await callModel(route, text, controller.signal)
      const parsed = parseWorkerPick(raw)
      if (!parsed) {
        logger(`LLM 路由返回无法解析：${String(raw).slice(0, 160)}`)
        return null
      }
      return { ...parsed, source: 'llm', route }
    } catch (error) {
      logger(`LLM 路由失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  return { chooseWorker }
}
