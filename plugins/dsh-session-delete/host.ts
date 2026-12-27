import { Service } from '@deepseek-ai/cordis';
import { TypertRemoteService, Remote, RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { TYPERT as scheduleReflection } from '@deepseek-ai/dsh-schedule/typert';
import { DeletionCoordinator } from './coordinator.js';
import { DeletionQueue, failure } from './deletion-queue.js';
import { TYPERT, parseRequest, parseEnqueue, parseDismiss } from './protocol.js';

export default class SessionDeletionService extends TypertRemoteService {
  static inject = ['sessionDeletionRuntime', 'agentLoop', 'sessionPersistence', 'agents', 'sessions', 'subagents', 'schedule', 'workspaceRegistry', 'typert', 'storageDomain'];
  private readonly local = { coordinator: undefined as any, queue: undefined as any, listeners: new Set<() => void>(), stopped: false };
  constructor(ctx: any) { super(ctx, 'sessionDeletion'); }
  protected async [Service.init]() {
    const ctx = this.ctx as any;
    const state = this.local;
    const runtime = ctx.sessionDeletionRuntime;
    for (const method of ['stopDeletionSet', 'enqueueOperation', 'forgetDeletedSessions', 'announceDeletion']) {
      if (typeof ctx.workspaceRegistry[method] !== 'function') throw new Error(`Missing Workspace deletion hook: ${method}`);
    }
    ctx.typert.register(TYPERT);
    // Replacing the implementation does not replace the shipped schedule wire contract.
    if (!ctx.typert.getPackage('@deepseek-ai/dsh-schedule', 'host')) ctx.typert.register(scheduleReflection);
    const publish = () => { for (const notify of [...state.listeners]) notify(); };
    state.coordinator = new DeletionCoordinator({
      runtime, journal: runtime.journal, persistence: ctx.sessionPersistence,
      agents: ctx.agents, sessions: ctx.sessions, subagents: ctx.subagents,
      schedule: ctx.schedule, workspaces: ctx.workspaceRegistry,
      cleanupCache: (id: string) => ctx.storageDomain.get('session_projcache')?.table('sessions').delete(id),
      publish,
      logger: ctx.logger,
    });
    state.queue = new DeletionQueue(state.coordinator, publish);
    ctx.effect(() => runtime.subscribeCapabilities(publish), 'sessionDeletion.readiness');
    ctx.effect(() => async () => {
      state.stopped = true;
      for (const notify of [...state.listeners]) notify();
      try { await state.queue.stop(); } finally { await state.coordinator.stop(); }
    }, 'sessionDeletion.operations');
    try { await state.queue.start(); }
    catch (error) {
      state.queue.fault = error;
      ctx.logger.warn('Session deletion inbox unavailable', error);
    }
  }
  private requireOwner() {
    if ((this.ctx as any).invocation?.peer?.principal?.kind !== 'owner') {
      throw new RemoteError('gateway/bad-request', 'Only the Host owner can delete sessions.', {});
    }
  }
  private snapshot() {
    const runtime = (this.ctx as any).sessionDeletionRuntime;
    try { this.local.queue.observePeer(); } catch (error) { this.local.queue.fail(error); }
    const unavailable = this.local.queue.fault ? { code: 'queue-unavailable', message: '删除队列不可用，请检查存储后重启。' }
      : this.local.coordinator.readinessFailure();
    return { type: 'baseline', ready: unavailable === undefined,
      ...this.local.queue.snapshot(),
      revision: runtime.journal.data.revision, deletedIds: [...runtime.journal.data.deletedIds],
      ...(unavailable === undefined ? {} : { unavailableReason: unavailable.message, unavailableCode: unavailable.code }) };
  }
  @Remote
  async status(signal: AbortSignal) {
    this.requireOwner();
    signal?.throwIfAborted();
    // Observation only: no journal acquisition, recovery, cancellation or file writes.
    return this.snapshot();
  }
  @Remote
  async delete(request: { sessionId: string }, signal: AbortSignal) {
    this.requireOwner();
    parseRequest(request);
    signal?.throwIfAborted();
    try {
      // After acceptance, navigation/disconnection never cancels a partly completed deletion.
      return await this.local.queue.submit(request.sessionId, true);
    } catch (error: any) {
      (this.ctx as any).logger.warn(`Session deletion failed for ${request.sessionId}`, error);
      return failure(error);
    }
  }
  @Remote
  async enqueue(request: { sessionId: string, retryOperationId?: string }, signal: AbortSignal) {
    this.requireOwner();
    parseEnqueue(request);
    signal?.throwIfAborted();
    try { return await this.local.queue.submit(request.sessionId, false, request.retryOperationId); }
    catch (error) {
      (this.ctx as any).logger.warn('Session deletion request not confirmed', error);
      return failure(error);
    }
  }
  @Remote
  async dismiss(request: { sessionId: string, operationId: string }, signal: AbortSignal) {
    this.requireOwner();
    parseDismiss(request);
    signal?.throwIfAborted();
    try { return await this.local.queue.dismiss(request); }
    catch (error) { return failure(error); }
  }
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal) {
    this.requireOwner();
    const state = this.local;
    let wake: (() => void) | undefined;
    let dirty = true;
    const notify = () => { dirty = true; wake?.(); };
    state.listeners.add(notify);
    signal.addEventListener('abort', notify, { once: true });
    try {
      while (!signal.aborted && !state.stopped) {
        if (!dirty) await new Promise<void>(resolve => { wake = resolve; if (dirty || signal.aborted || state.stopped) resolve(); });
        wake = undefined;
        if (signal.aborted || state.stopped) return;
        dirty = false;
        // Coalesced baselines reconcile readiness changes as well as deletions.
        yield this.snapshot();
      }
    } finally { state.listeners.delete(notify); signal.removeEventListener('abort', notify); }
  }
}
