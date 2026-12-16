import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientFile = path.join(root, 'client.js')

test('client：顶部任务追踪注册到会话头部 actions 并暴露 goPanel', () => {
  const code = fs.readFileSync(clientFile, 'utf8')
  assert.match(code, /conversation\.session\.header\.actions/)
  assert.match(code, /\/plugins\/lneoi-moss\/data/)
  assert.match(code, /lneoi-moss-tracker/)
  assert.match(code, /moss 待人工/)

  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(descriptor) {
          loaded = descriptor
        },
      },
    },
    console,
    document: { body: {}, addEventListener() {}, removeEventListener() {} },
    setInterval,
    clearInterval,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })

  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-lneoi-moss')
  assert.equal(typeof loaded.factory, 'function')

  function Component(props) {
    this.props = props
    this.state = {}
  }
  Component.getDerivedStateFromError = () => ({ failed: true })
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    Component,
  }
  const mod = loaded.factory((name) => (name === 'react' ? React : { createPortal: (node) => node }))
  assert.equal(mod.name, 'lneoi-moss-panel')
  assert.deepEqual(Array.from(mod.inject), ['slots'])
  assert.equal(typeof mod.apply, 'function')

  const slots = []
  let selected = null
  const ctx = {
    get(name) {
      return name === 'layout' ? { selectPanel(id) { selected = id } } : undefined
    },
    slots: {
      inject(name, fn) {
        assert.equal(name, 'conversation.session.header.actions')
        const gen = fn()
        const step = gen.next()
        assert.equal(step.done, false)
        return step.value
      },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
  }
  mod.apply(ctx)

  assert.equal(slots.length, 1)
  assert.equal(slots[0].options.name, 'conversation.session.header.actions')
  assert.equal(slots[0].options.id, 'lneoi-moss-tracker')
  assert.equal(slots[0].options.order, 0)
  assert.equal(typeof slots[0].component, 'function')
  const injected = slots[0].options.inject()
  assert.equal(typeof injected.goPanel, 'function')
  assert.equal(injected.goPanel('lneoi-moss-panel'), true)
  assert.equal(selected, 'lneoi-moss-panel')
})

test('client：package.json 声明了 web client 入口', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.files.includes('client.js'))
})
