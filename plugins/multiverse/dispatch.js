import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'

const runner = fileURLToPath(new URL('./dist/multiverse.exe', import.meta.url))

// Keep the test readable to pwsh policy and audit hooks. PowerShell treats
// typographic apostrophes as delimiters too; keep them out of quoted tokens.
function literal(text) {
  return "('" + text.replaceAll("'", "''").replace(/[\u2018-\u201b]/g, c => `' + [char]${c.charCodeAt(0)} + '`) + "')"
}

export function launchCommand(command, timeoutMs, id, preview, quiet = false) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error('Expected a non-empty PowerShell command without NUL.')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw new Error('timeoutMs must be 1–3600000.')
  if (!/^[0-9a-f]{32}$/.test(id) || (preview && !/^[0-9a-f]{32}$/.test(preview))) throw new Error('Invalid run or preview identifier.')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$env:MULTIVERSE_PREVIEW = ${preview ? literal(preview) : '$null'}`,
    `$env:MULTIVERSE_QUIET = ${quiet ? "'1'" : '$null'}`,
    "$env:MULTIVERSE_COMMAND = " + literal(command),
    `& ${literal(runner)} "$PSHOME\\pwsh.exe" ${timeoutMs} ${id}`,
    'exit $LASTEXITCODE',
  ].join('\n')
  if (script.length + (script.match(/["\\]/g)?.length ?? 0) > 30000) throw new Error('Command too long for Windows. Put the test in a script and invoke it by path.')
  return script
}

const nested = new AsyncLocalStorage()

function check(ctx, exec) {
  const { agent, signal } = exec
  signal.throwIfAborted()
  const tool = agent && ctx.tools.get('pwsh', agent)
  if (!tool || exec.host || ctx.shell.program?.dialect !== 'pwsh') throw new Error('Multiverse requires a local Agent with directly callable pwsh.')
  const { mode } = ctx.sandboxPolicy.resolve({ session: agent.session })
  // The read-only PowerShell policy can include a per-shell language restriction.
  // Do not launch a second interpreter under that policy.
  if (mode !== 'workspace-write' && mode !== 'danger-full-access') throw new Error(`Multiverse does not support ${mode}; no test started.`)
  if (mode === 'workspace-write' && !ctx.shell.sandboxMode) throw new Error('Workspace confinement unavailable; no test started.')
  const kinds = tool.output?.schema?.oneOf?.map(v => v.properties?.kind?.const)
  if (!['background', 'promoted', 'foreground'].every(k => kinds?.includes(k)) || (exec.name === 'pwsh' && exec.definition !== tool)) {
    throw new Error('Multiverse requires the standard non-persistent pwsh tool. No command started.')
  }
  return { tool, mode }
}

// The outer request and the actual launch both go through the registry. Never
// recognize a bypass by a user-supplied prefix, variable or call ID alone.
export function route(ctx, state, exec, next) {
  if (exec.name !== 'pwsh' || !exec.agent) return next()
  const internal = nested.getStore()
  if (internal && internal.id === exec.callId) {
    const { tool, mode } = check(ctx, exec)
    if (internal.agent !== exec.agent || tool !== internal.tool || mode !== internal.mode || !isDeepStrictEqual(exec.arguments, internal.request)) {
      throw new Error('Multiverse launch context changed. No command started.')
    }
    return next()
  }
  if (!state.isolated(exec.agent)) return next()
  return dispatch(ctx, exec.arguments, exec, state, true)
}

export async function dispatch(ctx, args, exec, state, automatic = false) {
  const { agent, signal, toolStep } = exec
  const { mode, tool } = check(ctx, exec)
  if (!args.description?.trim()) throw new Error('A test description is required.')
  const id = randomUUID().replaceAll('-', '')
  // pwsh.timeoutMs is a promotion threshold, not the desktop's lease.
  const timeoutMs = automatic ? 3600000 : args.timeoutMs ?? 300000
  const preview = mode === 'danger-full-access' ? randomUUID().replaceAll('-', '') : undefined
  const request = {
    ...(automatic ? args : {
      ...(args.workdir !== undefined && { workdir: args.workdir }),
      ...(args.run_in_background === true && { run_in_background: true }),
    }),
    description: `Multiverse ${id.slice(0, 8)} · ${args.description}`,
    command: launchCommand(args.command, timeoutMs, id, preview, automatic),
    ...(!automatic && { timeoutMs: timeoutMs + 10000 }),
  }
  // Never call a tool definition's execute() directly: retain scoped guards,
  // approvals, sandbox selection, job ownership and post-execution redaction.
  const callId = `mv_${id}`
  const launch = { agent, id: callId, request, mode, tool }
  const run = state.begin(agent.id, id, preview, args.description)
  let batch, result
  try {
    batch = await nested.run(launch, () => ctx.tools.execute({
      agent, signal, toolStep,
      calls: [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: JSON.stringify(request) }],
    }))
    result = batch.results[0]?.result
  } finally {
    // A background task can retain its async context after dispatch settles.
    launch.agent = launch.request = launch.tool = undefined
    state.settle(run, result?.value?.jobId)
  }
  if (automatic) {
    if (!result) throw new Error('Multiverse: missing PowerShell result.')
    // The outer dispatcher re-renders value. Do not undo presentation-only
    // redaction applied by post-execute on the delegated request.
    if (!result.isError && !isDeepStrictEqual(tool.output.render(args, result.value), result.content)) {
      throw new Error('Multiverse withheld a transformed PowerShell result. Do not repeat the command.')
    }
    if (batch.concluded) exec.concludeTurn()
    return result
  }
  for (const context of batch.additionalContexts) exec.deferContext(context)
  if (batch.concluded) exec.concludeTurn()
  const text = result?.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  const label = `[multiverse run=${id.slice(0, 8)}]`
  if (!result || result.isError) throw new Error(`${label} ${text || 'pwsh did not return a result'}`)
  const pending = ['background', 'promoted'].includes(result.value?.kind)
  return `${label}${pending ? ` Pending job=${result.value.jobId}; whole-batch limit ${timeoutMs} ms. Use job_output.` : ''}\n${text || '(no tool output)'}`
}
