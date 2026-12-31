// Run in a fresh Desktop Electron process with --expose-internals. Deliberately
// do NOT import installed-resolver.mjs: it would hide missing linked peers.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertDsh, assertManifest, expectedPeer, supportedDsh } from '../adapters/compatibility.js';
import { checkInstallation } from './check-upstream.mjs';

const name = 'dsh-session-delete';
assert.ok(process.argv[2], 'Pass the unpacked release directory, not the source checkout');
const release = await realpath(process.argv[2]);
assert.ok(!existsSync(join(release, 'node_modules')), 'Release must not have a private dependency tree');
const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json');
const installed = createRequire(installAnchor);
const manifest = installed(join(release, 'package.json'));
assert.equal(manifest.name, name);
const temp = await realpath(tmpdir());
const home = await mkdtemp(join(temp, 'dsh-link-smoke-'));
const dir = join(home, 'profiles', 'fixture');
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = 'fixture';
process.env.DSH_PROFILE_DIR = dir;
const local = createRequire(join(dir, 'package.json'));
const sessionRoot = join(home, 'sessions');

async function verify() {
  const { loadProfileDirectory, createRuntimeResolution, PluginPackages, evaluatePluginCompatibility, getDshRuntimeVersion } = installed('@deepseek-ai/dsh-app-boot');
  const { Context, Service } = installed('@deepseek-ai/cordis');
  const profile = loadProfileDirectory('dsh', dir, installAnchor, { userLayer: false });
  assert.deepEqual(profile.skippedBundles, []);
  assertManifest(manifest);
  const version = assertDsh(getDshRuntimeVersion());
  assert.equal(await checkInstallation(process.env.DSH_INSTALL_DIR), version);
  const info = installed(join(release, 'dist/build-info.json'));
  assert.deepEqual(info.supportedDsh, supportedDsh);
  assertDsh(info.dshVersion);
  for (const target of supportedDsh) assert.equal(evaluatePluginCompatibility(manifest, {}, target), undefined);
  for (const target of ['0.3.0-rc.5', '0.4.0-alpha.3', '0.4.0-rc.3', '0.4.0']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, target), `Unexpected admission: ${target}`);
  }
  const rows = profile.layers.flatMap(layer => layer.patches.flatMap(patch => patch.insert ?? []));
  assert.deepEqual(rows.map(row => row.name), ['/runtime', '/persistence', '/agent-loop', '/schedule', ''].map(s => name + s));
  const resolution = await createRuntimeResolution({ installAnchor, profile, home });
  assert.equal(resolution.linkedRoots.length, 1);
  const ctx = new Context();
  try {
    const packages = new PluginPackages(ctx, { resolution });
    // Exercise the official linked resolver under parallel startup, not just
    // after the runtime provider has already warmed the module cache.
    const owner = createRequire(installed.resolve('@deepseek-ai/dsh-session-persistence-jsonl'));
    const imports = rows.map(async row => {
      const file = local.resolve(row.name);
      assert.equal(file, join(release, manifest.exports['.' + row.name.slice(name.length)]));
      const module = await import(pathToFileURL(file).href);
      return module.default ?? module;
    });
    const [entries, shared] = await Promise.all([
      Promise.all(imports), import(pathToFileURL(owner.resolve('p-limit')).href),
    ]);
    assert.equal(typeof shared.default, 'function');
    const [Runtime, Persistence, AgentLoop, Schedule, Host] = entries;
    const linked = createRequire(join(release, 'package.json'));
    const host = new Map(resolution.entries.filter(entry => entry.scope === 'installation').map(entry => [entry.name, entry]));
    for (const pkg of Object.keys(manifest.peerDependencies)) {
      assert.equal(host.get(pkg)?.version, expectedPeer(pkg, version), `Unexpected Desktop version for ${pkg}`);
      // Some packages (e.g. node-addon-system/flock) only export subpaths.
      const selected = packages.packageOf(pkg, pathToFileURL(join(release, 'index.js')).href);
      assert.equal(selected?.dir, host.get(pkg).packageDir, `Unexpected private copy of ${pkg}`);
    }
    assert.equal(linked('@deepseek-ai/cordis').Service, Service);
    assert.notEqual(Schedule, installed('@deepseek-ai/dsh-schedule').default, 'must use the guarded scheduler');
    console.log(`PASS: linked ${name}@${manifest.version}, ${entries.length} Host entries and ${Object.keys(manifest.peerDependencies).length} shared peers.`);

    // Mount all five implementations together. Only the directory policy is a fixture;
    // neither the lifecycle capability nor the storage/schedule barriers are mocked.
    ctx.provide('workingDirectory', { get: session => session.header.cwd ?? home });
    await ctx.plugin(Runtime, { stateRoot: join(home, 'journal') });
    const mount = async (pkg, config) => {
      const plugin = installed(`@deepseek-ai/dsh-${pkg}`);
      await ctx.plugin(plugin.default ?? plugin, config);
    };
    for (const pkg of ['session-store', 'session-data-persisted', 'session-projection', 'agent', 'system-prompt', 'tools', 'llm', 'storage']) await mount(pkg);
    await mount('storage-json', { root: join(home, 'kv') });
    await mount('storage-domain', { backend: 'json' });
    for (const pkg of ['typert-registry', 'api-remote-access', 'api-gateway']) await mount(pkg);
    await ctx.plugin(Persistence, { root: sessionRoot, compression: 'none' });
    await mount('subagent');
    await ctx.plugin(AgentLoop);
    await mount('workspace');
    await ctx.plugin(Schedule);
    await ctx.plugin(Host);
    const controller = new AbortController();
    const peer = { id: 'fixture', ctx, principal: { kind: 'owner' }, signal: controller.signal, interactions: 'none', async dispose() { controller.abort(); } };
    const status = await ctx.typertGateway.invoke({ namespace: 'sessionDeletion', method: 'status', args: {}, peer });
    assert.equal(status.ready, true, status.unavailableReason);
    assert.deepEqual(status.deletedIds, []);
    assert.deepEqual(status.jobs, []);
    assert.ok(Number.isSafeInteger(status.jobRevision));
    const { SessionId } = installed('@deepseek-ai/dsh-session');
    const id = SessionId('link-fixture');
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: home }, agentOptions: { provider: 'fixture', model: 'no-network' } });
    try {
      handle.agent.session.append('working-directory/change', { cwd: home });
      await ctx.sessionPersistence.flush();
      assert.deepEqual((await ctx.sessionPersistence.list()).map(row => row.header.id), [id]);
      const workspace = await ctx.workspaceRegistry.create(home);
      if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id);
      assert.ok(workspace.sessionIds.includes(id));
      assert.deepEqual(await ctx.schedule.checkSessionDeletion([id]), []);
      if (process.argv[3] === '--quick') {
        console.log('PASS: all five providers mounted together, owner status ready, workspace and JSONL session visible, Schedule barrier clear.');
        return;
      }
      const stops = [], removed = [];
      ctx.on('workspace/session-stop', async ({ sessionIds }) => {
        stops.push([...sessionIds]);
        if (sessionIds.includes(id)) await handle.dispose();
      });
      ctx.on('workspace/session-deleted', ({ sessionIds }) => { removed.push([...sessionIds]); });
      const result = await ctx.typertGateway.invoke({ namespace: 'sessionDeletion', method: 'delete', args: { request: { sessionId: id } }, peer });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(stops, [[id]]);
      assert.deepEqual(removed, [[id]]);
      assert.equal(workspace.sessionIds.includes(id), false);
      assert.equal(ctx.agents.get(id), undefined);
    } finally { await handle.dispose(); }
    assert.equal(await ctx.sessionPersistence.stat(id), undefined);
    console.log('PASS: all five providers mounted together, owner status ready, workspace and JSONL session visible, Schedule barrier clear, live owner released and fixture deletion announced.');
  } finally { await ctx.fiber.dispose(); }
}

try {
  await mkdir(join(dir, 'node_modules'), { recursive: true });
  await symlink(release, join(dir, 'node_modules', name), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { [name]: `link:${release}` }, dsh: { profile: { bundles: [name] } } }));
  await verify();
} finally {
  assert.equal(dirname(await realpath(home)), temp);
  assert.ok(basename(home).startsWith('dsh-link-smoke-'));
  await rm(home, { recursive: true, force: true });
}
