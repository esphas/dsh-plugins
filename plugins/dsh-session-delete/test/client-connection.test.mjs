import test from 'node:test'
import assert from 'node:assert/strict'
import { createDeletionConnection } from '../client-connection.js'
import { createDeletionModel } from '../client-model.js'
import { parseFrame } from '../protocol.js'

const deferred = () => Promise.withResolvers()
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
const baseline = (ready = true, rest = {}) => ({ type: 'baseline', ready, revision: 0, deletedIds: [], ...rest })
function clock() {
  let now = 0, id = 0
  const tasks = new Map()
  return {
    setTimeout(fn, delay) { const key = ++id; tasks.set(key, { at: now + delay, fn }); return key },
    clearTimeout(key) { tasks.delete(key) },
    async advance(ms) {
      const end = now + ms
      for (;;) {
        const next = [...tasks].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at; tasks.delete(next[0]); next[1].fn(); await flush()
      }
      now = end; await flush()
    },
    get size() { return tasks.size },
  }
}
function stream(first = baseline()) {
  let waiting
  let ended = false
  const items = []
  const value = {
    disposed: 0, accepted: 0,
    push(frame) {
      const item = { value: { generation: 1, value: frame, accept() { value.accepted++ } }, done: false }
      if (waiting) { const next = waiting; waiting = undefined; next.resolve(item) } else items.push(item)
    },
    fail(cause) { if (waiting) { const next = waiting; waiting = undefined; next.reject(cause) } },
    [Symbol.asyncIterator]() { return this },
    next() { if (items.length) return Promise.resolve(items.shift()); if (ended) return Promise.resolve({ done: true }); waiting = deferred(); return waiting.promise },
    async dispose() { value.disposed++; ended = true; waiting?.resolve({ done: true }); waiting = undefined },
  }
  if (first) value.push(first)
  return value
}
function fixture(t, overrides = {}, settings = {}) {
  const timer = clock()
  const calls = { mount: 0, unmount: 0, status: 0, deletes: 0, refresh: 0, logs: [], streams: [], signals: [] }
  const model = createDeletionModel({
    canDelete: () => true,
    subagentAddress: () => undefined,
    deleteSession: () => { calls.deletes++; throw new Error('never called by connection') },
    refresh: async () => { calls.refresh++ }, getList: () => ({ ids: ['root'], byId: { root: {} } }),
    getArchivedIds: () => [], isMain: () => false, openSession() {}, startSession() {}, onSyncError() {},
  })
  const io = {
    model, parseFrame, canProbe: () => true,
    mount: async () => { calls.mount++; return async () => { calls.unmount++ } },
    status: async signal => { calls.status++; calls.signals.push(signal); return baseline() },
    createStream: failed => { const value = stream(); value.carrierFailed = failed; calls.streams.push(value); return value },
    log: (stage, cause) => calls.logs.push({ stage, cause }),
    ...overrides,
  }
  const connection = createDeletionConnection(io, { timeoutMs: 50, cleanupMs: 20, backoff: [10, 20, 40], degradedPollMs: 200,
    setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout, ...settings })
  t.after(async () => { model.dispose(); await connection.dispose(); assert.equal(timer.size, 0); assert.equal(calls.deletes, 0) })
  return { timer, model, calls, io, connection }
}

test('status enables deletion even when stream construction synchronously rejects interactions none', async t => {
  const f = fixture(t, { createStream() { throw new Error('interactions none') } })
  await f.connection.start()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.model.getSnapshot().notificationIssue, 'notifications-unavailable')
  assert.equal(f.calls.status, 1)
  assert.equal(f.calls.logs[0].stage, 'follow')
  assert.equal(f.model.getSnapshot().retryScheduled, true)
})

test('status is authoritative; notifications alone cannot enable an old Host missing status', async t => {
  const f = fixture(t, { status: async () => { throw Object.assign(new Error('status missing'), { code: 'gateway/method-unavailable' }) } })
  await f.connection.start(); await flush()
  assert.equal(f.model.getSnapshot().ready, false)
  assert.equal(f.model.getSnapshot().unavailableCode, 'upgrade-required')
  assert.equal(f.calls.streams[0].accepted, 1)
  f.calls.streams[0].push(baseline(true, { revision: 1, deletedIds: ['other'] }))
  await flush()
  assert.equal(f.model.getSnapshot().ready, false)
  assert.equal(f.model.getSnapshot().unavailableCode, 'upgrade-required')
  assert.equal(f.model.getSnapshot().revision, 1)
})

test('Host unavailable code and reason survive; bounded retry later recovers', async t => {
  const f = fixture(t)
  let first = true
  f.io.status = async () => first ? baseline(false, { unavailableCode: 'lifecycle-unavailable', unavailableReason: 'Lifecycle has not registered' }) : baseline()
  f.io.createStream = () => { const value = stream(null); f.calls.streams.push(value); return value }
  await f.connection.start()
  assert.equal(f.model.getSnapshot().unavailableCode, 'lifecycle-unavailable')
  assert.equal(f.model.getSnapshot().reason, 'Lifecycle has not registered')
  first = false
  await f.timer.advance(10)
  f.calls.streams.at(-1).push(baseline()); await flush()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.model.getSnapshot().reason, '')
  assert.equal(f.model.getSnapshot().retryScheduled, false)
})

