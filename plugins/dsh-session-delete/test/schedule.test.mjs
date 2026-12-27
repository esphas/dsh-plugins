import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import { supportedDsh } from '../adapters/compatibility.js'
import pin from '../adapters/upstream-hashes.json' with { type: 'json' }
import { patchSchedule, patchRuntime, patchScheduleDomain, patchScheduleSourceError, SCHEDULE_VERSION } from '../adapters/schedule.mjs'

// Run under the shipped Electron RUN_AS_NODE runtime for ASAR access, or point
// DSH_SCHEDULE_SOURCE_ROOT at an unmodified audited src directory. Never read tasks.
const sourceRoot = process.env.DSH_SCHEDULE_SOURCE_ROOT
  ?? (process.env.DSH_INSTALL_DIR && join(dirname(process.env.DSH_INSTALL_DIR), 'dsh-schedule', 'src'))
if (!sourceRoot) throw new Error('Set DSH_SCHEDULE_SOURCE_ROOT or DSH_INSTALL_DIR for the audited source tests')
const original = readFileSync(join(sourceRoot, 'index.ts'), 'utf8')
const originalRuntime = readFileSync(join(sourceRoot, 'runtime.ts'), 'utf8')
const storage = readFileSync(join(sourceRoot, 'storage.ts'), 'utf8').replace(/\r\n/g, '\n')
assert.equal(createHash('sha256').update(storage).digest('hex'), pin.hashes['dsh-schedule/src/storage.ts'], 'Schedule storage source mismatch')
const originalDomain = readFileSync(join(sourceRoot, 'domain.ts'), 'utf8')
const originalSourceError = readFileSync(join(sourceRoot, 'source-error.ts'), 'utf8')
const source = patchSchedule(original)
const runtimeSource = patchRuntime(originalRuntime)

function between(text, start, end) {
  const left = text.indexOf(start)
  assert.notEqual(left, -1, `missing test extraction start: ${start}`)
  const right = text.indexOf(end, left + start.length)
  assert.notEqual(right, -1, `missing test extraction end: ${end}`)
  return text.slice(left, right)
}
function deferred() {
  return Promise.withResolvers()
}
function makeState() {
  const blocked = new Set()
  return {
    blocked,
    assertTargetAvailable(id) {
      if (blocked.has(id)) throw new Error(`deleting or deleted: ${id}`)
    },
  }
}
function task(id, target, extra = {}) {
  return { record: { id, title: `Task ${id}` }, target, status: 'active', involvedSessionIds: [], ...extra }
}
function plain(value) { return structuredClone(value) }
class SourceError extends Error {
  constructor(message, code) { super(message); this.code = code }
}

// Compile the actual transformed upstream methods, not a second implementation
// of the FIFO or predicate. Only infrastructure/dependencies are substituted.
const destinations = between(storage, 'export function legacyDirectoryOf(', '\nconst targetSchema').replaceAll('export function ', 'function ')
const storedCreate = between(source, 'function storedCreate(', '\n/**')
const serviceMethods = [
  between(source, '  async checkSessionDeletion(', '\n  /**'),
  between(source, '  async submit(', '\n  /** Read effective delivery limits'),
  between(source, '  async create(\n', '\n  /**\n   * Read one page'),
  between(source, '  async edit(\n', '\n  /**\n   * Dispatch one post-commit'),
  between(source, '  private async resolveTarget(', '\n  /** Check arming prerequisites'),
  between(source, '  private async validateTarget(', '\n  /** New destinations require'),
  between(source, '  private serialize<T>(', '\n}\n\nexport default'),
].join('\n')
const guard = between(source, '/** Required shared deletion state;', '/** Configuration for the Host Schedule domain.')
let uuid = 0
const ServiceHarness = runInNewContext(stripTypeScriptTypes(`${guard}\n${destinations}\n${storedCreate}\nclass Harness {\n${serviceMethods}\n}\nHarness`), {
  randomUUID: () => String(++uuid),
  brandString: value => value,
  SourceError,
  ScheduleInputError: class extends Error {},
  SUBAGENT_SESSION_REFUSAL: 'subagent target',
  delegationDepthOf: agent => agent.depth ?? 0,
  createScheduleRecord: (id, title, prompt, timing, now) => ({ id, title, prompt, timing, now }),
  scheduleTaskSchema: { parse: value => structuredClone(value) },
  involved: (actor, target, old) => [...new Set([...old, ...(actor ? [actor] : []), ...(target.sessionId ? [target.sessionId] : [])])],
  revisedTask: (current, patch, target) => ({ ...current, record: { ...current.record, ...(patch.title ? { title: patch.title } : {}) }, target: target ?? current.target }),
})

