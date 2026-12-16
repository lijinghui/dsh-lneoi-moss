/**
 * lneoi-moss · Tariff Pause Gate
 *
 * 只读 dsh-tariff-gate 写出的状态文件，作为 Watchdog 的暂停信号。
 * 不复制峰谷时间窗 / 节假日计算：峰谷唯一权威仍是 dsh-tariff-gate。
 *
 * 状态文件的 phase 是 'peak' | 'valley'，lastTick.at 是它每次 tick 写的时间
 * （默认 pollMs=30s）。这里做新鲜度校验；stale / 读不到时按「无闸门」处理并标记，
 * 绝不在缺少可信信号时阻塞所有工作。
 */

import fs from 'node:fs'

/** 默认新鲜度阈值：3 × tariff-gate 默认 pollMs(30s)。 */
export const DEFAULT_TARIFF_STATE_MAX_AGE_MS = 90_000

function parseTime(value) {
  const ms = Date.parse(String(value ?? ''))
  return Number.isFinite(ms) ? ms : null
}

/**
 * 纯函数：判读一段 tariff-gate 状态文本。
 * @param {string} raw
 * @param {{nowMs:number, maxAgeMs?:number}} options
 */
export function evaluateTariffState(raw, { nowMs, maxAgeMs = DEFAULT_TARIFF_STATE_MAX_AGE_MS } = {}) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      paused: false, phase: 'unknown', stale: true, usable: false,
      reason: 'invalid_json', error: error instanceof Error ? error.message : String(error),
    }
  }

  const phase = parsed?.phase
  if (phase !== 'peak' && phase !== 'valley') {
    return { paused: false, phase: 'unknown', stale: true, usable: false, reason: 'invalid_phase' }
  }

  const at = parseTime(parsed?.lastTick?.at ?? parsed?.at)
  if (at === null) {
    return { paused: false, phase, stale: true, usable: false, reason: 'missing_timestamp' }
  }

  const ageMs = Math.max(0, nowMs - at)
  if (ageMs > maxAgeMs) {
    return {
      paused: false, phase, stale: true, usable: false, reason: 'stale',
      ageMs, at: new Date(at).toISOString(),
    }
  }

  return {
    paused: phase === 'peak', phase, stale: false, usable: true,
    ageMs, at: new Date(at).toISOString(),
  }
}

/**
 * 带缓存的 pause gate：半写 / 瞬时读失败时，若最近有一个新鲜的好状态则短暂复用，
 * 避免峰期某一轮刚好撞上 tariff-gate 的 writeFileSync 半写而被误判为可运行。
 */
export function createTariffPauseGate({
  stateFile,
  maxAgeMs = DEFAULT_TARIFF_STATE_MAX_AGE_MS,
  now = () => Date.now(),
  readFile = (file) => fs.readFileSync(file, 'utf8'),
} = {}) {
  if (!stateFile) throw new Error('tariff stateFile 必填')

  let lastGood = null

  function check() {
    const nowMs = now()
    const checkedAt = new Date(nowMs).toISOString()

    let raw
    try {
      raw = readFile(stateFile)
    } catch (error) {
      if (lastGood && nowMs - lastGood.checkedAtMs <= maxAgeMs) {
        return {
          ...lastGood.result, degraded: true, stale: false,
          reason: 'reused_last_good', error: error instanceof Error ? error.message : String(error), checkedAt,
        }
      }
      return {
        paused: false, phase: 'unknown', stale: true, usable: false,
        reason: 'read_error', error: error instanceof Error ? error.message : String(error), checkedAt,
      }
    }

    const result = evaluateTariffState(raw, { nowMs, maxAgeMs })
    if (result.usable) {
      lastGood = { result, checkedAtMs: nowMs }
      return { ...result, degraded: false, checkedAt }
    }

    // 半写 / 损坏：短暂复用最近的新鲜好状态；真正 stale 则不放行复用。
    const corrupt = ['invalid_json', 'invalid_phase', 'missing_timestamp'].includes(result.reason)
    if (corrupt && lastGood && nowMs - lastGood.checkedAtMs <= maxAgeMs) {
      return {
        ...lastGood.result, degraded: true, stale: false,
        reason: 'reused_last_good_on_error', error: result.reason, checkedAt,
      }
    }
    return { ...result, checkedAt }
  }

  return { check, stateFile, maxAgeMs }
}
