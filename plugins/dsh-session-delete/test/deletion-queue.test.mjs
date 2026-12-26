import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DeletionQueue } from '../deletion-queue.js';
import { DeletionJournal } from '../journal.js';
import { DeletionError } from '../runtime.js';
import { parseFrame, parseAccepted, parseDismiss, parseEnqueue } from '../protocol.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-inbox-test-'));
  const leases = new Set(), queues = [], batches = [], reads = [];
  const journal = new DeletionJournal(directory, async key => {
    if (leases.has(key)) throw Object.assign(new Error('held'), { name: 'SessionAlreadyOwnedError' });
    leases.add(key);
    return { async release() { assert.ok(leases.delete(key)); } };
  });
  await journal.load();
  t.after(async () => {
    for (const queue of queues) await queue.stop();
    assert.equal(leases.size, 0);
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('dsh-inbox-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  const header = id => ({ id, createdAt: 13, cwd: directory, isSeeded: false, version: 4 });
  const make = () => {
    const coordinator = {
      journal, readinessFailure() {}, sessions: new Map(),
      persistence: { async getDeletionHeader(id) { reads.push(id); return header(id); } },
      async deleteBatch(requests) {
        batches.push(requests);
        const results = [];
        for (const { rootId } of requests) {
          const revision = await journal.finish(rootId, [rootId]);
          results.push({ status: 'fulfilled', value: { ok: true, deletedIds: [rootId], revision } });
        }
        return results;
      },
    };
    const queue = new DeletionQueue(coordinator, () => {});
    queues.push(queue);
    return queue;
  };
  return { directory, journal, make, header, batches, reads, queue: make() };
}

test('empty startup, idle and snapshots never query a session or create inbox files', async t => {
  const { directory, queue, batches, reads } = await fixture(t);
  await queue.start();
  assert.deepEqual(queue.snapshot(), { jobs: [], jobRevision: 0 });
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(batches, []); assert.deepEqual(reads, []);
});

test('accepted before scan; a stalled batch never blocks distinct admissions, nor opens a second worker', async t => {
  const { queue, make, batches, reads, journal } = await fixture(t);
  const started = Promise.withResolvers(), unpause = Promise.withResolvers();
  const original = queue.coordinator.deleteBatch;
  queue.coordinator.deleteBatch = async requests => {
    const lease = await journal.lock();
    try { started.resolve(); await unpause.promise; return await original(requests); }
    finally { await lease.release(); }
  };
  const first = parseAccepted(await queue.submit('A'));
  try {
    await started.promise;
    const queued = JSON.parse(await readFile(queue.store.path, 'utf8')).jobs[0];
    assert.equal(queued.expected.createdAt, 13);
    assert.deepEqual(await queue.submit('A'), first);
    assert.equal(queue.snapshot().jobs[0].phase, 'checking');
    assert.equal('expected' in queue.snapshot().jobs[0], false);
    await assert.rejects(make().submit('A'), error => error.code === 'busy');
    await Promise.all(Array.from({ length: 10 }, (_, i) => queue.submit(String(i))));
    assert.equal(reads.length, 11);
    assert.deepEqual(journal.data.operations, []);
    assert.equal(queue.snapshot().jobs.length, 11);
  } finally { unpause.resolve(); }
  await queue.worker;
  assert.deepEqual(batches.map(b => b.length), [1, 8, 2]);
  assert.equal(journal.data.deletedIds.length, 11);
  assert.deepEqual(queue.snapshot().jobs, []);
});

test('shutdown leaves the next batch durable; restart passes its original header without another intake lookup', async t => {
  const { queue, make, batches, reads, header } = await fixture(t);
  queue.coordinator.sessions.set('cold', { header: header('cold') });
  const ack = await queue.submit('cold');
  await queue.stop();
  assert.deepEqual(batches, []);
  const next = make(); await next.start();
  assert.equal(next.snapshot().jobs[0].operationId, ack.operationId);
  await next.worker;
  assert.deepEqual(reads, []);
  assert.equal(batches[0][0].expected.createdAt, 13);
  assert.equal(batches[0][0].rootId, 'cold');
});

test('preflight rejection persists, is not retried on restart and only matching receipt dismisses it', async t => {
  const { queue, make, batches } = await fixture(t);
  queue.coordinator.deleteBatch = async () => { throw new DeletionError('scheduled', 'Blocked', { blockers: [{ id: 'task', title: 'T' }] }); };
  const rejected = await queue.submit('A', true);
  assert.equal(rejected.code, 'scheduled');
  await queue.stop();
  const next = make(); await next.start();
  const { jobs } = parseFrame({ type: 'baseline', ready: true, deletedIds: [], revision: 0, ...next.snapshot() });
  assert.equal(jobs[0].phase, 'rejected'); assert.equal(jobs[0].blockers[0].id, 'task');
  await next.dismiss({ sessionId: 'A', operationId: 'stale' });
  assert.equal(next.snapshot().jobs.length, 1);
  await next.dismiss(jobs[0]);
  assert.deepEqual(next.snapshot().jobs, []); assert.deepEqual(batches, []);
});

test('a formal journal survives partial failure and cannot be dismissed or mistaken for a fresh request', async t => {
  const { queue, journal, header, make, batches } = await fixture(t);
  queue.coordinator.deleteBatch = async () => {
    await journal.put({ rootId: 'A', ids: ['A'], headers: [header('A')], phase: 'deleting' });
    throw new Error('private path');
  };
  await queue.submit('A'); await queue.worker;
  const job = queue.snapshot().jobs[0];
  assert.equal(job.phase, 'incomplete'); assert.ok(!job.message.includes('private path'));
  await queue.dismiss(job); assert.equal(queue.snapshot().jobs.length, 1);
  const next = make(); await next.start(); await next.worker;
  assert.equal(batches[0][0].resumeOnly, true); assert.equal(batches[0][0].expected, undefined);
  assert.equal(next.snapshot().jobs.length, 0);
});

test('restart reconciles both old journal-only operations and committed pending requests', async t => {
  const { queue, make, journal, header, batches } = await fixture(t);
  await queue.submit('committed'); await queue.stop();
  await journal.finish('committed', ['committed']);
  await journal.put({ rootId: 'old', ids: ['old'], headers: [header('old')], phase: 'cleanup' });
  const next = make(); await next.start(); await next.worker;
  assert.deepEqual(batches.flat().map(request => request.rootId), ['old']);
  assert.equal(batches[0][0].resumeOnly, true);
});

test('bad queue, forged receipt and unsupported target fail closed', async t => {
  const { queue, make, batches } = await fixture(t);
  queue.coordinator.sessions.set('sub', { header: { id: 'sub', createdAt: 0, origin: 'subagent' } });
  await assert.rejects(queue.submit('sub'), error => error.code === 'subagent');
  await writeFile(queue.store.path, JSON.stringify({ version: 1, jobs: [{ sessionId: 'A', phase: 'queued', operationId: 'x' }] }));
  await assert.rejects(make().start());
  assert.throws(() => parseAccepted({ ok: true, sessionId: 'A' }));
  assert.throws(() => parseEnqueue({ sessionId: 'A', retryOperationId: '' }));
  assert.throws(() => parseEnqueue({ sessionId: 'A', expected: {} }));
  assert.throws(() => parseDismiss({ sessionId: 'A', operationId: 'x', path: 'foo' }));
  assert.deepEqual(batches, []);
});

test('rejected retries are bound to the exact receipt and cannot adopt a new identity', async t => {
  const { queue, header } = await fixture(t);
  const original = queue.coordinator.deleteBatch;
  queue.coordinator.deleteBatch = async () => { throw new DeletionError('scheduled', 'Blocked'); };
  const ack = await queue.submit('A'); await queue.worker;
  queue.coordinator.deleteBatch = original;
  queue.coordinator.sessions.set('A', { header: { ...header('A'), createdAt: 42 } });
  await assert.rejects(queue.submit('A', false, ack.operationId), { code: 'identity-changed' });
  await assert.rejects(queue.submit('A', true), { code: 'identity-changed' });
  queue.coordinator.sessions.clear();
  await assert.rejects(queue.submit('A', false, 'stale'), { code: 'identity-changed' });
  const retry = await queue.submit('A', false, ack.operationId);
  assert.notEqual(retry.operationId, ack.operationId);
  await queue.worker;
  assert.deepEqual(queue.snapshot().jobs, []);
});

test('startup lock contention is transient; another Host cannot replay work in progress', async t => {
  const { queue, make, batches } = await fixture(t);
  const gate = Promise.withResolvers();
  const original = queue.coordinator.deleteBatch;
  queue.coordinator.deleteBatch = async requests => { await gate.promise; return original(requests); };
  const other = make();
  try {
    await queue.submit('A'); await other.start();
    assert.equal(other.fault, undefined); assert.equal(other.worker, undefined);
    await assert.rejects(other.submit('B'), { code: 'busy' });
  } finally { gate.resolve(); }
  await queue.worker;
  other.observePeer(); assert.deepEqual(other.snapshot().jobs, []);
  await other.submit('B'); await other.worker;
  assert.deepEqual(batches.flat().map(job => job.rootId), ['A', 'B']);
});

test('a post-rename durability failure does not start an unconfirmed request', async t => {
  const { queue, batches } = await fixture(t);
  const save = queue.store.save.bind(queue.store);
  queue.store.save = async data => { await save(data); throw new Error('directory sync failed'); };
  await assert.rejects(queue.submit('A'), { code: 'request_failed' });
  assert.ok(queue.fault); assert.equal(queue.worker, undefined);
  assert.deepEqual(batches, []);
});

test('inbox release failure becomes an observable fault, not an unhandled rejection', async t => {
  const { queue } = await fixture(t);
  const acquire = queue.store.acquireLease;
  queue.store.acquireLease = async key => {
    const lease = await acquire(key);
    return { async release() { await lease.release(); throw new Error('release failed'); } };
  };
  await queue.submit('A'); await queue.worker;
  assert.match(queue.fault.message, /release failed/);
  await assert.rejects(queue.submit('B'), { code: 'unavailable' });
});
