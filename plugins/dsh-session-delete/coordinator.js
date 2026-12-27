import { DeletionError } from './runtime.js';

function sameIdentity(a, b) {
  return a && b && a.id === b.id && a.createdAt === b.createdAt && a.cwd === b.cwd
    && a.origin === b.origin && a.parentSession === b.parentSession;
}

function changed() { return new DeletionError('identity-changed', '会话身份已变化，未继续删除。'); }

// Dependency-injected coordinator. The only filesystem deletion happens through the pinned backend.
export class DeletionCoordinator {
  constructor({ runtime, journal, persistence, agents, sessions, subagents, schedule, workspaces, cleanupCache, publish, logger }) {
    Object.assign(this, { runtime, journal, persistence, agents, sessions, subagents, schedule, workspaces, cleanupCache, publish, logger });
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.accepting = true;
  }

  readinessFailure(accepted = false) {
    if (!this.accepting && !accepted) return { code: 'stopping', message: '删除服务正在关闭。' };
    if (typeof this.persistence.acquireDeletion !== 'function' || typeof this.persistence.listDeletionHeaders !== 'function') return { code: 'storage-unavailable', message: '存储维护适配尚未加载，请重启 DSH。' };
    if (typeof this.schedule?.checkSessionDeletion !== 'function') return { code: 'schedule-unavailable', message: '定时任务检查适配尚未加载，请重启 DSH。' };
    if (!this.runtime.capabilities.has('agentLoop')) return { code: 'lifecycle-unavailable', message: '会话生命周期适配尚未加载，请重启 DSH。' };
    return undefined;
  }

  readiness(accepted = false) { return this.readinessFailure(accepted)?.message; }