test('status timeout aborts its request and ignores late success', async t => {
  const pending = deferred()
  const f = fixture(t)
  f.io.status = signal => { f.calls.signals.push(signal); return pending.promise }
  const start = f.connection.start(); await flush()
  await f.timer.advance(50); await start
  assert.equal(f.model.getSnapshot().unavailableCode, 'status-timeout')
  assert.equal(f.calls.signals[0].aborted, true)
  pending.resolve(baseline()); await flush()
  assert.equal(f.model.getSnapshot().ready, false)
})

test('mount failure retries finitely then manual retry recovers without duplicate mount ownership', async t => {
  const f = fixture(t)
  let failing = true
  f.io.mount = async () => { f.calls.mount++; if (failing) throw new Error('mount'); return () => { f.calls.unmount++ } }
  await f.connection.start()
  await f.timer.advance(100)
  assert.equal(f.calls.mount, 4)
  assert.equal(f.timer.size, 0)
  assert.equal(f.model.getSnapshot().unavailableCode, 'mount-failed')
  failing = false
  await f.connection.retry(); await flush()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.calls.mount, 5)
})

test('mount timeout is diagnosed and its late disposer runs exactly once after shutdown', async t => {
  const pending = deferred()
  const f = fixture(t, { mount: () => pending.promise })
  const start = f.connection.start(); await flush()
  await f.timer.advance(50); await start
  assert.equal(f.model.getSnapshot().unavailableCode, 'mount-timeout')
  await f.connection.dispose()
  pending.resolve(() => { f.calls.unmount++ }); await flush()
  assert.equal(f.calls.unmount, 1)
  assert.equal(f.calls.status, 0)
})

test('stream first-frame timeout triggers fresh status and degrades visibly instead of staying gray', async t => {
  const f = fixture(t, { createStream() { return stream(null) } })
  await f.connection.start()
  assert.equal(f.model.getSnapshot().ready, true)
  await f.timer.advance(50)
  assert.equal(f.calls.status, 2)
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.model.getSnapshot().notificationIssue, 'notifications-unavailable')
  assert.ok(f.calls.logs.some(item => item.cause.code === 'notifications-timeout'))
})

test('after fast retries, degraded notifications poll status slowly; healthy streams do not poll', async t => {
  const f = fixture(t, { createStream() { throw new Error('no carrier') } })
  await f.connection.start(); await f.timer.advance(70)
  assert.equal(f.calls.status, 4)
  assert.equal(f.model.getSnapshot().ready, true)
  await f.timer.advance(199); assert.equal(f.calls.status, 4)
  await f.timer.advance(1); assert.equal(f.calls.status, 5)
  f.io.createStream = () => stream()
  await f.connection.retry(); await flush()
  const statusCount = f.calls.status
  await f.timer.advance(1000)
  assert.equal(f.calls.status, statusCount)
  assert.equal(f.model.getSnapshot().notificationIssue, null)
})

test('late transport failure invalidates readiness until a fresh status settles', async t => {
  const f = fixture(t)
  await f.connection.start(); await flush()
  const pending = deferred()
  f.io.status = () => pending.promise
  f.calls.streams[0].carrierFailed(new Error('socket closed')); await flush()
  assert.equal(f.model.getSnapshot().ready, false)
  assert.equal(f.model.getSnapshot().checking, true)
  pending.resolve(baseline()); await flush()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.model.getSnapshot().notificationIssue, 'notifications-unavailable')
})

test('connection reset cancels old probes and prevents stale status publication', async t => {
  const old = deferred()
  const f = fixture(t)
  f.io.status = signal => { f.calls.signals.push(signal); return old.promise }
  const first = f.connection.start(); await flush()
  f.io.status = async () => baseline(false, { unavailableCode: 'storage-unavailable' })
  await f.connection.restart(); await first
  assert.equal(f.calls.signals[0].aborted, true)
  old.resolve(baseline()); await flush()
  assert.equal(f.model.getSnapshot().ready, false)
  assert.equal(f.model.getSnapshot().unavailableCode, 'storage-unavailable')
})

test('Host readiness change on follow triggers status recovery after fast retry exhaustion', async t => {
  const f = fixture(t)
  let available = false
  f.io.status = async () => { f.calls.status++; return baseline(available, available ? {} : { unavailableCode: 'lifecycle-unavailable' }) }
  f.io.createStream = () => { const value = stream(baseline(false, { unavailableCode: 'lifecycle-unavailable' })); f.calls.streams.push(value); return value }
  await f.connection.start(); await flush(); await f.timer.advance(200)
  assert.equal(f.calls.streams.length, 4)
  const before = f.calls.status
  assert.ok(before >= 4 && before <= 8)
  assert.equal(f.timer.size, 0)
  available = true
  f.io.createStream = () => { const value = stream(baseline()); f.calls.streams.push(value); return value }
  f.calls.streams.at(-1).push(baseline()); await flush()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.equal(f.calls.status, before + 1)
  assert.equal(f.calls.streams.length, 4, 'status recovery must retain the healthy notification stream')
})

