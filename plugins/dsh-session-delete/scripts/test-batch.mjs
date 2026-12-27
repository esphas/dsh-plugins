import test from 'node:test';
import assert from 'node:assert/strict';
import { DeletionCoordinator } from '../coordinator.js';
import { DeletionRuntime } from '../runtime.js';
import { DeletionJournal } from '../journal.js';

const header = (id, parentSession) => ({ id, createdAt: 1, cwd: '/project', version: 4, isSeeded: false,
  ...(parentSession ? { origin: 'subagent', parentSession } : {}) });
const requests = (...ids) => ids.map(rootId => ({ rootId, expected: header(rootId) }));
const recovery = (rootId, phase) => ({ rootId, phase, ids: [rootId], headers: [header(rootId)] });

// Use the production journal transitions, but no filesystem, profile or live sessions.
function fixture() {
  const runtime = new DeletionRuntime();
  runtime.registerCapability('agentLoop', {});
  const stored = new Map(['a', 'b', 'c'].map(id => [id, header(id)]));
  const events = [], locked = new Set(), live = new Map(), agents = new Map();
  const hooks = {};
  const journal = new DeletionJournal('.', () => assert.fail('unexpected native lock'));
  let held = false;
  journal.lock = async () => {
    assert.equal(held, false);
    await hooks.reload?.();
    held = true;
    events.push('lock');
    return { async release() {
      assert.equal(locked.size, 0);
      held = false;
      events.push('unlock');
      await hooks.unlock?.();
    } };
  };
  journal.save = async next => {
    assert.ok(held);
    await hooks.beforeSave?.(next);
    journal.data = structuredClone(journal.validateState(next));
    await hooks.afterSave?.(next);
  };
  const persistence = {
    async listDeletionHeaders() {
      assert.ok(held);
      events.push('scan');
      await hooks.scan?.();
      return structuredClone([...stored.values()]);
    },
    async acquireDeletion(id, hint) {
      assert.ok(held && !locked.has(id));
      assert.throws(() => runtime.assertTargetAvailable(id), { code: 'deleting' });
      await hooks.acquire?.(id);
      if (stored.has(id) && hint) assert.deepEqual(stored.get(id), hint, 'identity under lease');
      locked.add(id);
      return {
        async deleteFiles() {
          await hooks.remove?.(id);
          stored.delete(id);
          events.push(`remove:${id}`);
        },
        async release() {
          assert.ok(locked.delete(id));
          events.push(`release:${id}`);
          await hooks.release?.(id);
        },
      };
    },
  };
  const schedule = { async checkSessionDeletion(ids, fence) {
    const blockers = await hooks.check?.(ids) ?? [];
    if (!blockers.length) fence();
    return blockers;
  } };
  const sessions = { get: id => live.get(id), list: () => [...live.values()] };
  const workspaces = { async stopDeletionSet() {}, enqueueOperation: action => action(),
    async forgetDeletedSessions(ids) { return { gone: ids, remaining: [] }; }, announceDeletion() {} };
  const coordinator = new DeletionCoordinator({ runtime, journal, persistence, agents, sessions,
    schedule, workspaces, subagents: { async drainDescendants() {} } });
  coordinator.onPhase = (id, phase) => {
    assert.equal(journal.operation(id)?.phase, phase);
    assert.ok(runtime.committedBlocks.has(id));
    events.push(`${phase}:${id}`);
  };
  const batch = (...ids) => coordinator.deleteBatch(requests(...ids));
  return { coordinator, batch, runtime, journal, stored, hooks, events, live, agents, locked };
}

