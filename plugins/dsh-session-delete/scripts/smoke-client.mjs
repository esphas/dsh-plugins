// Real Cordis + generated Client Remote gateway + Host gateway, isolated in memory.
// No browser emulation, profile loading, network, or deletion RPCs.
import './installed-resolver.mjs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtemp, realpath, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
const { Context } = await import('@deepseek-ai/cordis');
const { default: Registry } = await import('@deepseek-ai/dsh-typert-registry');
const { default: SessionStore } = await import('@deepseek-ai/dsh-session-store');
const { default: SessionData } = await import('@deepseek-ai/dsh-session-data-persisted');
const React = await import('react');
const ClientGateway = await import('../.build/client-gateway-test.mjs');
const Runtime = await import('../runtime-provider.js');
const Persistence = await import('../dist/persistence.js');
const { default: Schedule } = await import('../dist/schedule.js');
const { default: Host } = await import('../dist/host.js');

async function bounded(promise, label, ms = 8000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function observe(model, predicate, label) {
  let release;
  try {
    await bounded(new Promise(resolve => {
      const check = () => { if (predicate(model.getSnapshot())) resolve(); };
      release = model.subscribe(check); check();
    }), label);
  } finally { release?.(); }
}
let plugin;
vm.runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { plugin = definition.factory(name => { assert.equal(name, 'react'); return React; }); } } },
  AbortController, AbortSignal, setTimeout, clearTimeout, console,
}, { filename: 'session-delete-client-under-test.js' });
assert.ok(plugin?.apply);
// Windows may expose an 8.3 TEMP alias; the journal requires a canonical root.
const tempRoot = await realpath(tmpdir());
const directory = await mkdtemp(join(tempRoot, 'dsh-delete-client-smoke-'));
const host = new Context();
const clients = [];
const life = new AbortController();
const peer = { id: 'isolated-client', ctx: host, principal: { kind: 'owner' }, signal: life.signal, interactions: 'none', async dispose() { life.abort(); } };
const calls = [];
try {
  await host.plugin(Runtime, { stateRoot: join(directory, 'journal') });
  const runtime = host.sessionDeletionRuntime;
  let releaseCapability = runtime.registerCapability('agentLoop', {});
  host.provide('agentLoop', {});
  host.provide('agents', { get() {}, list() { return []; } });
  host.provide('subagents', { async drainDescendants() { throw new Error('No Agents in read-only smoke'); } });
  const noWrites = () => { throw new Error('No writes'); };
  host.provide('workspaceRegistry', {
    list: () => [], unpinSession: noWrites, unarchiveSession: noWrites,
    stopDeletionSet: noWrites, enqueueOperation: noWrites, forgetDeletedSessions: noWrites, announceDeletion: noWrites,
  });
  await host.plugin(SessionStore);
  await host.plugin(SessionData);
  await host.plugin(Registry);
  for (const [name, config] of [['dsh-storage'], ['dsh-storage-json', { root: join(directory, 'kv') }], ['dsh-storage-domain', { backend: 'json' }], ['dsh-api-remote-access'], ['dsh-api-gateway', {}]]) {
    const module = await import(`@deepseek-ai/${name}`); await host.plugin(module.default ?? module, config);
  }
  await host.plugin(Persistence, { root: join(directory, 'sessions'), compression: 'none' });
  await host.plugin(Schedule); await host.plugin(Host);
  const originalJournal = structuredClone(runtime.journal.data);
  const json = value => JSON.parse(JSON.stringify(value));
  for (const interactions of ['answer', 'none']) {
    const client = new Context(); clients.push(client);
    let model, menu;
    const slots = new Set();
    const diagnostics = [];
    const generation = { id: 1, host: { home: directory } };
    client.provide('connection', {
      interactions, isLoopback: true,
      generation: { getSnapshot: () => generation, subscribe: () => () => {} },
      state: { getSnapshot: () => 'connected', subscribe: () => () => {} },
      registerGenerationSource: () => () => {}, start: () => ({ stop() {} }),
      rpc: {
        async call(channel, endpoint, payload, signal) {
          assert.equal(channel, '/api'); assert.equal(endpoint, 'sessionDeletion/status', 'only readonly status is permitted');
          calls.push(endpoint);
          try { return { ok: true, value: json(await host.typertGateway.invoke({ namespace: 'sessionDeletion', method: 'status', args: json(payload.args), peer, signal })) }; }
          catch (error) { return { ok: false, error: { code: error.code ?? 'gateway/internal', message: error.message, details: error.details ?? {} } }; }
        },
        async *open(channel, endpoint, payload, signal) {
          assert.equal(channel, '/api'); assert.equal(endpoint, 'sessionDeletion/follow'); calls.push(endpoint);
          const source = await host.typertGateway.stream({ namespace: 'sessionDeletion', method: 'follow', args: json(payload.args), peer, signal });
          for await (const value of source) yield json(value);
        },
      },
    });
    await client.plugin(Registry); await client.plugin(ClientGateway);
    client.provide('remoteAccess', { source: (_, __, endpoint) => {
      assert.equal(endpoint, 'sessionDeletion/enqueue');
      return { getSnapshot: () => true, subscribe: () => () => {} };
    } });
    client.provide('locale', { register: () => () => {}, bind: () => key => key });
    client.provide('slots', {
      inject: (_slot, register) => register(),
      register: definition => {
        slots.add(definition.name);
        if (definition.name === 'shell.overlay') model = definition.inject().model;
        else assert.equal(definition.inject().hooks.deletionState, model);
        return () => slots.delete(definition.name);
      },
    });
    client.provide('contextMenus', { register: definition => { menu = definition; return () => {}; }, notify() {} });
    client.provide('sessions', {
      list: { getSnapshot: () => ({ ids: ['readonly-fixture'], byId: { 'readonly-fixture': {} } }) },
      refresh: async () => {}, binding: () => undefined, subagentAddress: () => undefined,
    });
    client.provide('workspaces', { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } });
    client.provide('uiWorkspace', { openSession() { throw new Error('No navigation'); }, startSession() { throw new Error('No navigation'); } });
    const fiber = await bounded(client.plugin({ ...plugin, apply(ctx) {
      Object.defineProperty(ctx, 'logger', { value: { warn: (...args) => diagnostics.push(args) } });
      return plugin.apply(ctx);
    } }), 'Client plugin mount');
    assert.ok(model && menu);
    try { await observe(model, state => state.ready, `status enables ${interactions} client`); }
    catch (error) { console.error('Client readiness diagnostic:', interactions, model.getSnapshot(), calls, diagnostics); throw error; }
    assert.equal(menu.id, 'session.delete');
    assert.equal(menu.target, 'session'); assert.equal(menu.order, 601);
    function checkMenu(label) {
      const actions = menu.resolve({ sessionId: 'readonly-fixture', displayTitle: 'Fixture' });
      assert.equal(actions.length, 1);
      const [action] = actions;
      assert.equal(action.label, label); assert.equal(action.disabled, false);
      assert.equal(action.afterContent, true); assert.ok(!action.separatorBefore);
      assert.equal(action.icon.key, 'workspace.delete'); assert.equal(action.danger, true);
      return action;
    }
    const action = checkMenu('delete');
    assert.equal(menu.resolve({ sessionId: 'missing' }).length, 0);
    action.run();
    assert.equal(model.getSnapshot().dialog.sessionId, 'readonly-fixture');
    assert.equal(model.getSnapshot().dialog.displayTitle, 'Fixture');
    assert.equal(model.cancel(), true);
    assert.ok(model.getSnapshot().jobRevision >= 0);
    assert.equal(model.getSnapshot().jobs.size, 0);
    assert.deepEqual([...slots], ['shell.overlay']);
    if (interactions === 'answer') {
      releaseCapability();
      await observe(model, state => !state.ready, 'capability loss reaches actual Client');
      checkMenu('unavailableMenu');
      releaseCapability = runtime.registerCapability('agentLoop', {});
      await observe(model, state => state.ready, 'capability recovery reaches actual Client');
      checkMenu('delete');
    }
    // Inject a read-only fixture snapshot into the Client only. No real RPC
    // mutates state; verify native menu feedback and scoped slot lifetimes.
    const frame = { type: 'baseline', revision: 0, ready: true, deletedIds: [], jobRevision: model.getSnapshot().jobRevision + 1,
      jobs: [{ sessionId: 'readonly-fixture', operationId: 'test', phase: 'checking' }] };
    await model.frame(frame);
    assert.ok(slots.has('sidebar.session.row.trailing') && slots.has('sidebar.session.row.hover'));
    const [pending] = menu.resolve({ sessionId: 'readonly-fixture' });
    assert.equal(pending.label, 'checking'); assert.equal(pending.disabled, true);
    action.run(); // Even a stale menu callback cannot reopen an admitted target.
    assert.equal(model.getSnapshot().dialog, null);
    await model.frame({ ...frame, jobs: [], jobRevision: frame.jobRevision + 1 });
    assert.deepEqual([...slots], ['shell.overlay']);
    checkMenu('delete');
    await bounded(fiber.dispose(), 'Client plugin disposal');
    assert.equal(slots.size, 0);
    assert.equal(client.remote.sessionDeletion, undefined, 'owned generated namespace is unmounted');
    await bounded(client.fiber.dispose(), 'Client root disposal');
  }
  assert.ok(calls.includes('sessionDeletion/status') && calls.includes('sessionDeletion/follow'));
  assert.deepEqual(runtime.journal.data, originalJournal);
  assert.deepEqual(await readdir(join(directory, 'journal')), [], 'read-only probes create neither a journal nor a lease');
  console.log('PASS: real Client $mount/status/follow and Host gateway; readiness loss/recovery, passive-client fallback, ownership disposal, zero deletion calls or journal writes.');
} finally {
  life.abort();
  for (const client of clients.reverse()) await bounded(client.fiber.dispose(), 'Client cleanup');
  await bounded(host.fiber.dispose(), 'Host cleanup');
  const target = resolve(directory);
  assert.equal(dirname(target), tempRoot); assert.ok(basename(target).startsWith('dsh-delete-client-smoke-'));
  await rm(target, { recursive: true, force: true });
}
