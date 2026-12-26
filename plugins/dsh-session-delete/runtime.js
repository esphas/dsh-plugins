// Process-local admission and lifecycle ownership. No DSH imports: exercised in isolation.
export class DeletionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeletionError';
    this.code = code;
    Object.assign(this, details);
  }
}

export class DeletionRuntime {
  constructor() {
    this.handles = new Map();
    this.activations = new Map();
    this.persistence = new Map();
    // A fork may create durable data before an Agent owns it. These edges are
    // for draining in-flight creates only; they are never deletion evidence.
    this.pendingCreates = new Set();
    this.blocks = new Map();
    this.committedBlocks = new Set();
    this.deleted = new Set();
    this.failures = new Map();
    this.closures = new WeakMap();
    this.capabilities = new Map();
    this.capabilityListeners = new Set();
    // Confirmed ownership comes only from an actual Agent header.
    this.parents = new Map();
    // Unconfirmed startup ancestry is useful for admission/drain, never collect().
    this.activationParents = new Map();
  }

  registerCapability(name, value) {
    if (this.capabilities.has(name) && this.capabilities.get(name) !== value) {
      throw new Error(`Duplicate deletion capability: ${name}`);
    }
    const changed = !this.capabilities.has(name);
    this.capabilities.set(name, value);
    if (changed) this.notifyCapabilities();
    return () => {
      if (this.capabilities.get(name) !== value || !this.capabilities.has(name)) return;
      this.capabilities.delete(name);
      this.notifyCapabilities();
    };
  }

  subscribeCapabilities(listener) {
    this.capabilityListeners.add(listener);
    return () => this.capabilityListeners.delete(listener);
  }

  notifyCapabilities() {
    for (const listener of [...this.capabilityListeners]) {
      // Diagnostics must not make a successful provider registration/disposal fail.
      try { listener(); }
      catch (error) { console.warn('Session deletion readiness listener failed', error); }
    }
  }

  _parentOf(id) {
    const attempt = this.activationParents.get(id);
    if (attempt?.confirmed) return attempt.parentId;
    return attempt?.parentId ?? this.parents.get(id);
  }

  _refusal(id, committedOnly = false) {
    // The provider may synchronously refresh an atomic journal snapshot so a
    // different Host's committed deletion cannot be undone by a stale runtime.
    this.refreshAdmission?.();
    const seen = new Set();
    for (let current = id; current !== undefined && !seen.has(current); current = this._parentOf(current)) {
      seen.add(current);
      if (this.deleted.has(current)) return new DeletionError('deleted', '会话已删除。', { sessionId: id });
      if (this.blocks.has(current)
        && (!committedOnly || this.committedBlocks.has(this.blocks.get(current)))) {
        return new DeletionError('deleting', '会话正在删除。', { sessionId: id });
      }
    }
    return undefined;
  }

  assertTargetAvailable(id) {
    const refusal = this._refusal(id);
    if (refusal) throw refusal;
  }

  _descendantIds(roots, includeAttempts, headers) {
    const children = new Map();
    const add = (parent, id) => {
      if (typeof parent !== 'string') return;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    };
    // Correct obsolete ancestry BEFORE traversing it: filtering a stale fork
    // afterwards still leaves its memory-only children in the transitive set.
    for (const [id, header] of headers ?? []) {
      const parent = header.origin === 'subagent' ? header.parentSession : undefined;
      if (this.parents.has(id)) {
        if (typeof parent === 'string') this.parents.set(id, parent);
        else this.parents.delete(id);
      }
      add(parent, id);
    }
    for (const [id, parent] of this.parents) if (!headers?.has(id)) add(parent, id);
    if (includeAttempts) {
      for (const [id, attempt] of this.activationParents) add(attempt.parentId, id);
      for (const { id, parentId } of this.pendingCreates) add(parentId, id);
    }
    const found = new Set(roots);
    // Set iteration visits new members exactly once, including for cyclic input.
    for (const id of found) for (const child of children.get(id) ?? []) found.add(child);
    return [...found];
  }

  // A proposed child identity must never become a destructive deletion target.
  descendantIds(roots, headers) { return this._descendantIds(roots, false, headers); }

  block(ids, owner) {
    for (const id of ids) {
      if (this.blocks.has(id) && this.blocks.get(id) !== owner) {
        throw new DeletionError('busy', '会话正在由另一个删除请求处理。');
      }
    }
    for (const id of ids) this.blocks.set(id, owner);
  }

  commitBlock(owner) {
    if (![...this.blocks.values()].includes(owner)) throw new Error('Cannot commit an absent deletion fence');
    this.committedBlocks.add(owner);
  }

  unblock(owner) {
    for (const [id, held] of this.blocks) if (held === owner) this.blocks.delete(id);
    this.committedBlocks.delete(owner);
  }

  markDeleted(ids) { for (const id of ids) this.deleted.add(id); }

