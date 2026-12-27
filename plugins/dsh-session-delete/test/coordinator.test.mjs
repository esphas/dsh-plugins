import test from 'node:test';
import assert from 'node:assert/strict';
import { DeletionRuntime } from '../runtime.js';
import { DeletionCoordinator } from '../coordinator.js';

function fixture(options = {}) {
  const header = (id, extra = {}) => ({ id, version: 4, createdAt: 1, isSeeded: false, cwd: '/tmp/project', ...extra });
  const stored = new Map([
    ['root', header('root')], ['child', header('child', { origin: 'subagent', parentSession: 'root' })],
    ['grand', header('grand', { origin: 'subagent', parentSession: 'child' })],
    ['fork', header('fork', { parentSession: 'root', isSeeded: true })],
  ]);
  const runtime = new DeletionRuntime();
  runtime.registerCapability('agentLoop', {});
  const agents = new Map();
  const liveSessions = new Map();
  const sessions = { get: id => liveSessions.get(id), list: () => [...liveSessions.values()] };
  const events = [];
  const journal = {
    data: { revision: 0, deletedIds: [], operations: [] },
    async lock() { events.push('journal-lock'); return { async release() { events.push('journal-release'); } }; },
    operation(id) { return this.data.operations.find(op => op.rootId === id); },
    async put(op) { this.data.operations = [structuredClone(op)]; events.push(`phase:${op.phase}`); },
    async finish(id, ids) { this.data.deletedIds.push(...ids); this.data.operations = []; return ++this.data.revision; },
  };
  const schedule = { async checkSessionDeletion(ids, onClear) { const blockers = options.blockers ?? []; if (!blockers.length) onClear?.(); return blockers; } };
  const persistence = {
    async listDeletionHeaders() { return [...stored.values()]; },
    async acquireDeletion(id, hint) {
      events.push(`lock:${id}`);
      if (options.lockFailure === id) throw new Error('writer held');
      if (stored.has(id) && hint && stored.get(id).createdAt !== hint.createdAt) throw new Error('identity changed');
      return { directory: id, async deleteFiles() {
        events.push(`delete:${id}`);
        if (options.deleteFailure === id) throw new Error('unlink failed');
        stored.delete(id);
      }, async release() { events.push(`release:${id}`); } };
    },
  };
  const workspaces = {
    async stopDeletionSet(root, ids) {
      assert.equal(ids[0], root);
      events.push(`stop:${root}`);
      if (options.stopFailure) throw new Error('stop timed out');
    },
    enqueueOperation: action => action(),
    async forgetDeletedSessions(ids) {
      if (options.cleanupFailure) throw new Error('workspace unavailable');
      return { gone: ids, remaining: options.remaining ?? [] };
    },
    announceDeletion(ids) { events.push(`gone:${ids[0]}`); },
  };
  const subagents = { async drainDescendants() { events.push('drain-tree'); } };
  const coordinator = new DeletionCoordinator({ runtime, journal, persistence, agents, sessions, subagents, schedule, workspaces,
    publish: event => events.push(`published:${event.revision}`), cleanupCache: async () => {}, logger: { warn() {} } });
  function attach(id) {
    const session = { id, header: stored.get(id) };
    const agent = { id, session };
    agents.set(id, agent); liveSessions.set(id, session);
    runtime.trackHandle({ agent, async dispose() { events.push(`close:${id}`); agents.delete(id); liveSessions.delete(id); runtime.forgetHandle(agent); } });
    return agent;
  }
  return { runtime, journal, persistence, agents, sessions, schedule, stored, events, coordinator, attach, options };
}

test('deletes root and owned cold descendants, preserving independent fork', async () => {
  const f = fixture(); f.attach('root'); f.attach('child');
  const result = await f.coordinator.delete('root');
  assert.equal(result.ok, true);
  assert.deepEqual(new Set(result.deletedIds), new Set(['root', 'child', 'grand']));
  assert.deepEqual([...f.stored.keys()], ['fork']);
  const firstDelete = f.events.findIndex(item => item.startsWith('delete:'));
  assert.ok(f.events.indexOf('close:root') < firstDelete);
  assert.ok(f.events.indexOf('stop:root') >= 0 && f.events.indexOf('stop:root') < f.events.indexOf('close:root'));
  assert.ok(f.events.indexOf('close:child') < firstDelete);
  assert.equal(f.events.slice(0, firstDelete).filter(item => item.startsWith('lock:')).length, 3);
  assert.throws(() => f.runtime.assertTargetAvailable('root'));
});

