import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { AGENT_LOOP_SOURCE_SHA256, patchAgentLoop } from '../adapters/agent-loop-patch.js'
import { DeletionRuntime } from '../runtime.js'

// Run with Electron's ELECTRON_RUN_AS_NODE=1 for an ASAR installation, or set
// DSH_AGENT_LOOP_SOURCE to a staged audited source. No Host/profile is loaded.
const sourcePath = process.env.DSH_AGENT_LOOP_SOURCE
  ?? (process.env.DSH_INSTALL_DIR && path.resolve(process.env.DSH_INSTALL_DIR, '..', 'dsh-agent-loop', 'src', 'index.ts'))
const sourceAvailable = sourcePath !== undefined && existsSync(sourcePath)
const source = sourceAvailable ? readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n') : undefined
const sourceTest = (name, fn) => test(name, { skip: sourceAvailable ? false : 'Set DSH_AGENT_LOOP_SOURCE or run under the installed Electron Node runtime' }, fn)

function section(text, start, end) {
  const a = text.indexOf(start)
  const b = text.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a, `fixture boundaries: ${start}`)
  return text.slice(a, b)
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** Contract double, not an assertion that the coordinator implementation passes. */
class RuntimeContractDouble {
  handles = new Map()
  blocked = new Set()
  committed = new Set()
  inflight = new Set()
  events = []
  failTrack = false
  assertTargetAvailable(id) {
    if (this.blocked.has(id)) throw new Error(`deleting:${id}`)
  }
  async runActivation(id, operation, options = {}) {
    this.assertTargetAvailable(id)
    if (options.parentId !== undefined) this.assertTargetAvailable(options.parentId)
    const flight = { id, parentId: options.parentId }
    this.inflight.add(flight)
    this.events.push('admitted')
    try {
      const value = await operation()
      if (this.committed.has(id) || this.committed.has(options.parentId)) {
        await this.handles.get(id)?.dispose()
        throw new Error(`deleting:${id}`)
      }
      return value
    } finally {
      this.events.push('activation-settled')
      this.inflight.delete(flight)
    }
  }
  trackHandle(handle) {
    this.events.push('track')
    this.handles.set(handle.agent.id, handle)
    if (this.failTrack) throw new Error('track-failed')
    return handle
  }
  forgetHandle(agent) {
    this.events.push('forget')
    if (this.handles.get(agent.id)?.agent === agent) this.handles.delete(agent.id)
  }
}