  _confirmParent(agent) {
    const header = agent?.session?.header;
    if (!header || header.id !== agent.id) return;
    const parentId = header.origin === 'subagent' && typeof header.parentSession === 'string'
      ? header.parentSession : undefined;
    if (parentId !== undefined) this.parents.set(agent.id, parentId);
    else this.parents.delete(agent.id);
    const attempt = this.activationParents.get(agent.id);
    if (attempt) { attempt.confirmed = true; attempt.parentId = parentId; }
  }

  trackHandle(handle) {
    const id = handle.agent.id;
    const previous = this.handles.get(id);
    if (previous && previous.agent !== handle.agent) throw new Error(`Duplicate Agent lifecycle: ${id}`);
    this._confirmParent(handle.agent);
    this.handles.set(id, handle);
    return handle;
  }

  forgetHandle(agent, failure) {
    if (failure !== undefined) this.failures.set(agent.id, failure);
    if (this.handles.get(agent.id)?.agent === agent) this.handles.delete(agent.id);
  }

  disposeHandle(handle) {
    let pending = this.closures.get(handle);
    if (!pending) {
      pending = Promise.resolve().then(() => handle.dispose()).catch(error => {
        this.failures.set(handle.agent.id, error);
        throw error;
      });
      this.closures.set(handle, pending);
    }
    return pending;
  }

  runActivation(id, operation, options = {}) {
    this.assertTargetAvailable(id);
    if (this.handles.has(id) || this.activationParents.has(id) || this.activations.get(id)?.size) {
      throw new DeletionError('busy', '会话已被占用或正在启动。', { sessionId: id });
    }
    if (options.parentId !== undefined) this.assertTargetAvailable(options.parentId);
    const attempt = { token: {}, parentId: options.parentId, confirmed: false };
    this.activationParents.set(id, attempt);
    const forgetAttempt = () => {
      if (this.activationParents.get(id) === attempt) this.activationParents.delete(id);
    };
    try {
      return this._run(this.activations, id, async () => {
        const value = await operation();
        const agent = value?.agent ?? value;
        if (agent?.id === id) this._confirmParent(agent);
        return value;
      }, async value => {
        const handle = typeof value?.dispose === 'function' && value?.agent ? value : this.handles.get(id);
        if (handle) await this.disposeHandle(handle);
      }, forgetAttempt);
    } catch (error) {
      forgetAttempt();
      throw error;
    }
  }

  runPersistence(id, operation, { parentId } = {}) {
    if (parentId !== undefined) this.assertTargetAvailable(parentId);
    const release = async handle => {
      if (typeof handle?.close === 'function') {
        try { await handle.close(); }
        catch (error) { this.failures.set(id, error); throw error; }
      }
    };
    if (parentId === undefined) return this._run(this.persistence, id, operation, release);
    const edge = { id, parentId };
    const pending = this._run(this.persistence, id, operation, release, () => this.pendingCreates.delete(edge), parentId);
    this.pendingCreates.add(edge);
    return pending;
  }

  _run(map, id, operation, releaseLate, onSettled = () => {}, parentId) {
    this.assertTargetAvailable(id);
    const entries = map.get(id) ?? new Set();
    map.set(id, entries);
    // Register before invoking user code, including its synchronous prefix.
    const pending = Promise.resolve().then(operation).then(async value => {
      let refusal;
      try {
        refusal = this._refusal(id, true);
        if (!refusal && parentId !== undefined) refusal = this._refusal(parentId, true);
      } catch (error) { refusal = error; }
      // A tentative preflight fence denies NEW work, but must not destroy work
      // already admitted if the schedule check subsequently rejects deletion.
      if (refusal) {
        await releaseLate(value);
        throw refusal;
      }
      return value;
    });
    entries.add(pending);
    const settled = () => {
      entries.delete(pending);
      if (!entries.size && map.get(id) === entries) map.delete(id);
      onSettled();
    };
    void pending.then(settled, settled);
    return pending;
  }

  async _drain(map, ids) {
    for (;;) {
      const pending = this._descendantIds(ids, true).flatMap(id => [...(map.get(id) ?? [])]);
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  drainActivations(ids) { return this._drain(this.activations, ids); }
  drainPersistence(ids) { return this._drain(this.persistence, ids); }

  assertClean(ids) {
    for (const id of ids) if (this.failures.has(id)) {
      throw new DeletionError('close-failed', '会话资源释放失败，请重启 DSH 后重试。', { cause: this.failures.get(id) });
    }
  }

  async closeHandles(ids, agents, sessions) {
    for (const id of ids) {
      const handle = this.handles.get(id);
      const agent = agents.get(id);
      if ((agent && handle?.agent !== agent) || (!handle && sessions.get(id))) {
        throw new DeletionError('unmanaged', '此会话尚未由删除插件接管，请重启 DSH 后重试。');
      }
      if (handle) await this.disposeHandle(handle);
    }
    this.assertClean(ids);
    for (const id of ids) if (agents.get(id) || sessions.get(id)) {
      throw new DeletionError('close-failed', '会话尚未完全关闭。');
    }
  }
}
