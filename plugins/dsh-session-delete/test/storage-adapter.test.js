import test from 'node:test'
import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import { scheduler } from 'node:timers/promises'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, basename, isAbsolute } from 'node:path'
import { patchPersistence } from '../adapters/persistence.js'
import * as maintenance from '../storage-maintenance.js'

// Minimal host double uses every exact source anchor. The production build additionally patches the installed source.
const source = `import { dirname, join, resolve } from 'node:path'
class JsonlSessionPersistence {
  constructor(ctx, root, tracker) {
    this.ctx = ctx
    this.root = root
    this.tracker = tracker
    this.compression = 'none'
    this.listLimit = task => task()
    this.listedHeaders = new Map()
    this.coldLogMemo = new Map()
    this.migrationPreparations = new Map()
    this.assertUsableRoot()
  }
  assertUsableRoot() {}
  async listCheckedGenerations() {
    return (this.testGenerations ?? []).map(item => ({ ...item, sourcePath: item.path ?? join(this.root, '_no-cwd', 'fixture', 'session.v4.jsonl') }))
  }
  async readGenerationHeader(selected) {
    if (selected.error) throw selected.error
    if (selected.absent) return undefined
    const header = JSON.parse(await this.readFirstLine(selected.sourcePath))
    if (selected.sourceVersion !== undefined && header.version !== selected.sourceVersion) throw new Error('generation version mismatch')
    if (header.version > SESSION_FORMAT_VERSION) throw new Error('unsupported header')
    return { header: { ...header, version: SESSION_FORMAT_VERSION } }
  }
  async readFirstLine(path) { return (await readFile(path, 'utf8')).split('\\n')[0] }
  async readFirstZstdLine(path) { throw new Error('compression decoder stub must not be called by raw tests') }
  // --- SessionPersistence service API ---
  /**
   * Report the optional operations this backend supports.
   */
  capabilities() { return { delete: true } }
  async reserveDeletion() { throw new Error('unguarded') }
  /**
   * Remove one deletion residue directory.
   */
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    const snapshot = materializeCreateHeader(header)
    const source = options?.parentSource
    const inheritedEventCount = 0
    await this.beforeCreate?.()
    this.tracker.registerCreated(snapshot, inheritedEventCount)
    return this.tracker.adopt(makeHandle(snapshot.id))
  }
  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    if (access === 'read') return { readOnly: true }
    this.tracker.claimWrite(id)
    let lease: SessionWriteLease | undefined
    try {
      await this.beforeOpen?.()
      return this.tracker.adopt(makeHandle(id))
    } catch (error) {
      this.tracker.releaseClaim(id)
      throw error
    }
  }
}
export const name = 'session-persistence-jsonl'
`

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function host(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-delete-adapter-test-'))
  t.after(async () => {
    assert.equal(dirname(resolve(base)), resolve(tmpdir()))
    assert.ok(basename(base).startsWith('dsh-delete-adapter-test-'))
    await rm(base, { recursive: true, force: true })
  })
  const root = join(base, 'sessions')
  const id = 'fixture'
  const directory = join(root, '_no-cwd', id)
  await mkdir(directory, { recursive: true })
  const header = { id, version: 4, createdAt: 1, isSeeded: false }
  const effects = []
  const claims = new Set()
  const handles = new Map()
  const pendingHeaders = new Map()
  let acquired = 0, released = 0, adopted = 0
  const blocked = new Set()
  const runtime = {
    assertTargetAvailable(id) { if (blocked.has(id)) throw new Error('target deleting') },
    async runPersistence(id, operation, options) {
      this.assertTargetAvailable(id)
      if (options?.parentId !== undefined) this.assertTargetAvailable(options.parentId)
      const handle = await operation()
      if (blocked.has(id)) { await handle.close(); throw new Error('target deleting') }
      return handle
    },
  }
  const ctx = { get: key => key === 'sessionDeletionRuntime' ? runtime : undefined,
    effect: callback => { effects.push(callback()) } }
  const tracker = {
    claimWrite(id) { if (claims.has(id)) throw new Error('already owned'); claims.add(id) },
    releaseClaim(id) { claims.delete(id) },
    registerCreated(header) { this.claimWrite(header.id) },
    pendingOf(id) { return pendingHeaders.get(id) },
    pendingEntries() { return pendingHeaders.entries() },
    adopt(handle) { adopted++; handles.set(handle.id, handle); return handle },
  }
  const makeHandle = id => ({ id, async close() { claims.delete(id); handles.delete(id) } })
  const deps = {
    ...maintenance, dirname, isAbsolute, join, resolve, readFile, scheduler,
    settleLimited: (limit, items, run) => Promise.allSettled(items.map(item => limit(() => run(item)))),
    materializeCreateHeader: value => ({ ...value }),
    SESSION_FORMAT_VERSION: 4,
    generationLogFilename: version => `session.v${version}.jsonl`,
    parseGenerationLogFilename: (name, compression) => name.endsWith('.zstd') === (compression === 'zstd')
      ? maintenance.classifySessionArtifact(name)?.version : undefined,
    SessionWriteLease: { async acquire(directory) {
      if (options.failLease) throw new Error('foreign writer')
      await mkdir(directory, { recursive: true })
      acquired++
      if (options.acquireBarrier) await options.acquireBarrier.promise
      return { async release() { released++ } }
    } },
    encodeSegment: id => { assert.match(id, /^[a-zA-Z0-9_-]+$/u); return id },
    assertStoredId: (id, header) => { if (id !== header.id) throw new Error('header id mismatch') },
    sessionDir: (root, cwd, id) => join(root, cwd === undefined ? '_no-cwd' : `--${cwd.replaceAll('/', '-')}--`, id),
    SessionPersistenceNotFoundError: class extends Error {},
    SessionPersistenceCorruptionError: class extends Error {},
    makeHandle,
  }
  const patched = patchPersistence(source).replace(/^import[^\n]*\n/gmu, '').replace(/^export /gmu, '')
  const js = stripTypeScriptTypes(patched, { mode: 'transform' })
  const Provider = new Function(...Object.keys(deps), `${js}\nreturn JsonlSessionPersistence`)(...Object.values(deps))
  const service = new Provider(ctx, root, tracker)
  return { service, root, directory, header, id, blocked, claims, pendingHeaders, effects, counts: () => ({ acquired, released, adopted }) }
}

