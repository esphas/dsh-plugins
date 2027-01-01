// Follow one menu action to a recording workspaceRegistry in a temporary profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

const { name, version } = manifest
const release = await realpath(process.argv[2])
const installAnchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const installed = createRequire(installAnchor)
const temp = await realpath(tmpdir())
const home = await mkdtemp(join(temp, 'dsh-delete-smoke-'))
const dir = join(home, 'profiles', 'fixture')
Object.assign(process.env, { DSH_HOME: home, DSH_PROFILE: 'fixture', DSH_PROFILE_DIR: dir })

async function check(host, local) {
  const calls = []
  host.provide('workspaceRegistry', { async deleteSession(id) { calls.push(id); return [id] } })
  for (const pkg of ['typert-registry', 'api-remote-access', 'api-gateway']) {
    const mod = installed(`@deepseek-ai/dsh-${pkg}`)
    await host.plugin(mod.default ?? mod)
  }
  await host.plugin((await import(pathToFileURL(local.resolve(name)))).default)
  const signal = AbortSignal.timeout(10000)
  const peer = { id: 'fixture', ctx: host, principal: { kind: 'owner' }, interactions: 'none', signal }
  let client, menu, dialog, request
  globalThis.window = { __ModuleLoader__: { load(entry) { client = entry.factory() } } }
  try { await import(pathToFileURL(local.resolve(`${name}/client`))) } finally { delete globalThis.window }
  const ctx = {
    effect: setup => setup(), inject: (_, setup) => setup(ctx),
    locale: { register() {}, bind: () => key => key },
    remoteAccess: { whenAccess: (_, mount) => mount() },
    slots: { inject: (_, mount) => mount(), register(def) { dialog = def.inject() } },
    contextMenus: { register(def) { menu = def }, notify() {} },
    remote: {
      $mount({ descriptors: [{ namespace, method }] }) {
        this[namespace] = { async [method](sessionId) {
          request = host.typertGateway.invoke({ namespace, method, args: { sessionId }, peer, signal })
          return { ok: true, value: await request }
        } }
      },
    },
    workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    sessions: { refresh() {}, list: { getSnapshot: () => ({ ids: [] }) },
      retainInfo: () => ({ getSnapshot: () => ({ retainedBy: {} }) }) },
  }
  await client.apply(ctx)
  function open(sessionId) {
    menu.resolve({ sessionId })[0].run()
    return dialog.hooks.deletionDialog.getSnapshot()
  }
  dialog.cancel(open('cancelled'))
  assert.equal(request, undefined)
  await dialog.confirm(open('selected'))
  await request
  assert.deepEqual(calls, ['selected'])
}

try {
  const { loadProfileDirectory, createRuntimeResolution, PluginPackages } = installed('@deepseek-ai/dsh-app-boot')
  const { Context } = installed('@deepseek-ai/cordis')
  const file = join(dir, 'package.json')
  await mkdir(join(dir, 'node_modules'), { recursive: true })
  await symlink(release, join(dir, 'node_modules', name), 'junction')
  await writeFile(file, JSON.stringify({ name: 'fixture', dependencies: { [name]: `link:${release}` }, dsh: { profile: { bundles: [name] } } }))
  const profile = loadProfileDirectory('dsh', dir, installAnchor, { userLayer: false })
  const resolution = await createRuntimeResolution({ installAnchor, profile, home })
  const host = new Context()
  try {
    new PluginPackages(host, { resolution })
    await check(host, createRequire(file))
  } finally { await host.fiber.dispose() }
} finally {
  assert.equal(dirname(await realpath(home)), temp)
  assert.ok(basename(home).startsWith('dsh-delete-smoke-'))
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}
console.log(`PASS: linked ${name}@${version}`)
