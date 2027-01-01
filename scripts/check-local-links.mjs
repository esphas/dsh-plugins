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
    // Confidence selects smoke coverage, not a stricter version policy.
    assert.ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim(), `Missing engines.dsh for ${pkg.name}`)
    assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, `DSH refused ${pkg.name}`)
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
    console.log(`PASS: DSH ${version}, ${entries.size} linked entries: ${bundles.join(', ')}`)
  } finally { await ctx.fiber.dispose() }
} finally {
  assert.equal(dirname(await realpath(home)), temp)
  assert.ok(basename(home).startsWith('dsh-local-links-'))
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}
