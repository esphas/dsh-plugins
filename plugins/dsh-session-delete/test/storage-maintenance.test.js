import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, lstat, rm, symlink, link, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, basename } from 'node:path'
import {
  assertSafeSessionDirectory, classifySessionArtifact, findSessionDeletionDirectories,
  inspectDeletionInventory, inspectSessionArtifacts, prepareSessionFileDeletion,
} from '../storage-maintenance.js'

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-delete-storage-test-'))
  t.after(async () => {
    // Only delete the exact temporary fixture allocated by this test.
    assert.equal(dirname(resolve(base)), resolve(tmpdir()))
    assert.ok(basename(base).startsWith('dsh-delete-storage-test-'))
    await rm(base, { recursive: true, force: true })
  })
  const root = join(base, 'sessions')
  const directory = join(root, '--project--', 'test-session')
  await mkdir(directory, { recursive: true })
  return { base, root, directory, id: 'test-session' }
}

const artifacts = [
  'session.jsonl', 'session.jsonl.zstd', 'session.v1.jsonl', 'session.v4.jsonl.zstd',
  'session.v900.jsonl', 'session.v4.jsonl.zstd.012345abcdef.tmp',
  'session.jsonl.012345abcdef.tmp', 'session.migration.0123456789abcdef.jsonl.tmp',
  'session.migration.0123456789abcdef.jsonl.zstd.tmp',
]

test('classifies canonical generations and exact upstream temporary names only', () => {
  for (const name of artifacts) assert.ok(classifySessionArtifact(name), name)
  for (const name of ['session.lock', 'notes.txt', 'session.v0.jsonl', 'session.v01.jsonl', 'SESSION.jsonl',
    'session.v9007199254740992.jsonl', 'session.jsonl.tmp', '../session.jsonl', 'session.migration.misc.tmp']) {
    assert.equal(classifySessionArtifact(name), undefined, name)
  }
})

test('deletes all generations/tmp, preserves lock inode, directory and unknown content; retry is idempotent', async t => {
  const { root, directory, id } = await fixture(t)
  await Promise.all(artifacts.map(name => writeFile(join(directory, name), 'intentionally corrupt body')))
  await writeFile(join(directory, 'session.lock'), '')
  await writeFile(join(directory, 'notes.txt'), 'keep')
  const before = await lstat(join(directory, 'session.lock'), { bigint: true })
  const remove = await prepareSessionFileDeletion(root, directory, id)
  // Acquisition/preflight does not delete any file.
  assert.equal((await inspectSessionArtifacts(root, directory, id)).length, artifacts.length)
  await remove()
  await remove()
  assert.deepEqual((await readdir(directory)).sort(), ['notes.txt', 'session.lock'])
  const after = await lstat(join(directory, 'session.lock'), { bigint: true })
  assert.equal(before.ino, after.ino)
  assert.equal(before.dev, after.dev)
  assert.equal(await readFile(join(directory, 'notes.txt'), 'utf8'), 'keep')
})

