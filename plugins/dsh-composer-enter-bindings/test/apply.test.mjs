import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

class FakeKeyboardEvent {
  constructor(type, init = {}) {
    Object.assign(this, init)
    this.type = type
    this.defaultPrevented = false
    this.propagationStopped = false
    this.target = null
    this.keyCode = init.keyCode ?? 0
    this.isComposing = init.isComposing ?? false
  }
  preventDefault() { this.defaultPrevented = true }
  stopImmediatePropagation() { this.propagationStopped = true }
  getModifierState() { return false }
}

const documentListeners = new Map()
const document = {
  addEventListener(type, fn) { documentListeners.set(type, fn) },
  removeEventListener(type, fn) { if (documentListeners.get(type) === fn) documentListeners.delete(type) },
  querySelector() { return null },
}
let menuOpen = false
document.querySelector = selector => selector === '[data-trigger-menu]' && menuOpen ? {} : null

class Editor {
  constructor() { this.attributes = new Set(['data-composer-input']) }
  closest(selector) {
    if (selector === '[data-composer-input]') return this
    if (selector === '[data-composer-composing]') return this.attributes.has('data-composer-composing') ? this : null
    return null
  }
}
const editor = new Editor()
const target = {
  editor,
  dispatched: [],
  closest(selector) { return selector === '[data-composer-input]' ? editor : null },
  dispatchEvent(event) {
    this.dispatched.push(event)
    event.target = this
    const listener = documentListeners.get('keydown')
    if (listener) listener(event)
    return true
  },
}

let loaded
const context = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition.factory(id => id === 'react'
          ? { createElement() {}, useState(value) { return [value, () => {}] } }
          : require(id))
      },
    },
  },
  document,
  navigator: { platform: 'Win32' },
  KeyboardEvent: FakeKeyboardEvent,
  console,
  WeakSet,
  Promise,
}
vm.runInNewContext(source, context, { filename: 'client.js' })

let mode = 'send'
const modeListeners = new Set()
const form = {
  getSnapshot: () => ({ status: 'ready', value: { enterMode: mode }, writable: true }),
  subscribe(fn) { modeListeners.add(fn); return () => modeListeners.delete(fn) },
  async set(field, value) {
    assert.equal(field, 'enterMode')
    mode = value
    for (const fn of modeListeners) fn()
    return true
  },
}
let registered
let disposed = false
const effects = []
const ctx = {
  effect(callback) {
    const off = callback()
    effects.push(() => { if (typeof off === 'function') off() })
    return () => {}
  },
  locale: { register() { return () => {} } },
  configForms: {
    get() { return form },
    whileServed(namespaces, register) {
      assert.deepEqual([...namespaces], ['composer-enter-bindings'])
      return register(new Set(namespaces))
    },
  },
  slots: {
    inject(name, callback) {
      assert.equal(name, 'settings.general.item')
      return callback()
    },
    register(options, component) {
      registered = { options, component }
      return () => { disposed = true }
    },
  },
}

loaded.apply(ctx)
assert.ok(registered, 'settings row registered')
assert.equal(registered.options.id, 'composer-enter-bindings')
assert.equal(registered.options.order, 21)
assert.equal(registered.options.name, 'settings.general.item')
const face = registered.options.inject()
assert.equal(typeof face.setEnterMode, 'function')

const fire = (overrides = {}) => {
  const event = new FakeKeyboardEvent('keydown', {
    key: 'Enter', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    repeat: false, ...overrides,
  })
  event.target = target
  target.dispatched.length = 0
  documentListeners.get('keydown')(event)
  return event
}

// Standard mode is deliberately passive.
let event = fire()
assert.equal(event.defaultPrevented, false)
assert.equal(target.dispatched.length, 0)

await face.setEnterMode('newline')
event = fire()
assert.equal(event.defaultPrevented, true)
assert.equal(event.propagationStopped, true)
assert.equal(target.dispatched.length, 1)
assert.equal(target.dispatched[0].shiftKey, true)
assert.equal(target.dispatched[0].ctrlKey, false)

event = fire({ ctrlKey: true })
assert.equal(target.dispatched.length, 1)
assert.equal(target.dispatched[0].shiftKey, false)
assert.equal(target.dispatched[0].ctrlKey, false)

event = fire({ shiftKey: true })
assert.equal(target.dispatched.length, 1)
assert.equal(target.dispatched[0].shiftKey, false)
assert.equal(target.dispatched[0].ctrlKey, true)

// Plain Enter still settles an open command/reference menu.
menuOpen = true
event = fire()
assert.equal(event.defaultPrevented, false)
assert.equal(target.dispatched.length, 0)
menuOpen = false

// Safari can deliver the candidate-confirming keydown after compositionend;
// the built-in 10 ms grace window must be preserved.
documentListeners.get('compositionend')({ target })
event = fire()
assert.equal(event.defaultPrevented, false)
assert.equal(target.dispatched.length, 0)
await new Promise(resolve => setTimeout(resolve, 15))
event = fire()
assert.equal(event.defaultPrevented, true)
assert.equal(target.dispatched.length, 1)

// Modifier combinations and IME composition pass through.
event = fire({ altKey: true })
assert.equal(target.dispatched.length, 0)
editor.attributes.add('data-composer-composing')
event = fire()
assert.equal(target.dispatched.length, 0)
editor.attributes.delete('data-composer-composing')
event = fire({ isComposing: true })
assert.equal(target.dispatched.length, 0)

// A target outside the composer is untouched.
const outside = { closest: () => null }
event = new FakeKeyboardEvent('keydown', { key: 'Enter' })
event.target = outside
documentListeners.get('keydown')(event)
assert.equal(event.defaultPrevented, false)
assert.equal(target.dispatched.length, 0)

// Switching back restores the native keymap without a reload.
await face.setEnterMode('send')
assert.equal(fire().defaultPrevented, false)
assert.equal(target.dispatched.length, 0)

for (const dispose of effects.reverse()) dispose()
assert.equal(disposed, true)
assert.equal(modeListeners.size, 0)
assert.equal(documentListeners.size, 0)

console.log('apply: all assertions passed')