  delete(rootId) {
    if (!this.accepting) return Promise.reject(new DeletionError('unavailable', '删除服务正在关闭。'));
    const current = this.pending.get(rootId);
    if (current) return current;
    const next = this.deleteBatch([{ rootId }]).then(([result]) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    this.pending.set(rootId, next);
    void next.then(() => this.pending.delete(rootId), () => this.pending.delete(rootId));
    return next;
  }

  deleteBatch(requests) {
    if (!this.accepting) return Promise.reject(new DeletionError('unavailable', '删除服务正在关闭。'));
    if (!requests.length) return Promise.resolve([]);
    // Snapshot the caller's identities before waiting behind another maintenance operation.
    const batch = structuredClone(requests);
    const next = this.queue.then(() => this._deleteBatch(batch));
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  async stop() { this.accepting = false; await this.queue; }

  async recover() {
    for (const operation of [...this.journal.data.operations]) {
      try {
        const [result] = await this.deleteBatch([{ rootId: operation.rootId, resumeOnly: true }]);
        if (result.status === 'rejected') throw result.reason;
      } catch (error) { this.logger?.warn('Session deletion recovery remains pending', error); }
    }
  }

  async collect(rootId, previous, expected, inventory) {
    const original = new Map((previous?.headers ?? []).map(header => [header.id, header]));
    const headers = new Map(original);
    let observedRoot = false;
    const acceptHeader = header => {
      const recorded = original.get(header.id);
      if (recorded && !sameIdentity(recorded, header)) throw changed();
      if (header.id === rootId) {
        observedRoot = true;
        if (expected !== undefined && !sameIdentity(expected, header)) throw changed();
      }
      headers.set(header.id, header);
    };
    // Header enumeration covers cold descendants even if an ancestor's event body is damaged.
    for (const header of inventory ?? await this.persistence.listDeletionHeaders()) acceptHeader(header);
    for (const session of this.sessions.list()) acceptHeader(session.header);
    const root = headers.get(rootId);
    // Neither a queued expectation nor a header retained from an earlier round proves existence.
    if (!observedRoot && (!previous || expected !== undefined)) {
      throw new DeletionError('not-found', '会话不存在。');
    }
    if (root?.origin === 'subagent') throw new DeletionError('subagent', '请从所属会话删除，子代理会一并清理。');
    // A memory-only edge can be disproved by a late header while the first
    // fence is held. Never use such a newly independent session as a tree root.
    const seeds = [rootId];
    for (const id of previous?.ids ?? []) if (!headers.has(id)) seeds.push(id);
    const ids = this.runtime.descendantIds(seeds, headers);
    if (previous) {
      const confirmed = new Set(ids);
      if (previous.ids.some(id => !confirmed.has(id))) {
        throw new DeletionError('identity-changed', '会话归属已变化，未继续删除。');
      }
    }
    return { rootId, ids, headers: structuredClone(ids.map(id => headers.get(id)).filter(Boolean)), phase: previous?.phase ?? 'closing' };
  }

  async _deleteBatch(requests) {
    const unavailable = this.readiness(true);
    if (unavailable) return requests.map(() => ({ status: 'rejected', reason: new DeletionError('unavailable', unavailable) }));
    const roots = new Map();
    for (const { rootId, expected, resumeOnly } of requests) {
      const task = roots.get(rootId);
      if (!task) roots.set(rootId, { rootId, expected, resumeOnly });
      else {
        // Never let a duplicate silently weaken a guarded request.
        if (resumeOnly === true) task.resumeOnly = true;
        if (expected !== undefined) {
          if (task.expected !== undefined && !sameIdentity(task.expected, expected)) task.result = { status: 'rejected', reason: changed() };
          else task.expected = expected;
        }
      }
    }
    const journalLease = await this.journal.lock();
    try {
      this.runtime.markDeleted(this.journal.data.deletedIds);
      // lock() reloads the shared journal. Respect other Hosts' incomplete trees, even
      // when the local runtime has not observed them through an admission check yet.
      for (const op of this.journal.data.operations) {
        this.runtime.block(op.ids, op.rootId);
        this.runtime.commitBlock(op.rootId);
      }
      const fresh = [];
      for (const task of roots.values()) {
        if (task.result) continue;
        const { rootId, expected, resumeOnly } = task;
        const previous = this.journal.operation(rootId);
        if (!previous && (this.runtime.deleted.has(rootId) || resumeOnly === true)) {
          task.result = this.journal.data.deletedIds.includes(rootId) && (expected === undefined || resumeOnly === true)
            ? { status: 'fulfilled', value: { ok: true, deletedIds: [rootId], revision: this.journal.data.revision } }
            : { status: 'rejected', reason: new DeletionError('not-found', '会话不存在。') };
          continue;
        }
        if (previous && expected !== undefined && !sameIdentity(expected, previous.headers.find(h => h.id === rootId))) {
          task.result = { status: 'rejected', reason: changed() };
          continue;
        }
        task.operation = previous && structuredClone(previous);
        // A deleting/cleanup recovery may already have unlinked the root. Never
        // expand the durable set; acquireDeletion checks every surviving identity.
        if (previous && previous.phase !== 'closing') await this._runGroup([task], true);
        else fresh.push(task);
      }
      // Without atomic group publication, recheck the next tree only after the
      // preceding deletion. Never carry a tentative inventory across teardown.
      if (typeof this.journal.putMany === 'function') await this._runGroup(fresh);
      else for (const task of fresh) await this._runGroup([task]);
      return requests.map(({ rootId }) => roots.get(rootId).result);
    } finally { await journalLease.release(); }
  }

  _reject(task, reason) {
    const { rootId } = task;
    task.result = { status: 'rejected', reason };
    // A rename may have published even when the subsequent directory fsync failed.
    const published = this.journal.operation(rootId);
    if (published) {
      // A failed closing recovery can have fenced additional, uncommitted IDs.
      // Synchronously restore exactly the scope that was actually published.
      this.runtime.unblock(rootId);
      this.runtime.block(published.ids, rootId);
      this.runtime.commitBlock(rootId);
    } else {
      this.runtime.unblock(rootId);
      if (!task.committed && this.journal.data.deletedIds.includes(rootId)) {
        this.runtime.markDeleted(this.journal.data.deletedIds);
        this.publish?.({ type: 'deleted', deletedIds: this.journal.data.deletedIds, revision: this.journal.data.revision });
      }
    }
  }

  _checkOwnership({ ids, headers }) {
    this.runtime.assertClean(ids);
    const recorded = new Map(headers.map(header => [header.id, header]));
    for (const id of ids) {
      if (this.runtime.deleted.has(id)) throw changed();
      const agent = this.agents.get(id);
      const session = this.sessions.get(id);
      const tracked = this.runtime.handles.get(id)?.agent;
      if ((agent && tracked !== agent) || (session && tracked?.session !== session)) {
        throw new DeletionError('unmanaged', '会话尚未由删除插件接管，请重启 DSH 后重试。');
      }
      if (session && !sameIdentity(recorded.get(id), session.header)) throw changed();
    }
  }

  async _runGroup(tasks, frozen = false) {
    if (!tasks.length) return;
    const each = async action => {
      for (const task of tasks) {
        if (task.result) continue;
        try { await action(task); }
        catch (reason) { this._reject(task, reason); }
      }
    };
    try {
      let first = true;
      for (;;) {
        if (!first) await each(async ({ operation: { ids } }) => {
          await this.runtime.drainActivations(ids);
          await this.runtime.drainPersistence(ids);
        });
        if (tasks.every(task => task.result)) return;
        // One strict disk inventory per round, discarded before the next drain.
        // Even a previously stable tree participates if another tree grew.
        const inventory = frozen ? undefined : await this.persistence.listDeletionHeaders();
        let expanded = false;
        await each(async task => {
          const { rootId, expected, operation } = task;
          if (!frozen) task.operation = await this.collect(rootId, operation, expected, inventory);
          const { ids } = task.operation;
          // Check and fence in one Schedule FIFO turn. block() rejects an overlap
          // without changing the other tree's fence, even for a late descendant.
          const blockers = await this.schedule.checkSessionDeletion(ids, () => this.runtime.block(ids, rootId));
          if (blockers.length) throw new DeletionError('scheduled', '请先清理关联定时任务，再删除会话。', { blockers });
          if (first || operation.ids.length !== ids.length) expanded = true;
        });
        if (frozen || !expanded) break;
        first = false;
      }
      await each(({ operation }) => this._checkOwnership(operation));
      const ready = tasks.filter(task => !task.result);
      if (!ready.length) return;
      // Commit every accepted fence before the first potentially long teardown.
      if (ready.length === 1) await this.journal.put(ready[0].operation);
      else await this.journal.putMany(ready.map(task => task.operation));
      for (const { rootId } of ready) this.runtime.commitBlock(rootId);
      for (const { rootId, operation } of ready) this.onPhase?.(rootId, operation.phase);
      if (tasks.length > 1 && !frozen) {
        // A sibling's Schedule FIFO turn can lengthen the gap between the last
        // scan and the cross-Host fence. Check the published boundary once for
        // the whole batch. Never silently absorb a late, unchecked descendant.
        const inventory = await this.persistence.listDeletionHeaders();
        await each(async ({ rootId, operation, expected }) => {
          const current = await this.collect(rootId, operation, expected, inventory);
          if (current.ids.length !== operation.ids.length || current.headers.length !== operation.headers.length) throw changed();
        });
      }
      await each(async task => {
        this._checkOwnership(task.operation);
        task.result = { status: 'fulfilled', value: await this._execute(task) };
      });
    } catch (reason) {
      // A shared inventory or publication failure must settle every remaining
      // request, and release only tentative fences. Published fences are durable.
      for (const task of tasks) if (!task.result) this._reject(task, reason);
    }
  }

  async _execute(task) {
    const { rootId } = task;
    let { operation } = task;
    const leases = [];
    try {
      if (operation.phase === 'closing') {
        const rootAgent = this.agents.get(rootId);
        if (rootAgent) await this.subagents.drainDescendants([rootAgent]);
        await this.runtime.drainActivations(operation.ids);
        await this.runtime.drainPersistence(operation.ids);
        // Ask Workspace owners to release their jobs and handles before we
        // dispose any remaining Agent handles. Never expose the journal array.
        await this.workspaces.stopDeletionSet(rootId, [rootId, ...operation.ids.filter(id => id !== rootId)]);
        const childFirst = operation.ids.filter(id => id !== rootId).concat(rootId);
        await this.runtime.closeHandles(childFirst, this.agents, this.sessions);
        await this.runtime.drainPersistence(operation.ids);
        this.runtime.assertClean(operation.ids);
        operation = { ...operation, phase: 'deleting' };
        await this.journal.put(operation);
        this.onPhase?.(rootId, operation.phase);
      }
      if (operation.phase === 'deleting' || operation.phase === 'cleanup') {
        const hints = new Map(operation.headers.map(header => [header.id, header]));
        for (const id of [...operation.ids].sort()) {
          if (this.agents.get(id) || this.sessions.get(id)) throw new DeletionError('busy', '会话重新被占用，未继续删除。');
          leases.push(await this.persistence.acquireDeletion(id, hints.get(id)));
        }
        // No session is removed until every member has passed the lease and identity checks.
        for (const lease of leases) await lease.deleteFiles();
        if (operation.phase !== 'cleanup') {
          operation = { ...operation, phase: 'cleanup' };
          await this.journal.put(operation);
          this.onPhase?.(rootId, operation.phase);
        }
      }
      // Reuse the pinned registry transaction: public detach/unpin alone
      // would leave a stale header indexed and let a deleted id be re-pinned.
      const { gone, remaining } = await this.workspaces.enqueueOperation(() =>
        this.workspaces.forgetDeletedSessions(operation.ids));
      const confirmed = new Set(gone);
      if (remaining.length || confirmed.size !== operation.ids.length || operation.ids.some(id => !confirmed.has(id))) throw changed();
      const revision = await this.journal.finish(rootId, operation.ids);
      task.committed = true;
      this.runtime.markDeleted(operation.ids);
      this.runtime.unblock(rootId);
      this.workspaces.announceDeletion(gone);
      this.publish?.({ type: 'deleted', deletedIds: operation.ids, revision });
      for (const id of operation.ids) {
        try { await this.cleanupCache?.(id); }
        catch (error) { this.logger?.warn(`Session cache cleanup deferred for ${id}`, error); }
      }
      return { ok: true, deletedIds: operation.ids, revision };
    } finally {
      const releases = await Promise.allSettled(leases.map(lease => Promise.resolve().then(() => lease.release())));
      const failed = releases.filter(result => result.status === 'rejected');
      if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'Session deletion lock release failed');
    }
  }
}