test('patches and parses the staged original JSONL source', async t => {
  let upstream
  try {
    upstream = await readFile(new URL('../.build/original/dsh-session-persistence-jsonl/src/index.ts', import.meta.url), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') { t.skip('run the build preparation to stage the pinned upstream source'); return }
    throw error
  }
  const patched = patchPersistence(upstream)
  const parsed = stripTypeScriptTypes(patched, { mode: 'transform' })
  assert.match(parsed, /acquireDeletionOwned/)
  assert.match(parsed, /async getDeletionHeader\(id\)/)
  assert.match(parsed, /async listDeletionHeaders\(\)/)
  assert.match(parsed, /SessionWriteLease.acquire\(directory, id\)/)
  assert.match(parsed, /this\.listCheckedGenerations\(\)/)
  assert.match(parsed, /this\.listedHeaders\.delete\(path\)/)
  assert.match(parsed, /const source = options\?\.parentSource/)
  assert.match(parsed, /this\.forkPrefix\(forkSource\.sessionId, forkSource\.endSeq/)
  assert.equal((parsed.match(/materializeCreateHeader\(header\)/g) ?? []).length, 1)
  const start = patched.indexOf('  private async acquireDeletionOwned(')
  const end = patched.indexOf('  private deletionRuntime()', start)
  assert.doesNotMatch(patched.slice(start, end), /requireStoredLog|tracker\.adopt|\.append\(/)
})

test('submission reads a detached pending identity or only its selected generation, never a corpus revision', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v3.jsonl')
  await writeFile(path, JSON.stringify({ ...h.header, version: 3 }) + '\ninvalid body')
  h.service.listCheckedGenerations = h.service.stat = () => assert.fail('submission performed a global lookup')
  h.service.findLog = async id => id === h.id ? { sourcePath: path, sourceVersion: 3 } : undefined
  h.pendingHeaders.set(h.id, { header: { ...h.header, createdAt: 42 } })
  const queued = await h.service.getDeletionHeader(h.id)
  assert.equal(queued.createdAt, 42)
  assert.notEqual(queued, h.pendingHeaders.get(h.id).header)
  h.pendingHeaders.clear()
  assert.deepEqual(await h.service.getDeletionHeader(h.id), h.header)
  assert.equal(await h.service.getDeletionHeader('missing'), undefined)
  await writeFile(path, 'malformed')
  await assert.rejects(h.service.getDeletionHeader(h.id))
  assert.deepEqual(h.counts(), { acquired: 0, released: 0, adopted: 0 })
})

test('strict deletion inventory includes disk and pending headers without parsing broken bodies', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v4.jsonl')
  await writeFile(path, JSON.stringify(h.header) + '\ncorrupt event body')
  h.service.testGenerations = [{ path }]
  const child = { ...h.header, id: 'child', origin: 'subagent', parentSession: h.id }
  h.pendingHeaders.set(child.id, { header: child })
  h.pendingHeaders.set(h.id, { header: h.header })
  assert.deepEqual(await h.service.listDeletionHeaders(), [h.header, child])
  assert.deepEqual(h.counts(), { acquired: 0, released: 0, adopted: 0 })
})

test('strict inventory refuses undefined, unsupported and corrupt headers instead of skipping descendants', async t => {
  const h = await host(t)
  h.service.testGenerations = [{ absent: true }]
  await assert.rejects(h.service.listDeletionHeaders(), /unreadable or missing header/)
  for (const reason of ['unsupported header', 'corrupt compressed header']) {
    const error = new Error(reason)
    h.service.testGenerations = [{ error }]
    await assert.rejects(h.service.listDeletionHeaders(), value => value === error)
  }
})

test('strict inventory rejects duplicate stored ids and mismatched pending generation identities', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v4.jsonl')
  await writeFile(path, JSON.stringify(h.header))
  h.service.testGenerations = [{ path }, { path }]
  await assert.rejects(h.service.listDeletionHeaders(), /duplicate session id/)
  h.service.testGenerations = [{ path }]
  h.pendingHeaders.set(h.id, { header: { ...h.header, createdAt: 12345 } })
  await assert.rejects(h.service.listDeletionHeaders(), /identities disagree/)
})

