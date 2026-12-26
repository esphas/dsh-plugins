// Pure client state/codec tests. No Host, browser, profile, or filesystem mutations.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { createDeletionModel } from '../client-model.js'
import { createDeletionConnection } from '../client-connection.js'
import { descriptors } from '../protocol.js'

const source = name => readFile(new URL(`../${name}`, import.meta.url), 'utf8')
const bundle = await source('client.js')
let api
vm.runInNewContext(bundle, { window: { __ModuleLoader__: { load(definition) {
  api = definition.factory(name => { assert.equal(name, 'react'); return {} }).__test
} } } })
const job = (sessionId = 'a', phase = 'queued', operationId = `op-${sessionId}`) => ({ sessionId, operationId, phase })
const failure = (phase = 'rejected') => ({ ...job('a', phase), code: 'scheduled', message: 'blocked', blockers: [{ id: 'S', title: 'Schedule' }] })
const baseline = (jobRevision, jobs = [], deletedIds = [], revision = deletedIds.length) =>
  ({ type: 'baseline', ready: true, jobRevision, jobs, revision, deletedIds })
const root = { sessionId: 'a', displayTitle: 'A' }
const ack = (id, operationId = `op-${id}`) => ({ ok: true, sessionId: id, operationId })
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }

async function fixture(t, options = {}) {
  const calls = { enqueue: [], refresh: 0, dismiss: [], navigation: [], errors: [], checks: 0 }
  let main = 'a', ids = ['a', 'b', 'c']
  const io = {
    canDelete: () => true, subagentAddress: () => undefined, isMain: id => id === main,
    getList: () => ({ ids, byId: Object.fromEntries(ids.map(id => [id, {}])) }), getArchivedIds: () => [],
    startSession: () => { calls.navigation.push('new'); main = null }, openSession: id => { calls.navigation.push(id); main = id },
    enqueue: async id => { calls.enqueue.push(id); return ack(id) },
    dismiss: async value => { calls.dismiss.push(value); return { ok: true } },
    recheck: () => { calls.checks++ }, refresh: async () => { calls.refresh++ },
    onSyncError: error => calls.errors.push(error), onDismissError: () => calls.errors.push('dismiss'), ...options,
  }
  const model = createDeletionModel(io)
  t.after(() => model.dispose())
  await model.frame(baseline(0))
  return { model, calls, io, snapshot: model.getSnapshot, list: value => { ids = value } }
}

