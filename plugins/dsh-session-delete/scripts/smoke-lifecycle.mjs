// Isolated native integration only: never loads a Host profile or its sessions.
import './installed-resolver.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, resolve, dirname } from 'node:path';
import { DeletionRuntime } from '../runtime.js';
import { DeletionCoordinator } from '../coordinator.js';
import { DeletionJournal } from '../journal.js';

const { Context } = await import('@deepseek-ai/cordis');
const { SessionId, SessionSeq } = await import('@deepseek-ai/dsh-session');
const { default: SessionStore } = await import('@deepseek-ai/dsh-session-store');
const { default: PersistedSessionDataService } = await import('@deepseek-ai/dsh-session-data-persisted');
const { default: AgentStore } = await import('@deepseek-ai/dsh-agent');
const { default: SessionProjections } = await import('@deepseek-ai/dsh-session-projection');
const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt');
const { default: Tools } = await import('@deepseek-ai/dsh-tools');
const { default: Llm } = await import('@deepseek-ai/dsh-llm');
const { default: Subagents } = await import('@deepseek-ai/dsh-subagent');
const { default: AgentLoop } = await import('../dist/agent-loop.js');
const persistencePlugin = await import('../dist/persistence.js');
const { SessionWriteLease } = await import('../dist/lease.js');

