import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dispatch, launchCommand } from '../dispatch.js'

function run(command, timeout = 15000, cwd) {
  const id = randomUUID().replaceAll('-', '')
  const script = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + launchCommand(command, timeout, id)
  const res = spawnSync('pwsh.exe', ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', script], {
    cwd, encoding: 'utf8', timeout: timeout + 12000, windowsHide: true,
  })
  assert.ifError(res.error)
  return { ...res, id }
}

function fixture(t) {
  // PowerShell expands Windows 8.3 aliases in $PWD (e.g. a short TEMP path).
  const parent = realpathSync.native(tmpdir())
  const path = mkdtempSync(join(parent, "multiverse-引号 ' "))
  t.after(() => {
    assert.equal(dirname(realpathSync(path)), parent)
    assert.ok(basename(path).startsWith('multiverse-'))
    rmSync(path, { recursive: true, maxRetries: 3 })
  })
  return path
}

test('round-trips multiline commands, apostrophes, UTF-8, cwd, stderr and exit', t => {
  const cwd = fixture(t)
  const r = run(`$s = "don't ’ ‘ $env:MULTIVERSE_DESKTOP 中文"
Write-Output $s; Write-Output $PWD.Path
[Console]::Error.WriteLine('diagnostic'); exit 37`, 10000, cwd)
  assert.equal(r.status, 37, r.stderr)
  assert.ok(r.stdout.includes(`don't ’ ‘ Multiverse-${r.id} 中文`), r.stdout)
  assert.ok(r.stdout.includes(cwd))
  assert.match(r.stderr, /diagnostic/)
})

test('optional windowed entry guard refuses mixed flags and a forged marker', () => {
  const guard = fileURLToPath(new URL('../scripts/Assert-Multiverse.ps1', import.meta.url)).replaceAll("'", "''")
  const call = `& '${guard}' -IsolatedWindow`
  const ok = run(`$ErrorActionPreference='Stop'; ${call}; Write-Output accepted`)
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /accepted/)
  const mixed = run(`$ErrorActionPreference='Stop'; ${call} -ApplicationArgs @('--headless'); Write-Output unsafe`)
  assert.notEqual(mixed.status, 0)
  assert.doesNotMatch(mixed.stdout, /unsafe/)
  const forged = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; $env:MULTIVERSE_DESKTOP='Multiverse-${'1'.repeat(32)}'; ${call}; Write-Output unsafe`],
  { windowsHide: true, encoding: 'utf8', timeout: 5000 })
  assert.ifError(forged.error)
  assert.notEqual(forged.status, 0)
  assert.match(forged.stderr, /Desktop verification failed/)
  assert.doesNotMatch(forged.stdout, /unsafe/)
})

test('direct child forms and OpenGL buffers stay on a non-input desktop', t => {
  const cwd = fixture(t)
  const source = fileURLToPath(new URL('./WindowProbe.cs', import.meta.url))
  const compiler = join(process.env.windir, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const compile = spawnSync(compiler, ['/nologo', '/platform:x64', '/out:probe.exe', source], { cwd, timeout: 20000, encoding: 'utf8', windowsHide: true })
  assert.equal(compile.status, 0, compile.stdout + compile.stderr)
  const r = run(`$p = Start-Process .\\probe.exe -NoNewWindow -Wait -PassThru; exit $p.ExitCode`, 20000, cwd)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /PASS popup and 12 frames/)
  t.diagnostic(r.stdout.trim())
})

for (const timed of [true, false]) test(`reap child on ${timed ? 'deadline' : 'normal shell exit'}`, () => {
  const r = run(`$p = Start-Process "$PSHOME\\pwsh.exe" -ArgumentList '-NoProfile','-Command','Start-Sleep 35' -NoNewWindow -PassThru; Write-Output "pid=$($p.Id)"; ${timed ? 'Start-Sleep 35' : 'exit 0'}`, 4500)
  assert.equal(r.status, timed ? 124 : 0, r.stderr)
  if (timed) assert.match(r.stderr, /\[multiverse\] timeout/)
  const pid = Number(/pid=(\d+)/.exec(r.stdout)?.[1]); assert.ok(pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('refuse invalid, unavailable or restricted calls without dispatch', async () => {
  const agent = { session: {} }; const signal = new AbortController().signal
  let mode = 'read-only'; let allowed = true
  const ctx = { tools: { get: () => allowed }, shell: { program: { dialect: 'pwsh' } }, sandboxPolicy: { resolve: () => ({ mode }) } }
  const args = { description: 'test', command: 'exit 0' }
  await assert.rejects(dispatch(ctx, args, { agent, signal }), /read-only/)
  mode = 'workspace-write'
  await assert.rejects(dispatch(ctx, args, { agent, signal }), /confinement/)
  allowed = false
  await assert.rejects(dispatch(ctx, args, { agent, signal }), /directly callable/)
  await assert.rejects(dispatch(ctx, args, { agent, signal: AbortSignal.abort() }), /abort/i)
  for (const v of [0, -1, 3.1, 3600001]) assert.throws(() => launchCommand('test', v, 'a'), /timeoutMs/)
  for (const v of ['', 'x\0y', ' '.repeat(32000) + 'x']) assert.throws(() => launchCommand(v, 20, 'a'))
})