test('a batch shares both preflights and a publication check, atomically fences every tree, and preserves order', async () => {
  const f = fixture();
  f.stored.set('child', header('child', 'a'));
  f.stored.set('fork', { ...header('fork'), parentSession: 'a' });
  f.hooks.remove = id => {
    if (id !== 'b') return;
    assert.deepEqual(f.journal.operation('a').ids, ['a', 'child']);
    assert.equal(f.journal.operation('c').phase, 'closing');
    assert.throws(() => f.runtime.runPersistence('new', async () => {}, { parentId: 'child' }), { code: 'deleting' });
  };
  const result = await f.batch('b', 'a', 'c', 'a');
  assert.deepEqual(result.map(r => r.value.deletedIds), [['b'], ['a', 'child'], ['c'], ['a', 'child']]);
  assert.deepEqual(result.map(r => r.value.revision), [1, 2, 3, 2]);
  assert.deepEqual(f.events.slice(0, 6), ['lock', 'scan', 'scan', 'closing:b', 'closing:a', 'closing:c']);
  assert.equal(f.events.filter(e => e === 'scan').length, 3);
  assert.deepEqual(f.events.filter(e => e.endsWith(':a')), ['closing:a', 'deleting:a', 'remove:a', 'cleanup:a', 'release:a']);
  assert.equal(f.events.at(-1), 'unlock');
  assert.deepEqual([...f.stored.keys()], ['fork']);
  assert.equal(f.runtime.blocks.size, 0);
});

test('a missing root, a tombstone and a queued identity never create deletion evidence', async () => {
  const f = fixture();
  f.journal.data.deletedIds.push('old');
  const output = await f.batch('missing', 'old', 'a');
  assert.deepEqual(output.map(r => r.reason?.code), ['not-found', 'not-found', undefined]);
  assert.deepEqual(output[2].value.deletedIds, ['a']);
  assert.deepEqual(f.events.filter(e => e.startsWith('remove:')), ['remove:a']);
});

test('all five queued identity fields are strict and checked on both disk and live roots', async () => {
  for (const diff of [{ id: 'b' }, { createdAt: 2 }, { cwd: '/elsewhere' }, { origin: 'side' }, { parentSession: 'c' }]) {
    const f = fixture();
    const request = { rootId: 'a', expected: { ...header('a'), ...diff } };
    const pending = f.coordinator.deleteBatch([request]);
    request.expected = header('a');
    assert.equal((await pending)[0].reason.code, 'identity-changed');
    assert.ok(f.stored.has('a'));
  }
  const f = fixture();
  f.live.set('a', { header: header('a') });
  f.stored.get('a').createdAt++;
  assert.equal((await f.batch('a'))[0].reason.code, 'identity-changed');
  assert.equal(f.journal.data.operations.length, 0);
});

test('a root removed or replaced between scans cannot be resurrected from the first round', async () => {
  const f = fixture();
  f.hooks.check = ([id]) => {
    if (id === 'a') f.stored.delete('a');
    if (id === 'b') f.stored.get('b').createdAt++;
  };
  const results = await f.batch('a', 'b', 'c');
  assert.deepEqual(results.map(r => r.reason?.code), ['not-found', 'identity-changed', undefined]);
  assert.deepEqual(f.events.filter(e => e.startsWith('remove:')), ['remove:c']);
  assert.equal(f.runtime.blocks.size, 0);
});

test('a pending create drains before rescan; a late grandchild blocker rejects only its tree', async () => {
  const f = fixture();
  const done = Promise.withResolvers();
  const pending = f.runtime.runPersistence('child', async () => {
    await done.promise;
    f.stored.set('child', header('child', 'a'));
  }, { parentId: 'a' });
  const drain = f.runtime.drainPersistence.bind(f.runtime);
  f.runtime.drainPersistence = ids => { done.resolve(); return drain(ids); };
  f.hooks.check = ids => {
    if (ids.includes('grand')) return [{ id: 'task', title: 'not yet delivered' }];
    if (ids.includes('child')) f.stored.set('grand', header('grand', 'child'));
  };
  const [blocked, success] = await f.batch('a', 'b');
  await pending;
  assert.equal(blocked.reason.code, 'scheduled');
  assert.equal(blocked.reason.blockers[0].id, 'task');
  assert.deepEqual(success.value.deletedIds, ['b']);
  assert.equal(f.events.filter(e => e === 'scan').length, 4);
  assert.deepEqual(f.events.filter(e => e.startsWith('closing:')), ['closing:b']);
  assert.equal(f.runtime.blocks.size, 0);
});

