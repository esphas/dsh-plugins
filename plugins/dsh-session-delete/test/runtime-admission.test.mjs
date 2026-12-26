import assert from 'node:assert/strict'
import test from 'node:test'
import { DeletionRuntime } from '../runtime.js'
import { DeletionCoordinator } from '../coordinator.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function agentHandle(state, id, metadata = {}, onDispose = () => {}) {
  const agent = { id, session: { header: { id, ...metadata } } }
  return { agent, async dispose() { await onDispose(); state.forgetHandle(agent) } }
}
const isCode = code => error => error?.code === code

test('tentative fence refuses new admission without disposing already admitted activation', async () => {
  const state = new DeletionRuntime(), finish = deferred(), owner = {}
  let disposed = 0
  const handle = agentHandle(state, 'root', {}, () => disposed++)
  const pending = state.runActivation('root', async () => {
    await finish.promise
    return state.trackHandle(handle)
  })
  state.block(['root'], owner)
  assert.throws(() => state.runActivation('root', async () => handle), isCode('deleting'))
  finish.resolve()
  assert.equal(await pending, handle)
  assert.equal(disposed, 0)
  assert.equal(state.handles.get('root'), handle)
  state.unblock(owner)
  assert.doesNotThrow(() => state.assertTargetAvailable('root'))
})

test('tentative fence leaves an already admitted persistence handle open', async () => {
  const state = new DeletionRuntime(), finish = deferred(), owner = {}
  let closed = 0
  const handle = { async close() { closed++ } }
  const pending = state.runPersistence('root', async () => { await finish.promise; return handle })
  state.block(['root'], owner)
  finish.resolve()
  assert.equal(await pending, handle)
  assert.equal(closed, 0)
  assert.equal(state.persistence.size, 0)
})

test('data-first subagent creation drains under its parent without implying ownership', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  const handle = { async close() { assert.fail('tentative fence closed admitted data') } }
  const pending = state.runPersistence('candidate', () => finish.promise, { parentId: 'root' })
  state.block(['root'], 'root')
  assert.throws(() => state.runPersistence('other', async () => {}, { parentId: 'root' }), isCode('deleting'))
  assert.deepEqual(state.descendantIds(['root']), ['root'])
  let drained = false
  const drain = state.drainPersistence(['root']).then(() => { drained = true })
  await Promise.resolve(); assert.equal(drained, false)
  finish.resolve(handle); assert.equal(await pending, handle); await drain
  assert.equal(state.pendingCreates.size, 0)
  assert.deepEqual(state.descendantIds(['root']), ['root'])
})

test('a failed data-first create leaves no pending ancestry or deletion evidence', async () => {
  const state = new DeletionRuntime()
  await assert.rejects(state.runPersistence('child', async () => { throw new Error('failed seed') }, { parentId: 'root' }), /failed seed/)
  assert.equal(state.pendingCreates.size, 0); assert.equal(state.persistence.size, 0)
  assert.deepEqual(state.descendantIds(['root']), ['root'])
})

test('committed parent fence closes late child data but not independent fork data', async () => {
  const state = new DeletionRuntime(), finish = deferred(), closed = []
  const open = id => async () => { await finish.promise; return { async close() { closed.push(id) } } }
  const pending = state.runPersistence('child', open('child'), { parentId: 'root' })
  const independent = state.runPersistence('fork', open('fork'))
  state.block(['root'], 'root'); state.commitBlock('root'); finish.resolve()
  await assert.rejects(pending, isCode('deleting')); await independent
  assert.deepEqual(closed, ['child']); assert.equal(state.pendingCreates.size, 0)
})

