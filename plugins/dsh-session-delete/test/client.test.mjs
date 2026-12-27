import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { createDeletionModel } from '../client-model.js'
import { supportedDsh } from '../adapters/compatibility.js'

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(overrides = {}) {
  let list = { ids: ['root', 'next'], byId: { root: {}, next: {} } }
  let main = 'root'
  const calls = { deletes: 0, refresh: 0, navigation: [], syncErrors: [] }
  const io = {
    canDelete: () => true,
    deleteSession: async () => {
      calls.deletes++
      list = { ids: ['next'], byId: { next: {} } }
      return { ok: true, deletedIds: ['root', 'child'], revision: 1 }
    },
    refresh: async () => { calls.refresh++ },
    getList: () => list,
    subagentAddress: () => undefined,
    getArchivedIds: () => [],
    isMain: id => id === main,
    openSession: id => { calls.navigation.push(id); main = id },
    startSession: () => { calls.navigation.push('new'); main = undefined },
    onSyncError: error => calls.syncErrors.push(error),
    ...overrides,
  }
  const model = createDeletionModel(io)
  return { model, calls, io, setList: value => { list = value }, setMain: value => { main = value } }
}
async function ready(f) {
  await f.model.frame({ type: 'baseline', ready: true, revision: 0, deletedIds: [] })
}
const root = { sessionId: 'root', displayTitle: 'Example' }

test('unavailable ordinary sessions can inspect status, but cannot confirm deletion', async () => {
  const f = fixture()
  assert.equal(f.model.request(root), true)
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.calls.deletes, 0)
  await ready(f)
  assert.equal(f.model.request({ sessionId: 'missing' }), false)
  f.setList({ ids: ['child'], byId: { child: { origin: 'subagent' } } })
  assert.equal(f.model.request({ sessionId: 'child' }), false)
  assert.equal(f.calls.deletes, 0)
})

test('historical forks, side and rewind sessions retain independent menu targets despite parentId', () => {
  const f = fixture()
  for (const origin of [undefined, 'side', 'rewind']) {
    f.setList({ ids: ['root'], byId: { root: { parentId: 'source', origin } } })
    assert.equal(f.model.hasTarget('root'), true)
    assert.equal(f.model.request(root), true)
    assert.equal(f.model.cancel(), true)
  }
  assert.equal(f.calls.deletes, 0)
})

test('a retained fallback no longer listed by the Host cannot be confirmed or reopened', async () => {
  const f = fixture()
  await ready(f)
  assert.equal(f.model.request(root), true)
  f.setList({ ids: ['next'], byId: { root: { retainedBy: { mainView: 1 } }, next: {} } })
  assert.equal(f.model.hasTarget('root'), false)
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.getSnapshot().error.code, 'not-found')
  assert.equal(f.model.request(root), false)
  assert.equal(f.calls.deletes, 0)
})

test('a newly resolved direct child address prevents confirmation and independent navigation', async () => {
  const f = fixture()
  await ready(f)
  assert.equal(f.model.request(root), true)
  f.io.subagentAddress = id => id === 'root' ? { parentSessionId: 'parent', id } : undefined
  assert.equal(f.model.hasTarget('root'), false)
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.getSnapshot().error.code, 'subagent_not_supported')
  assert.equal(f.model.request(root), false)
  assert.equal(f.calls.deletes, 0)
  f.setMain('prior')
  await f.model.frame({ type: 'deleted', revision: 1, deletedIds: ['prior'] })
  assert.deepEqual(f.calls.navigation, ['next'])
})

test('one confirmation admits exactly one destructive request and disallows busy dismissal', async () => {
  const pending = deferred()
  const f = fixture()
  f.io.deleteSession = () => { f.calls.deletes++; return pending.promise }
  await ready(f)
  assert.equal(f.model.request(root), true)
  const first = f.model.confirm()
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.cancel(), false)
  assert.equal(f.model.request({ sessionId: 'next', displayTitle: 'Other' }), false)
  assert.equal(f.model.getSnapshot().dialog.sessionId, 'root')
  assert.equal(f.calls.deletes, 1)
  f.setList({ ids: ['next'], byId: { next: {} } })
  pending.resolve({ ok: true, deletedIds: ['root'], revision: 1 })
  assert.equal(await first, true)
  assert.equal(f.model.getSnapshot().dialog, null)
  assert.equal(f.calls.refresh, 2)
  assert.deepEqual(f.calls.navigation, ['next'])
})