test('strict inventory rejects canonical log directories omitted by the configured backend', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'session.v4.jsonl.zstd'), 'unparsed opposite compression')
  h.service.testGenerations = []
  await assert.rejects(h.service.listDeletionHeaders(), /log directory omitted by the backend/)
  assert.equal(await readFile(join(h.directory, 'session.v4.jsonl.zstd'), 'utf8'), 'unparsed opposite compression')
})

test('strict inventory ignores unrelated ordinary files rather than treating them as sessions', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'notes.txt'), 'not a log')
  assert.deepEqual(await h.service.listDeletionHeaders(), [])
})

test('strict inventory takes pending snapshot before asynchronous materialization scan', async t => {
  const h = await host(t)
  h.pendingHeaders.set(h.id, { header: h.header })
  h.service.listCheckedGenerations = async () => { h.pendingHeaders.delete(h.id); return [] }
  assert.deepEqual(await h.service.listDeletionHeaders(), [h.header])
})

test('inventory reads bounded header batches through the shared limiter and settles the first failure in order', async t => {
  const h = await host(t)
  h.service.testGenerations = Array.from({ length: 70 }, (_, index) => ({ index }))
  let active = 0, peak = 0, calls = 0
  h.service.listLimit = async task => {
    calls++
    peak = Math.max(peak, ++active)
    try { return await task() } finally { active-- }
  }
  h.service.readGenerationHeader = async ({ index }) => ({ header: { ...h.header, id: String(index) } })
  const headers = await h.service.listDeletionHeaders()
  assert.deepEqual(headers.map(h => h.id), h.service.testGenerations.map(({ index }) => String(index)))
  assert.equal(calls, 70)
  assert.ok(peak > 1 && peak <= 4)
  calls = 0
  h.service.readGenerationHeader = async ({ index }) => {
    if (index === 0) await scheduler.yield()
    throw new Error(`failure-${index}`)
  }
  await assert.rejects(h.service.listDeletionHeaders(), /failure-0/)
  assert.equal(active, 0)
  assert.ok(calls <= 4)
})