test('Workspace stop timeout preserves storage; remaining members prevent commit and announcement', async () => {
  const f = fixture({ stopFailure: true });
  await assert.rejects(f.coordinator.delete('root'), /stop timed out/);
  assert.equal(f.journal.operation('root').phase, 'closing');
  assert.equal(f.events.some(item => item.startsWith('lock:')), false);
  f.options.stopFailure = false;
  f.options.remaining = ['child'];
  await assert.rejects(f.coordinator.delete('root'), error => error.code === 'identity-changed');
  assert.equal(f.journal.operation('root').phase, 'cleanup');
  assert.equal(f.events.includes('gone:root'), false);
  assert.deepEqual(f.journal.data.deletedIds, []);
});

test('schedule blockers leave activity, storage, and journal unchanged', async () => {
  const f = fixture({ blockers: [{ id: 'task', title: 'Reminder' }] }); f.attach('root');
  await assert.rejects(f.coordinator.delete('root'), error => error.code === 'scheduled');
  assert.ok(f.agents.has('root'));
  assert.equal(f.events.some(item => /^(close|delete|drain-tree|phase):/.test(item)), false);
  assert.equal(f.journal.data.operations.length, 0);
  assert.doesNotThrow(() => f.runtime.assertTargetAvailable('root'));
});

test('a late data-first child expands the fence before checking its own newly published descendants', async () => {
  const f = fixture(); f.attach('root');
  const child = f.stored.get('child'), grand = f.stored.get('grand');
  f.stored.delete('child'); f.stored.delete('grand');
  let checks = 0;
  f.schedule.checkSessionDeletion = async (ids, fence) => {
    checks++;
    if (ids.includes('grand')) return [{ id: 'reserved', title: 'Late grandchild' }];
    if (!ids.includes('child')) f.stored.set('child', child);
    else f.stored.set('grand', grand);
    fence(); return [];
  };
  await assert.rejects(f.coordinator.delete('root'), error => error.code === 'scheduled');
  assert.equal(checks, 3); assert.ok(f.agents.has('root'));
  assert.equal(f.runtime.blocks.size, 0); assert.equal(f.journal.data.operations.length, 0);
  assert.equal(f.events.some(item => /^(close|delete|drain-tree|phase):/.test(item)), false);
});

test('all locks must succeed before any file deletion', async () => {
  const f = fixture({ lockFailure: 'root' }); f.attach('root');
  await assert.rejects(f.coordinator.delete('root'), /writer held/);
  assert.equal(f.events.some(item => item.startsWith('delete:')), false);
  assert.ok(f.events.includes('release:child'));
  assert.ok(f.events.includes('release:grand'));
  assert.equal(f.journal.operation('root').phase, 'deleting');
});

test('partial file failure resumes the recorded set without losing remaining children', async () => {
  const f = fixture({ deleteFailure: 'grand' });
  await assert.rejects(f.coordinator.delete('root'), /unlink failed/);
  assert.equal(f.stored.has('child'), false);
  assert.ok(f.stored.has('grand'));
  delete f.options.deleteFailure;
  const result = await f.coordinator.delete('root');
  assert.equal(result.ok, true);
  assert.deepEqual([...f.stored.keys()], ['fork']);
  assert.equal(f.journal.data.operations.length, 0);
});

test('cleanup retry revalidates identities and never reports a recreated ID as removed', async () => {
  const f = fixture({ cleanupFailure: true });
  await assert.rejects(f.coordinator.delete('root'), /workspace unavailable/);
  assert.equal(f.journal.operation('root').phase, 'cleanup');
  f.options.cleanupFailure = false;
  f.stored.set('root', { ...f.journal.operation('root').headers.find(h => h.id === 'root'), createdAt: 2 });
  await assert.rejects(f.coordinator.delete('root'), /identity changed/);
  assert.equal(f.stored.get('root').createdAt, 2);
  assert.equal(f.journal.data.deletedIds.length, 0);
});

test('cleanup retry does not silently adopt new descendant IDs into its success receipt', async () => {
  const f = fixture({ cleanupFailure: true });
  await assert.rejects(f.coordinator.delete('root'));
  f.options.cleanupFailure = false;
  f.stored.set('new-child', { id: 'new-child', origin: 'subagent', parentSession: 'root', createdAt: 3 });
  const result = await f.coordinator.delete('root');
  assert.equal(result.deletedIds.includes('new-child'), false);
  assert.ok(f.stored.has('new-child'));
});

