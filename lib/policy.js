/**
 * lneoi-moss · Policy（准入与规则）
 *
 * 对应 dsh-superagent-prototype docs/002-authorization.md：
 *  - Gate 决定一个 Trigger 是 explicit / inferred / not admitted；
 *  - accept mode 决定 inferred 是否真的接单（POC 默认 observe）；
 *  - rules 描述「哪类主动工作可以被接」。
 *
 * 注意：这些规则只决定「能不能接活」，不替代前端 / 验收 / Hop 插件里的
 * 开发硬规则（UAT 禁区、Hop 版本确认、只验 dev 等）。那些硬规则仍由各插件执行。
 */

/** 可派的 Worker 角色。 */
export const WORKERS = ['requirement', 'plan', 'frontend', 'acceptance', 'hop', 'backend']

/** 默认 Policy（moss 版本）。 */
export const DEFAULT_POLICY = {
  version: 'moss-1',
  /** 'off' | 'observe' | 'auto'。POC 默认 observe：推断型只记录「本来会接什么」。 */
  mode: 'observe',
  /** 显式聊天消息是否按规则自动建单并派给 Worker（插件配置 autoDispatchChat 默认关闭）。 */
  autoDispatchChat: false,
  /**
   * 是否只允许「显式派工」：/moss 指令、明确派工指令（派给/交给 X、用 moss 派工…）、
   * Router 手动 moss_trigger；普通聊天不建候选、不派工；follow-up 需带工单号且非疑问/状态确认。
   * 默认 false 保持内核/测试的通用行为；插件配置默认开启（true）。
   */
  explicitDispatchOnly: false,
  /** auto-dispatch 置信门槛：最高分至少达到该值（关键词字符数之和）。 */
  autoDispatchMinScore: 4,
  /** auto-dispatch 置信门槛：最高分领先第二名至少该值；低于门槛只留候选，由 Router 显式派工。 */
  autoDispatchMinMargin: 2,
  /** 唯一被允许明确派工的身份。 */
  allowedSenders: ['user'],
  /** 验收 → 修复 → 复验闭环最多几轮（每个验收工单创建修复工单的次数上限）。 */
  maxFixRounds: 3,
  /** 主动接活的规则（推断型候选匹配）。关键词只是 POC 的简化 assessment。 */
  rules: [
    {
      id: 'requirement-analysis',
      worker: 'requirement',
      instruction: 'ts-erp4 需求分析 / 需求原型 / 需求↔计划交叉校验',
      keywords: ['requirement', '需求分析', '需求原型', '需求文档', '需求梳理', '需求评审', '写需求'],
    },
    {
      id: 'dev-plan-dba',
      worker: 'plan',
      instruction: 'ts-erp4 开发计划 / 技术方案 / 条件性 DBA 表设计（DDL 草案；不写业务代码）',
      keywords: ['plan', '开发计划', '开发方案', '技术方案', '表设计', '数据库设计', '数据模型', '覆盖矩阵', 'ddl', 'dba', '建表', '改表', '表结构', '加列', '索引'],
    },
    {
      id: 'frontend-page',
      worker: 'frontend',
      instruction: 'ts-erp4 前端页面 / 组件改动',
      keywords: ['frontend', '页面', '前端', 'vue', '表单', 'vxe', '导出'],
    },
    {
      id: 'acceptance',
      worker: 'acceptance',
      instruction: 'ts-erp4 黑盒验收',
      keywords: ['acceptance', '验收', '黑盒', '验收助手', '黑盒验收', '验收任务'],
    },
    {
      id: 'hop-etl',
      worker: 'hop',
      instruction: 'Apache Hop 管道 / 工作流 / 报表',
      keywords: ['hop', '管道', '工作流', '报表'],
    },
    {
      id: 'backend-api',
      worker: 'backend',
      instruction: 'ts-erp4 后端业务代码 / 接口 / 服务 / 实体映射 / 菜单权限 SQL（DDL/表设计归 plan）',
      // 注意：controller / service / 表名 / 数据表 等架构通用词会同时出现在 plan/DBA 任务的范围描述里，
      // 已从关键词移除；`bo` 两个字母会被 about 等英文词子串误命中，也移除。英文词统一按词边界匹配。
      keywords: ['backend', '后端', '接口', 'mapper', 'sql', '菜单', '权限', 'java', 'spring', 'mybatis', 'dto', '实体', '报表接口'],
    },
    {
      id: 'acceptance-fix-loop',
      kind: 'fix-loop',
      worker: 'owner',
      instruction: '验收发现缺陷 → 按 finding.owner 派给对应 Worker 修复（受 maxFixRounds 限制）',
      keywords: [],
    },
  ],
}