function createFixture(state = new RuntimeContractDouble()) {
  const patched = patchAgentLoop(source)
  // Execute the real transformed method bodies, not hand-written approximations.
  const methods = [
    section(patched, '  private sessionDeletionState()', '  protected async [Service.init]'),
    section(patched, '  private readonly factory: AgentFactory', '  private modelProjectionHandle'),
    section(patched, '  private async initializeAgent(', '\n}\n\nexport default AgentLoop'),
  ].join('\n')
  const fixtureTs = `class Fixture {
    constructor(runtime, loopCtx, ownerCtx, ownership, events) {
      this.runtime = {ctx: loopCtx}; this.ctx = ownerCtx; this.ownership = ownership;
      this.modelProjectionHandle = {readerFor: () => ({})};
      this.inboxProjectionHandle = {readerFor: () => ({})};
      this.events = events;
    }
    ${methods}
  }`
  const js = stripTypeScriptTypes(fixtureTs, { mode: 'transform' })
  const factory = new Function('ReactLoopAgent', 'SessionPreparation',
    'assertAgentOptions', 'throwCollectedFailures', 'raceAbort', 'raceAbortCall',
    'INACTIVE_STATES', `${js}; return Fixture;`)
  const events = []
  // Share the log so ordering checks include actual teardown and state accounting.
  state.events = events
  const ownerEffects = []
  const rootEffects = []
  const effect = (sink) => (install, label) => {
    const result = install()
    const disposers = result && typeof result.next === 'function'
      ? [...result].filter(value => typeof value === 'function')
      : typeof result === 'function' ? [result] : []
    let disposal
    const dispose = () => disposal ??= (async () => {
      for (const disposer of [...disposers].reverse()) await disposer()
    })()
    sink.push({ label, dispose })
    return dispose
  }
  const agents = new Map()
  const sessions = new Map()
  const hooks = { failAnnounce: false, announceWait: undefined, announced: deferred(), failRead: false, failClose: false, failPrepare: false, failFlush: false }
  const makeData = (header = { id: 'test-session' }) => ({
    header, inheritedEventCount: 0,
    async flush() { events.push('data-flush'); if (hooks.failFlush) throw new Error('flush-failed') },
    async close() { events.push('writer-closed'); if (hooks.failClose) throw new Error('writer-close-failed') },
  })
  const backend = {
    async create(id, meta) { events.push('backend-create'); return makeData({ id, ...meta }) },
    async open(id, options) {
      events.push('backend-open'); assert.equal(options.mode, 'write')
      // The persisted SessionData provider, not the loop, owns read repair and
      // releasing a writer if open fails before handing over the data.
      if (hooks.failRead) throw new Error('read-failed')
      return makeData({ id })
    },
  }
  const loopCtx = {
    sessionData: backend,
    fiber: { state: 'active' },
    get(name) { return name === 'sessionDeletionRuntime' ? state : name === 'sessionPersistence' ? backend : undefined },
    effect: effect(rootEffects),
    agents: {
      turnBoundaryOf: () => ({ lastTurn: 0 }),
      enter(agent) { agents.set(agent.id, agent); events.push('agent-enter'); return () => { agents.delete(agent.id); events.push('agent-detached') } },
      async announce() {
        events.push('announce'); hooks.announced.resolve()
        if (hooks.announceWait) await hooks.announceWait.promise
        if (hooks.failAnnounce) throw new Error('announce-failed')
      },
    },
    sessions: {
      prepare(data, { mode }) {
        events.push(`prepare:${mode}`)
        if (hooks.failPrepare) throw new Error('prepare-failed')
        return { id: data.header.id, header: data.header, inheritedEventCount: data.inheritedEventCount }
      },
      enter(session) { sessions.set(session.id, session); events.push('session-enter'); return () => { sessions.delete(session.id); events.push('session-detached') } },
      announce() { events.push('session-announce') },
    },
  }
  const ownerCtx = {
    fiber: { assertActive() { events.push('owner-active') } },
    effect: effect(ownerEffects),
    get() { throw new Error('MUST NOT READ CALLER-TRACED RUNTIME') },
  }
  const tracked = new Set()
  const ownership = {
    signal: new AbortController().signal,
    isActive: () => true,
    track(dispose) { tracked.add(dispose); return () => { tracked.delete(dispose); events.push('untrack') } },
    trackWrapper() { events.push('track-wrapper') },
  }
  class Machine {
    constructor(ctx, id, options, session) {
      this.id = id; this.ctx = ctx; this.options = options; this.session = session
      this.inbox = { restoreInterrupted() { events.push('restore-inbox') } }
      this.scope = {
        async dispose() { events.push('scope-disposed') },
        async rawDispose() { events.push('raw-scope-disposed') },
      }
    }
    cancel() { events.push('cancel') }
    async whenIdle() { events.push('idle') }
    async runMaintenance(operation) { return operation() }
  }
  const Preparation = { create(session) { return { session, [Symbol.dispose]() { events.push('preparation-disposed') } } } }
  const collectErrors = (errors, message) => { if (errors.length) throw new AggregateError(errors, message) }
  const Fixture = factory(Machine, Preparation, () => {}, collectErrors,
    async operation => operation, async operation => operation(), new Set(['disposed']))
  const fixture = new Fixture(state, loopCtx, ownerCtx, ownership, events)
  ownerCtx.agents = {
    create: options => fixture.factory.createAgent(ownerCtx, options),
    resume: options => fixture.factory.resume(ownerCtx, options),
    createFromData: (data, options) => fixture.factory.createFromData(ownerCtx, data, options),
  }
  return { fixture, state, hooks, events, ownerCtx, ownerEffects, rootEffects, makeData, agents, sessions, tracked }
}

