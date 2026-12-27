import './installed-resolver.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname, resolve } from 'node:path';
import { DeletionRuntime } from '../runtime.js';
const { Context } = await import('@deepseek-ai/cordis');
const { SessionId, SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session');
const { default: SessionStore } = await import('@deepseek-ai/dsh-session-store');
const { SessionAlreadyOwnedError } = await import('@deepseek-ai/dsh-session-persistence');
const persistencePlugin = await import('../dist/persistence.js');
const { SessionWriteLease } = await import('../dist/lease.js');
const temp = await realpath(tmpdir());
const directory = await mkdtemp(join(temp, 'dsh-delete-storage-smoke-'));
const roots = [];
try {
  assert.equal(SESSION_FORMAT_VERSION, 4);
  for (const compression of ['none', 'zstd']) {
    const root = new Context(); roots.push(root);
    const storageRoot = join(directory, compression);
    const runtime = new DeletionRuntime();
    root.provide('sessionDeletionRuntime', runtime);
    await root.plugin(SessionStore);
    await root.plugin(persistencePlugin, { root: storageRoot, compression });
    const store = root.sessionPersistence;
    assert.equal(typeof store.acquireDeletion, 'function');
    const id = SessionId('temporary-deletion-test');
    const header = { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false, delegationDepth: 0, cwd: directory };
    const handle = await store.create(header);
    assert.equal((await store.getDeletionHeader(id)).createdAt, header.createdAt, 'pending submission identity');
    assert.equal((await store.listDeletionHeaders())[0].id, id, 'pending creator is visible');
    await handle.flush();
    const stored = await store.stat(id);
    assert.ok(stored);
    assert.deepEqual(await store.getDeletionHeader(id), stored.header, 'submission reads the same physical identity');
    assert.equal((await store.list()).length, 1);
    runtime.block([id], id);
    runtime.commitBlock(id);
    await assert.rejects(store.create({ ...header, id: SessionId('blocked-child'), origin: 'subagent', parentSession: id,
      delegationDepth: 1 }), { code: 'deleting' });
    await assert.rejects(store.acquireDeletion(id, header), SessionAlreadyOwnedError);
    await handle.close();
    const sessionDirectory = dirname(stored.location.path);
    const foreign = await SessionWriteLease.acquire(sessionDirectory, id);
    try { await assert.rejects(store.acquireDeletion(id, header), SessionAlreadyOwnedError); }
    finally { await foreign.release(); }
    const maintenance = await store.acquireDeletion(id, header);
    try {
      assert.equal(maintenance.directory, sessionDirectory);
      await assert.rejects(SessionWriteLease.acquire(maintenance.directory, id), SessionAlreadyOwnedError);
      await maintenance.deleteFiles();
    } finally { await maintenance.release(); }
    assert.equal(await store.stat(id), undefined);
    assert.equal(await store.getDeletionHeader(id), undefined);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await store.listDeletionHeaders(), []);
    if (compression === 'none') {
      // The catalog translates historical headers. Neither inventory nor deletion
      // needs to restore corrupt bodies, publish a migration, or adopt a writer.
      const child = SessionId('old-child');
      const childDir = join(storageRoot, '_no-cwd', child);
      await mkdir(childDir, { recursive: true });
      const common = { type: 'session', id: child, createdAt: 10, delegationDepth: 1,
        origin: 'subagent', parentSession: 'old-parent' };
      const v0 = join(childDir, 'session.jsonl');
      const v3 = join(childDir, 'session.v3.jsonl');
      const old = JSON.stringify({ ...common, version: 0 }) + '\ninvalid body\n';
      await writeFile(v0, old);
      await writeFile(v3, JSON.stringify({ ...common, version: 3, isSeeded: false }) + '\ninvalid body\n');
      // A mixed-encoding sibling would fail a corpus-wide check. A submission
      // reads just this legacy header; the independent strict inventory MUST fail.
      const unrelated = join(storageRoot, '_no-cwd', 'other-encoding');
      await mkdir(unrelated);
      const mismatch = join(unrelated, 'session.v4.jsonl.zstd');
      await writeFile(mismatch, 'opposite encoding');
      const submitted = await store.getDeletionHeader(child);
      assert.equal(submitted.parentSession, common.parentSession);
      await assert.rejects(store.listDeletionHeaders(), /configured for compression/);
      assert.equal(dirname(resolve(mismatch)), unrelated);
      await rm(mismatch);
      const [listed] = await store.listDeletionHeaders();
      assert.deepEqual(listed, submitted);
      assert.equal(listed.version, SESSION_FORMAT_VERSION);
      assert.equal(listed.origin, 'subagent'); assert.equal(listed.parentSession, common.parentSession);
      const lease = await store.acquireDeletion(child, listed);
      try {
        assert.equal(await readFile(v0, 'utf8'), old);
        assert.ok(!(await readdir(childDir)).includes('session.v4.jsonl'));
        await lease.deleteFiles();
      } finally { await lease.release(); }
      assert.deepEqual((await readdir(childDir)).filter(name => name !== 'session.lock'), []);
      assert.deepEqual(await store.listDeletionHeaders(), []);
    }
  }
  console.log('PASS: JSONL raw/Zstd, v0 + v3 catalog and ownership, pending and native writer exclusion both ways, no migration or rediscovery.');
} finally {
  for (const root of roots.reverse()) await root.fiber.dispose();
  const target = resolve(directory);
  assert.ok(basename(target).startsWith('dsh-delete-storage-smoke-') && dirname(target) === temp);
  await rm(target, { recursive: true, force: true });
}
