import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const pwsh = execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::Write("$PSHOME\\pwsh.exe")'], { windowsHide: true, encoding: 'utf8' })
const runner = fileURLToPath(new URL('../dist/multiverse.exe', import.meta.url))
const token = () => randomBytes(16).toString('hex')

function launch(t, { command, timeout = 12000, quiet = false, stall = false, id = token(), preview = token() } = {}) {
  const root = realpathSync(tmpdir())
  const cwd = mkdtempSync(join(root, 'multiverse-preview-'))
  let child, closed
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await closed
    assert.equal(dirname(realpathSync(cwd)), root)
    assert.ok(basename(cwd).startsWith('multiverse-preview-'))
    rmSync(cwd, { recursive: true, maxRetries: 3 })
  })
  if (!command) {
    const source = fileURLToPath(new URL('./PreviewProbe.cs', import.meta.url))
    const compiler = join(process.env.windir, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
    execFileSync(compiler, ['/nologo', '/platform:x64', '/out:probe.exe', source], { cwd, windowsHide: true, timeout: 20000 })
    command = `$p = Start-Process .\\probe.exe -ArgumentList 'Multiverse-${id}${stall ? ' stall' : ''}' -NoNewWindow -Wait -PassThru; exit $p.ExitCode`
  }
  child = spawn(runner, [pwsh, String(timeout), id], {
    cwd, windowsHide: true, timeout: timeout + 5000,
    env: { ...process.env, MULTIVERSE_COMMAND: command, MULTIVERSE_PREVIEW: preview, MULTIVERSE_QUIET: quiet ? '1' : '0' },
  })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  closed = once(child, 'close').then(([code]) => ({ code, stdout, stderr }))
  async function ready(text) {
    const deadline = Date.now() + 7000
    while (!stdout.includes(text)) {
      if (Date.now() > deadline || child.exitCode !== null) assert.fail(`Expected ${text}: ${stdout} ${stderr}`)
      await delay(20)
    }
  }
  return { closed, ready, id, preview, pipe: `\\\\.\\pipe\\multiverse-preview-${preview}`, write: (name, data = '') => writeFileSync(join(cwd, name), data) }
}

async function connect(path) {
  const socket = createConnection(path)
  socket.setTimeout(3000, () => socket.destroy(new Error('Preview connection timeout')))
  await once(socket, 'connect')
  return socket
}

async function frame(path) {
  const socket = await connect(path)
  socket.write('frame\n')
  let data = ''
  for await (const chunk of socket) {
    data += chunk.toString('ascii')
    assert.ok(data.length <= 512 * 1024)
  }
  assert.match(data, /^\{[^\n]+\}\n$/)
  return JSON.parse(data)
}

test('private client area changes, decodes to the expected colors, reports black, and disappears on exit', async t => {
  const r = launch(t)
  await r.ready('ready red')
  const dropped = await connect(r.pipe)
  dropped.write('fra')
  dropped.destroy()
  await delay(100)
  for (const [color, next] of [['red', 'blue'], ['blue', 'black']]) {
    const reply = await frame(r.pipe)
    assert.equal(reply.status, 'frame')
    assert.equal(reply.width, 960)
    assert.equal(reply.height, 540)
    assert.match(reply.jpeg, /^[A-Za-z0-9+/]+={0,2}$/)
    r.write(`${color}.jpg`, Buffer.from(reply.jpeg, 'base64'))
    r.write(next)
    await r.ready(`ready ${next}`) // the probe has also decoded and verified the previous JPEG
  }
  assert.deepEqual(await frame(r.pipe), { status: 'black' })
  r.write('done')
  const { code, stderr } = await r.closed
  assert.equal(code, 0, stderr)
  assert.ok(!stderr.includes(r.preview))
  assert.match(stderr, new RegExp(`run=${r.id.slice(0, 8)} stage=wait elapsedMs=\\d+ reason=shell exit=0 cleanup=none`))
  await assert.rejects(connect(r.pipe), { code: 'ENOENT' })
})

test('requesting a stalled window does not delay timeout or keep the pipe alive', async t => {
  const start = Date.now()
  const r = launch(t, { stall: true, quiet: true, timeout: 4000 })
  await r.ready('ready red')
  const socket = await connect(r.pipe)
  socket.setTimeout(0)
  socket.on('error', () => {})
  socket.resume()
  socket.write('frame\n')
  const { code, stderr } = await r.closed
  assert.equal(code, 124, stderr)
  assert.match(stderr, /\[multiverse\] timeout after 4000 ms; terminated test job/)
  assert.match(stderr, /reason=timeout exit=124 cleanup=terminated:[1-9]/)
  assert.ok(Date.now() - start < 8500)
  socket.destroy()
  await assert.rejects(connect(r.pipe), { code: 'ENOENT' })
})

test('a shell without windows returns waiting, never a screen image', async t => {
  const r = launch(t, { command: 'Write-Output ready; while (!(Test-Path done)) { Start-Sleep -Milliseconds 50 }; exit 124' })
  await r.ready('ready')
  assert.deepEqual(await frame(r.pipe), { status: 'waiting' })
  r.write('done')
  const { code, stderr } = await r.closed
  assert.equal(code, 124)
  assert.match(stderr, /reason=shell exit=124 cleanup=none/)
})

test('quiet shell exits preserve application status, hide metadata and consume both switches', async t => {
  for (const n of [0, 125]) {
    const id = token()
    const r = launch(t, { id, quiet: true, preview: n === 0 ? 'A' + id.slice(1) : id, command: `if ($env:MULTIVERSE_PREVIEW -or $env:MULTIVERSE_QUIET) { exit 77 }; Write-Output ready; while (!(Test-Path done)) { Start-Sleep -Milliseconds 50 }; exit ${n}` })
    await r.ready('ready')
    await assert.rejects(connect(r.pipe), { code: 'ENOENT' })
    r.write('done')
    const { code, stdout, stderr } = await r.closed
    assert.equal(code, n)
    assert.equal(stdout.trim(), 'ready')
    assert.equal(stderr, '')
  }
})

test('runner setup failure and application exit 125 are distinguishable', async t => {
  const setup = await launch(t, { command: ' ', quiet: true }).closed
  assert.equal(setup.code, 125)
  assert.match(setup.stderr, /Missing MULTIVERSE_COMMAND/)
  assert.match(setup.stderr, /stage=args elapsedMs=\d+ reason=runner exit=125 cleanup=none/)
  const app = await launch(t, { command: 'exit 125' }).closed
  assert.equal(app.code, 125)
  assert.match(app.stderr, /stage=wait elapsedMs=\d+ reason=shell exit=125 cleanup=none/)
})
