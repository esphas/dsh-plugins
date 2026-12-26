import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, resolve, dirname } from 'node:path';
import { DeletionJournal } from '../journal.js';
import { parseRequest, parseResult, parseFrame, descriptors } from '../protocol.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-delete-journal-test-'));
  t.after(async () => {
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('dsh-delete-journal-test-'));
    await rm(target, { recursive: true, force: true });
  });
  let acquired = 0, released = 0;
  const journal = new DeletionJournal(directory, async () => { acquired++; return { async release() { released++; } }; });
  return { journal, directory, counts: () => ({ acquired, released }) };
}
const operation = { rootId: 'root', ids: ['root'], headers: [{ id: 'root', createdAt: 1 }], phase: 'closing' };

test('journal atomically saves recovery phases and replaces them with permanent ID tombstones', async t => {
  const f = await fixture(t); await f.journal.load();
  const lease = await f.journal.lock();
  await f.journal.put(operation);
  const second = new DeletionJournal(f.directory, async () => { throw new Error('read requires no writer'); });
  assert.equal((await second.load()).operations[0].phase, 'closing');
  await f.journal.put({ ...operation, phase: 'cleanup' });
  assert.equal(second.readAdmission().operations[0].phase, 'cleanup');
  assert.equal(await f.journal.finish('root', ['root']), 1);
  assert.deepEqual(second.readAdmission(), { version: 1, revision: 1, deletedIds: ['root'], operations: [] });
  await lease.release();
  assert.deepEqual(f.counts(), { acquired: 1, released: 1 });
});

test('corrupt journal refuses destructive admission and releases acquisition ownership', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'journal.json'), '{broken');
  await assert.rejects(f.journal.lock());
  assert.deepEqual(f.counts(), { acquired: 1, released: 1 });
  assert.throws(() => f.journal.readAdmission());
});

test('structurally invalid recovery records fail closed instead of being treated as no work', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'journal.json'), JSON.stringify({ version: 1, revision: 0, deletedIds: [], operations: [{ ...operation, ids: ['other'] }] }));
  await assert.rejects(f.journal.load(), /Invalid deletion recovery operation/);
});

test('recovery refuses duplicate IDs and ambiguous identity hints before indexing', async t => {
  const { journal } = await fixture(t);
  await assert.rejects(journal.put({ ...operation, ids: ['root', 'root'] }), /Invalid deletion recovery operation/);
  await assert.rejects(journal.put({ ...operation, headers: [...operation.headers, { id: 'root', createdAt: 2 }] }), /Invalid deletion recovery operation/);
});

test('journal refuses a hardlinked lock before any native lease can truncate it', async t => {
  const f = await fixture(t);
  const unrelated = join(f.directory, 'unrelated.txt');
  await writeFile(unrelated, 'must survive');
  await link(unrelated, join(f.directory, 'session.lock'));
  await assert.rejects(f.journal.lock(), /Unsafe deletion journal lock/);
  assert.equal(f.counts().acquired, 0);
  assert.equal(await readFile(unrelated, 'utf8'), 'must survive');
});

test('Host codec admits only an identity, never caller-selected deletion paths', () => {
  assert.deepEqual(parseRequest({ sessionId: 'session-1' }), { sessionId: 'session-1' });
  for (const value of [null, {}, { sessionId: '' }, { sessionId: 'x', directory: '/' }, { sessionId: 'x\n' }, { sessionId: 'x'.repeat(513) }]) {
    assert.throws(() => parseRequest(value));
  }
  // Even slash-containing IDs are only identities: the backend uses encodeSegment.
  assert.equal(parseRequest({ sessionId: '../../x' }).sessionId, '../../x');
});

test('Host descriptors and business payloads retain strict codecs and stream cancellation', () => {
  assert.equal(descriptors[0].parameters[0].wire, 'request');
  assert.equal(descriptors[0].service, 'sessionDeletion');
  assert.equal(descriptors[1].mode, 'stream');
  assert.equal(descriptors[1].cancellation.parameter, 'signal');
  assert.equal(parseResult({ ok: false, code: 'scheduled', message: 'Clear tasks', blockers: [{ id: 'a', title: 'Reminder' }] }).ok, false);
  assert.equal(parseFrame({ type: 'baseline', ready: false, revision: 0, deletedIds: [] }).ready, false);
  for (const value of [{ ok: true }, { ok: false }, { ok: false, code: 'bad', message: 'bad', blockers: [{}] }]) assert.throws(() => parseResult(value));
  assert.throws(() => parseFrame({ type: 'baseline', revision: 0, deletedIds: [] }));
});
