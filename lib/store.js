/**
 * Super-agent 最小原型 · 状态存储
 *
 * POC 用一个 JSON 文件保存全部状态（原子写：临时文件 + rename）。
 * 正式版按官方原型的做法换成一个 SQLite 文件并加进程级目录锁。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 内存存储（单测 / demo 用）。 */
export function createMemoryStore(initial = null) {
  let state = initial
  return {
    load: () => state,
    save: (next) => {
      state = next
    },
  }
}

/** JSON 文件存储。坏文件会备份为 `<file>.corrupt-<ts>` 后按空状态继续。 */
export function createJsonStore(file) {
  const filePath = path.resolve(file)
  return {
    load() {
      try {
        if (!fs.existsSync(filePath)) return null
        const raw = fs.readFileSync(filePath, 'utf8')
        if (raw.trim() === '') return null
        return JSON.parse(raw)
      } catch {
        try {
          if (fs.existsSync(filePath)) {
            fs.copyFileSync(filePath, `${filePath}.corrupt-${Date.now()}`)
          }
        } catch {
          // 备份失败不影响按空状态继续
        }
        return null
      }
    },
    save(state) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      fs.renameSync(tmp, filePath)
    },
    file: filePath,
  }
}