test('source adapter fails closed on missing/duplicated audited anchors', () => {
  assert.throws(() => patchPersistence(''), /source drift/)
  assert.throws(() => patchPersistence(source + "\nexport const name = 'session-persistence-jsonl'"), /source drift/)
  const result = patchPersistence(source)
  assert.match(result, /export const inject = \['sessionDeletionRuntime'\]/)
  assert.match(result, /runPersistence\(snapshot\.id/)
  assert.match(result, /snapshot\.origin === 'subagent' \? snapshot\.parentSession : undefined/)
  assert.throws(() => patchPersistence(source.replace('options?.parentSource', '[]')), /source drift/)
  assert.match(result, /if \(access === 'write'\).*runPersistence/)
  assert.throws(() => patchPersistence(result), /source drift/)
})

test('maintenance uses separate claim/lease, no live route, reads headers only despite corrupt body', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'session.v4.jsonl'), JSON.stringify(h.header) + '\nnot JSON at all\n')
  await writeFile(join(h.directory, 'session.v1.jsonl'), JSON.stringify({ ...h.header, version: 1 }) + '\nbroken old body')
  h.service.coldLogMemo.set(h.id, 'old log')
  const lease = await h.service.acquireDeletion(h.id, h.header)
  assert.equal(lease.directory, h.directory)
  assert.equal(h.claims.has(h.id), true)
  assert.deepEqual(h.counts(), { acquired: 1, released: 0, adopted: 0 })
  assert.equal(h.service.coldLogMemo.size, 0)
  assert.equal((await readdir(h.directory)).length, 2)
  await lease.deleteFiles()
  await lease.deleteFiles()
  await lease.release()
  await lease.release()
  assert.equal(h.claims.size, 0)
  assert.deepEqual(h.counts(), { acquired: 1, released: 1, adopted: 0 })
  await assert.rejects(lease.deleteFiles(), /released/)
  assert.deepEqual(await readdir(h.directory), [])
})

test('can acquire without hint from safe directory using a historical header without body migration', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'session.v3.jsonl'), JSON.stringify({ ...h.header, version: 3 }) + '\nunknown vocabulary')
  const lease = await h.service.acquireDeletion(h.id)
  await lease.deleteFiles()
  await lease.release()
  assert.equal(h.claims.size, 0)
})

test('without a hint, a future generation cannot establish deletion ownership', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v90.jsonl')
  const contents = JSON.stringify({ ...h.header, version: 90 }) + '\nunknown vocabulary'
  await writeFile(path, contents)
  await assert.rejects(h.service.acquireDeletion(h.id), /unsupported header/)
  assert.equal(await readFile(path, 'utf8'), contents)
  assert.equal(h.claims.size, 0)
})

test('lease contention releases local claim and leaves files unchanged', async t => {
  const h = await host(t, { failLease: true })
  await writeFile(join(h.directory, 'session.v4.jsonl'), JSON.stringify(h.header))
  await assert.rejects(h.service.acquireDeletion(h.id, h.header), /foreign writer/)
  assert.equal(h.claims.size, 0)
  assert.equal((await readdir(h.directory)).length, 1)
})

test('header identity mismatch releases kernel/local ownership without deleting', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'session.v4.jsonl'), JSON.stringify({ ...h.header, id: 'other' }))
  await assert.rejects(h.service.acquireDeletion(h.id, h.header), /header/)
  assert.equal(h.claims.size, 0)
  assert.deepEqual(h.counts(), { acquired: 1, released: 1, adopted: 0 })
  assert.equal((await readdir(h.directory)).length, 1)
})

test('recovery refuses a recreated id with different createdAt and releases every ownership claim', async t => {
  const h = await host(t)
  const replacement = JSON.stringify({ ...h.header, createdAt: h.header.createdAt + 1000 }) + '\nnew conversation'
  await writeFile(join(h.directory, 'session.v4.jsonl'), replacement)
  await assert.rejects(h.service.acquireDeletion(h.id, h.header), /identity changed.*createdAt/)
  assert.equal(h.claims.size, 0)
  assert.deepEqual(h.counts(), { acquired: 1, released: 1, adopted: 0 })
  assert.equal(await readFile(join(h.directory, 'session.v4.jsonl'), 'utf8'), replacement)
})

