import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_POLICY } from '../lib/policy.js'
import { createWorkerClassifier, parseWorkerPick, pickRuleWorker } from '../lib/worker-router.js'

test('worker-router：规则命中优先；未命中返回 null', () => {
  assert.deepEqual(pickRuleWorker('给后端接口加导出字段', DEFAULT_POLICY), {
    worker: 'backend', ruleId: 'backend-api',
  })
  assert.equal(pickRuleWorker('随便聊聊', DEFAULT_POLICY), null)
})

test('worker-router：解析模型返回的 JSON（含代码块）并校验 Worker', () => {
  assert.deepEqual(parseWorkerPick('```json\n{"worker":"backend","reason":"金蝶迁移代码"}\n```'), {
    worker: 'backend', reason: '金蝶迁移代码',
  })
  assert.equal(parseWorkerPick('{"worker":"unknown"}'), null)
  assert.equal(parseWorkerPick('not json'), null)
})

test('worker-router：无规则命中时用默认模型分类 Worker；不可用时返回 null', async () => {
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'p1', model: 'm1' }) }
      }
      if (name === 'llm') {
        return {
          stream() {
            return (async function* () {
              yield { type: 'text-delta', text: '```json\n{"worker":"backend","reason":"看迁移代码"}\n```' }
              yield { type: 'finish', reason: { kind: 'completed' } }
            })()
          },
        }
      }
      return undefined
    },
  }
  const classifier = createWorkerClassifier({ ctx })
  const picked = await classifier.chooseWorker('我需要你看金蝶迁移代码')
  assert.equal(picked.worker, 'backend')
  assert.equal(picked.source, 'llm')

  const offline = createWorkerClassifier({ ctx: { get: () => undefined } })
  assert.equal(await offline.chooseWorker('我需要你看金蝶迁移代码'), null)
})
