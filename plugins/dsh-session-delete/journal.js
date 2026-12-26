import { mkdir, open, readFile, rename, unlink, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';

const phases = new Set(['closing', 'deleting', 'cleanup']);
const idOkay = id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\x00-\x1f]/.test(id);
function validate(value) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !Array.isArray(value.deletedIds) || !value.deletedIds.every(idOkay) || !Array.isArray(value.operations)) {
    throw new Error('Invalid session deletion journal; refusing destructive operations.');
  }
  const roots = new Set();
  for (const op of value.operations) {
    const ids = new Set(Array.isArray(op?.ids) ? op.ids : []);
    if (!idOkay(op?.rootId) || roots.has(op.rootId) || !ids.has(op.rootId) || ids.size !== op.ids.length || !op.ids.every(idOkay)
      || !phases.has(op.phase) || !Array.isArray(op.headers)
      || !op.headers.every(h => h && ids.has(h.id)) || new Set(op.headers.map(h => h.id)).size !== op.headers.length) {
      throw new Error('Invalid deletion recovery operation.');
    }
    roots.add(op.rootId);
  }
  return value;
}

// Each state file has its own native lock. Request admission never waits on
// the maintenance lease held during Agent disposal and physical deletion.
export class AtomicState {
  constructor(directory, acquireLease, validateState, empty) {
    this.directory = resolve(directory);
    this.path = join(this.directory, 'journal.json');
    this.acquireLease = acquireLease;
    this.validateState = validateState;
    this.empty = empty;
    this.data = empty();
  }
  async ensureDirectory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if ((await lstat(this.directory)).isSymbolicLink() || resolve(await realpath(this.directory)) !== this.directory) {
      throw new Error('Deletion journal directory must be canonical and not a symlink.');
    }
  }
  async load() {
    await this.ensureDirectory();
    try {
      if (!(await lstat(this.path)).isFile() || (await lstat(this.path)).isSymbolicLink()) throw new Error('Unsafe deletion journal file.');
      this.data = this.validateState(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.data = this.empty();
    }
    return this.data;
  }
  readAdmission() {
    try {
      const info = lstatSync(this.path, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe deletion journal file.');
      const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      if (this.admissionCache?.key === key) return this.admissionCache.value;
      const value = this.validateState(JSON.parse(readFileSync(this.path, 'utf8')));
      this.admissionCache = { key, value };
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return this.empty();
    }
  }
  async lock() {
    await this.ensureDirectory();
    try {
      const lock = await lstat(join(this.directory, 'session.lock'), { bigint: true });
      if (!lock.isFile() || lock.isSymbolicLink() || lock.nlink > 1n) throw new Error('Unsafe deletion journal lock.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const lease = await this.acquireLease(this.directory, 'session-deletion-journal');
    try { await this.load(); } catch (error) { await lease.release(); throw error; }
    return lease;
  }
  async save(next) {
    this.validateState(next);
    const temporary = join(this.directory, `journal-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(next)); await handle.sync(); }
    finally { await handle.close(); }
    try { await rename(temporary, this.path); }
    catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    this.data = structuredClone(next);
    if (process.platform !== 'win32') {
      const dir = await open(this.directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  }
}

export class DeletionJournal extends AtomicState {
  constructor(directory, acquireLease) {
    super(directory, acquireLease, validate, () => ({ version: 1, revision: 0, deletedIds: [], operations: [] }));
  }
  operation(rootId) { return this.data.operations.find(op => op.rootId === rootId); }
  async put(operation) {
    await this.putMany([operation]);
  }
  async putMany(operations) {
    const roots = new Set(operations.map(op => op.rootId));
    await this.save({ ...this.data, operations: [...this.data.operations.filter(op => !roots.has(op.rootId)), ...operations] });
  }
  async finish(rootId, ids) {
    await this.save({
      ...this.data,
      revision: this.data.revision + 1,
      deletedIds: [...new Set([...this.data.deletedIds, ...ids])],
      operations: this.data.operations.filter(op => op.rootId !== rootId),
    });
    return this.data.revision;
  }
}
