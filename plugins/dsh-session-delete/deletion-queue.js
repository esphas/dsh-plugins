import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { AtomicState } from './journal.js';
import { parseJob, parseRequest } from './protocol.js';
import { DeletionError } from './runtime.js';

const batchSize = 8;
const empty = () => ({ version: 1, jobs: [] });
const queued = job => job.phase === 'queued';

// Never reconstruct an identity from the request, the workspace projection,
// or a new session that happens to reuse a queued ID after a restart.
function identity(id, header) {
  if (!header || header.id !== id || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0
    || (header.cwd !== undefined && (typeof header.cwd !== 'string' || !isAbsolute(header.cwd)))
    || (header.parentSession !== undefined && typeof header.parentSession !== 'string')
    || ![undefined, 'subagent', 'side', 'rewind'].includes(header.origin)) {
    throw new DeletionError('identity-changed', '无法确认会话身份。');
  }
  if (header.origin === 'subagent') throw new DeletionError('subagent', '请随所属会话一起删除子代理。');
  const { createdAt, cwd, origin, parentSession } = header;
  return { id, createdAt, cwd, origin, parentSession };
}

function validate(data) {
  if (data?.version !== 1 || !Array.isArray(data.jobs)) throw new Error('Invalid deletion queue');
  const roots = new Set(), operations = new Set();
  for (const job of data.jobs) {
    parseJob(job);
    if (!['queued', 'rejected', 'incomplete'].includes(job.phase)
      || roots.has(job.sessionId) || operations.has(job.operationId)) throw new Error('Ambiguous deletion queue');
    roots.add(job.sessionId);
    operations.add(job.operationId);
    if (job.resume !== true) identity(job.sessionId, job.expected);
    else if (job.expected !== undefined) throw new Error('Ambiguous recovery identity');
  }
  return data;
}

export function failure(error) {
  if (error?.name === 'SessionAlreadyOwnedError') return { ok: false, code: 'busy', message: '会话资源被占用。' };
  if (error?.name !== 'DeletionError') return { ok: false, code: 'delete-failed', message: '删除未能完成。' };
  return { ok: false, code: error.code, message: error.message,
    ...(Array.isArray(error.blockers) ? { blockers: error.blockers.map(({ id, title }) => ({ id, title })) } : {}) };
}

// The inbox is deliberately NOT part of the admission journal. A queued
// request has no right to interrupt a scheduled delivery or block an Agent.
// One Host owns the inbox while work exists. Within it, only small metadata
// transactions serialize; the consumer never holds this FIFO across a scan.
export class DeletionQueue {
  constructor(coordinator, notify) {
    this.coordinator = coordinator;
    this.notify = notify;
    this.journal = coordinator.journal;
    this.store = new AtomicState(join(this.journal.directory, 'requests'), this.journal.acquireLease, validate, empty);
    this.serial = Promise.resolve();
    this.phases = new Map();
    this.waiters = new Map();
    this.revision = 0;
    this.stopped = false;
    coordinator.onPhase = (id, phase) => {
      this.phases.set(id, phase);
      this.changed();
    };
  }

  changed() { this.revision++; this.notify(); }
  fail(error) {
    this.fault = error;
    this.coordinator.logger?.warn('Deletion inbox requires recovery', error);
    this.changed();
  }
  // A second Host observes atomic snapshots after lock contention. Do not
  // register a watcher or poll. A later submit can claim the inbox normally.
  observePeer() {
    if (!this.peer || this.lease || this.fault) return;
    const data = this.store.readAdmission();
    if (data !== this.store.data) {
      this.store.data = data;
      this.revision++;
    }
    this.journal.data = this.journal.readAdmission();
  }
  snapshot() {
    const jobs = this.store.data.jobs.filter(job => !this.journal.data.deletedIds.includes(job.sessionId))
      .map(({ sessionId, operationId, phase, code, message, blockers }) => ({
        sessionId, operationId, phase: this.phases.get(sessionId) ?? phase,
        ...(code ? { code, message } : {}), ...(blockers ? { blockers } : {}),
      }));
    return { jobs, jobRevision: this.revision };
  }