test('subagent root is refused before any teardown', async () => {
  const f = fixture();
  await assert.rejects(f.coordinator.delete('child'), error => error.code === 'subagent');
  assert.equal(f.events.some(item => item.startsWith('phase:')), false);
});

test('unmanaged live identity is refused before tree shutdown', async () => {
  const f = fixture(); f.agents.set('root', { id: 'root' });
  await assert.rejects(f.coordinator.delete('root'), error => error.code === 'unmanaged');
  assert.equal(f.events.includes('drain-tree'), false);
});

test('duplicate requests share an operation and completed deletion is idempotent', async () => {
  const f = fixture();
  const first = f.coordinator.delete('root');
  assert.equal(f.coordinator.delete('root'), first);
  await first;
  const deletes = f.events.filter(item => item.startsWith('delete:')).length;
  assert.equal((await f.coordinator.delete('root')).ok, true);
  assert.equal(f.events.filter(item => item.startsWith('delete:')).length, deletes);
});

test('current independent header outranks old confirmed process-local ancestry', async () => {
  const f = fixture();
  f.runtime.parents.set('fork', 'root');
  const result = await f.coordinator.delete('root');
  assert.equal(result.deletedIds.includes('fork'), false);
  assert.ok(f.stored.has('fork'));
  assert.doesNotThrow(() => f.runtime.assertTargetAvailable('fork'));
});

test('a stale edge to an independent fork cannot pull its memory-only descendants into deletion', async () => {
  const f = fixture();
  f.runtime.parents.set('memory-only', 'fork');
  f.runtime.parents.set('fork', 'root');
  const result = await f.coordinator.delete('root');
  assert.deepEqual(new Set(result.deletedIds), new Set(['root', 'child', 'grand']));
  assert.ok(!f.events.includes('lock:memory-only'));
  assert.doesNotThrow(() => f.runtime.assertTargetAvailable('memory-only'));
});

test('a reversed chain of memory and disk children is reached without following a reparented branch', async () => {
  const f = fixture();
  f.runtime.parents.set('moved', 'root');
  f.runtime.parents.set('hidden', 'moved');
  f.stored.set('moved', { ...f.stored.get('child'), id: 'moved', parentSession: 'fork' });
  f.stored.set('last', { ...f.stored.get('grand'), id: 'last', parentSession: 'middle' });
  f.runtime.parents.set('middle', 'grand');
  const result = await f.coordinator.collect('root');
  assert.deepEqual(new Set(result.ids), new Set(['root', 'child', 'grand', 'middle', 'last']));
  assert.equal(f.runtime.parents.get('moved'), 'fork');
});

test('a newly independent header after the first fence aborts before teardown', async () => {
  const f = fixture();
  f.runtime.parents.set('late', 'root');
  f.schedule.checkSessionDeletion = async (ids, fence) => {
    assert.ok(ids.includes('late'));
    fence();
    f.stored.set('late', { ...f.stored.get('fork'), id: 'late' });
    return [];
  };
  await assert.rejects(f.coordinator.delete('root'), { code: 'identity-changed' });
  assert.equal(f.runtime.blocks.size, 0);
  assert.equal(f.events.some(item => /^(close|lock|delete|phase):/.test(item)), false);
});

test('closing recovery refuses a changed creation identity instead of replacing its hint', async () => {
  const f = fixture();
  const recorded = await f.coordinator.collect('root');
  await f.journal.put(recorded);
  f.stored.set('root', { ...f.stored.get('root'), createdAt: 2 });
  await assert.rejects(f.coordinator.delete('root'), error => error.code === 'identity-changed');
  assert.equal(f.events.some(item => item.startsWith('delete:')), false);
});

test('a journal publication followed by fsync failure keeps its durable fence', async () => {
  const f = fixture();
  const put = f.journal.put.bind(f.journal);
  f.journal.put = async op => { await put(op); throw new Error('fsync failed after rename'); };
  await assert.rejects(f.coordinator.delete('root'), /fsync failed/);
  assert.ok(f.journal.operation('root'));
  assert.throws(() => f.runtime.assertTargetAvailable('root'));
  assert.ok(f.runtime.committedBlocks.has('root'));
});

test('shutdown drains accepted work and rejects new requests', async () => {
  const f = fixture(); const deletion = f.coordinator.delete('root');
  const stopped = f.coordinator.stop();
  await deletion; await stopped;
  await assert.rejects(f.coordinator.delete('fork'), error => error.code === 'unavailable');
});