test('rejects lexical escape, wrong id, wrong layout and root itself', async t => {
  const { root, directory, id, base } = await fixture(t)
  for (const path of [base, root, join(root, id), join(root, '--project--', 'other'), join(directory, id)]) {
    await assert.rejects(assertSafeSessionDirectory(root, path, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  }
  await assert.rejects(assertSafeSessionDirectory(root, directory, '../test-session'), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})

test('does not permit linked project/session directory or configured root', async t => {
  const { root, directory, id, base } = await fixture(t)
  const outside = join(base, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'session.v4.jsonl'), 'must survive')
  const linkedProject = join(root, '--linked--')
  await symlink(outside, linkedProject, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(findSessionDeletionDirectories(root, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  const linkedSession = join(root, '--project--', 'linked')
  await symlink(outside, linkedSession, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(assertSafeSessionDirectory(root, linkedSession, 'linked'), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  const linkedRoot = join(base, 'linked-root')
  await symlink(root, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(assertSafeSessionDirectory(linkedRoot, join(linkedRoot, '--project--', id), id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  assert.equal(await readFile(join(outside, 'session.v4.jsonl'), 'utf8'), 'must survive')
  assert.ok((await lstat(directory)).isDirectory())
})

test('preflight rejects any linked entry before unlinking a valid artifact', async t => {
  const { root, directory, id, base } = await fixture(t)
  const outside = join(base, 'outside')
  await mkdir(outside)
  await writeFile(join(directory, 'session.v4.jsonl'), 'survives')
  // A junction works on Windows without symlink privilege and is rejected before any unlink.
  await symlink(outside, join(directory, 'z-unknown-link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(prepareSessionFileDeletion(root, directory, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  assert.equal(await readFile(join(directory, 'session.v4.jsonl'), 'utf8'), 'survives')
})

test('rejects lock hardlink before upstream open(w) could truncate another file', async t => {
  const { root, directory, id, base } = await fixture(t)
  const outside = join(base, 'outside.txt')
  await writeFile(outside, 'must survive')
  await link(outside, join(directory, 'session.lock'))
  await assert.rejects(assertSafeSessionDirectory(root, directory, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  assert.equal(await readFile(outside, 'utf8'), 'must survive')
})

test('rejects artifact-valued directory and preserves existing logs', async t => {
  const { root, directory, id } = await fixture(t)
  await writeFile(join(directory, 'session.jsonl'), 'survives')
  await mkdir(join(directory, 'session.v4.jsonl'))
  await assert.rejects(prepareSessionFileDeletion(root, directory, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  assert.equal(await readFile(join(directory, 'session.jsonl'), 'utf8'), 'survives')
})

test('detects directory replacement after preflight', async t => {
  const { root, directory, id } = await fixture(t)
  await writeFile(join(directory, 'session.jsonl'), 'original')
  const remove = await prepareSessionFileDeletion(root, directory, id)
  await rename(directory, `${directory}-original`)
  await mkdir(directory)
  await writeFile(join(directory, 'session.jsonl'), 'replacement')
  await assert.rejects(remove(), { code: 'SESSION_DELETE_UNSAFE_PATH' })
  assert.equal(await readFile(join(directory, 'session.jsonl'), 'utf8'), 'replacement')
})

test('late artifacts and same-path changes abort the entire file set before the first unlink', async t => {
  const { root, directory, id } = await fixture(t)
  const first = join(directory, 'session.jsonl')
  const last = join(directory, 'session.v4.jsonl')
  await writeFile(first, 'legacy')
  const remove = await prepareSessionFileDeletion(root, directory, id)
  await writeFile(last, 'late')
  await assert.rejects(remove(), /changed after preflight/)
  assert.equal(await readFile(first, 'utf8'), 'legacy')
  const retry = await prepareSessionFileDeletion(root, directory, id)
  await writeFile(last, 'changed in place')
  await assert.rejects(retry(), /changed after preflight/)
  assert.equal(await readFile(first, 'utf8'), 'legacy')
})

test('legacy flat files reject strict inventory and per-id journal recovery without changing the source', async t => {
  const { root, directory, id } = await fixture(t)
  const path = join(dirname(directory), `${id}.jsonl.zstd`)
  await writeFile(path, 'old-layout')
  await assert.rejects(inspectDeletionInventory(root), /legacy flat/)
  await assert.rejects(findSessionDeletionDirectories(root, id), /legacy flat/)
  assert.equal(await readFile(path, 'utf8'), 'old-layout')
})

test('discovers duplicate ids and ignores lock-only already-deleted directories', async t => {
  const { root, directory, id } = await fixture(t)
  const other = join(root, '--other--', id)
  await mkdir(other, { recursive: true })
  await writeFile(join(directory, 'session.v4.jsonl'), 'bad body')
  await writeFile(join(other, 'session.lock'), '')
  assert.deepEqual(await findSessionDeletionDirectories(root, id), [directory])
  await writeFile(join(other, 'session.v1.jsonl'), 'bad body')
  assert.equal((await findSessionDeletionDirectories(root, id)).length, 2)
})

test('strict disk inventory sees all canonical compressions and future generations but not ordinary files', async t => {
  const { root, directory } = await fixture(t)
  const other = join(root, '_no-cwd', 'future')
  const notes = join(root, '--project--', 'notes-only')
  await mkdir(other, { recursive: true })
  await mkdir(notes)
  await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'unparsed compressed bytes')
  await writeFile(join(other, 'session.v999.jsonl'), 'unparsed future bytes')
  await writeFile(join(notes, 'notes.txt'), 'keep')
  await writeFile(join(root, 'README.txt'), 'not a project')
  await writeFile(join(root, '--project--', 'ordinary-file'), 'not a session')
  assert.deepEqual(await inspectDeletionInventory(root), [directory, other].sort())
  assert.equal(await readFile(join(notes, 'notes.txt'), 'utf8'), 'keep')
})

test('strict inventory rejects a linked configured root before enumerating descendants', async t => {
  const { root, base } = await fixture(t)
  const linked = join(base, 'root-junction')
  await symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectDeletionInventory(linked), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})

test('strict inventory rejects project junctions that normal dirent enumeration could omit', async t => {
  const { root, base } = await fixture(t)
  const external = join(base, 'external-project')
  await mkdir(external)
  await symlink(external, join(root, '--external--'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectDeletionInventory(root), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})

test('strict inventory rejects a linked session directory even when it has no visible logs', async t => {
  const { root, base } = await fixture(t)
  const external = join(base, 'external-session')
  await mkdir(external)
  await symlink(external, join(root, '--project--', 'linked-child'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectDeletionInventory(root), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})

test('strict inventory rejects linked entries within session directories', async t => {
  const { root, directory, base } = await fixture(t)
  const external = join(base, 'external-entry')
  await mkdir(external)
  await symlink(external, join(directory, 'session.v4.jsonl'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectDeletionInventory(root), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})

test('requires directory to exist when preparing unlink operations', async t => {
  const { root, id } = await fixture(t)
  const missing = join(root, '--missing--', id)
  assert.equal(await assertSafeSessionDirectory(root, missing, id), false)
  await assert.rejects(prepareSessionFileDeletion(root, missing, id), { code: 'SESSION_DELETE_UNSAFE_PATH' })
})