test('schedule rejection stays in the same dialog with task names and no refresh', async () => {
  const blockers = [{ id: 'task-1', title: 'Reminder' }]
  const f = fixture({ deleteSession: async () => ({ ok: false, code: 'schedules_exist', message: 'Remove task', blockers }) })
  await ready(f)
  f.model.request(root)
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.getSnapshot().busy, false)
  assert.deepEqual(f.model.getSnapshot().error.blockers, blockers)
  assert.equal(f.model.getSnapshot().dialog.sessionId, 'root')
  assert.equal(f.calls.refresh, 0)
})

test('refresh drains an older pull and starts another after it settles', async () => {
  const oldPull = deferred()
  const f = fixture()
  f.io.refresh = async () => {
    f.calls.refresh++
    if (f.calls.refresh === 1) await oldPull.promise
  }
  await ready(f)
  f.model.request(root)
  const deleting = f.model.confirm()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(f.calls.refresh, 1)
  oldPull.resolve()
  await deleting
  assert.equal(f.calls.refresh, 2)
})

test('user navigation during refresh is not overwritten', async () => {
  const pull = deferred()
  const f = fixture({ refresh: () => pull.promise })
  await ready(f)
  f.model.request(root)
  const deleting = f.model.confirm()
  await Promise.resolve()
  f.setMain('another')
  pull.resolve()
  await deleting
  assert.deepEqual(f.calls.navigation, [])
})

test('notification closes a retained deleted child even after the row disappeared', async () => {
  const f = fixture()
  f.setMain('child')
  f.setList({ ids: ['next', 'archived'], byId: { next: {}, archived: {} } })
  await f.model.frame({ type: 'baseline', ready: true, revision: 8, deletedIds: ['root', 'child'] })
  assert.deepEqual(f.calls.navigation, ['next'])
  assert.equal(f.calls.refresh, 2)
})

test('automatic main-view navigation never promotes a side conversation or a hidden blank row', async () => {
  for (const withNext of [true, false]) {
    const f = fixture({ refresh: async () => {} })
    const byId = { side: { origin: 'side' }, blank: { blank: true }, ...(withNext ? { next: {} } : {}) }
    f.setList({ ids: Object.keys(byId), byId })
    await f.model.frame({ type: 'baseline', ready: true, revision: 1, deletedIds: ['root'] })
    assert.deepEqual(f.calls.navigation, [withNext ? 'next' : 'new'])
  }
})

test('navigation skips archived and subagent rows and uses standard new-session fallback', async () => {
  const f = fixture({ getArchivedIds: () => ['archived'] })
  f.setList({ ids: ['child2', 'archived'], byId: { child2: { origin: 'subagent' }, archived: {} } })
  await f.model.frame({ type: 'baseline', ready: true, revision: 1, deletedIds: ['root'] })
  assert.deepEqual(f.calls.navigation, ['new'])
})

test('a list failure after deletion is not a deletion failure or a second delete invitation', async () => {
  const f = fixture({ refresh: async () => { throw new Error('offline') } })
  await ready(f)
  f.model.request(root)
  assert.equal(await f.model.confirm(), true)
  assert.equal(f.calls.syncErrors.length, 1)
  assert.equal(f.model.getSnapshot().dialog, null)
  assert.equal(f.calls.deletes, 1)
})

test('disposing during a request suppresses subsequent refresh, navigation and state publication', async () => {
  const pending = deferred()
  const f = fixture({ deleteSession: () => pending.promise })
  await ready(f)
  f.model.request(root)
  const deleting = f.model.confirm()
  f.model.dispose()
  pending.resolve({ ok: true, deletedIds: ['root'], revision: 1 })
  assert.equal(await deleting, false)
  assert.equal(f.calls.refresh, 0)
  assert.deepEqual(f.calls.navigation, [])
})

test('authorization and capability are checked again at confirmation', async () => {
  const f = fixture()
  await ready(f)
  f.model.request(root)
  f.io.canDelete = () => false
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.calls.deletes, 0)
  assert.equal(f.model.getSnapshot().error.code, 'unavailable')
})

test('frames validate before use; duplicate increments do not repeat reconciliation', async () => {
  const f = fixture()
  await assert.rejects(f.model.frame({ type: 'deleted', revision: -1, deletedIds: [] }))
  await assert.rejects(f.model.frame({ type: 'baseline', revision: 0, deletedIds: [] }))
  f.setList({ ids: [], byId: {} })
  await ready(f)
  await f.model.frame({ type: 'deleted', revision: 1, deletedIds: ['root'] })
  const refreshed = f.calls.refresh
  await f.model.frame({ type: 'deleted', revision: 1, deletedIds: ['root'] })
  assert.equal(f.calls.refresh, refreshed)
})