test('stream disposal rejection is diagnosed but cannot block a new status check', async t => {
  const f = fixture(t)
  await f.connection.start(); await flush()
  f.calls.streams[0].dispose = () => { throw new Error('broken disposer') }
  await f.connection.restart(); await flush()
  assert.equal(f.model.getSnapshot().ready, true)
  assert.ok(f.calls.logs.some(item => item.stage === 'stream-dispose'))
})

test('dispose cancels pending status, stream, and timers without waiting for an uncooperative request', async t => {
  const pending = deferred()
  const f = fixture(t)
  f.io.status = signal => { f.calls.signals.push(signal); return pending.promise }
  const start = f.connection.start(); await flush()
  await f.connection.dispose(); await start
  assert.equal(f.calls.signals[0].aborted, true)
  assert.equal(f.calls.streams[0].disposed, 1)
  assert.equal(f.calls.unmount, 1)
  assert.equal(f.timer.size, 0)
  const before = f.model.getSnapshot()
  pending.resolve(baseline()); await flush()
  assert.equal(f.model.getSnapshot(), before)
})

test('permission refusal opens no remote resources and does not retry automatically', async t => {
  const f = fixture(t, { canProbe: () => false })
  await f.connection.start()
  assert.equal(f.model.getSnapshot().unavailableCode, 'access-unavailable')
  assert.equal(f.calls.mount, 0)
  assert.equal(f.calls.status, 0)
  assert.equal(f.timer.size, 0)
})

test('a late first negative baseline revokes readiness and rechecks without replacing the stream', async t => {
  const f = fixture(t, { createStream() { const value = stream(null); f.calls.streams.push(value); return value } })
  await f.connection.start()
  assert.equal(f.model.getSnapshot().ready, true)
  const pending = deferred()
  f.io.status = () => { f.calls.status++; return pending.promise }
  f.calls.streams[0].push(baseline(false, { unavailableCode: 'lifecycle-unavailable' }))
  await flush()
  assert.equal(f.model.getSnapshot().ready, false)
  assert.equal(f.calls.status, 2)
  assert.equal(f.calls.streams.length, 1)
  pending.resolve(baseline(false, { unavailableCode: 'lifecycle-unavailable' })); await flush()
  assert.equal(f.model.getSnapshot().unavailableCode, 'lifecycle-unavailable')
})

test('a newer negative notification cancels older status authority and late positive replies cannot win', async t => {
  const old = deferred(), fresh = deferred()
  const f = fixture(t, { createStream() { const value = stream(null); f.calls.streams.push(value); return value } })
  f.io.status = signal => { f.calls.signals.push(signal); return f.calls.signals.length === 1 ? old.promise : fresh.promise }
  const start = f.connection.start(); await flush()
  f.calls.streams[0].push(baseline(false, { unavailableCode: 'storage-unavailable' })); await flush()
  assert.equal(f.calls.signals[0].aborted, true)
  assert.equal(f.calls.signals.length, 2)
  old.resolve(baseline()); await flush(); await start
  assert.equal(f.model.getSnapshot().ready, false)
  fresh.resolve(baseline(false, { unavailableCode: 'storage-unavailable' })); await flush()
  assert.equal(f.model.getSnapshot().unavailableCode, 'storage-unavailable')
  assert.equal(f.calls.streams.length, 1)
})

test('a timed-out mount is shared until its late registration is discarded and unmounted', async t => {
  const pending = deferred()
  const f = fixture(t)
  f.io.mount = () => { f.calls.mount++; return pending.promise }
  const initial = f.connection.start(); await flush(); await f.timer.advance(50); await initial
  await f.timer.advance(10)
  assert.equal(f.calls.mount, 1, 'retry must not start a concurrent mount')
  pending.resolve(() => { f.calls.unmount++ }); await flush()
  assert.equal(f.calls.unmount, 1)
  assert.equal(f.calls.status, 0, 'expired mount must never admit a status request')
  f.io.mount = async () => { f.calls.mount++; return () => { f.calls.unmount++ } }
  await f.connection.retry(); await flush()
  assert.equal(f.calls.mount, 2)
  assert.equal(f.model.getSnapshot().ready, true)
})

test('a hanging stream disposer is bounded and logged instead of holding plugin shutdown forever', async t => {
  const f = fixture(t)
  await f.connection.start(); await flush()
  f.calls.streams[0].dispose = () => new Promise(() => {})
  const stopping = f.connection.dispose(); await flush(); await f.timer.advance(20); await stopping
  assert.ok(f.calls.logs.some(item => item.stage === 'stream-dispose' && item.cause.code === 'stream-dispose-timeout'))
  assert.equal(f.timer.size, 0)
})