test('committed fence closes late activation and drain waits for complete disposal', async () => {
  const state = new DeletionRuntime(), finish = deferred(), dispose = deferred(), owner = {}
  const startedDisposal = deferred()
  const handle = agentHandle(state, 'root', {}, async () => {
    startedDisposal.resolve(); await dispose.promise
  })
  const pending = state.runActivation('root', async () => { await finish.promise; return state.trackHandle(handle) })
  const rejected = assert.rejects(pending, isCode('deleting'))
  state.block(['root'], owner); state.commitBlock(owner)
  let drained = false
  const drain = state.drainActivations(['root']).then(() => { drained = true })
  finish.resolve(); await startedDisposal.promise
  assert.equal(drained, false)
  assert.equal(state.activations.get('root').size, 1)
  dispose.resolve(); await rejected; await drain
  assert.equal(state.handles.size, 0)
  assert.equal(state.activations.size, 0)
})

test('deleted tombstone always closes late persistence even without a committed owner', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  let closed = 0
  const pending = state.runPersistence('root', async () => {
    await finish.promise; return { async close() { closed++ } }
  })
  const rejected = assert.rejects(pending, isCode('deleted'))
  state.markDeleted(['root']); finish.resolve(); await rejected
  assert.equal(closed, 1)
})

test('failed child attempt cannot pollute confirmed descendants or a later independent activation', async () => {
  const state = new DeletionRuntime()
  await assert.rejects(state.runActivation('independent', async () => { throw new Error('already exists') }, {
    parentId: 'root',
  }), /already exists/)
  assert.deepEqual(state.descendantIds(['root']), ['root'])
  assert.equal(state.activationParents.size, 0)
  const handle = agentHandle(state, 'independent')
  await state.runActivation('independent', async () => state.trackHandle(handle))
  assert.deepEqual(state.descendantIds(['root']), ['root'])
})

test('existing independent handle rejects a conflicting child attempt without changing ownership', () => {
  const state = new DeletionRuntime()
  const handle = agentHandle(state, 'independent')
  state.trackHandle(handle)
  assert.throws(() => state.runActivation('independent', async () => handle, { parentId: 'root' }), isCode('busy'))
  assert.equal(state.handles.get('independent'), handle)
  assert.equal(state.parents.has('independent'), false)
  assert.equal(state.activationParents.size, 0)
})

test('same-id concurrent admission is rejected without overwriting the first token', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  const first = state.runActivation('candidate', async () => { await finish.promise; throw new Error('first failed') }, { parentId: 'first-root' })
  const token = state.activationParents.get('candidate')
  const rejected = assert.rejects(first, /first failed/)
  assert.throws(() => state.runActivation('candidate', async () => {}, { parentId: 'second-root' }), isCode('busy'))
  assert.equal(state.activationParents.get('candidate'), token)
  assert.deepEqual(state.descendantIds(['first-root']), ['first-root'])
  assert.deepEqual(state.descendantIds(['second-root']), ['second-root'])
  finish.resolve(); await rejected
  assert.equal(state.activationParents.size, 0)
})

test('unconfirmed descendants are drain-visible but never destructive collect targets', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  const child = state.runActivation('candidate', async () => { await finish.promise; throw new Error('not a child') }, { parentId: 'root' })
  const rejected = assert.rejects(child, /not a child/)
  assert.deepEqual(state.descendantIds(['root']), ['root'])
  let drained = false
  const drain = state.drainActivations(['root']).then(() => { drained = true })
  await Promise.resolve(); assert.equal(drained, false)
  finish.resolve(); await rejected; await drain
  assert.deepEqual(state.descendantIds(['root']), ['root'])
  assert.equal(state.activationParents.size, 0)
})

test('actual subagent header confirms ownership after successful activation', async () => {
  const state = new DeletionRuntime()
  const handle = agentHandle(state, 'child', { origin: 'subagent', parentSession: 'root' })
  await state.runActivation('child', async () => state.trackHandle(handle), { parentId: 'root' })
  assert.deepEqual(state.descendantIds(['root']), ['root', 'child'])
  await handle.dispose()
  // Durable ownership remains useful after the live owner leaves.
  assert.deepEqual(state.descendantIds(['root']), ['root', 'child'])
})

