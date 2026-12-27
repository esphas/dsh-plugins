import './installed-resolver.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, resolve } from 'node:path';
const { Context } = await import('@deepseek-ai/cordis');
const { SessionId, SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session');
const { default: SessionStore } = await import('@deepseek-ai/dsh-session-store');
const { default: SessionData } = await import('@deepseek-ai/dsh-session-data-persisted');
const { remoteMethods } = await import('@deepseek-ai/dsh-typert-protocol');
const runtimePlugin = await import('../runtime-provider.js');
const persistencePlugin = await import('../dist/persistence.js');
const adapted = await import('../dist/schedule.js');
const shipped = await import('@deepseek-ai/dsh-schedule');
const { default: Schedule } = adapted;
for (const name of ['ScheduleInputError', 'ScheduleLogError', 'SourceError']) {
  assert.equal(typeof shipped[name], 'function'); assert.equal(adapted[name], shipped[name], name);
}
const { default: WorkspaceRegistry } = await import('@deepseek-ai/dsh-workspace');
const { default: Host } = await import('../dist/host.js');
const temp = await realpath(tmpdir());
const directory = await mkdtemp(join(temp, 'dsh-delete-host-smoke-'));
const root = new Context();
const life = new AbortController();
const owner = { id: 'fixture-owner', ctx: root, principal: { kind: 'owner' }, signal: life.signal, interactions: 'none', async dispose() { life.abort(); } };
try {
  await root.plugin(runtimePlugin, { stateRoot: join(directory, 'journal') });
  const runtime = root.sessionDeletionRuntime;
  let stopCapability = runtime.registerCapability('agentLoop', {});
  root.provide('agentLoop', {});
  root.provide('agents', { get() {}, list() { return []; } });
  root.provide('subagents', { async drainDescendants() { throw new Error('Cold fixture must not activate Agents'); } });
  await root.plugin(SessionStore);
  await root.plugin(SessionData);
  for (const [pkg, config] of [
    ['dsh-storage', undefined], ['dsh-storage-json', { root: join(directory, 'kv') }],
    ['dsh-storage-domain', { backend: 'json' }], ['dsh-typert-registry', undefined],
    ['dsh-api-remote-access', undefined], ['dsh-api-gateway', {}],
  ]) {
    const module = await import(`@deepseek-ai/${pkg}`);
    await root.plugin(module.default ?? module, config);
  }
  await root.plugin(persistencePlugin, { root: join(directory, 'sessions'), compression: 'none' });
  const id = SessionId('cold-fixture');
  const header = { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false, cwd: directory };
  const handle = await root.sessionPersistence.create(header); await handle.flush(); await handle.close();
  await root.plugin(WorkspaceRegistry);
  const workspace = await root.workspaceRegistry.create(directory);
  if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id);
  await root.workspaceRegistry.pinSession(id);
  assert.ok(workspace.sessionIds.includes(id));
  const stops = [], removed = [];
  root.on('workspace/session-stop', ({ sessionIds }) => { stops.push([...sessionIds]); });
  root.on('workspace/session-deleted', ({ sessionIds }) => { removed.push([...sessionIds]); });
  assert.equal(root.sessionPersistence.capabilities().delete, false);
  await assert.rejects(root.sessionPersistence.reserveDeletion(id), /Native deletion disabled/);
  await assert.rejects(root.workspaceRegistry.deleteSession(id), { name: 'WorkspaceSessionDeleteUnsupportedError' });
  await root.plugin(Schedule);
  await root.plugin(Host);
  assert.ok(root.typert.getPackage('dsh-session-delete'));
  assert.ok(root.typert.getPackage('@deepseek-ai/dsh-schedule'));
  assert.deepEqual(remoteMethods(root.sessionDeletion).map(item => item.method), ['status', 'delete', 'enqueue', 'dismiss', 'follow']);
  const invoke = (method, args, peer = owner) => root.typertGateway.invoke({ namespace: 'sessionDeletion', method, args, peer });
  await assert.rejects(root.sessionDeletion.delete({ sessionId: id }, new AbortController().signal), /Only the Host owner/);
  await assert.rejects(invoke('delete', { request: { sessionId: id } }, { ...owner, id: 'guest', principal: { kind: 'fixture-guest' } }));
  await assert.rejects(invoke('delete', { request: { sessionId: id, directory: directory } }));
  await assert.rejects(invoke('enqueue', { request: { sessionId: id } }, { ...owner, id: 'other', principal: { kind: 'fixture-guest' } }));
  await assert.rejects(invoke('enqueue', { request: { sessionId: id, createdAt: header.createdAt } }));
  await assert.rejects(invoke('dismiss', { request: { sessionId: id, operationId: 'fake' } }, { ...owner, id: 'other', principal: { kind: 'fixture-guest' } }));
  assert.ok(await root.sessionPersistence.stat(id));
  const streamAbort = new AbortController();
  const stream = await root.typertGateway.stream({ namespace: 'sessionDeletion', method: 'follow', args: {}, peer: owner, signal: streamAbort.signal });
  const iterator = stream[Symbol.asyncIterator]();
  const until = async predicate => {
    const timeout = setTimeout(() => streamAbort.abort(), 10000);
    try {
      for (;;) {
        const { done, value } = await iterator.next();
        assert.equal(done, false, 'timed out waiting for queue baseline');
        if (predicate(value)) return value;
      }
    } finally { clearTimeout(timeout); }
  };
  assert.equal((await iterator.next()).value.ready, true);
  const statusBefore = structuredClone(runtime.journal.data);
  assert.equal((await invoke('status', {})).ready, true);
  await assert.rejects(invoke('status', {}, { ...owner, id: 'status-guest', principal: { kind: 'fixture-guest' } }));
  stopCapability();
  assert.equal((await invoke('status', {})).unavailableCode, 'lifecycle-unavailable');
  const unready = (await iterator.next()).value;
  assert.equal(unready.ready, false); assert.equal(unready.unavailableCode, 'lifecycle-unavailable');
  stopCapability = runtime.registerCapability('agentLoop', {});
  assert.equal((await iterator.next()).value.ready, true, 'existing follow wakes after capability recovery');
  assert.deepEqual(runtime.journal.data, statusBefore, 'status must not mutate deletion journal');
  assert.equal((await invoke('status', {})).ready, true);
  const task = await root.schedule.create({ title: 'Temporary smoke reminder', prompt: 'Never delivered: temporary fixture',
    timing: { kind: 'after', after_seconds: 3600 }, target: { kind: 'session', sessionId: id } });
  const before = await root.schedule.catalog();
  const refusal = await invoke('delete', { request: { sessionId: id } });
  assert.equal(refusal.ok, false); assert.equal(refusal.code, 'scheduled');
  assert.deepEqual(refusal.blockers.map(item => item.id), [task.id]);
  assert.deepEqual(await root.schedule.catalog(), before);
  assert.ok(root.workspaceRegistry.pinnedSessionIds.includes(id));
  assert.ok(workspace.sessionIds.includes(id));
  assert.ok(await root.sessionPersistence.stat(id));
  const rejected = await until(frame => frame.jobs.some(job => job.sessionId === id && job.phase === 'rejected'));
  assert.equal(rejected.jobs[0].blockers[0].id, task.id);
  assert.ok((await invoke('dismiss', { request: { sessionId: id, operationId: rejected.jobs[0].operationId } })).ok);
  assert.deepEqual((await invoke('status', {})).jobs, []);
  await root.schedule.edit({ id: task.id, action: 'delete' });
  assert.deepEqual(stops, []);
  const result = await invoke('enqueue', { request: { sessionId: id } });
  assert.equal(result.ok, true); assert.equal(result.sessionId, id); assert.ok(result.operationId);
  assert.equal(result.deletedIds, undefined);
  const updated = await until(frame => frame.deletedIds.includes(id) && frame.jobs.length === 0);
  assert.equal(updated.revision, 1);
  assert.equal(await root.sessionPersistence.stat(id), undefined);
  assert.equal(workspace.sessionIds.includes(id), false);
  assert.equal(root.workspaceRegistry.pinnedSessionIds.includes(id), false);
  assert.deepEqual(stops, [[id]]);
  assert.deepEqual(removed, [[id]]);
  await assert.rejects(root.workspaceRegistry.pinSession(id), { name: 'WorkspaceUnknownSessionError' });
  assert.deepEqual(await invoke('delete', { request: { sessionId: id } }), { ok: true, deletedIds: [id], revision: updated.revision });
  const disk = JSON.parse(await readFile(join(directory, 'journal', 'journal.json'), 'utf8'));
  assert.ok(disk.deletedIds.includes(id)); assert.deepEqual(disk.operations, []);
  await assert.rejects(root.sessionPersistence.create(header));
  // Stall only the first scan, not the real queue, Gateway, worker or locks.
  // All later submissions must be durable before that scan is released.
  const roots = Array.from({ length: 9 }, (_, i) => SessionId(`batch-${i}`));
  for (const sessionId of roots) {
    const session = await root.sessionPersistence.create({ ...header, id: sessionId });
    await session.flush(); await session.close();
  }
  const persistence = root.sessionPersistence;
  const original = persistence.listDeletionHeaders;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let scans = 0;
  persistence.listDeletionHeaders = async function () {
    if (++scans === 1) { entered.resolve(); await resume.promise; }
    return original.call(this);
  };
  const timeout = setTimeout(() => { entered.reject(new Error('scan did not start')); resume.resolve(); }, 12000);
  try {
    const enqueue = sessionId => invoke('enqueue', { request: { sessionId } });
    const first = await enqueue(roots[0]);
    assert.ok(first.ok);
    await entered.promise;
    assert.equal((await enqueue(roots[0])).operationId, first.operationId);
    const accepted = await Promise.all(roots.slice(1).map(enqueue));
    assert.ok(accepted.every(item => item.ok));
    const pending = await invoke('status', {});
    assert.equal(pending.jobs.length, roots.length);
    assert.equal(pending.jobs.filter(job => job.phase === 'checking').length, 1);
    assert.equal(scans, 1);
    resume.resolve();
    await until(frame => roots.every(rootId => frame.deletedIds.includes(rootId)));
    assert.equal(scans, 5, 'one single (2) plus eight batched (3), including the published-fence check');
    for (const sessionId of roots) assert.equal(await persistence.stat(sessionId), undefined);
    console.log('PASS: asynchronous Gateway receipts during a stalled scan, 9 roots in 2 batches with 5 strict inventory calls.');
  } finally {
    clearTimeout(timeout); resume.resolve(); persistence.listDeletionHeaders = original;
  }
  streamAbort.abort(); await iterator.return?.();
  console.log('PASS: real Host/Gateway codecs and owner authorization, real read-only schedule barrier, native deletion journal, follow reconciliation, and tombstone admission.');
} finally {
  life.abort();
  await root.fiber.dispose();
  const target = resolve(directory);
  assert.ok(basename(target).startsWith('dsh-delete-host-smoke-') && resolve(target, '..') === temp);
  await rm(target, { recursive: true, force: true });
}