const routes = {
  create: x => x.fixture.create('test-session'),
  createAgent: x => x.ownerCtx.agents.create({ sessionId: 'test-session' }),
  resume: x => x.ownerCtx.agents.resume({ resumeSessionId: 'test-session' }),
  createFromData: x => x.ownerCtx.agents.createFromData(x.makeData(), { mode: 'create' }),
  restoreFromData: x => x.ownerCtx.agents.createFromData(x.makeData(), { mode: 'restore' }),
}

test('rejects unknown, malformed and non-string source before patching', () => {
  assert.match(AGENT_LOOP_SOURCE_SHA256, /^[0-9a-f]{64}$/)
  assert.throws(() => patchAgentLoop('export class AgentLoop {}'), /patch refused/)
  assert.throws(() => patchAgentLoop(null), TypeError)
})

sourceTest('strict fingerprint, CRLF normalization and complete TypeScript syntax', () => {
  const patched = patchAgentLoop(source)
  assert.equal(patchAgentLoop(source.replace(/\n/g, '\r\n')), patched)
  assert.throws(() => patchAgentLoop(`${source}\n`), /SHA256/)
  assert.throws(() => patchAgentLoop(patched), /SHA256/)
  assert.doesNotThrow(() => stripTypeScriptTypes(patched, { mode: 'transform' }))
  assert.equal((patched.match(/this\.sessionDeletionState\(\)\.runActivation\(/g) ?? []).length, 3)
  assert.match(patched, /static inject = \[.*'sessionDeletionRuntime'\]/)
  // The original initializer registers the plain factory, not the Service.
  const start = '  protected async [Service.init]()'
  const end = '  private async initializeAgent('
  const capability = "    ctx.effect(() => this.sessionDeletionState().registerCapability('agentLoop', this), 'sessionDeletion.agentLoop()')\n"
  assert.ok(patched.indexOf(capability) > patched.indexOf("ctx.agents.setFactory(this.factory)"))
  assert.equal(section(patched.replace(capability, ''), start, end), section(source, start, end))
})

for (const [name, invoke] of Object.entries(routes)) {
  sourceTest(`${name}: deleting id rejects before prepare or backend IO`, async () => {
    const x = createFixture()
    x.state.blocked.add('test-session')
    await assert.rejects(invoke(x), /deleting:test-session/)
    // The contract double rejects asynchronously: the upstream factory still
    // tracks its publication promise, even when admission refuses all IO.
    assert.deepEqual(x.events, name.endsWith('FromData') ? ['track-wrapper', 'writer-closed'] : ['track-wrapper'])
    assert.equal(x.state.inflight.size, 0)
  })
  sourceTest(`${name}: records full handle and preserves ordered owner teardown`, async () => {
    const x = createFixture()
    const result = await invoke(x)
    const handle = x.state.handles.get('test-session')
    assert.ok(handle)
    assert.equal(name === 'create' ? result : result.agent, handle.agent)
    assert.equal(x.events.filter(item => item === 'admitted').length, 1, 'one gate per factory dispatch')
    assert.equal(x.events.filter(item => item === 'track-wrapper').length, 1)
    assert.ok(x.events.includes(`prepare:${['resume', 'restoreFromData'].includes(name) ? 'restore' : 'create'}`))
    assert.ok(x.events.indexOf('data-flush') < x.events.indexOf('session-enter'))
    assert.ok(x.events.indexOf('restore-inbox') < x.events.indexOf('agent-enter'))
    assert.equal(x.state.inflight.size, 0)
    const owner = x.ownerEffects.find(item => item.label === 'agentLoop.lifecycle(test-session)')
    await owner.dispose()
    assert.equal(x.state.handles.size, 0)
    assert.equal(x.sessions.size, 0)
    assert.equal(x.agents.size, 0)
    assert.equal(x.tracked.size, 0)
    for (const [first, last] of [['cancel', 'idle'], ['idle', 'scope-disposed'],
      ['scope-disposed', 'writer-closed'], ['writer-closed', 'agent-detached'],
      ['agent-detached', 'session-detached'], ['session-detached', 'forget']]) {
      assert.ok(x.events.indexOf(first) < x.events.indexOf(last), `${first} precedes ${last}`)
    }
  })
}

sourceTest('announcement failure keeps original rollback and never records a handle', async () => {
  const x = createFixture(); x.hooks.failAnnounce = true
  await assert.rejects(routes.createAgent(x), /announce-failed/)
  assert.equal(x.state.handles.size, 0)
  assert.equal(x.state.inflight.size, 0)
  assert.equal(x.sessions.size, 0)
  assert.equal(x.tracked.size, 0)
  assert.ok(x.events.includes('writer-closed'))
  assert.ok(!x.events.includes('track'))
})

sourceTest('trackHandle failure remains rollback-covered and forgets an exact partial registration', async () => {
  const x = createFixture(); x.state.failTrack = true
  await assert.rejects(routes.createAgent(x), /track-failed/)
  assert.equal(x.state.handles.size, 0)
  assert.equal(x.state.inflight.size, 0)
  assert.equal(x.sessions.size, 0)
  assert.equal(x.tracked.size, 0)
  assert.ok(x.events.indexOf('session-detached') < x.events.indexOf('forget'))
})

sourceTest('late success during deletion disposes before activation drain completes', async () => {
  const x = createFixture(); x.hooks.announceWait = deferred()
  const operation = routes.createAgent(x)
  await x.hooks.announced.promise
  assert.equal(x.state.inflight.size, 1)
  x.state.blocked.add('test-session')
  x.state.committed.add('test-session')
  x.hooks.announceWait.resolve()
  await assert.rejects(operation, /deleting:test-session/)
  assert.equal(x.state.handles.size, 0)
  assert.equal(x.state.inflight.size, 0)
  assert.equal(x.sessions.size, 0)
  assert.ok(x.events.indexOf('writer-closed') < x.events.indexOf('activation-settled'))
  assert.ok(x.events.indexOf('forget') < x.events.indexOf('activation-settled'))
})

sourceTest('real runtime: resume gate returns a rejected Promise rather than escaping registry dispatch', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  state.block(['test-session'], {})
  let pending
  assert.doesNotThrow(() => { pending = routes.resume(x) })
  await assert.rejects(pending, error => error.code === 'deleting')
  assert.equal(state.activations.size, 0)
  assert.deepEqual(x.events, [])
})