function service(rows = [], state = makeState()) {
  const records = new Map(rows.map(row => [row.record.id, row]))
  const stats = { puts: 0, deletes: 0, notices: 0, changes: 0, drives: 0, statCalls: 0 }
  const host = new ServiceHarness()
  host.chain = Promise.resolve()
  host.stopping = false
  host.state = state
  host.records = records
  host.stats = stats
  host.ctx = {
    fiber: { assertActive() {} },
    get(name) { return name === 'sessionDeletionRuntime' ? state : undefined },
    agents: { get: () => ({ depth: 0 }) },
    sessionPersistence: { stat: async () => { stats.statCalls++; return { header: {} } } },
  }
  const table = {
    entries: () => records.entries(),
    get: id => records.get(id),
    async put(id, value) { stats.puts++; await host.beforePut?.(id, value); records.set(id, value) },
    async delete(id) { stats.deletes++; return records.delete(id) },
  }
  host.getDomain = async () => ({ table: name => { assert.equal(name, 'tasks'); return table } })
  host.entry = row => ({ ...row.record, target: row.target })
  host.requireSessionCreation = () => {}
  host.emitChanged = () => { stats.changes++ }
  host.queueNotification = () => { stats.notices++ }
  host.runtime = { requestDrive: () => { stats.drives++ } }
  return host
}

test('source and version compatibility are fail-closed; repeat patching rejects', () => {
  for (const version of supportedDsh) {
    assert.equal(patchSchedule(original, version), source)
    assert.equal(patchRuntime(originalRuntime, version), runtimeSource)
  }
  for (const version of ['0.2.2-rc.5', '0.3.0-rc.999']) {
    assert.throws(() => patchSchedule(original, version), /Unsupported/)
    assert.throws(() => patchRuntime(originalRuntime, version), /Unsupported/)
  }
  assert.throws(() => patchSchedule(original + '\n'), /source mismatch/)
  assert.throws(() => patchRuntime(originalRuntime.replace('private activate', 'private renamed')), /source mismatch/)
  assert.throws(() => patchSchedule(source), /source mismatch/)
  assert.throws(() => patchRuntime(runtimeSource), /source mismatch/)
  assert.equal(patchSchedule(original.replace(/\r?\n/g, '\r\n'), SCHEDULE_VERSION), source)
  assert.match(source, /static inject = .*'sessionDeletionRuntime'/)
  assert.match(source, /await this.initialized\n    sessionDeletionRuntime\(this.ctx\)/)
})