test('rechecks createdAt immediately before deletion, even for a previously verified directory', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v4.jsonl')
  await writeFile(path, JSON.stringify(h.header) + '\nold body')
  const lease = await h.service.acquireDeletion(h.id, h.header)
  const replacement = JSON.stringify({ ...h.header, createdAt: 999 }) + '\nnew body'
  await writeFile(path, replacement)
  try {
    await assert.rejects(lease.deleteFiles(), /identity changed.*createdAt/)
    assert.equal(await readFile(path, 'utf8'), replacement)
  } finally { await lease.release() }
  assert.equal(h.claims.size, 0)
})

test('without a hint, all generations must still describe the same creation identity', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'session.v4.jsonl'), JSON.stringify(h.header))
  await writeFile(join(h.directory, 'session.v1.jsonl'), JSON.stringify({ ...h.header, version: 1, createdAt: 888 }))
  await assert.rejects(h.service.acquireDeletion(h.id), /identity changed.*createdAt/)
  assert.equal(h.claims.size, 0)
  assert.equal((await readdir(h.directory)).length, 2)
})

test('an older generation cannot silently replace a current independent fork with a child or vice versa', async t => {
  const h = await host(t)
  const parentSession = 'owner'
  const child = { ...h.header, origin: 'subagent', parentSession }
  await writeFile(join(h.directory, 'session.v4.jsonl'), JSON.stringify(child))
  for (const older of [{ ...h.header, parentSession }, { ...child, parentSession: 'other-owner' }]) {
    await writeFile(join(h.directory, 'session.v3.jsonl'), JSON.stringify({ ...older, version: 3 }))
    await assert.rejects(h.service.acquireDeletion(h.id, child), /ownership/)
    assert.equal(h.claims.size, 0)
    assert.equal((await readdir(h.directory)).length, 2)
  }
})

test('recovery refuses a future, mismatched or differently encoded generation without unlinking anything', async t => {
  const h = await host(t)
  const log = join(h.directory, 'session.v4.jsonl')
  await writeFile(log, JSON.stringify(h.header))
  for (const [name, version, reason] of [['session.v999.jsonl', 999, /unsupported/],
    ['session.v3.jsonl', 2, /version/], ['session.v3.jsonl.zstd', 3, /encoding/]]) {
    const path = join(h.directory, name)
    await writeFile(path, JSON.stringify({ ...h.header, version }))
    await assert.rejects(h.service.acquireDeletion(h.id, h.header), reason)
    assert.equal(h.claims.size, 0)
    assert.equal(await readFile(log, 'utf8'), JSON.stringify(h.header))
    assert.equal(dirname(path), h.directory)
    await rm(path)
  }
})

test('listing cache eviction is targeted and repeated after deletion', async t => {
  const h = await host(t)
  const path = join(h.directory, 'session.v4.jsonl')
  const other = join(h.root, '_no-cwd', 'other', 'session.v4.jsonl')
  await writeFile(path, JSON.stringify(h.header))
  h.service.listedHeaders.set(path, { metadata: { header: h.header } })
  h.service.listedHeaders.set(other, { metadata: { header: { id: 'other' } } })
  const lease = await h.service.acquireDeletion(h.id, h.header)
  assert.deepEqual([...h.service.listedHeaders.keys()], [other])
  h.service.listedHeaders.set(path, { metadata: undefined })
  try { await lease.deleteFiles() } finally { await lease.release() }
  assert.deepEqual([...h.service.listedHeaders.keys()], [other])
})

test('refuses an invalid generation hint before claiming ownership', async t => {
  const h = await host(t)
  for (const createdAt of [undefined, -1, 0.5, NaN]) {
    await assert.rejects(h.service.acquireDeletion(h.id, { ...h.header, createdAt }), /createdAt/)
    assert.equal(h.claims.size, 0)
  }
  assert.equal(h.counts().acquired, 0)
})

test('refuses existing writer without dropping its ownership', async t => {
  const h = await host(t)
  h.claims.add(h.id)
  await assert.rejects(h.service.acquireDeletion(h.id, h.header), /already owned/)
  assert.equal(h.claims.has(h.id), true)
  assert.equal(h.counts().acquired, 0)
})

