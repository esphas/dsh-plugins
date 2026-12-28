// Runtime-level check, separate from each bundle's functional smoke test. No real profile is loaded.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const registry = createRequire(import.meta.url)('./local-bundles.json')
const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const installed = createRequire(anchor)
const temp = await realpath(tmpdir())
const home = await mkdtemp(join(temp, 'dsh-local-links-'))
const dir = join(home, 'profiles', 'fixture')
Object.assign(process.env, { DSH_HOME: home, DSH_PROFILE_DIR: dir, DSH_PROFILE: 'fixture' })
try {
  const { loadProfileDirectory, createRuntimeResolution, PluginPackages, getDshRuntimeVersion, evaluatePluginCompatibility } = installed('@deepseek-ai/dsh-app-boot')
  const { Context } = installed('@deepseek-ai/cordis')
  const version = getDshRuntimeVersion()
  assert.equal(version, process.argv[2], 'Desktop changed since review')
  const entries = new Map()
  const expectedRows = []
  const deps = {}
  await mkdir(join(dir, 'node_modules'), { recursive: true })
  const checks = JSON.parse(process.env.DSH_LOCAL_CHECKS ?? '{}')
  for (const path of process.argv.slice(3)) {
    const root = await realpath(path)
    const pkg = installed(join(root, 'package.json'))
    assert.ok(Object.hasOwn(registry, pkg.name) && !Object.hasOwn(deps, pkg.name), `Unknown or repeated bundle: ${pkg.name}`)
    const spec = registry[pkg.name]
    assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, `DSH refused ${pkg.name}`)
    if (pkg.engines?.dsh === undefined) {
      assert.ok(spec.reviewedDsh?.includes(version), `Missing reviewed DSH for ${pkg.name}`)
    } else if ((spec.confidence ?? 'low') === 'low' || pkg.name === 'dsh-session-delete') {
      const approved = pkg.engines.dsh.split('||').map(v => v.trim().replace(/^=/, ''))
      assert.ok(approved.includes(version) && approved.every(v => /^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(v)))
    }
    deps[pkg.name] = `link:${root}`
    const link = join(dir, 'node_modules', pkg.name)
    await mkdir(dirname(link), { recursive: true })
    await symlink(root, link, 'junction')
    for (const [id, key] of Object.entries(spec.entries)) {
      assert.match(key, /^\.(?:\/[\w-]+)*$/)
      const name = pkg.name + key.slice(1)
      const file = pkg.exports[key]
      assert.ok(typeof file === 'string' && file.startsWith('./') && !file.includes('\\') && !file.split('/').includes('..'))
      assert.ok(!entries.has(name), `Duplicate module: ${name}`)
      entries.set(name, join(root, file))
      expectedRows.push([id, name])
    }
  }
  const bundles = Object.keys(deps)
  assert.ok(bundles.length)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: deps, dsh: { profile: { bundles } } }))
  const profile = loadProfileDirectory('dsh', dir, anchor, { userLayer: false })
  assert.deepEqual(profile.skippedBundles, [])
  const rows = profile.layers.flatMap(layer => layer.patches.flatMap(patch => patch.insert ?? []))
  assert.deepEqual(rows.map(row => [row.id, row.name]), expectedRows)
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
  const resolution = await createRuntimeResolution({ installAnchor: anchor, profile, home })
  assert.equal(resolution.linkedRoots.length, bundles.length)
  const ctx = new Context()
  try {
    new PluginPackages(ctx, { resolution })
    const local = createRequire(join(dir, 'package.json'))
    const plugins = new Map()
    for (const [name, entry] of entries) {
      assert.equal(local.resolve(name), entry)
      const mod = await import(pathToFileURL(entry).href)
      plugins.set(name, mod.default ?? mod)
    }
    const composer = plugins.get('dsh-composer-enter-bindings')
    if (composer && ['host', 'both', 'compat'].includes(checks.packages?.['dsh-composer-enter-bindings']?.scope)) {
      assert.equal(composer.Config({}).enterMode.get(), 'send')
      assert.equal(composer.Config({ enterMode: 'newline' }).enterMode.get(), 'newline')
      await ctx.plugin(composer)
    }
    if (checks.integration) {
      assert.ok(plugins.has('dsh-session-delete') && plugins.has('multiverse'))
      await combined(ctx, plugins)
    }
    console.log(`PASS: DSH ${version}, ${entries.size} linked entries: ${bundles.join(', ')}`)
  } finally { await ctx.fiber.dispose() }
} finally {
  assert.equal(dirname(await realpath(home)), temp)
  assert.ok(basename(home).startsWith('dsh-local-links-'))
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}

