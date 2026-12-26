import { createConnection } from 'node:net'

// One short-lived local connection per requested frame. No HTTP server, disk
// spool, background collector or API accepting a caller-specified pipe path.
export function readFrame(token, signal) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error('Invalid preview channel')
  signal.throwIfAborted()
  return new Promise(resolve => {
    const socket = createConnection(`\\\\.\\pipe\\multiverse-preview-${token}`)
    let text = ''
    const unavailable = () => finish({ status: 'unavailable' })
    const timer = setTimeout(unavailable, 1200)
    function finish(value) {
      clearTimeout(timer)
      signal.removeEventListener('abort', unavailable)
      socket.destroy()
      resolve(value)
    }
    signal.addEventListener('abort', unavailable, { once: true })
    socket.once('error', unavailable).once('close', unavailable)
    socket.once('connect', () => socket.write('frame\n'))
    socket.setEncoding('utf8').on('data', chunk => {
      text += chunk
      if (text.length > 524288) return unavailable()
      if (!text.includes('\n')) return
      try {
        const { status, jpeg, width, height } = JSON.parse(text)
        if (status === 'waiting' || status === 'black') return finish({ status })
        if (status === 'frame' && Number.isInteger(width) && width > 0 && width <= 960 &&
          Number.isInteger(height) && height > 0 && height <= 540 && typeof jpeg === 'string' &&
          /^\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(jpeg)) return finish({ status, jpeg, width, height })
      } catch { /* malformed or incomplete reply */ }
      unavailable()
    })
  })
}

export function createState(ctx, capture = readFrame) {
  const enabled = new Set()
  const runs = new Map()
  function inherited(agent) {
    if (!enabled.size || !agent) return false
    const subagents = ctx.get('subagents')
    if (subagents) {
      const root = subagents.rootOf(agent)
      return root.id !== agent.id && enabled.has(root.id)
    }
    if (agent.session.header.origin === 'subagent') throw new Error('Multiverse cannot verify subagent ownership.')
    return false
  }
  const close = run => {
    runs.delete(run.id)
    run.stop.abort()
  }
  ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'scope' }, event => {
    if (!['settled', 'removed', 'stopping'].includes(event.type)) return
    for (const run of runs.values()) {
      if (run.job === event.job.id && run.owner === event.job.owner) close(run)
    }
  }))
  ctx.effect(() => () => {
    for (const run of runs.values()) close(run)
    enabled.clear()
  })
  return {
    isolated(agent) {
      return enabled.has(agent.id) || inherited(agent)
    },
    begin(owner, id, token, description = '') {
      // The sidebar needs only the user-facing label, never the command or environment.
      const label = Array.from(description.trim().replace(/\s+/g, ' ')).slice(0, 120).join('')
      const run = { owner, id, token, label, stop: new AbortController(), next: 0 }
      runs.set(id, run)
      return run
    },
    settle(run, job) {
      if (job && !run.stop.signal.aborted) {
        run.job = job
        try {
          const view = ctx.jobs.get(job, run.owner)
          if (view.status === 'running' && view.owner === run.owner) return
        } catch { /* foreground jobs can disappear before dispatch returns */ }
      }
      close(run)
    },
    async control({ sessionId, action, enabled: value, runId }, signal) {
      signal.throwIfAborted()
      const agent = ctx.agents.get(sessionId)
      const fromRoot = inherited(agent)
      if (action === 'set') {
        if (fromRoot) throw new Error('Isolation is inherited from the parent session.')
        if (value) enabled.add(sessionId)
        else enabled.delete(sessionId)
      }
      const permitted = () => agent && ctx.agents.get(sessionId) === agent &&
        ctx.sandboxPolicy.resolve({ session: agent.session }).mode === 'danger-full-access'
      const snapshot = () => ({
        enabled: fromRoot || enabled.has(sessionId),
        ...(fromRoot && { inherited: true }),
        runs: [...runs.values()].filter(r => r.owner === sessionId).map(r => ({
          id: r.id, label: r.label, preview: !!r.token && !!permitted(), ...(r.job && { job: r.job }),
        })),
      })
      if (action !== 'frame') return snapshot()
      const run = runs.get(runId)
      if (!run || run.owner !== sessionId) return { ...snapshot(), status: 'ended' }
      if (!run.token || !permitted()) return { ...snapshot(), status: 'restricted' }
      if (run.busy || performance.now() < run.next) return { ...snapshot(), status: 'busy' }
      run.next = performance.now() + 450
      run.busy = true
      try {
        const result = await capture(run.token, AbortSignal.any([signal, run.stop.signal]))
        signal.throwIfAborted()
        if (run.stop.signal.aborted) return { ...snapshot(), status: 'ended' }
        return { ...snapshot(), ...(permitted() ? result : { status: 'restricted' }) }
      } finally { run.busy = false }
    },
  }
}