test('a foreign child published during a sibling check stops its tree before any teardown', async () => {
  const f = fixture();
  let checks = 0;
  f.hooks.check = ([id]) => {
    if (id === 'b' && ++checks === 2) f.stored.set('foreign', header('foreign', 'a'));
  };
  const [a, b] = await f.batch('a', 'b');
  assert.equal(a.reason.code, 'identity-changed');
  assert.equal(b.status, 'fulfilled');
  assert.deepEqual([...f.stored.keys()], ['a', 'c', 'foreign']);
  assert.equal(f.journal.operation('a').phase, 'closing');
  f.hooks.check = ids => ids.includes('foreign') ? [{ id: 'task', title: 'scheduled' }] : [];
  await f.coordinator.recover();
  assert.ok(f.stored.has('a') && f.stored.has('foreign'));
});

test('failed shared inventory unwinds tentative fences and allows a later batch', async () => {
  const f = fixture();
  f.hooks.scan = () => { if (f.runtime.blocks.size) throw new Error('inventory failed'); };
  const results = await f.batch('a', 'b');
  assert.ok(results.every(r => r.reason.message === 'inventory failed'));
  assert.equal(f.runtime.blocks.size, 0);
  assert.equal(f.journal.data.operations.length, 0);
  delete f.hooks.scan;
  assert.ok((await f.batch('a', 'b')).every(r => r.status === 'fulfilled'));
});

test('journal publication failure retains exactly the durable fences', async () => {
  for (const published of [false, true]) {
    const f = fixture();
    f.hooks[published ? 'afterSave' : 'beforeSave'] = () => { throw new Error('fsync failed'); };
    assert.ok((await f.batch('a', 'b')).every(r => r.reason.message === 'fsync failed'));
    assert.equal(f.events.at(-1), 'unlock');
    assert.equal(f.runtime.committedBlocks.size, published ? 2 : 0);
    assert.equal(f.runtime.blocks.size, published ? 2 : 0);
    assert.equal(f.stored.size, 3);
    f.hooks.afterSave = undefined;
    if (published) {
      await f.coordinator.recover();
      assert.deepEqual([...f.stored.keys()], ['c']);
    }
  }
});

test('a tree with a busy writer releases its children and does not stop independent trees', async () => {
  const f = fixture();
  f.stored.set('0child', header('0child', 'a'));
  f.hooks.acquire = id => {
    if (id === 'a') throw new Error('writer held');
    if (id === 'b') assert.equal(f.locked.size, 0);
  };
  const [failed, independent, child] = await f.batch('a', 'b', '0child');
  assert.match(failed.reason.message, /writer held/);
  assert.deepEqual(independent.value.deletedIds, ['b']);
  assert.equal(child.reason.code, 'identity-changed');
  assert.deepEqual(f.events.filter(e => e.startsWith('remove:')), ['remove:b']);
  assert.equal(f.journal.operation('a').phase, 'deleting');
  assert.equal(f.runtime.blocks.get('0child'), 'a');
});

test('overlap with an incomplete deletion loaded under the cross-process lock fails closed', async () => {
  const f = fixture();
  f.hooks.reload = () => {
    f.journal.data.operations.push({ ...recovery('foreign', 'closing'), ids: ['foreign', 'shared'] });
    f.stored.set('shared', header('shared', 'a'));
  };
  const [failed, success] = await f.batch('a', 'b');
  assert.equal(failed.reason.code, 'busy');
  assert.deepEqual(success.value.deletedIds, ['b']);
  assert.equal(f.runtime.blocks.get('shared'), 'foreign');
  assert.ok(f.stored.has('a') && f.stored.has('shared'));
});