test('pre-materialized session hint permits idempotent empty deletion; mismatched hint is rejected', async t => {
  const h = await host(t)
  await assert.rejects(h.service.acquireDeletion(h.id, { ...h.header, id: 'other' }), /mismatch/)
  const lease = await h.service.acquireDeletion(h.id, h.header)
  await lease.deleteFiles()
  await lease.release()
  assert.equal(h.claims.size, 0)
})

test('absent late-startup id without a hint returns a safe no-op and preserves ownership until release', async t => {
  const h = await host(t)
  const lease = await h.service.acquireDeletion(h.id)
  assert.equal(lease.directory, undefined)
  assert.equal(h.claims.has(h.id), true)
  await lease.deleteFiles()
  await lease.release()
  assert.equal(h.claims.size, 0)
  assert.deepEqual(h.counts(), { acquired: 0, released: 0, adopted: 0 })
})

test('unknown-only existing directory without a hint is not misclassified as absent', async t => {
  const h = await host(t)
  await writeFile(join(h.directory, 'unknown.data'), 'preserve')
  await assert.rejects(h.service.acquireDeletion(h.id), /no identifiable header/)
  assert.equal(h.claims.size, 0)
  assert.equal(await readFile(join(h.directory, 'unknown.data'), 'utf8'), 'preserve')
})

test('deleting target cannot create/open-write; read still works', async t => {
  const h = await host(t)
  h.blocked.add(h.id)
  await assert.rejects(h.service.create(h.header), /deleting/)
  await assert.rejects(h.service.open(h.id, 'write'), /deleting/)
  assert.deepEqual(await h.service.open(h.id, 'read'), { readOnly: true })
  assert.equal(h.counts().adopted, 0)
})

test('the parent fence admits independent forks, side and rewind but not pre-Agent owned child creation', async t => {
  const h = await host(t)
  h.blocked.add('parent')
  const options = { parentSource: { events: [] } }
  const header = { ...h.header, parentSession: 'parent' }
  await assert.rejects(h.service.create({ ...header, origin: 'subagent' }, options), /deleting/)
  assert.equal(h.claims.size, 0)
  for (const origin of [undefined, 'side', 'rewind']) {
    const handle = await h.service.create({ ...header, origin }, options)
    await handle.close()
  }
  assert.equal(h.counts().adopted, 3)
})

test('lazy create already in flight rechecks gate before registering a writer', async t => {
  const h = await host(t)
  const barrier = deferred()
  h.service.beforeCreate = () => barrier.promise
  const pending = h.service.create(h.header)
  h.blocked.add(h.id)
  barrier.resolve()
  await assert.rejects(pending, /deleting/)
  assert.equal(h.claims.size, 0)
  assert.equal(h.counts().adopted, 0)
})

test('open already admitted is closed by shared runtime if deletion began before return', async t => {
  const h = await host(t)
  const barrier = deferred()
  h.service.beforeOpen = () => barrier.promise
  const pending = h.service.open(h.id, 'write')
  h.blocked.add(h.id)
  barrier.resolve()
  await assert.rejects(pending, /deleting/)
  assert.equal(h.claims.size, 0)
})

test('maintenance aborts/settles an existing migration preparation and clears memo', async t => {
  const h = await host(t)
  const controller = new AbortController()
  const promise = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }))
  h.service.migrationPreparations.set(h.id, { controller, promise })
  const lease = await h.service.acquireDeletion(h.id, h.header)
  assert.equal(controller.signal.aborted, true)
  assert.equal(h.service.migrationPreparations.size, 0)
  await lease.release()
})

test('provider teardown waits for in-flight acquisition and releases its late lease', async t => {
  const barrier = deferred()
  const h = await host(t, { acquireBarrier: barrier })
  const pending = h.service.acquireDeletion(h.id, h.header)
  // Observe rejection immediately, before deliberately racing provider teardown.
  const rejected = assert.rejects(pending, /closing/)
  const disposal = h.effects[0]()
  barrier.resolve()
  await Promise.all([rejected, disposal])
  assert.equal(h.claims.size, 0)
  assert.equal(h.counts().acquired, h.counts().released)
  await assert.rejects(h.service.acquireDeletion(h.id, h.header), /closing/)
})