test('standalone factory mirrors locale, model, connection and the Host descriptor wire contract', async () => {
  for (const lang of ['en', 'zh']) assert.deepEqual(JSON.parse(JSON.stringify(api[lang.toUpperCase()])), JSON.parse(await source(`locale/${lang}.json`)))
  for (const key of ['MODEL', 'CONNECTION']) {
    const text = await source(`client-${key.toLowerCase()}.js`)
    assert.equal(bundle.split(`/* BEGIN ${key} MIRROR */`)[1].split(`/* END ${key} MIRROR */`)[0].trim(),
      text.slice(text.indexOf('export function')).replace('export function', 'function').trim())
  }
  assert.deepEqual(JSON.parse(JSON.stringify(api.REMOTE.descriptors)), JSON.parse(JSON.stringify(descriptors)))
  assert.doesNotMatch(bundle, /scopedRemote\(\)\.delete\(|\.archiveSession\(|\.unarchiveSession\(|document\.body/)
  assert.equal(api.parseAccepted(ack('a')).operationId, 'op-a')
  assert.equal(api.parseEnqueue({ sessionId: 'a', retryOperationId: 'op-a' }).retryOperationId, 'op-a')
  assert.throws(() => api.parseEnqueue({ sessionId: 'a', retryOperationId: '' }))
  assert.throws(() => api.parseEnqueue({ sessionId: 'a', path: '/' }))
  assert.throws(() => api.parseAccepted({ ok: true, revision: 3, deletedIds: ['a'] }))
  assert.throws(() => api.parseDismiss({ ...job(), path: '/' }))
  assert.throws(() => api.parseQueueFrame({ type: 'baseline', ready: true, revision: 0, deletedIds: [] }), { code: 'upgrade-required' })
  for (const frame of [baseline(-1), baseline(1, [job('a', 'oops')]), baseline(1, [job('a', 'incomplete')]),
    baseline(1, [{ ...failure(), blockers: [{ title: 'bad' }] }]), baseline(1, [job('a', 'checking', '')])]) {
    assert.throws(() => api.parseQueueFrame(frame))
  }
  assert.equal(api.parseQueueFrame(baseline(3, [failure()])).jobs[0].blockers[0].id, 'S')
})

test('acknowledgment closes the modal, does not report success or navigate, and allows a second distinct admission', async t => {
  const f = await fixture(t)
  assert.ok(f.model.request(root))
  assert.ok(await f.model.confirm())
  assert.equal(f.snapshot().dialog, null)
  assert.equal(f.snapshot().busy, false)
  assert.equal(f.snapshot().revision, 0)
  assert.equal(f.model.request(root), false)
  assert.ok(f.model.request({ sessionId: 'b' }))
  assert.ok(await f.model.confirm())
  assert.deepEqual(f.calls.enqueue, ['a', 'b'])
  assert.deepEqual([...f.snapshot().jobs.keys()], ['a', 'b'])
  assert.equal(f.calls.refresh, 0)
  assert.deepEqual(f.calls.navigation, [])
  f.list(['b', 'c'])
  await f.model.frame(baseline(3, [job('a', 'cleanup'), job('b')], ['a']))
  assert.equal(f.snapshot().jobs.has('a'), false)
  assert.deepEqual(f.calls.navigation, ['c'])
  await f.model.frame(baseline(4, [job('b', 'closing')], ['a']))
  assert.equal(f.calls.refresh, 2)
})

test('another page observes independent job and tombstone revisions; a stale frame cannot undo a failure', async t => {
  const f = await fixture(t)
  f.model.request(root)
  await f.model.frame(baseline(4, [job('a', 'checking')]), false)
  assert.equal(f.snapshot().dialog, null)
  assert.equal(f.model.hasTarget('a'), false)
  await f.model.frame(baseline(6, [failure()]))
  await f.model.frame(baseline(5, [job('a', 'closing')]))
  assert.equal(f.snapshot().jobs.get('a').phase, 'rejected')
  assert.ok(f.model.request(failure()))
  assert.deepEqual(f.snapshot().error.blockers, failure().blockers)
  assert.equal(f.calls.enqueue.length, 0)
  f.io.enqueue = async (id, retryId) => { assert.equal(retryId, 'op-a'); return ack(id, 'op-retry') }
  assert.ok(await f.model.confirm())
  assert.equal(f.snapshot().jobs.get('a').operationId, 'op-retry')
  assert.equal(await f.model.dismiss(failure()), false)
  assert.equal(f.calls.dismiss.length, 0)
  assert.equal(f.calls.refresh, 0)
})

test('incomplete cleanup remains visible and explicitly retryable even when the original row disappeared', async t => {
  const f = await fixture(t)
  f.list([])
  const job = failure('incomplete')
  await f.model.frame(baseline(2, [job]))
  assert.equal(await f.model.dismiss(job), false)
  assert.equal(f.model.request({ ...job, operationId: 'stale' }), false)
  assert.ok(f.model.request(job))
  assert.equal(f.calls.enqueue.length, 0)
  await f.model.frame(baseline(3))
  assert.equal(await f.model.confirm(), false)
  await f.model.frame(baseline(4, [job]))
  assert.ok(f.model.request(job))
  assert.ok(await f.model.confirm())
  assert.deepEqual(f.calls.enqueue, ['a'])
})

test('dismiss only removes the exact rejected operation and late responses cannot erase a replacement', async t => {
  const f = await fixture(t)
  await f.model.frame(baseline(1, [failure()]))
  assert.ok(await f.model.dismiss(failure()))
  assert.deepEqual(f.calls.dismiss, [{ sessionId: 'a', operationId: 'op-a' }])
  assert.equal(f.snapshot().jobs.size, 0)
  await f.model.frame(baseline(2, [failure()]))
  f.io.dismiss = async () => ({ ok: false })
  assert.equal(await f.model.dismiss(failure()), false)
  assert.deepEqual(f.calls.errors, ['dismiss'])
  const reply = Promise.withResolvers()
  f.io.dismiss = () => reply.promise
  const dismiss = f.model.dismiss(failure())
  assert.equal(await f.model.dismiss(failure()), false)
  await f.model.frame(baseline(3, [job('a', 'queued', 'new')]))
  reply.resolve({ ok: true })
  await dismiss
  assert.equal(f.snapshot().jobs.get('a').operationId, 'new')
})

test('follow can acknowledge a pending request before RPC settlement; a late failure cannot mutate a newer dialog', async t => {
  const reply = Promise.withResolvers()
  const f = await fixture(t, { enqueue: () => reply.promise })
  f.model.request(root)
  const confirming = f.model.confirm()
  assert.equal(await f.model.confirm(), false)
  await f.model.frame(baseline(4, [failure()]), false)
  assert.equal(f.snapshot().dialog, null)
  assert.ok(f.model.request({ sessionId: 'b' }))
  reply.reject(new Error('carrier lost'))
  assert.ok(await confirming)
  assert.equal(f.snapshot().dialog.sessionId, 'b')
  assert.equal(f.snapshot().jobs.get('a').phase, 'rejected')
  assert.equal(f.snapshot().error, null)
})

test('unconfirmed or malformed admission only triggers read-only reconciliation, never delete replay', async t => {
  for (const result of [null, ack('wrong-id')]) {
    const f = await fixture(t)
    f.io.enqueue = async id => { f.calls.enqueue.push(id); if (!result) throw new Error('carrier lost'); return result }
    f.model.request(root)
    assert.equal(await f.model.confirm(), false)
    assert.equal(f.snapshot().error.code, 'request_failed')
    assert.equal(f.calls.checks, 1)
    await f.model.frame(baseline(3, [job()]))
    assert.equal(f.snapshot().dialog, null)
    assert.deepEqual(f.calls.enqueue, ['a'])
  }
})

test('new Host resets the job watermark; access revocation removes owner-only details', async t => {
  const f = await fixture(t)
  let frame = baseline(20, [failure()]), allowed = true
  const connection = createDeletionConnection({ model: f.model, canProbe: () => allowed, mount: async () => () => {},
    parseFrame: api.parseQueueFrame, status: async () => frame, log() {}, createStream() { throw new Error('offline stream') } }, { backoff: [] })
  t.after(() => connection.dispose())
  await connection.start()
  assert.equal(f.snapshot().jobRevision, 20)
  assert.equal(api.queueSummary(f.snapshot(), k => k, 1), 'queueUncertain')
  assert.notEqual(api.queueSummary({ ...f.snapshot(), checking: true }, k => k, 1), 'queueUncertain')
  frame = baseline(0, [job('b')])
  await connection.restart()
  assert.deepEqual([...f.snapshot().jobs.keys()], ['b'])
  allowed = false
  await connection.restart()
  assert.equal(f.snapshot().jobs.size, 0)
  assert.equal(f.calls.enqueue.length, 0)
})

test('one bounded refresh window covers a burst, includes later commits during pull, and is disposed cleanly', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await fixture(t, { refreshDelay: 120 })
  const hold = Promise.withResolvers()
  f.io.refresh = async () => { if (++f.calls.refresh === 2) await hold.promise }
  f.list([])
  await f.model.frame(baseline(1, [], ['a']))
  await f.model.frame(baseline(2, [], ['a', 'b']))
  assert.equal(f.calls.refresh, 0)
  t.mock.timers.tick(120); await flush()
  assert.equal(f.calls.refresh, 2)
  await f.model.frame(baseline(3, [], ['a', 'b', 'c']))
  hold.resolve(); await flush()
  assert.equal(f.calls.refresh, 3)
  assert.deepEqual(f.calls.navigation, ['new'])
  await f.model.frame(baseline(4, [], ['a', 'b', 'c', 'd']))
  f.model.dispose()
  t.mock.timers.tick(120); await flush()
  assert.equal(f.calls.refresh, 3)
})