  // A fresh install only checks the plugin's own request directory. Neither
  // activation nor a read-only status call inventories the session store.
  async start() {
    try {
      await lstat(this.store.directory);
      await this.store.load();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!this.journal.data.operations.length && !this.store.data.jobs.some(queued)) return;
    await this.mutate(async () => {
      const snapshot = this.journal.readAdmission();
      const jobs = new Map(this.store.data.jobs.filter(j => !snapshot.deletedIds.includes(j.sessionId)).map(j => [j.sessionId, j]));
      // A crash can leave only the old journal or both files. The formal
      // operation, not the inbox, is authoritative once closing was published.
      for (const { rootId } of snapshot.operations) {
        jobs.set(rootId, { sessionId: rootId, operationId: jobs.get(rootId)?.operationId ?? randomUUID(), phase: 'queued', resume: true });
      }
      await this.save([...jobs.values()]);
    }).catch(error => { if (error.code !== 'busy') throw error; });
  }

  run(fn) {
    const next = this.serial.then(fn);
    this.serial = next.catch(() => {});
    return next;
  }
  async release() {
    const lease = this.lease;
    this.lease = undefined;
    try { await lease?.release(); }
    catch (error) { this.fail(error); }
  }
  mutate(fn) {
    return this.run(async () => {
      if (this.stopped || this.fault) throw new DeletionError('unavailable', '删除服务不可用，请重启 DSH。');
      if (!this.lease) {
        try {
          this.lease = await this.store.lock();
          if (this.peer) {
            this.peer = false;
            this.changed();
          }
        }
        catch (error) {
          if (error?.name === 'SessionAlreadyOwnedError' || error?.code === 'SESSION_ALREADY_OWNED') {
            this.peer = true;
            this.changed();
            throw new DeletionError('busy', '另一个 Host 正在处理删除。');
          }
          throw error;
        }
      }
      try { return await fn(); }
      finally {
        if (!this.worker && !this.stopped && !this.fault && this.store.data.jobs.some(queued)) this.launch();
        if (!this.worker) await this.release();
      }
    });
  }
  async save(jobs) {
    const before = this.store.data;
    try { await this.store.save({ version: 1, jobs }); }
    catch (error) {
      if (this.store.data === before) throw error;
      // Rename succeeded but the directory durability barrier failed. Do not
      // start destructive work or suggest a second submission; reconcile on boot.
      this.fail(error);
      throw new DeletionError('request_failed', '请重启并核对删除队列。');
    }
    this.changed();
  }

  // Compatibility callers can await completion without blocking admission.
  async submit(sessionId, wait = false, retryOperationId) {
    parseRequest({ sessionId });
    const { receipt, completion } = await this.mutate(async () => {
      const unavailable = this.coordinator.readinessFailure();
      if (unavailable) throw new DeletionError(unavailable.code, unavailable.message);
      const snapshot = this.journal.readAdmission();
      if (snapshot.deletedIds.includes(sessionId)) {
        if (wait) return { receipt: { ok: true, deletedIds: [sessionId], revision: snapshot.revision } };
        throw new DeletionError('deleted', '会话已删除。');
      }
      let job = this.store.data.jobs.find(j => j.sessionId === sessionId);
      if (retryOperationId !== undefined && (job?.operationId !== retryOperationId || queued(job))) {
        throw new DeletionError('identity-changed', '删除状态已变化，请重新核对。');
      }
      if (!job || !queued(job)) {
        const resume = snapshot.operations.some(op => op.rootId === sessionId);
        if (job && ((job.phase === 'incomplete' || job.resume === true) !== resume || (!wait && !retryOperationId))) {
          throw new DeletionError('identity-changed', '请核对原删除请求后再重试。');
        }
        let expected;
        if (!resume) {
          const header = this.coordinator.sessions.get(sessionId)?.header
            ?? await this.coordinator.persistence.getDeletionHeader(sessionId);
          if (!header) throw new DeletionError('not-found', '会话不存在。');
          expected = identity(sessionId, header);
          if (job && Object.keys(expected).some(key => expected[key] !== job.expected[key])) {
            throw new DeletionError('identity-changed', '会话身份已变化，原请求不能重试。');
          }
        }
        job = { sessionId, operationId: randomUUID(), phase: 'queued', ...(resume ? { resume } : { expected }) };
        await this.save([...this.store.data.jobs.filter(j => j.sessionId !== sessionId), job]);
      }
      const receipt = { ok: true, operationId: job.operationId, sessionId };
      if (!wait) return { receipt };
      if (!this.waiters.has(sessionId)) this.waiters.set(sessionId, Promise.withResolvers());
      return { receipt, completion: this.waiters.get(sessionId).promise };
    });
    return completion ?? receipt;
  }