sourceTest('real runtime: child admission checks meta.parentSession before any prepare', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  state.block(['parent-root'], {})
  await assert.rejects(x.ownerCtx.agents.create({
    sessionId: 'brand-new-child', meta: { origin: 'subagent', parentSession: 'parent-root' },
  }), error => error.code === 'deleting')
  assert.deepEqual(x.events, [])
  assert.equal(state.activations.size, 0)
})

sourceTest('real runtime: a legacy parent reference without subagent origin is not ownership', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  state.block(['historical-source'], {})
  const handle = await x.ownerCtx.agents.create({
    sessionId: 'independent-session', meta: { parentSession: 'historical-source' },
  })
  assert.equal(state.parents.has('independent-session'), false)
  assert.equal(state.handles.get('independent-session'), handle)
  await handle.dispose()
})

sourceTest('real runtime: root drain includes a not-yet-catalogued child and awaits late cleanup', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  x.hooks.announceWait = deferred()
  const operation = x.ownerCtx.agents.create({
    sessionId: 'brand-new-child', meta: { origin: 'subagent', parentSession: 'parent-root' },
  })
  await x.hooks.announced.promise
  assert.ok(state.activations.has('brand-new-child'))
  const deletion = {}
  state.block(['parent-root'], deletion)
  state.commitBlock(deletion)
  let drained = false
  const draining = state.drainActivations(['parent-root']).then(() => { drained = true })
  await Promise.resolve()
  assert.equal(drained, false)
  x.hooks.announceWait.resolve()
  await assert.rejects(operation, error => error.code === 'deleting')
  await draining
  assert.equal(state.handles.size, 0)
  assert.equal(state.activations.size, 0)
  assert.equal(x.sessions.size, 0)
  assert.ok(x.events.includes('writer-closed'))
})