/**
 * 确定性准入（Gate）。
 * @returns {{strength:'explicit'|'inferred'|'not_admitted', basis?:string, reason?:string}}
 */
export function gate(trigger, policy) {
  const senderAllowed = (policy.allowedSenders ?? []).includes(trigger.actor)

  // todo / schedule / worker 是「书面规则」驱动的来源，天然是推断型，不是某个人在对话里派活。
  if (trigger.source === 'todo' || trigger.source === 'schedule' || trigger.source === 'worker') {
    return { strength: 'inferred', basis: 'rule-source' }
  }

  if (!senderAllowed) {
    return { strength: 'not_admitted', reason: 'sender_not_allowed' }
  }

  // 当前对话默认是直接对主 AI 说话；工作群里必须 @ 才算明确请求。
  if (trigger.source === 'chat' || trigger.addressed === true) {
    return { strength: 'explicit', basis: trigger.source === 'chat' ? 'direct' : 'addressed' }
  }

  return { strength: 'inferred', basis: 'unaddressed' }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 关键词命中：中文按子串；纯英文/数字/下划线关键词按 ASCII 词边界。
 * 避免 `bo` 命中 about、`plan` 命中 plan_check、`sql` 命中 mysql 这类误报。
 */
function keywordHit(lower, keyword) {
  const needle = String(keyword ?? '').toLowerCase()
  if (needle === '') return false
  if (/^[a-z0-9_]+$/i.test(needle)) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(needle)}(?![a-z0-9_])`, 'i')
    return re.test(lower)
  }
  return lower.includes(needle)
}

/**
 * 用关键词匹配主动工作规则（POC 的简化 assessment），返回带得分的命中列表。
 * 多条规则同时命中时按「命中关键词的总长度」从高到低排序；
 * 同分时保持 Policy 规则顺序（稳定排序）。
 */
export function matchRuleScores(text, rules) {
  const lower = String(text ?? '').toLowerCase()
  return (rules ?? [])
    .map((rule) => {
      const hits = (rule.keywords ?? []).filter((keyword) => keywordHit(lower, keyword))
      const score = hits.reduce((total, keyword) => total + String(keyword).length, 0)
      return { rule, hits, score }
    })
    .filter((entry) => entry.hits.length > 0)
    .sort((a, b) => b.score - a.score)
}

export function matchRules(text, rules) {
  return matchRuleScores(text, rules).map((entry) => entry.rule)
}

const WORKER_ALIASES = {
  requirement: 'requirement',
  需求分析: 'requirement',
  需求: 'requirement',
  plan: 'plan',
  计划: 'plan',
  开发计划: 'plan',
  dba: 'plan',
  frontend: 'frontend',
  前端: 'frontend',
  backend: 'backend',
  后端: 'backend',
  acceptance: 'acceptance',
  验收: 'acceptance',
  hop: 'hop',
}

/**
 * 从「派给 / 交给 XXX」这类显式派工指令中解析目标 Worker。
 * 返回 '' 表示没有显式派工指令。
 */
export function workerDirectiveFromText(text) {
  const value = String(text ?? '')
  const match = /(?:派给|指派给|分配给|改派给?|转给|交给|派工给)\s*[「『“"'（(]?\s*(requirement|plan|frontend|acceptance|hop|backend|需求分析|需求|计划|开发计划|dba|前端|验收|后端)(?=\s|worker|[，。,.;；）)】\]"'”’]|$)/i.exec(value)
  if (!match) return ''
  return WORKER_ALIASES[String(match[1]).toLowerCase()] ?? ''
}

/**
 * 任务文本里的显式 Worker 提示：
 *  - 「派给 / 交给 X」指令优先；
 *  - 其次看任务标题（第一个冒号之前）的角色标签，如「开发计划+DBA 任务：」「需求分析任务：」「…（DBA）：」。
 * 没有提示时返回 ''；提示优先于关键词评分，并用于 accept 的冲突校验。
 */
export function workerHintFromText(text) {
  const directive = workerDirectiveFromText(text)
  if (directive) return directive
  const firstLine = String(text ?? '').trim().split(/\r?\n/)[0].trim()
  const title = firstLine.split(/[：:]/)[0].trim()
  if (title === '') return ''
  if (/[（(]\s*DBA\s*[）)]|开发计划\s*[+＋]\s*DBA|^开发计划(?:任务|智能体)?(?:\s|$|[：:])/i.test(title)) return 'plan'
  if (/^需求分析(?:任务|智能体)?(?:\s|$|[：:])|^需求原型任务|^写需求/.test(title)) return 'requirement'
  if (/^验收助手(?:任务|智能体)?(?:\s|$|[：:])|^黑盒验收|^验收任务|^验收一下/.test(title)) return 'acceptance'
  if (/^前端任务|^frontend\s*任务/i.test(title)) return 'frontend'
  if (/^后端任务|^backend\s*任务/i.test(title)) return 'backend'
  if (/^Hop\s*任务|^Apache\s*Hop|^Hop\s*管道/i.test(title)) return 'hop'
  return ''
}

/**
 * 自动派工的“问题句”护栏：疑问/咨询类聊天只留候选，不自动建单。
 * 避免「我的子智能体不能用我主AI一样的权限吗？」命中「权限」关键词后被误派给后端 Worker。
 */
export function looksLikeQuestion(text) {
  const value = String(text ?? '').trim()
  if (value === '') return true
  if (/[?？]\s*$/.test(value)) return true
  if (/(为什么|怎么|怎么样|如何|能不能|可不可以|是不是|有没有|请问|吗|呢)\s*$/.test(value)) return true
  return /(为什么|怎么样|如何|你觉得|你认为|哪个|哪一|要不要|能不能|可不可以|是不是|有没有|请问)/.test(value)
}

/**
 * 把任务派给某个 Worker / 建 follow-up 的“派工控制指令”。
 * 这类话是给 Router 的指令（可能带 parentTicketId 等路由上下文），
 * 不能当普通工作任务自动建单派给关键词命中的 Worker。
 */
export function looksLikeRoutingDirective(text) {
  const value = String(text ?? '').trim()
  if (value === '') return false
  const worker = '(?:requirement|plan|frontend|acceptance|hop|backend|需求分析|需求|计划|开发计划|dba|前端|验收|后端)'
  if (new RegExp(`(?:派给|指派给|分配给|改派给?|转给|交给|派工给)\\s*[「『“"'（(]?\\s*${worker}(?:\\s*worker)?`, 'i').test(value)) {
    return true
  }
  if (/\bmoss_route\b/i.test(value)) return true
  // 明确说「用 moss 派工 / 开个 moss 工单」「派个工单 / 起个工单」等，也算显式派工指令。
  if (/(?:用|走|通过)\s*\/?moss\b[^\n]{0,20}(?:派工|派发|建单|开单|起个?工单|派个?工单)/i.test(value)) return true
  if (/(?:派|开|起|建)个?\s*(?:moss\s*)?工单|派个?\s*任务给/i.test(value)) return true
  if (/(?:作为|做成|新建|创建|新开)\s*[^\n]{0,40}?follow[-\s]?up/i.test(value)) return true
  if (/\btkt-\d+\b[^\n]{0,24}?follow[-\s]?up/i.test(value)) return true
  if (/follow[-\s]?up\s*(?:派给|交给|给)/i.test(value)) return true
  return false
}