function deferred() { return Promise.withResolvers(); }
async function bounded(label, promise, ms = 20_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

const parentDirectory = await realpath(tmpdir());
const directory = await mkdtemp(join(parentDirectory, 'dsh-delete-lifecycle-smoke-'));
const root = new Context();
const runtime = new DeletionRuntime();
const handles = [];
const trace = [];
const activityRelease = deferred();
const scopeRelease = deferred();
const childAborted = deferred();
const childScopeStarted = deferred();
let coordinator;
let deletion;
try {
  root.provide('sessionDeletionRuntime', runtime);
  // Directory policy is not exercised; no FS Host service or process cwd mutation.
  root.provide('workingDirectory', { get(session) { return session.header.cwd ?? directory; } });
  await bounded('SessionStore', root.plugin(SessionStore));
  await bounded('PersistedSessionDataService', root.plugin(PersistedSessionDataService));
  await bounded('SessionProjections', root.plugin(SessionProjections));
  await bounded('AgentStore', root.plugin(AgentStore));
  await bounded('SystemPrompt', root.plugin(SystemPrompt));
  await bounded('Tools', root.plugin(Tools));
  // Genuine LLM registry, with no adapters/routes: this smoke never wakes a model turn.
  await bounded('Llm', root.plugin(Llm));
  await bounded('JSONL', root.plugin(persistencePlugin, { root: join(directory, 'sessions'), compression: 'none' }));
  await bounded('Subagents', root.plugin(Subagents));
  await bounded('AgentLoop', root.plugin(AgentLoop));
  assert.ok(runtime.capabilities.has('agentLoop'), 'real patched lifecycle provider must register');
  const journal = new DeletionJournal(join(directory, 'journal'), (path, id) => SessionWriteLease.acquire(path, id));
  await journal.load();
  const rootId = SessionId('isolated-root');
  const childId = SessionId('isolated-child');
  const forkId = SessionId('isolated-independent-fork');
  const deletedIds = [rootId, childId];
  root.on('agent/disposed', ({ agent }) => { trace.push(`${agent.id}:detached-agent`); });

  async function create(id, meta = {}) {
    const handle = await bounded(`create ${id}`, root.agents.create({
      sessionId: id,
      meta: { cwd: directory, ...meta },
      agentOptions: { provider: 'not-invoked', model: 'no-network' },
      setup(agentCtx, agent) {
        agentCtx.effect(() => async () => {
          trace.push(`${id}:scope-start`);
          if (id === childId) { childScopeStarted.resolve(); await scopeRelease.promise; }
          await Promise.resolve();
          // The Session and durable writer must still be owned during async scope teardown.
          agent.session.append('working-directory/change', { cwd: directory });
          trace.push(`${id}:scope-done`);
        }, `smoke.async-resource(${id})`);
      },
    }));
    handles.push(handle);
    handle.agent.session.append('working-directory/change', { cwd: directory });
    return handle.agent;
  }
  const parent = await create(rootId);
  // Factory-created real local child: ancestry uses exactly the production Session metadata.
  // The real Subagent manager is mounted/drained, but no provider start/model execution is simulated.
  const child = await create(childId, { origin: 'subagent', parentSession: rootId, delegationDepth: 1 });
  await root.sessionPersistence.flush();
  // Exercise the actual data-first fork path, including the inherited cut and
  // the new createFromData transfer of an already acquired durable writer.
  const source = parent.session.readonlyView();
  const inherited = source.seq;
  const forkData = await bounded('fork data', source.fork(forkId, {
    at: SessionSeq(inherited - 1), meta: { parentSession: rootId },
  }));
  const forkHandle = await bounded('publish fork', root.agents.createFromData(forkData));
  handles.push(forkHandle);
  assert.equal(runtime.handles.get(forkId)?.agent, forkHandle.agent);
  assert.equal(forkHandle.agent.session.inheritedEventCount, inherited);
  await bounded('release fork before resume', forkHandle.dispose());
  assert.equal(runtime.handles.has(forkId), false);
  const resumed = await bounded('resume independent fork', root.agents.resume({ resumeSessionId: forkId }));
  handles.push(resumed);
  const fork = resumed.agent;
  assert.equal(runtime.handles.get(forkId)?.agent, fork);
  assert.equal(fork.session.inheritedEventCount, inherited);
  await root.sessionPersistence.flush();
  assert.deepEqual((await root.sessionPersistence.list()).map(row => row.header.id).sort(), [rootId, childId, forkId].sort());
  assert.deepEqual(new Set(runtime.descendantIds([rootId])), new Set(deletedIds));
  const oldSessions = [parent.session, child.session];
  const activities = [parent, child].map(agent => agent.runMaintenance(async signal => {
    trace.push(`${agent.id}:active`);
    await new Promise(resolveAbort => {
      if (signal.aborted) resolveAbort();
      else signal.addEventListener('abort', resolveAbort, { once: true });
    });
    assert.equal(signal.reason.kind, 'disposed');
    trace.push(`${agent.id}:abort`);
    if (agent.id === childId) { childAborted.resolve(); await activityRelease.promise; }
    agent.session.append('working-directory/change', { cwd: directory });
    trace.push(`${agent.id}:activity-done`);
  }));
  for (const activity of activities) void activity.catch(() => {});
  // Maintenance is active work although its public status is intentionally 'idle'.
  for (const agent of [parent, child]) assert.throws(() => agent.runMaintenance(async () => {}), /active work/);
  const cleanups = [];
  const notices = [];
  coordinator = new DeletionCoordinator({
    runtime, journal, persistence: root.sessionPersistence, agents: root.agents, sessions: root.sessions,
    subagents: root.subagents,
    schedule: { async checkSessionDeletion(ids, onClear) { assert.ok(ids.includes(rootId)); onClear?.(); return []; } },
    workspaces: {
      async stopDeletionSet(id, ids) { assert.equal(id, rootId); assert.deepEqual(ids, deletedIds); },
      enqueueOperation: action => action(),
      async forgetDeletedSessions(ids) { return { gone: ids, remaining: [] }; },
      announceDeletion(ids) { cleanups.push(...ids); },
    },
    publish(value) { notices.push(value); }, logger: console,
  });
  let deletionSettled = false;
  deletion = coordinator.delete(rootId);
  void deletion.then(() => { deletionSettled = true; }, () => { deletionSettled = true; });
  await bounded('child receives actual lifecycle cancel', Promise.race([childAborted.promise, deletion.then(() => { throw new Error('deletion completed without cancellation'); })]));
  assert.equal(deletionSettled, false);
  assert.equal(root.agents.get(childId), child);
  assert.equal(root.sessions.get(childId), child.session);
  assert.ok(await root.sessionPersistence.stat(childId), 'storage survives until active work finishes');
  assert.equal(journal.operation(rootId).phase, 'closing');
  activityRelease.resolve();
  await bounded('async scoped resource starts teardown', Promise.race([childScopeStarted.promise, deletion.then(() => { throw new Error('deletion skipped scope teardown'); })]));
  assert.equal(deletionSettled, false);
  assert.equal(root.agents.get(childId), child);
  assert.equal(root.sessions.get(childId), child.session);
  assert.ok(await root.sessionPersistence.stat(childId), 'storage survives async scoped teardown');
  scopeRelease.resolve();
  const result = await bounded('coordinator deletion', deletion);
  await bounded('real activities finish', Promise.all(activities));
  assert.equal(result.ok, true);
  assert.deepEqual(new Set(result.deletedIds), new Set(deletedIds));
  for (const agent of [parent, child]) {
    await agent.whenIdle();
    assert.equal(agent.status, 'idle');
    assert.equal(root.agents.get(agent.id), undefined);
    assert.equal(root.sessions.get(agent.id), undefined);
    assert.equal(runtime.handles.has(agent.id), false);
    assert.equal(await root.sessionPersistence.stat(agent.id), undefined);
    const index = suffix => trace.indexOf(`${agent.id}:${suffix}`);
    assert.ok(index('abort') < index('activity-done'));
    assert.ok(index('activity-done') < index('scope-start'));
    assert.ok(index('scope-start') < index('scope-done'));
    assert.ok(index('scope-done') < index('detached-agent'));
  }
  assert.equal(root.agents.get(forkId), fork);
  assert.equal(root.sessions.get(forkId), fork.session);
  assert.equal(runtime.deleted.has(forkId), false);
  assert.ok(await root.sessionPersistence.stat(forkId));
  assert.deepEqual(journal.data.operations, []);
  assert.deepEqual(new Set(journal.data.deletedIds), new Set(deletedIds));
  assert.equal(notices.length, 1);
  assert.deepEqual(cleanups, deletedIds);
  for (const session of oldSessions) {
    assert.throws(() => session.append('working-directory/change', { cwd: directory }), /cannot append outside a SessionStore/);
    await assert.rejects(root.agents.create({ sessionId: session.id, meta: { cwd: directory } }), error => error.code === 'deleted');
    await assert.rejects(root.agents.resume({ resumeSessionId: session.id }), error => error.code === 'deleted');
  }
  fork.session.append('working-directory/change', { cwd: directory });
  await root.sessionPersistence.flush();
  assert.deepEqual((await root.sessionPersistence.list()).map(row => row.header.id), [forkId]);
  // A surviving fork must still be readable, not merely have a header.
  const savedFork = await bounded('read fork after deleting source', root.sessionData.open(forkId, { mode: 'read' }));
  assert.equal(savedFork.inheritedEventCount, inherited);
  assert.equal((await savedFork.readEvents())[inherited].type, 'session/end-seed');
} finally {
  activityRelease.resolve();
  scopeRelease.resolve();
  // Unblock only the test's own waiters before awaiting any lifecycle finalizers.
  for (const handle of handles) {
    if (root.get('agents')?.get(handle.agent.id) === handle.agent) handle.agent.cancel({ kind: 'disposed' });
  }
  if (deletion) await bounded('settle deletion during cleanup', deletion.catch(() => {}));
  const cleanupResults = await bounded('dispose isolated handles', Promise.allSettled(handles.map(handle => handle.dispose())));
  await coordinator?.stop();
  await bounded('dispose isolated Cordis root', root.fiber.dispose());
  const target = resolve(directory);
  assert.equal(dirname(target), resolve(parentDirectory));
  assert.ok(basename(target).startsWith('dsh-delete-lifecycle-smoke-'));
  assert.equal(await realpath(target), target);
  await rm(target, { recursive: true, force: true });
  const failures = cleanupResults.filter(result => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Isolated lifecycle cleanup failed');
}
console.log('PASS: real Cordis/AgentLoop/SessionData/JSONL; data handover, resume, active cancellation, asynchronous scope drain, tree deletion, readable independent fork, and stale Session rejection.');
console.log('TRACE:', trace.join(' -> '));