for (const response of ['transport rejection', 'business failure']) {
  test(`a follow-confirmed deletion wins over a later ${response}`, async () => {
    const pending = deferred()
    const f = fixture()
    f.io.deleteSession = () => { f.calls.deletes++; return pending.promise }
    await ready(f)
    f.model.request(root)
    const errors = []
    f.model.subscribe(() => { if (f.model.getSnapshot().error) errors.push(f.model.getSnapshot().error) })
    const deleting = f.model.confirm()
    f.setList({ ids: ['next'], byId: { next: {} } })
    await f.model.frame({ type: 'deleted', revision: 1, deletedIds: ['root', 'child'] })
    assert.equal(f.model.getSnapshot().busy, true)
    if (response === 'transport rejection') pending.reject(new Error('connection lost after commit'))
    else pending.resolve({ ok: false, code: 'delete-failed', message: 'late cleanup failure' })
    assert.equal(await deleting, true)
    assert.equal(f.model.getSnapshot().dialog, null)
    assert.equal(f.model.getSnapshot().busy, false)
    assert.equal(f.model.getSnapshot().error, null)
    assert.deepEqual(errors, [])
    assert.equal(await f.model.confirm(), false)
    assert.equal(f.model.request(root), false)
    assert.equal(f.calls.deletes, 1)
    assert.deepEqual(f.calls.navigation, ['next'])
  })
}

test('a receipt prevents confirmation while its list reconciliation is still pending', async () => {
  const pull = deferred()
  const f = fixture({ refresh: () => pull.promise })
  await ready(f)
  f.model.request(root)
  f.setList({ ids: ['next'], byId: { next: {} } })
  const following = f.model.frame({ type: 'deleted', revision: 1, deletedIds: ['root'] })
  const confirming = f.model.confirm()
  assert.equal(f.calls.deletes, 0)
  pull.resolve()
  await following
  assert.equal(await confirming, true)
  assert.equal(f.model.getSnapshot().dialog, null)
  assert.deepEqual(f.calls.navigation, ['next'])
})

test('transport rejection remains retryable and a bad success result is rejected', async () => {
  const f = fixture({ deleteSession: async () => { throw new Error('offline') } })
  await ready(f)
  f.model.request(root)
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.getSnapshot().error.message, 'offline')
  f.io.deleteSession = async () => ({ ok: true, deletedIds: ['different'], revision: 1 })
  assert.equal(await f.model.confirm(), false)
  assert.equal(f.model.getSnapshot().error.message, 'invalid_deletion_result')
})

test('business failures use exact localized meanings instead of Host diagnostic text', async () => {
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let definition
  vm.runInNewContext(client, { window: { __ModuleLoader__: { load(value) { definition = value } } } })
  const api = definition.factory(() => ({})).__test
  const expected = {
    unmanaged: 'unmanaged', busy: 'busy', 'delete-failed': 'failed', 'not-found': 'notFound',
    scheduled: 'schedules', subagent: 'subagent', unavailable: 'unavailable',
    'close-failed': 'closeFailed', 'dispose-failed': 'closeFailed', deleting: 'deletingElsewhere', deleted: 'alreadyDeleted',
    request_failed: 'requestFailed', 'gateway/internal': 'requestFailed', 'gateway/cancelled': 'requestFailed',
  }
  for (const locale of [api.EN, api.ZH]) {
    for (const [code, key] of Object.entries(expected)) {
      assert.equal(api.errorText({ code, message: 'Host硬编码中文' }, key => locale[key]), locale[key], code)
    }
  }
  assert.notEqual(api.errorText({ code: 'busy' }, key => api.EN[key]), api.errorText({ code: 'deleting' }, key => api.EN[key]))
  assert.match(api.EN.busy, /in use/)
  assert.doesNotMatch(api.EN.busy, /being deleted/)
  assert.equal(api.errorText({ code: 'busy-ish', message: 'Host硬编码中文' }, key => api.EN[key]), api.EN.failed)
  assert.equal(api.errorText({ code: '__proto__', message: 'Host硬编码中文' }, key => api.EN[key]), api.EN.failed)
  assert.equal(client.includes("state.reason || t('unavailable')"), false)
})

