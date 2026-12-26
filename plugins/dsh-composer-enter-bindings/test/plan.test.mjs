import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let loaded
const context = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition.factory(id => id === 'react' ? { createElement() {} } : require(id))
      },
    },
  },
  console,
  WeakSet,
}
vm.runInNewContext(source, context, { filename: 'client.js' })

const { planSwap } = loaded.__test
const key = (overrides = {}) => ({
  key: 'Enter',
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  getModifierState: () => false,
  ...overrides,
})

const samePlan = (actual, expected) => assert.equal(JSON.stringify(actual), JSON.stringify(expected))
samePlan(planSwap(key(), false), { shiftKey: true, ctrlKey: false, metaKey: false })
samePlan(planSwap(key({ ctrlKey: true }), false), { shiftKey: false, ctrlKey: false, metaKey: false })
samePlan(planSwap(key({ metaKey: true }), false), { shiftKey: false, ctrlKey: false, metaKey: false })
samePlan(planSwap(key({ shiftKey: true }), false), { shiftKey: false, ctrlKey: true, metaKey: false })
samePlan(planSwap(key({ shiftKey: true }), true), { shiftKey: false, ctrlKey: false, metaKey: true })
assert.equal(planSwap(key({ altKey: true }), false), null)
assert.equal(planSwap(key({ ctrlKey: true, shiftKey: true }), false), null)
assert.equal(planSwap(key({ ctrlKey: true, metaKey: true }), false), null)
assert.equal(planSwap(key({ altKey: true, ctrlKey: true }), false), null)
assert.equal(planSwap(key({ key: 'a' }), false), null)
assert.equal(planSwap(key({ key: 'Enter', getModifierState: name => name === 'AltGraph' }), false), null)

console.log('planSwap: all assertions passed')