test('a replacement while a sibling tears down is still rejected under the tree lease', async () => {
  const f = fixture();
  f.hooks.remove = id => { if (id === 'a') f.stored.get('b').createdAt++; };
  const [a, b, c] = await f.batch('a', 'b', 'c');
  assert.equal(a.status, 'fulfilled');
  assert.match(b.reason.message, /identity under lease/);
  assert.equal(c.status, 'fulfilled');
  assert.equal(f.stored.get('b').createdAt, 2);
  assert.equal(f.journal.operation('b').phase, 'deleting');
});

test('legacy journals without atomic group publication rescan before the next request', async () => {
  const f = fixture();
  const put = f.journal.putMany.bind(f.journal);
  f.journal.put = op => put([op]);
  f.journal.putMany = undefined;
  f.hooks.remove = id => { if (id === 'a') f.stored.set('new-child', header('new-child', 'b')); };
  const [a, b] = await f.batch('a', 'b');
  assert.equal(a.status, 'fulfilled');
  assert.deepEqual(b.value.deletedIds, ['b', 'new-child']);
  assert.equal(f.events.filter(e => e === 'scan').length, 4);
});

test('resumeOnly requires a durable operation or tombstone after lock reload', async () => {
  const f = fixture();
  f.journal.data.operations.push(recovery('a', 'closing'));
  f.hooks.reload = () => {
    f.journal.data.operations = [recovery('b', 'deleting')];
    f.journal.data.deletedIds = ['old'];
    f.stored.set('new-child', header('new-child', 'b'));
    f.stored.delete('b');
  };
  const results = await f.coordinator.deleteBatch(requests('a', 'b', 'old').map(r => ({ ...r, resumeOnly: true })));
  assert.equal(results[0].reason.code, 'not-found');
  assert.deepEqual(results.slice(1).map(r => r.value.deletedIds), [['b'], ['old']]);
  assert.equal(f.events.includes('scan'), false);
  assert.ok(f.stored.has('a') && f.stored.has('new-child'));
});

test('recovery never adopts a different queued identity or a replacement under lease', async () => {
  for (const phase of ['closing', 'deleting', 'cleanup']) {
    const f = fixture();
    f.journal.data.operations = [recovery('a', phase)];
    const [mismatch] = await f.coordinator.deleteBatch([{ rootId: 'a', expected: { ...header('a'), createdAt: 2 } }]);
    assert.equal(mismatch.reason.code, 'identity-changed');
    f.stored.get('a').createdAt = 2;
    assert.equal((await f.batch('a'))[0].status, 'rejected');
    assert.equal(f.stored.get('a').createdAt, 2);
    assert.ok(f.runtime.committedBlocks.has('a'));
  }
});

test('duplicate conflicting requests do not weaken identity checks or interfere with other roots', async () => {
  const f = fixture();
  const batch = requests('a', 'a', 'b');
  batch[1].expected.createdAt++;
  const results = await f.coordinator.deleteBatch(batch);
  assert.deepEqual(results.map(r => r.reason?.code), ['identity-changed', 'identity-changed', undefined]);
  assert.ok(f.stored.has('a'));
});

test('lease release failures are isolated and stop waits for all accepted batches', async () => {
  const f = fixture();
  const revisions = [];
  f.coordinator.publish = event => revisions.push(event.revision);
  f.hooks.release = id => { if (id === 'a') throw new Error('release failed'); };
  const first = f.batch('a', 'b');
  const second = f.batch('c');
  await f.coordinator.stop();
  const [failed, success] = await first;
  assert.match(failed.reason.errors[0].message, /release failed/);
  assert.equal(success.value.revision, 2);
  assert.equal((await second)[0].value.revision, 3);
  assert.deepEqual(revisions, [1, 2, 3]);
  await assert.rejects(f.batch('d'), { code: 'unavailable' });
  assert.deepEqual(f.events.filter(e => e === 'lock' || e === 'unlock'), ['lock', 'unlock', 'lock', 'unlock']);
});
