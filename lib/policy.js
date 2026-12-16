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
  /** 显式聊天消息是否按规则自动建单并派给 Worker（插件配置 autoDispatchChat 默认开启）。 */
  autoDispatchChat: false,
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
      keywords: ['需求分析', '需求原型', '需求文档', '需求梳理', '需求评审', '写需求', '需求'],
    },
    {
      id: 'dev-plan-dba',
      worker: 'plan',
      instruction: 'ts-erp4 开发计划 / 技术方案 / 条件性 DBA 表设计',
      keywords: ['开发计划', '开发方案', '技术方案', '表设计', '数据库设计', '数据模型', '覆盖矩阵', 'ddl', '开发计划'],
    },
    {
      id: 'frontend-page',
      worker: 'frontend',
      instruction: 'ts-erp4 前端页面 / 组件改动',
      keywords: ['页面', '前端', 'vue', '表单', 'vxe', '导出'],
    },
    {
      id: 'acceptance',
      worker: 'acceptance',
      instruction: 'ts-erp4 黑盒验收',
      keywords: ['验收', '黑盒', '回归'],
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
      instruction: 'ts-erp4 后端接口 / 服务 / SQL / 菜单权限',
      keywords: ['后端', '接口', 'controller', 'service', 'mapper', 'sql', '菜单', '权限', 'java', 'spring', 'mybatis', 'bo', 'dto', '数据表', '报表接口'],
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

/**
 * 用关键词匹配主动工作规则（POC 的简化 assessment）。
 * 多条规则同时命中时按「命中关键词的总长度」从高到低排序，
 * 让「后端加导出接口」优先落到 backend 而不是 frontend（frontend 的「导出」也命中）。
 */
export function matchRules(text, rules) {
  const lower = String(text ?? '').toLowerCase()
  return (rules ?? [])
    .map((rule) => {
      const hits = (rule.keywords ?? []).filter((keyword) => lower.includes(String(keyword).toLowerCase()))
      const score = hits.reduce((total, keyword) => total + String(keyword).length, 0)
      return { rule, hits, score }
    })
    .filter((entry) => entry.hits.length > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.rule)
}

/**
 * 自动派工的“问题句”护栏：疑问/咨询类聊天只留候选，不自动建单。
 * 避免「我的子智能体不能用我主AI一样的权限吗？」命中「权限」关键词后被误派给后端 Worker。
 */
export function looksLikeQuestion(text) {
  const value = String(text ?? '').trim()
  if (value === '') return true
  if (/[?？]\s*$/.test(value)) return true
  return /(为什么|怎么|怎么样|如何|能不能|可不可以|是不是|有没有|请问|吗\s*$)/.test(value)
}