sourceTest('real runtime: owner disposal forgets only the exact tracked Agent', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  const first = await routes.createAgent(x)
  const replacement = { agent: { id: first.agent.id }, async dispose() {} }
  state.handles.set(first.agent.id, replacement)
  await first.dispose()
  assert.equal(state.handles.get(first.agent.id), replacement)
})

sourceTest('real runtime: owner teardown failure remains a deletion blocker after detach', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  await routes.createAgent(x)
  x.hooks.failClose = true
  const owner = x.ownerEffects.find(item => item.label === 'agentLoop.lifecycle(test-session)')
  await assert.rejects(owner.dispose(), /disposal failed/)
  assert.equal(state.handles.size, 0)
  assert.equal(x.sessions.size, 0)
  assert.ok(state.failures.has('test-session'))
  assert.throws(() => state.assertClean(['test-session']), error => error.code === 'close-failed')
})

sourceTest('SessionData open failure cannot publish a handle or prepare an agent', async () => {
  const x = createFixture(); x.hooks.failRead = true
  await assert.rejects(routes.resume(x), /read-failed/)
  assert.equal(x.state.handles.size, 0)
  assert.equal(x.state.inflight.size, 0)
  assert.ok(!x.events.includes('prepare:restore'))
  assert.ok(!x.events.includes('agent-enter'))
})

sourceTest('data handover rejected by a parent fence awaits close and does not enter the store', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  state.block(['parent'], {})
  const released = deferred(); const started = deferred()
  const data = x.makeData({ id: 'child', origin: 'subagent', parentSession: 'parent' })
  let closes = 0
  data.close = async () => { closes++; started.resolve(); await released.promise }
  const operation = x.ownerCtx.agents.createFromData(data, { mode: 'restore' })
  let finished = false
  void operation.finally(() => { finished = true }).catch(() => {})
  await started.promise
  assert.equal(finished, false)
  released.resolve()
  await assert.rejects(operation, error => error.code === 'deleting')
  assert.equal(closes, 1)
  assert.deepEqual(x.events, ['track-wrapper'])
  assert.equal(state.activations.size, 0)
})

sourceTest('data handover after admission closes exactly once on preparation and restore flush failures', async () => {
  for (const hook of ['failPrepare', 'failFlush', 'failAnnounce']) {
    const x = createFixture(new DeletionRuntime()); x.hooks[hook] = true
    await assert.rejects(routes.restoreFromData(x), /failed/)
    assert.equal(x.events.filter(event => event === 'writer-closed').length, 1, hook)
    assert.equal(x.state.handles.size, 0)
    assert.equal(x.state.activations.size, 0)
    assert.equal(x.sessions.size, 0)
  }
})

sourceTest('data handover honors subagent ownership, not an independent fork parent reference', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  state.block(['parent'], {})
  const data = x.makeData({ id: 'fork', parentSession: 'parent', isSeeded: true })
  const handle = await x.ownerCtx.agents.createFromData(data, { mode: 'create' })
  assert.equal(state.parents.has('fork'), false)
  assert.equal(state.handles.get('fork'), handle)
  await handle.dispose()
})

sourceTest('late child handover publication during a committed parent drain disposes exactly once', async () => {
  const state = new DeletionRuntime(); const x = createFixture(state)
  x.hooks.announceWait = deferred()
  const data = x.makeData({ id: 'child', origin: 'subagent', parentSession: 'root' })
  const job = x.ownerCtx.agents.createFromData(data, { mode: 'create' })
  await x.hooks.announced.promise
  const fence = {}; state.block(['root'], fence); state.commitBlock(fence)
  const draining = state.drainActivations(['root'])
  x.hooks.announceWait.resolve()
  await assert.rejects(job, error => error.code === 'deleting')
  await draining
  assert.equal(state.handles.size, 0)
  assert.equal(state.activations.size, 0)
  assert.equal(x.events.filter(event => event === 'writer-closed').length, 1)
  assert.equal(x.sessions.size, 0)
})
