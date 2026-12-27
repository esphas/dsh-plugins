// Run under Desktop Electron. No loader hooks or local dependencies.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const installed = createRequire(anchor)
const release = await realpath(process.argv[2])
const manifest = installed(join(release, 'package.json'))
assert.equal(manifest.name, 'multiverse')
assert.ok(!existsSync(join(release, 'node_modules')))
assert.ok(existsSync(join(release, 'dist/multiverse.exe')))
const temp = await realpath(tmpdir())
const home = await mkdtemp(join(temp, 'multiverse-profile-'))
const dir = join(home, 'profiles', 'fixture')
const cwd = join(home, 'test workspace')
Object.assign(process.env, { DSH_HOME: home, DSH_PROFILE: 'fixture', DSH_PROFILE_DIR: dir })

async function verify() {
  const { loadProfileDirectory, createRuntimeResolution, PluginPackages, getDshRuntimeVersion, evaluatePluginCompatibility } = installed('@deepseek-ai/dsh-app-boot')
  const { Context } = installed('@deepseek-ai/cordis')
  const approved = ['0.4.0-rc.1']
  const current = getDshRuntimeVersion()
  assert.ok(approved.includes(current), `Unaudited DSH runtime ${current}`)
  assert.equal(manifest.engines.dsh, approved.map(v => '=' + v).join(' || '))
  for (const pkg of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/cordis']) {
    const version = installed(`${pkg}/package.json`).version
    assert.equal(manifest.peerDependenciesMeta[pkg].optional, true)
    assert.equal(manifest.peerDependencies[pkg], pkg === '@deepseek-ai/cordis' ? version : `=${current}`)
    if (pkg !== '@deepseek-ai/cordis') assert.equal(version, current, `Mixed ${pkg} and runtime`)
  }
  for (const v of approved) assert.equal(evaluatePluginCompatibility(manifest, {}, v), undefined)
  for (const v of ['0.3.0-rc.5', '0.3.0', '0.4.0-alpha.3', '0.4.0-rc.2', '0.4.0']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, v), `Unexpected admission: ${v}`)
  }
  const profile = loadProfileDirectory('dsh', dir, anchor, { userLayer: false })
  assert.deepEqual(profile.skippedBundles, [])
  const rows = profile.layers.flatMap(layer => layer.patches.flatMap(patch => patch.insert ?? []))
  assert.deepEqual(rows.map(row => row.name), ['multiverse'])
  const resolution = await createRuntimeResolution({ installAnchor: anchor, profile, home })
  assert.equal(resolution.linkedRoots.length, 1)
  const ctx = new Context()
  try {
    const packages = new PluginPackages(ctx, { resolution })
    const local = createRequire(join(dir, 'package.json'))
    const entry = local.resolve(rows[0].name)
    assert.equal(entry, join(release, 'index.js'))
    for (const locale of ['zh', 'en']) assert.ok(local(`multiverse/locale/${locale}.json`).meta.description.includes('desktop_exec'))
    assert.equal(local.resolve('multiverse/icon'), join(release, 'icon.svg'))
    assert.equal(local.resolve('multiverse/client'), join(release, 'client.js'))
    assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
    assert.ok(existsSync(join(release, 'scripts/Assert-Multiverse.ps1')))
    const url = pathToFileURL(entry).href
    const plugin = await import(url)
    for (const pkg of Object.keys(manifest.peerDependencies)) {
      assert.equal(packages.packageOf(pkg, url)?.dir, dirname(installed.resolve(`${pkg}/package.json`)))
    }
    assert.equal(packages.packageOf('@deepseek-ai/dsh-tools', url)?.dir, dirname(installed.resolve('@deepseek-ai/dsh-tools/package.json')))
    const mount = async (name, config) => {
      const mod = installed('@deepseek-ai/dsh-' + name)
      await ctx.plugin(mod.default ?? mod, config)
    }
    ctx.provide('workingDirectory', { get: () => cwd, ensure: async () => cwd })
    for (const name of ['session-store', 'session-data-persisted', 'session-projection', 'agent', 'system-prompt', 'tools', 'llm', 'tool-registry-native', 'subprocess-local', 'shell-env', 'sandbox-local']) await mount(name)
    for (const name of ['typert-registry', 'api-remote-access', 'api-gateway']) await mount(name)
    await mount('sandbox-policy', { mode: 'danger-full-access', workspaceRoot: cwd })
    for (const name of ['pwsh-sandbox', 'jobs-local', 'tool-pwsh', 'tool-jobs', 'agent-loop']) await mount(name)
    await ctx.plugin(plugin)
    const { SessionId } = installed('@deepseek-ai/dsh-session')
    const handle = await ctx.agents.create({ sessionId: SessionId('multiverse-test'), meta: { cwd }, agentOptions: { provider: 'fixture', model: 'no-network' } })
    try {
      const { agent } = handle
      const peer = { id: 'fixture', ctx, principal: { kind: 'owner' }, signal: AbortSignal.timeout(80000), interactions: 'none', async dispose() {} }
      const control = (fields = {}, sessionId = agent.id, actor = peer) => ctx.typertGateway.invoke({ namespace: 'multiverse', method: 'control',
        args: { request: { sessionId, action: 'status', ...fields } }, peer: actor })
      assert.deepEqual(await control(), { enabled: false, runs: [] })
      await assert.rejects(control({ action: 'set', enabled: true }, agent.id, { ...peer, principal: { kind: 'guest' } }))
      await assert.rejects(control({ action: 'set', enabled: 'yes' }))
      await assert.rejects(control({ action: 'frame', runId: 'bad' }))
      assert.equal((await control()).enabled, false)
      const { ToolStep } = installed('@deepseek-ai/dsh-tools/pipeline')
      const call = async (name, args, caller = agent) => {
        const toolStep = ToolStep.capture(ctx.tools, caller)
        const { results } = await ctx.tools.execute({ agent: caller, signal: AbortSignal.timeout(25000), toolStep, calls: [{ type: 'tool-call', id: 'check-' + crypto.randomUUID(), name, arguments: JSON.stringify(args) }] })
        return results[0].result
      }
      const run = (command, extra = {}) => call('desktop_exec', { description: 'Test private desktop integration', command, timeoutMs: 10000, ...extra })
      const shell = (command, extra = {}) => call('pwsh', { description: 'Test session routing', command, ...extra })
      const marker = 'Write-Output "identity=$env:MULTIVERSE_DESKTOP"'
      assert.equal((await shell(marker)).value.stdout.text.trim(), 'identity=')
      assert.equal((await control({ action: 'set', enabled: true })).enabled, true)
      assert.equal((await control({}, 'multiverse-other')).enabled, false)
      const routed = await shell(marker + '; exit 37')
      assert.equal(routed.value?.exitCode, 37, JSON.stringify(routed))
      assert.match(routed.value.stdout.text.trim(), /^identity=Multiverse-[a-f0-9]{32}$/)
      assert.equal(routed.value.stderr.text, '')
      const promoted = await shell('Start-Sleep -Milliseconds 500; ' + marker, { timeoutMs: 100 })
      assert.equal(promoted.value?.kind, 'promoted', JSON.stringify(promoted))
      const resumed = await call('job_output', { job_id: promoted.value.jobId, wait: true, timeout_ms: 10000 })
      assert.match(JSON.stringify(resumed.content), /identity=Multiverse-/)
      const nestedGuard = ctx.tools.guard(exec => exec.name === 'pwsh' && exec.arguments.command.includes('MULTIVERSE_COMMAND') ? 'blocked delegated launch' : undefined)
      assert.match(JSON.stringify(await shell(marker)), /blocked delegated launch/)
      await nestedGuard()
      assert.deepEqual((await control()).runs, [])
      console.log('PASS: owner control, session default, typed pwsh result, timeout promotion and nested guard')
      const probe = 'Write-Output "隔离=$env:MULTIVERSE_DESKTOP"; Write-Output $PWD.Path; exit 31'
      const result = await run(probe)
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.match(result.value, /隔离=Multiverse-[a-f0-9]{32}/)
      assert.ok(result.value.includes(cwd), result.value)
      assert.match(result.value, /\[exit code: 31\]/)
      console.log('PASS: packaged Host, native Agent -> desktop_exec -> DSH pwsh -> private desktop, cwd, UTF-8 and exit code')
      await copyFile(new URL('../test/WindowProbe.cs', import.meta.url), join(cwd, 'WindowProbe.cs'))
      const graphics = await run('& "$env:windir\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe" /nologo /platform:x64 /out:probe.exe WindowProbe.cs; if ($LASTEXITCODE) { exit 1 }; $p = Start-Process .\\probe.exe -NoNewWindow -Wait -PassThru; exit $p.ExitCode')
      assert.match(graphics.value ?? JSON.stringify(graphics), /PASS popup and 12 frames/)
      assert.doesNotMatch(graphics.value, /\[exit code:/)
      console.log(graphics.value)
      await copyFile(new URL('../test/PreviewProbe.cs', import.meta.url), join(cwd, 'PreviewProbe.cs'))
      const other = await ctx.agents.create({ sessionId: SessionId('multiverse-other'), meta: { cwd }, agentOptions: { provider: 'fixture', model: 'no-network' } })
      try {
        const preview = await shell('& "$env:windir\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe" /nologo /platform:x64 /out:preview.exe PreviewProbe.cs; if ($LASTEXITCODE) { exit 1 }; $p = Start-Process .\\preview.exe -ArgumentList $env:MULTIVERSE_DESKTOP -NoNewWindow -Wait -PassThru; exit $p.ExitCode', { run_in_background: true })
        const job_id = preview.value?.jobId
        assert.ok(job_id, JSON.stringify(preview))
        const view = (await control()).runs.find(r => r.job === job_id)
        assert.ok(view?.preview)
        assert.deepEqual(view, { id: view.id, label: 'Test session routing', job: job_id, preview: true })
        const normal = await call('pwsh', { description: 'Check unrelated session', command: marker }, other.agent)
        assert.equal(normal.value.stdout.text.trim(), 'identity=')
        const request = { action: 'frame', runId: view.id }
        assert.deepEqual(await control(request, other.agent.id), { status: 'ended', enabled: false, runs: [] })
        for (const [color, next] of [['red', 'blue'], ['blue', 'done']]) {
          const deadline = Date.now() + 9000
          let frame
          do {
            await delay(550)
            frame = await control(request)
          } while (frame.status !== 'frame' && frame.status !== 'ended' && Date.now() < deadline)
          assert.equal(frame.status, 'frame', `Gateway preview ${color}: ${frame.status}`)
          assert.equal(frame.width, 960)
          assert.equal(frame.height, 540)
          await writeFile(join(cwd, `${color}.jpg`), Buffer.from(frame.jpeg, 'base64'))
          await writeFile(join(cwd, next), '')
        }
        const result = await call('job_output', { job_id, wait: true, timeout_ms: 5000 })
        assert.match(JSON.stringify(result.content), /ready blue/)
        assert.equal(ctx.jobs.get(job_id, agent.id).exitCode, 0, JSON.stringify(result))
        assert.equal((await control(request)).status, 'ended')
        console.log('PASS: concurrent unrelated session, background pwsh, Gateway JPEG preview, no cross-session or stale frame')
      } finally { await other.dispose() }
      const guard = ctx.tools.guard(exec => exec.name === 'pwsh' ? 'fixture blocked shell' : undefined)
      const denied = await run(probe)
      assert.ok(denied.isError && JSON.stringify(denied).includes('fixture blocked shell'), JSON.stringify(denied))
      await guard()
      console.log('PASS: nested pwsh guard enforced')
      const bg = await run('Write-Output "background=$env:MULTIVERSE_DESKTOP"', { run_in_background: true })
      const id = /started background job (\S+)/.exec(bg.value)?.[1]
      assert.ok(id, JSON.stringify(bg))
      assert.ok(bg.value.includes(`job=${id}`))
      const collected = await call('job_output', { job_id: id, wait: true, timeout_ms: 15000 })
      assert.match(JSON.stringify(collected.content), /background=Multiverse-/)
      console.log('PASS: DSH background submission and job_output')
      const long = await run(`$child = Start-Process "$PSHOME\\pwsh.exe" -ArgumentList '-NoProfile','-Command','Start-Sleep 30' -NoNewWindow -PassThru; Write-Output "shell-pid=$PID child-pid=$($child.Id)"; Start-Sleep 30`, { run_in_background: true, timeoutMs: 20000 })
      const longId = /started background job (\S+)/.exec(long.value)?.[1]
      assert.ok(longId, JSON.stringify(long))
      const active = (await control()).runs.find(r => r.job === longId)
      assert.ok(active?.preview)
      assert.equal(active.label, 'Test private desktop integration')
      assert.equal((await control({ action: 'frame', runId: active.id }, 'multiverse-other')).status, 'ended')
      const progress = await call('job_output', { job_id: longId, wait: true, timeout_ms: 8000 })
      const pid = Number(/shell-pid=(\d+)/.exec(JSON.stringify(progress.content))?.[1])
      const childPid = Number(/child-pid=(\d+)/.exec(JSON.stringify(progress.content))?.[1])
      const stopped = await call('job_kill', { job_id: longId, reason: 'multiverse cancellation fixture' })
      assert.ok(!stopped.isError, JSON.stringify(stopped))
      await call('job_output', { job_id: longId, wait: true, timeout_ms: 10000 })
      assert.ok(pid > 0, JSON.stringify(progress))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.ok(childPid > 0, JSON.stringify(progress))
      assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
      assert.deepEqual((await control()).runs, [])
      console.log('PASS: DSH job_kill terminated the private shell')
      const { setSandboxMode } = installed('@deepseek-ai/dsh-sandbox-policy')
      setSandboxMode(agent.session, 'read-only')
      const readOnly = await run(probe)
      assert.match(JSON.stringify(await shell(marker)), /Multiverse does not support read-only/)
      assert.ok(readOnly.isError && JSON.stringify(readOnly).includes('read-only'), JSON.stringify(readOnly))
      console.log('PASS: read-only refused')
      setSandboxMode(agent.session, 'workspace-write')
      assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).workspaceRoot, cwd)
      const confined = await run('Set-Content -ErrorAction Stop -Path .\\inside.txt -Value ok; Set-Content -ErrorAction SilentlyContinue -Path ..\\outside.txt -Value refused; Write-Output "workspace=$env:MULTIVERSE_DESKTOP"')
      assert.ok(!existsSync(join(home, 'outside.txt')), 'unexpected write outside of fixture workspace')
      assert.ok(confined.value?.includes('workspace=Multiverse-') && existsSync(join(cwd, 'inside.txt')), JSON.stringify(confined))
      const sandboxed = await shell(marker + '; Set-Content -ErrorAction SilentlyContinue ..\\outside.txt refused')
      assert.match(sandboxed.value?.stdout?.text ?? JSON.stringify(sandboxed), /identity=Multiverse-/)
      assert.ok(!existsSync(join(home, 'outside.txt')))
      assert.equal((await control({ action: 'set', enabled: false })).enabled, false)
      assert.equal((await shell(marker)).value.stdout.text.trim(), 'identity=')
      console.log('PASS: workspace-write inside fixture, write outside refused')
    } finally { await handle.dispose() }
  } finally { await ctx.fiber.dispose() }
}

try {
  await mkdir(cwd)
  await mkdir(join(dir, 'node_modules'), { recursive: true })
  await symlink(release, join(dir, 'node_modules/multiverse'), 'junction')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { multiverse: `link:${release}` }, dsh: { profile: { bundles: ['multiverse'] } } }))
  await verify()
} finally {
  assert.equal(dirname(await realpath(home)), temp)
  assert.ok(basename(home).startsWith('multiverse-profile-'))
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}
console.log(`PASS: linked multiverse@${manifest.version}`)