/**
 * 状态确认 / 收尾类短消息：`tkt-8 验收完成吧`、`tkt-18 已确认验收并关闭`、`确认没问题`。
 * 这类消息不是新任务，不应被 auto-dispatch 建成新工单；留给 Router 关闭/忽略或用户继续派工。
 */
export function looksLikeStatusConfirmation(text) {
  const value = String(text ?? '').trim()
  if (value === '' || value.length > 80) return false
  if (/\btkt-\d+\b/.test(value) && /(验收完成|验收通过|完成|通过|关闭|确认|没问题|好了|已处理|已验收)/.test(value)) return true
  if (/^(?:已|已经)?(?:验收|确认|关闭|完成|通过)(?:完成|通过|关闭|没问题|无误|了|吧|$)/.test(value)) return true
  if (/(?:确认|验收)(?:没问题|通过|完成|无误)/.test(value)) return true
  return false
}

/**
 * 其它插件注入的“闸门已确认 / 智能体流程确认”提示消息：
 * 只是流程确认，不是新的开发任务，不自动建单。
 */
export function looksLikeGateConfirmation(text) {
  const value = String(text ?? '').trim()
  if (value === '') return false
  if (!/^【[^】]+】/.test(value)) return false
  return /(?:用户已确认|已确认按|默认启用|按.{0,20}流程开发|流程确认)/.test(value)
}