// The individual smoke tests do not exercise the Multiverse tool on the replacement
// AgentLoop. Keep the test entirely in the isolated fixture and never delete a session.
async function combined(ctx, plugins) {
  const cwd = join(home, 'workspace')
  await mkdir(cwd)
  const mount = async (name, config) => {
    const mod = installed('@deepseek-ai/dsh-' + name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  ctx.provide('workingDirectory', { get: () => cwd, ensure: async () => cwd })
  await ctx.plugin(plugins.get('dsh-session-delete/runtime'), { stateRoot: join(home, 'journal') })
  for (const pkg of ['session-store', 'session-data-persisted', 'session-projection', 'agent', 'system-prompt', 'tools', 'llm', 'storage']) await mount(pkg)
  await mount('storage-json', { root: join(home, 'kv') })
  await mount('storage-domain', { backend: 'json' })
  for (const pkg of ['typert-registry', 'api-remote-access', 'api-gateway', 'tool-registry-native', 'subprocess-local', 'shell-env', 'sandbox-local']) await mount(pkg)
  await mount('sandbox-policy', { mode: 'workspace-write', workspaceRoot: cwd })
  for (const pkg of ['pwsh-sandbox', 'jobs-local', 'tool-pwsh', 'tool-jobs']) await mount(pkg)
  await ctx.plugin(plugins.get('dsh-session-delete/persistence'), { root: join(home, 'sessions'), compression: 'none' })
  await mount('subagent')
  await ctx.plugin(plugins.get('dsh-session-delete/agent-loop'))
  await mount('workspace')
  for (const name of ['dsh-session-delete/schedule', 'dsh-session-delete', 'multiverse']) await ctx.plugin(plugins.get(name))
  const controller = new AbortController()
  const peer = { id: 'fixture', ctx, principal: { kind: 'owner' }, signal: controller.signal, interactions: 'none', async dispose() { controller.abort() } }
  const status = await ctx.typertGateway.invoke({ namespace: 'sessionDeletion', method: 'status', args: {}, peer })
  assert.equal(status.ready, true, status.unavailableReason)
  const { SessionId } = installed('@deepseek-ai/dsh-session')
  const { ToolStep } = installed('@deepseek-ai/dsh-tools/pipeline')
  const id = SessionId('local-batch-fixture')
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd }, agentOptions: { provider: 'fixture', model: 'no-network' } })
  try {
    const { agent } = handle
    assert.equal(ctx.agents.get(id), agent)
    const args = { description: 'Check private desktop on replacement AgentLoop', command: 'Write-Output $env:MULTIVERSE_DESKTOP', timeoutMs: 10000 }
    const { results } = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(20000), toolStep: ToolStep.capture(ctx.tools, agent),
      calls: [{ type: 'tool-call', id: 'test-local-batch', name: 'desktop_exec', arguments: JSON.stringify(args) }] })
    assert.equal(results[0].result.isError, false, JSON.stringify(results[0].result))
    assert.match(results[0].result.value, /Multiverse-[0-9a-f]{32}/)
    agent.session.append('working-directory/change', { cwd })
    await ctx.sessionPersistence.flush()
    const workspace = await ctx.workspaceRegistry.create(cwd)
    assert.equal(ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId), cwd)
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id)
    assert.ok(workspace.sessionIds.includes(id))
    assert.ok(await ctx.sessionPersistence.stat(id))
    assert.deepEqual(await ctx.schedule.checkSessionDeletion([id]), [])
  } finally { await handle.dispose() }
  assert.equal(ctx.agents.get(id), undefined)
  console.log('PASS: sessionDeletion ready, desktop_exec on replacement AgentLoop, workspace and schedule verified')
}