test('shipped Schedule error constructors are reused without dropping internal domain helpers', () => {
  const domain = patchScheduleDomain(originalDomain)
  assert.match(domain, /import \{ ScheduleInputError, ScheduleLogError \} from '@deepseek-ai\/dsh-schedule'/)
  assert.match(domain, /export \{ ScheduleInputError, ScheduleLogError \}/)
  assert.doesNotMatch(domain, /class Schedule(?:Input|Log)Error|ScheduleInputErrorCode/)
  assert.match(domain, /export function normalizeRRule\(/)
  assert.match(domain, /throw new ScheduleInputError\(/)
  assert.match(domain, /throw new ScheduleLogError\(/)
  assert.equal(patchScheduleSourceError(originalSourceError), "export { SourceError } from '@deepseek-ai/dsh-schedule'\n")
  for (const [patch, input] of [[patchScheduleDomain, originalDomain], [patchScheduleSourceError, originalSourceError]]) {
    assert.throws(() => patch(input, '0.2.2-rc.5'), /Unsupported/)
    assert.throws(() => patch(input + '\n'), /source mismatch/)
    assert.throws(() => patch(patch(input)), /source mismatch/)
  }
})

test('checks every status, fixed/new_once/pending targets, and emits each blocker once', async () => {
  const rows = []
  for (const status of ['active', 'paused', 'ended']) {
    rows.push(task(`${status}-fixed`, { kind: 'session', sessionId: 'root' }, { status }))
    rows.push(task(`${status}-once`, { kind: 'new_once', sessionId: 'child' }, { status }))
    rows.push(task(`${status}-pending`, { kind: 'new' }, { status, pendingDelivery: { targetSessionId: 'child' } }))
  }
  rows.push(task('both', { kind: 'session', sessionId: 'root' }, { pendingDelivery: { targetSessionId: 'child' } }))
  rows.push(task('history-only', { kind: 'new' }, { involvedSessionIds: ['root'], lastDelivery: { targetSessionId: 'child' }, deliveryHistory: { records: [{ targetSessionId: 'root' }] } }))
  rows.push(task('other', { kind: 'session', sessionId: 'other' }))
  const host = service(rows)
  const before = plain([...host.records])
  host.state.blocked.add('root') // Checker is allowed to inspect already-guarded IDs.
  const result = plain(await host.checkSessionDeletion(['root', 'child', 'root']))
  assert.deepEqual(result, rows.slice(0, 10).map(row => ({ id: row.record.id, title: row.record.title })))
  assert.deepEqual(plain([...host.records]), before)
  assert.deepEqual(host.stats, { puts: 0, deletes: 0, notices: 0, changes: 0, drives: 0, statCalls: 0 })
})

test('preflight snapshots caller IDs and never waits on lifecycle disposal', async () => {
  const host = service([task('one', { kind: 'session', sessionId: 'root' })])
  const wait = deferred()
  const before = host.serialize(() => wait.promise)
  const ids = ['root']
  const check = host.checkSessionDeletion(ids)
  ids.length = 0
  wait.resolve()
  await before
  assert.equal((await check).length, 1)
  assert.equal(await host.serialize(async () => 'FIFO released'), 'FIFO released')
})

test('default creation reserves a new_once identity that blocks deletion before any delivery', async () => {
  const host = service()
  const row = await host.create({ title: 'reserved', prompt: 'later', timing: {} })
  assert.equal(row.target.kind, 'new_once')
  assert.match(row.target.sessionId, /^session-/)
  const before = plain([...host.records])
  const stats = plain(host.stats)
  const blockers = await host.checkSessionDeletion([row.target.sessionId], () => assert.fail('reserved identity was missed'))
  assert.deepEqual(plain(blockers), [{ id: row.id, title: 'reserved' }])
  assert.deepEqual(plain([...host.records]), before)
  assert.deepEqual(host.stats, stats)
})

test('in-flight create after validation is observed behind its durable FIFO write', async () => {
  const host = service()
  const entered = deferred(), finish = deferred()
  host.beforePut = async () => { entered.resolve(); await finish.promise }
  const created = host.create({ title: 'created', prompt: 'x', timing: {}, target: { kind: 'session', sessionId: 'root' } })
  await entered.promise
  let checked = false, fenced = false
  const check = host.checkSessionDeletion(['root'], () => { fenced = true; host.state.blocked.add('root') })
    .then(result => { checked = true; return result })
  await Promise.resolve()
  assert.equal(checked, false)
  finish.resolve()
  const row = await created
  assert.deepEqual(plain(await check), [{ id: row.id, title: 'created' }])
  assert.equal(fenced, false)
  assert.equal(host.state.blocked.has('root'), false)
  assert.equal(host.stats.deletes, 0)
})

test('in-flight retarget cannot be missed by the FIFO barrier', async () => {
  const host = service([task('edit-me', { kind: 'session', sessionId: 'other' })])
  const entered = deferred(), finish = deferred()
  host.beforePut = async () => { entered.resolve(); await finish.promise }
  const edited = host.edit({ id: 'edit-me', action: 'update', patch: { target: { kind: 'session', sessionId: 'root' } } })
  await entered.promise
  let fenced = false
  const check = host.checkSessionDeletion(['root'], () => { fenced = true; host.state.blocked.add('root') })
  finish.resolve()
  await edited
  assert.deepEqual(plain(await check), [{ id: 'edit-me', title: 'Task edit-me' }])
  assert.equal(fenced, false)
  assert.equal(host.state.blocked.has('root'), false)
})

test('clear barrier installs its synchronous fence before a later create enters FIFO', async () => {
  const host = service()
  let calls = 0
  const checked = host.checkSessionDeletion(['root'], () => { calls++; host.state.blocked.add('root') })
  const created = host.create({ title: 'late', prompt: '', timing: {}, target: { kind: 'session', sessionId: 'root' } })
  await assert.rejects(created, /deleting or deleted/)
  assert.deepEqual(plain(await checked), [])
  assert.equal(calls, 1)
  assert.equal(host.stats.puts, 0)
  assert.equal(await host.serialize(async () => 'released'), 'released')
})

test('barrier callback errors propagate; accidental async callbacks cannot hold FIFO', async () => {
  const host = service()
  await assert.rejects(host.checkSessionDeletion(['root'], () => { throw new Error('fence failed') }), /fence failed/)
  const never = deferred()
  await assert.rejects(host.checkSessionDeletion(['root'], () => never.promise), /must be synchronous/)
  assert.equal(await host.serialize(async () => 'released'), 'released')
  never.resolve()
  assert.equal(host.stats.puts, 0)
  assert.equal(host.stats.deletes, 0)
})

test('new or retargeted requests cannot enter a guarded target; unrelated operations and manual delete remain valid', async () => {
  const host = service([task('manual', { kind: 'session', sessionId: 'root' }), task('other', { kind: 'session', sessionId: 'elsewhere' })])
  host.state.blocked.add('root')
  await assert.rejects(host.create({ title: 'no', prompt: '', timing: {}, target: { kind: 'session', sessionId: 'root' } }), /deleting or deleted/)
  await assert.rejects(host.edit({ id: 'other', action: 'update', patch: { target: { kind: 'session', sessionId: 'root' } } }), /deleting or deleted/)
  await assert.rejects(host.validateTarget({ kind: 'new_once', sessionId: 'root' }), /deleting or deleted/)
  const removed = await host.edit({ id: 'manual', action: 'delete' })
  assert.equal(removed.deleted, true)
  assert.deepEqual(plain(await host.checkSessionDeletion(['root'])), [])
  const allowed = await host.create({ title: 'yes', prompt: '', timing: {}, target: { kind: 'session', sessionId: 'elsewhere' } })
  assert.equal(allowed.title, 'yes')
})

test('a guard arriving during header validation is rechecked after the await', async () => {
  const host = service()
  host.ctx.agents.get = () => undefined
  const entered = deferred(), finish = deferred()
  host.ctx.sessionPersistence.stat = async () => { entered.resolve(); await finish.promise; return { header: {} } }
  const validating = host.validateTarget({ kind: 'session', sessionId: 'root' })
  await entered.promise
  host.state.blocked.add('root')
  finish.resolve()
  await assert.rejects(validating, /deleting or deleted/)
})

test('missing shared state, invalid IDs and unreadable task domain fail closed', async () => {
  const host = service([], undefined)
  host.ctx.get = () => undefined
  await assert.rejects(host.checkSessionDeletion(['root']), /runtime is unavailable/)
  await assert.rejects(host.validateTarget({ kind: 'new' }), /runtime is unavailable/)
  const readable = service()
  await assert.rejects(readable.checkSessionDeletion(['']), /non-empty/)
  readable.getDomain = async () => { throw new Error('domain unavailable') }
  await assert.rejects(readable.checkSessionDeletion(['root']), /domain unavailable/)
  assert.equal(await readable.serialize(async () => 'still usable'), 'still usable')
})

const runtimeGuard = between(runtimeSource, '/** Required shared deletion state;', '/** Fixed per-task delivery floor interval,')
const sourceInput = between(runtimeSource, 'const MAX_SOURCE_JSON_BYTES', '/** Resolved deployment limits')
const runtimeMethods = [
  between(runtimeSource, '  async runNow(', '\n  /**\n   * Whether a queued or running execution'),
  between(runtimeSource, '  private async drive(', '\n  /** Whether the Workspace registry'),
  between(runtimeSource, '  private async resolveTarget(', '\n  /** Resolve the live Agent'),
  between(runtimeSource, '  private async reservedAgent(', '\n  /** Resolve through the embedding'),
  between(runtimeSource, '  private activate(', '\n  /** Create a reserved Session'),
  between(runtimeSource, '  private async createAgent(', '\n  /**\n   * Attach a Session to the Workspace'),
  between(runtimeSource, '  private async send(', '\n  /** Release each uncommitted'),
  between(runtimeSource, '  private async recoverOutstandingExecution(', '\n  /**\n   * Enqueue one reminder'),
].join('\n')
const RuntimeHarness = runInNewContext(stripTypeScriptTypes(`${runtimeGuard}\n${destinations}\n${sourceInput}\nclass Harness {\n${runtimeMethods}\n}\nHarness`), {
  brandString: value => value,
  SourceError, Buffer,
  renderReminderFraming: record => record.title,
  batchSessionOf: () => undefined,
  randomUUID: () => 'fresh',
  SessionPersistenceNotFoundError: class extends Error {},
  RemoteError: class extends Error { constructor(code, message) { super(message); this.code = code } },
  createUserMessage: value => ({ ...value, id: 'message' }),
})
function runtime(state = makeState()) {
  const host = new RuntimeHarness()
  const stats = { activated: 0, created: 0, committed: 0, sent: 0 }
  const agent = { id: 'root', followup: () => { stats.sent++ }, whenIdle: () => Promise.resolve() }
  host.state = state
  host.stats = stats
  host.executing = new Set()
  host.ctx = {
    get: name => name === 'sessionDeletionRuntime' ? state : undefined,
    agents: { withoutInitiator: work => work() },
    waterfall: (_name, _id, next) => next(),
    sessions: { flush: async () => true },
    logger: { warn() {} },
  }
  host.time = { arm() {} }
  host.sessionController = async () => ({ create: async () => { stats.created++ } })
  host.resolveAgent = async id => { stats.activated++; return { ...agent, id } }
  host.commit = async () => { stats.committed++ }
  host.archived = () => false
  host.joinWorkspace = async () => {}
  host.nameSession = () => {}
  return host
}

function deliveryService(rows) {
  const host = service(rows)
  const runner = host.runtime = runtime(host.state)
  runner.tasks = () => [...host.records.values()]
  runner.transact = work => host.serialize(work)
  return host
}

test('v3 workspace destinations protect the reserved Session, not the Workspace id', async () => {
  const host = deliveryService([])
  const runner = host.runtime
  runner.requestDrive = () => {}
  const workspace = { id: 'project', sessionIds: [] }
  const registry = { archivedSessionIds: [], get: id => id === workspace.id ? workspace : undefined }
  const lookup = name => name === 'workspaceRegistry' ? registry : name === 'sessionDeletionRuntime' ? host.state : undefined
  host.ctx.get = runner.ctx.get = lookup
  const row = await host.create({ title: 'workspace', prompt: 'later', timing: {},
    target: { kind: 'new_once', create: { workspaceId: workspace.id } } })
  const stored = host.records.get(row.id)
  const { sessionId } = stored.target
  assert.deepEqual(stored.target.create.destination, { kind: 'workspace', workspaceId: workspace.id })
  assert.deepEqual(plain(await host.checkSessionDeletion([workspace.id])), [])
  assert.deepEqual(plain(await host.checkSessionDeletion([sessionId])), [{ id: row.id, title: 'workspace' }])
  host.state.blocked.add(sessionId)
  await assert.rejects(runner.resolveTarget(stored), /deleting or deleted/)
  assert.equal(runner.stats.activated, 0)
  host.state.blocked.clear()
  workspace.sessionIds.push(sessionId)
  assert.equal((await runner.resolveTarget(stored)).sessionId, sessionId)
  assert.equal(runner.stats.activated, 1)
})

test('submitted observations, manual runs and due timers respect the same deletion fence', async () => {
  const rows = [
    task('fixed', { kind: 'session', sessionId: 'root' }),
    task('once', { kind: 'new_once', sessionId: 'root', create: {} }),
    task('pending', { kind: 'new', create: {} }, { pendingDelivery: { targetSessionId: 'root' } }),
  ]
  for (const row of rows) row.record.scheduledAt = new Date(0).toISOString()
  const host = deliveryService(rows)
  const before = plain([...host.records])
  host.state.blocked.add('root')
  for (const { record } of rows) {
    await assert.rejects(host.submit(record.id, { text: 'observation' }), /deleting or deleted/)
    await assert.rejects(host.runtime.runNow(record.id), /deleting or deleted/)
  }
  const warnings = []
  host.runtime.ctx.logger.warn = message => warnings.push(message)
  await host.serialize(() => host.runtime.drive())
  assert.equal(warnings.length, rows.length)
  for (const warning of warnings) assert.match(warning, /deleting or deleted/)
  assert.deepEqual(plain([...host.records]), before)
  assert.deepEqual(host.runtime.stats, { activated: 0, created: 0, committed: 0, sent: 0 })
})

test('failed observation leaves its newly committed pending reservation visible to the queued deletion', async () => {
  const host = deliveryService([task('observed', { kind: 'new', create: {} })])
  const entered = deferred(), finish = deferred()
  host.runtime.commit = async row => {
    entered.resolve()
    await finish.promise
    await (await host.getDomain()).table('tasks').put(row.record.id, row)
  }
  host.runtime.sessionController = async () => { throw new Error('controller unavailable') }
  const submitted = host.submit('observed', { text: 'input' })
  await entered.promise
  let fenced = false
  const checked = host.checkSessionDeletion(['session-fresh'], () => { fenced = true })
  finish.resolve()
  await assert.rejects(submitted, /controller unavailable/)
  assert.deepEqual(plain(await checked), [{ id: 'observed', title: 'Task observed' }])
  assert.equal(fenced, false)
  assert.equal(host.stats.puts, 1, 'only the normal reservation write')
  assert.equal(host.stats.deletes, 0)
  assert.equal(host.records.get('observed').pendingDelivery.targetSessionId, 'session-fresh')
})

test('reservation admission is rechecked after waiting for the borrowed creation controller', async () => {
  const runner = runtime()
  const borrowed = deferred()
  runner.sessionController = () => borrowed.promise
  const creating = runner.createAgent('root', {})
  runner.state.blocked.add('root')
  borrowed.resolve({ create: async () => { runner.stats.created++ } })
  await assert.rejects(creating, /deleting or deleted/)
  assert.equal(runner.stats.created, 0)
  assert.equal(runner.stats.activated, 0)
})

test('shutdown fails the deletion barrier closed and preserves source submission errors', async () => {
  const host = deliveryService([])
  host.stopping = true
  await assert.rejects(host.checkSessionDeletion(['root'], () => assert.fail('closed barrier')), { code: 'SOURCE_CLOSED' })
  await assert.rejects(host.submit('unknown', { text: 'input' }), { code: 'SOURCE_TASK_RECEIVER_UNAVAILABLE' })
  assert.equal(host.stats.puts, 0)
  assert.equal(host.stats.deletes, 0)
})

test('already-admitted delivery finishes before the barrier and is not disrupted by a rejected deletion', async () => {
  const state = makeState()
  const host = service([task('delivery', { kind: 'session', sessionId: 'root' })], state)
  const runner = runtime(state)
  const entered = deferred(), finish = deferred()
  const delivery = host.serialize(async () => {
    const target = await runner.resolveTarget(task('delivery', { kind: 'session', sessionId: 'root' }))
    entered.resolve()
    await finish.promise
    return runner.send(target.agent, 'already admitted', [])
  })
  await entered.promise
  let fenced = false
  const checked = host.checkSessionDeletion(['root'], () => { fenced = true; state.blocked.add('root') })
  assert.equal(state.blocked.has('root'), false)
  finish.resolve()
  assert.equal((await delivery).messageId, 'message')
  assert.equal(runner.stats.sent, 1)
  assert.deepEqual(plain(await checked), [{ id: 'delivery', title: 'Task delivery' }])
  assert.equal(fenced, false)
  assert.equal(state.blocked.has('root'), false)
})

test('runtime rejects fixed, new_once and pending reservations without creating or mutating tasks', async () => {
  const host = runtime()
  host.state.blocked.add('root')
  for (const row of [
    task('fixed', { kind: 'session', sessionId: 'root' }),
    task('once', { kind: 'new_once', sessionId: 'root', create: {} }),
    task('pending', { kind: 'new', create: {} }, { pendingDelivery: { targetSessionId: 'root' } }),
  ]) await assert.rejects(host.resolveTarget(row), /deleting or deleted/)
  assert.deepEqual(host.stats, { activated: 0, created: 0, committed: 0, sent: 0 })
})

test('new generated reservation is checked before persistence and creation', async () => {
  const host = runtime()
  host.state.blocked.add('session-fresh')
  await assert.rejects(host.resolveTarget(task('new', { kind: 'new', create: {} })), /deleting or deleted/)
  assert.deepEqual(host.stats, { activated: 0, created: 0, committed: 0, sent: 0 })
})

test('runtime guards receipt activation and late send, but ordinary activation still works', async () => {
  const host = runtime()
  host.state.blocked.add('root')
  assert.throws(() => host.activate('root'), /deleting or deleted/)
  await assert.rejects(host.createAgent('root', {}), /deleting or deleted/)
  await assert.rejects(host.send({ id: 'root', followup() { assert.fail('must not send') } }, 'x', []), /deleting or deleted/)
  assert.equal(await host.recoverOutstandingExecution(task('past', { kind: 'new' }, { lastDelivery: { targetSessionId: 'root', messageId: 'old' } })), false)
  assert.equal(host.stats.activated, 0)
  assert.equal((await host.activate('other')).id, 'other')
})

test('late deletion guard prevents recovered receipt inbox mutation after activation', async () => {
  const host = runtime()
  let removed = false, sent = false
  host.resolveAgent = async id => {
    host.state.blocked.add(id)
    return {
      id, status: 'idle',
      inbox: { nextTurn: [{ id: 'old' }], nextStep: [], remove() { removed = true } },
      followup() { sent = true },
    }
  }
  host.tasks = () => []
  await assert.rejects(host.recoverOutstandingExecution(task('past', { kind: 'new' }, { lastDelivery: { targetSessionId: 'root', messageId: 'old' } })), /deleting or deleted/)
  assert.equal(removed, false)
  assert.equal(sent, false)
})
