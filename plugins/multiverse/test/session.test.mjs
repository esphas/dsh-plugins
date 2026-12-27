import test from 'node:test'
import assert from 'node:assert/strict'
import { createState, readFrame } from '../preview.js'
import { route } from '../dispatch.js'

function fixture(t, capture = () => assert.fail('unexpected capture')) {
  const root = { id: 'main', session: { header: {} } }
  const child = { id: 'worker', session: { header: { origin: 'subagent' } } }
  const other = { id: 'fork', session: { header: { origin: 'fork' } } }
  const agents = new Map([root, child, other].map(a => [a.id, a]))
  const effects = []
  let emit
  const ctx = {
    agents, get: () => ({ rootOf: agent => agent === child ? root : agent }),
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    effect: create => effects.push(create()),
    jobs: {
      events: { subscribe: (_, listener) => { emit = listener; return () => { emit = undefined } } },
      get: (id, owner) => ({ id, owner, status: id === 'fast' ? 'completed' : 'running' }),
    },
  }
  const state = createState(ctx, capture)
  const request = (agent, body = {}) => state.control({ action: 'status', sessionId: agent.id, ...body }, new AbortController().signal)
  const dispose = () => { while (effects.length) effects.pop()() }
  t.after(dispose)
  return { root, child, other, ctx, state, request, emit, dispose }
}

test('live subagents inherit the routing policy, not the preview scope or switch', async t => {
  const { root, child, other, state, request } = fixture(t)
  await request(root, { action: 'set', enabled: true })
  assert.ok(state.isolated(child))
  assert.ok(!state.isolated(other))
  assert.deepEqual(await request(child), { enabled: true, inherited: true, runs: [] })
  await assert.rejects(request(child, { action: 'set', enabled: false }), /inherited/)
  state.begin(child.id, 'private', 'secret')
  assert.deepEqual((await request(root)).runs, [])
  assert.equal((await request(root, { action: 'frame', runId: 'private' })).status, 'ended')
  assert.doesNotMatch(JSON.stringify(await request(child)), /secret/)
  await request(root, { action: 'set', enabled: false })
  assert.ok(!state.isolated(child))
})

test('sidebar lists only the current session’s active labels, dropping completed projects', async t => {
  const { root, other, state, request } = fixture(t)
  const first = state.begin(root.id, 'a', 'not-for-client', '  Example\n  project  ')
  state.settle(first, 'job-a')
  state.begin(root.id, 'b', undefined, '📁'.repeat(130))
  state.begin(other.id, 'c', 'other', 'another session')
  assert.deepEqual((await request(root)).runs, [
    { id: 'a', label: 'Example project', job: 'job-a', preview: true },
    { id: 'b', label: '📁'.repeat(120), preview: false },
  ])
  state.settle(first)
  assert.deepEqual((await request(root)).runs.map(r => r.id), ['b'])
})

test('preview rejects stale frames, caps concurrency and never consumes job output', async t => {
  const deferred = Promise.withResolvers()
  let reads = 0
  const { root, state, request, emit } = fixture(t, () => { reads++; return deferred.promise })
  state.settle(state.begin(root.id, 'gone', 'token'), 'fast')
  assert.deepEqual((await request(root)).runs, [])
  state.settle(state.begin(root.id, 'alive', 'token'), 'active')
  const frame = () => request(root, { action: 'frame', runId: 'alive' })
  const pending = frame()
  assert.equal((await frame()).status, 'busy')
  emit({ type: 'detached', job: { owner: root.id, id: 'active', attached: false } })
  assert.equal((await request(root)).runs[0]?.job, 'active')
  emit({ type: 'settled', job: { owner: 'another', id: 'active' } })
  assert.equal((await request(root)).runs.length, 1)
  emit({ type: 'stopping', job: { owner: root.id, id: 'active' } })
  deferred.resolve({ status: 'frame', jpeg: 'must-not-escape' })
  assert.deepEqual(await pending, { enabled: false, runs: [], status: 'ended' })
  assert.equal(reads, 1)
})

test('permission downgrade revokes even an in-flight frame, disposal clears state', async t => {
  const deferred = Promise.withResolvers()
  const { root, state, ctx, request, dispose } = fixture(t, () => deferred.promise)
  await request(root, { action: 'set', enabled: true })
  const run = state.begin(root.id, 'a', 'local')
  const frame = () => request(root, { action: 'frame', runId: 'a' })
  const pending = frame()
  ctx.sandboxPolicy.resolve = () => ({ mode: 'workspace-write' })
  deferred.resolve({ status: 'frame', jpeg: 'must-not-escape' })
  assert.equal((await pending).status, 'restricted')
  assert.equal((await frame()).status, 'restricted')
  dispose()
  assert.ok(run.stop.signal.aborted)
  assert.ok(!state.isolated(root))
  assert.throws(() => readFrame('../wrong', AbortSignal.timeout(50)), /Invalid/)
})

test('only disabled sessions bypass routing; forged launch, wrong shell or remote fail closed', async t => {
  const { state, root, other, request, ctx } = fixture(t)
  await request(root, { action: 'set', enabled: true })
  ctx.tools = { get: () => ({}) }
  ctx.shell = { program: { dialect: 'pwsh' } }
  const signal = new AbortController().signal
  const exec = { agent: root, name: 'pwsh', signal, callId: 'mv_' + 'a'.repeat(32), arguments: { command: '$env:MULTIVERSE_COMMAND = "test"' } }
  const no = () => assert.fail('unexpected desktop fallback')
  await assert.rejects(route(ctx, state, exec, no), /non-persistent/)
  await assert.rejects(route(ctx, state, { ...exec, host: 'remote' }, no), /local Agent/)
  assert.equal(route(ctx, state, { ...exec, agent: other }, () => 42), 42)
  assert.equal(route(ctx, state, { ...exec, name: 'read' }, () => 42), 42)
})