  dismiss({ sessionId, operationId }) {
    return this.mutate(async () => {
      const jobs = this.store.data.jobs.filter(j => !(j.sessionId === sessionId && j.operationId === operationId && j.phase === 'rejected'));
      if (jobs.length !== this.store.data.jobs.length) await this.save(jobs);
      return { ok: true };
    });
  }

  launch() {
    this.worker = this.consume().catch(error => {
      // Never present an unsaved rejection as final, or retry it in a loop.
      this.fail(error);
    }).finally(() => this.run(async () => {
      this.worker = undefined;
      if (!this.stopped && !this.fault && this.store.data.jobs.some(queued)) return this.launch();
      this.finishWaiters();
      await this.release();
    }));
  }
  async consume() {
    while (!this.stopped && !this.fault) {
      await yieldTurn();
      const batch = await this.run(() => this.stopped || this.fault ? [] : this.store.data.jobs.filter(queued).slice(0, batchSize));
      if (!batch.length) return;
      for (const job of batch) this.phases.set(job.sessionId, 'checking');
      this.changed();
      const requests = batch.map(job => ({ rootId: job.sessionId, expected: job.expected, resumeOnly: job.resume === true }));
      let results;
      try { results = await this.coordinator.deleteBatch(requests); }
      catch (reason) { results = requests.map(() => ({ status: 'rejected', reason })); }
      await this.run(async () => {
        const snapshot = this.journal.readAdmission();
        const jobs = new Map(this.store.data.jobs.map(job => [job.sessionId, job]));
        const responses = new Map();
        for (const [index, job] of batch.entries()) {
          const { sessionId } = job, result = results[index];
          this.phases.delete(sessionId);
          if (snapshot.deletedIds.includes(sessionId)) {
            jobs.delete(sessionId);
            responses.set(sessionId, result.status === 'fulfilled' ? result.value
              : { ok: true, deletedIds: [sessionId], revision: snapshot.revision });
          } else {
            const reason = result.reason ?? new Error('Missing deletion commit');
            this.coordinator.logger?.warn(`Deletion not completed for ${sessionId}`, reason);
            const response = failure(reason);
            const phase = snapshot.operations.some(op => op.rootId === sessionId) ? 'incomplete' : 'rejected';
            const { code, message, blockers } = response;
            jobs.set(sessionId, { ...job, phase, code, message, blockers });
            responses.set(sessionId, response);
          }
        }
        await this.save([...jobs.values()]);
        for (const [id, result] of responses) {
          this.waiters.get(id)?.resolve(result);
          this.waiters.delete(id);
        }
      });
    }
  }

  finishWaiters() {
    for (const waiter of this.waiters.values()) waiter.resolve({ ok: false, code: 'unavailable', message: '请重新连接确认删除状态。' });
    this.waiters.clear();
  }
  async stop() {
    this.stopped = true;
    await this.serial;
    await this.worker;
    this.finishWaiters();
    await this.release();
  }
}