test('standalone bundle mirrors tested state models, status descriptors, and locale sources', async () => {
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const model = await readFile(new URL('../client-model.js', import.meta.url), 'utf8')
  const mirror = client.split('/* BEGIN MODEL MIRROR */')[1].split('/* END MODEL MIRROR */')[0].trim()
  assert.equal(mirror, model.slice(model.indexOf('export function')).replace('export function', 'function').trim())
  const connection = await readFile(new URL('../client-connection.js', import.meta.url), 'utf8')
  const connectionMirror = client.split('/* BEGIN CONNECTION MIRROR */')[1].split('/* END CONNECTION MIRROR */')[0].trim()
  assert.equal(connectionMirror, connection.slice(connection.indexOf('export function')).replace('export function', 'function').trim())
  let definition
  vm.runInNewContext(client, { window: { __ModuleLoader__: { load(value) { definition = value } } } })
  assert.equal(definition.id, 'dsh-session-delete')
  // No React component or DOM is rendered: only the lazy module's pure test face is inspected.
  const face = definition.factory(name => { assert.equal(name, 'react'); return {} })
  // The namespace is self-provided by $mount; static injection would deadlock.
  // Real Cordis/Gateway registration is exercised separately by smoke-client.
  assert.equal(face.inject.includes('remote.sessionDeletion'), false)
  assert.equal(face.inject.includes('remote:sessionDeletion'), false)
  assert.ok(client.includes("ctx.inject(['remote:sessionDeletion'], inner =>"))
  assert.ok(client.includes('value: inner.remote.sessionDeletion'))
  assert.ok(client.includes('scopedRemote().enqueue('))
  assert.ok(client.includes('scopedRemote().dismiss('))
  assert.equal(client.includes('scopedRemote().delete('), false)
  assert.ok(client.includes('scopedRemote().status('))
  assert.ok(client.includes('scopedRemote().follow('))
  assert.ok(client.includes('await lease.scope?.dispose()'))
  assert.ok(client.includes('session-delete: stop before remote scope'))
  const api = face.__test
  for (const [key, name] of [['EN', 'en'], ['ZH', 'zh']]) {
    const locale = JSON.parse(await readFile(new URL(`../locale/${name}.json`, import.meta.url), 'utf8'))
    assert.deepEqual(JSON.parse(JSON.stringify(api[key])), locale)
    assert.ok(locale.meta.description.includes(`DSH ${supportedDsh.join(' / ')}`))
  }
  assert.equal(api.REMOTE.descriptors[0].id, 'dsh-session-delete#sessionDeletion.delete')
  assert.equal(api.REMOTE.descriptors[0].parameters[0].wire, 'request')
  const status = api.REMOTE.descriptors.find(item => item.method === 'status')
  assert.equal(status.id, 'dsh-session-delete#sessionDeletion.status')
  assert.equal(status.parameters.length, 0)
  assert.equal(status.mode, undefined)
  assert.equal(status.cancellation.parameter, 'signal')
  assert.equal(status.result.typeSymbol, 'DeletionFrame')
  assert.throws(() => api.parseFrame({ type: 'baseline', ready: false, revision: 0, deletedIds: [], unavailableCode: 1 }))
  for (const locale of [api.EN, api.ZH]) {
    assert.equal(api.statusText({ checking: true }, key => locale[key]), locale.checkingStatus)
    assert.equal(api.statusText({ unavailableCode: 'upgrade-required' }, key => locale[key]), locale.upgradeRequired)
    assert.equal(api.statusText({ unavailableCode: '__proto__' }, key => locale[key]), locale.hostUnavailable)
  }
  assert.equal(client.includes('disabled: !state.ready || state.busy'), false)
  assert.equal(client.includes('disabled: state.busy || !state.ready'), true)
  assert.throws(() => api.parseRequest({ sessionId: 'root', path: '/' }))
  assert.throws(() => api.parseFrame({ type: 'baseline', revision: 1, deletedIds: [] }))
  assert.throws(() => api.parseResult({ ok: false, code: 'oops' }))
  assert.equal(api.parseResult({ ok: true, deletedIds: ['root'], revision: 1 }).ok, true)
  assert.equal(client.includes('window.confirm'), false)
  assert.equal(client.includes('document.body'), false)
  // Structural checks only: no fake DOM or claim of rendered browser verification.
  assert.ok(client.includes("querySelectorAll('button:not(:disabled), summary')"))
  assert.ok(client.includes("!dialog.contains(focused) || focused?.matches?.(':disabled')"))
  assert.ok(client.includes('state.busy, state.checking, state.ready, state.notificationIssue]'))
  const lifetime = new AbortController()
  const pending = deferred()
  const waiting = api.waitWhileAlive(() => pending.promise, lifetime.signal)
  lifetime.abort(new Error('plugin disposed'))
  await assert.rejects(waiting, /plugin disposed/)
  let called = false
  await assert.rejects(api.waitWhileAlive(() => { called = true }, lifetime.signal))
  assert.equal(called, false)
})