test('actual ordinary header overrides an unconfirmed parent proposal', async () => {
  const state = new DeletionRuntime(), finish = deferred(), owner = {}
  let disposed = 0
  const handle = agentHandle(state, 'independent', { parentSession: 'root' }, () => disposed++)
  const pending = state.runActivation('independent', async () => {
    await finish.promise; return state.trackHandle(handle)
  }, { parentId: 'root' })
  state.block(['root'], owner); state.commitBlock(owner)
  finish.resolve()
  assert.equal(await pending, handle)
  assert.equal(disposed, 0)
  assert.deepEqual(state.descendantIds(['root']), ['root'])
})

test('tentative preflight schedule refusal never closes an already admitted owner', async () => {
  const state = new DeletionRuntime(), finish = deferred(), checking = deferred(), checked = deferred()
  state.capabilities.set('agentLoop', {})
  let disposed = 0, writes = 0
  const handle = agentHandle(state, 'root', {}, () => disposed++)
  const activation = state.runActivation('root', async () => { await finish.promise; return state.trackHandle(handle) })
  const coordinator = new DeletionCoordinator({
    runtime: state,
    journal: {
      data: { deletedIds: [], operations: [], revision: 0 },
      async lock() { return { async release() {} } }, operation() {},
      async put() { writes++; throw new Error('journal must not be written') },
    },
    persistence: { async listDeletionHeaders() { return [{ id: 'root' }] }, acquireDeletion() {} },
    agents: { get() {} }, sessions: { list() { return [] } }, subagents: {}, workspaces: {},
    schedule: { async checkSessionDeletion() { checking.resolve(); return checked.promise } },
  })
  const deletion = coordinator.delete('root')
  const rejected = assert.rejects(deletion, isCode('scheduled'))
  await checking.promise
  finish.resolve(); assert.equal(await activation, handle)
  checked.resolve([{ id: 'task', title: 'manual cleanup required' }]); await rejected
  assert.equal(disposed, 0)
  assert.equal(writes, 0)
  assert.equal(state.blocks.size, 0)
})

test('refreshAdmission guards both new admissions and late-success tombstones', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  let reads = 0, deletedElsewhere = false, closed = 0
  state.refreshAdmission = () => { reads++; if (deletedElsewhere) state.markDeleted(['root']) }
  const pending = state.runPersistence('root', async () => {
    await finish.promise; return { async close() { closed++ } }
  })
  const rejected = assert.rejects(pending, isCode('deleted'))
  deletedElsewhere = true; finish.resolve(); await rejected
  assert.ok(reads >= 2)
  assert.equal(closed, 1)
  assert.throws(() => state.runActivation('root', async () => {}), isCode('deleted'))
})

test('late journal-refresh failure still releases an acquired handle', async () => {
  const state = new DeletionRuntime(), finish = deferred()
  let failed = false, closed = 0
  state.refreshAdmission = () => { if (failed) throw new Error('journal unreadable') }
  const pending = state.runPersistence('root', async () => {
    await finish.promise; return { async close() { closed++ } }
  })
  const rejected = assert.rejects(pending, /journal unreadable/)
  failed = true; finish.resolve(); await rejected
  assert.equal(closed, 1)
  assert.equal(state.persistence.size, 0)
})

test('commit/unblock owner lifecycle does not commit a later independent preflight', async () => {
  const state = new DeletionRuntime(), owner = {}
  state.block(['root'], owner); state.commitBlock(owner); state.unblock(owner)
  assert.equal(state.committedBlocks.has(owner), false)
  assert.throws(() => state.commitBlock(owner), /absent deletion fence/)
  state.block(['root'], owner)
  assert.equal(state._refusal('root', true), undefined)
  assert.throws(() => state.assertTargetAvailable('root'), isCode('deleting'))
})
