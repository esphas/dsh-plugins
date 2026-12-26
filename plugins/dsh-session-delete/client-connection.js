/** Read-only connection recovery. Mirrored into client.js; never calls delete. */
export function createDeletionConnection(io, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000
  const cleanupMs = options.cleanupMs ?? 2000
  const backoff = options.backoff ?? [1000, 3000, 8000]
  const degradedPollMs = options.degradedPollMs ?? 30000
  const later = options.setTimeout ?? setTimeout
  const cancelTimer = options.clearTimeout ?? clearTimeout
  let disposed = false
  let epoch = 0
  let attempt
  let retryTimer
  let retryIndex = 0
  let mountTask
  let mountExpired = false
  let mountBlocked = false
  let unmount
  let unmountTask
  const jobs = new Set()
  const error = (code, message) => Object.assign(new Error(message), { code })
  const current = run => !disposed && attempt === run && !run.abort.signal.aborted
  const track = promise => {
    jobs.add(promise)
    void promise.then(() => jobs.delete(promise), () => jobs.delete(promise))
    return promise
  }
  const log = (stage, cause) => { try { io.log(stage, cause) } catch (_) { /* diagnostics must not break cleanup */ } }
  const codeOf = (cause, fallback) => {
    if (['gateway/definition-unavailable', 'gateway/method-unavailable', 'gateway/service-unavailable', 'gateway/signature-invalid', 'upgrade-required'].includes(cause?.code)) return 'upgrade-required'
    return ['status-timeout', 'mount-timeout', 'access-unavailable'].includes(cause?.code) ? cause.code : fallback
  }
  function wait(operation, signal, ms, code) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const abort = new AbortController()
    let timer
    let stop
    const interrupted = new Promise((_, reject) => {
      stop = () => { reject(signal.reason); abort.abort(signal.reason) }
      signal?.addEventListener('abort', stop, { once: true })
      if (ms !== undefined) timer = later(() => {
        const cause = error(code, `Session deletion ${code}`)
        reject(cause)
        abort.abort(cause)
      }, ms)
    })
    return Promise.race([Promise.resolve().then(() => { abort.signal.throwIfAborted(); return operation(abort.signal) }), interrupted]).finally(() => {
      if (timer !== undefined) cancelTimer(timer)
      signal?.removeEventListener('abort', stop)
    })
  }
  function releaseMount() {
    if (!unmount || unmountTask) return unmountTask ?? Promise.resolve()
    const release = unmount
    unmount = undefined
    unmountTask = wait(() => release(), undefined, cleanupMs, 'unmount-timeout')
      .catch(cause => log('unmount', cause))
    return unmountTask
  }
  function mounted() {
    if (mountBlocked) return Promise.reject(error('upgrade-required', 'A stale Remote mount could not be released; restart required'))
    if (!mountTask) {
      mountExpired = false
      mountTask = Promise.resolve().then(() => io.mount()).then(async release => {
        if (typeof release !== 'function') throw error('mount-failed', 'Remote mount returned no disposer')
        if (disposed || mountExpired) {
          // Keep sharing this promise until its late mount is actually released:
          // retries must never overlap registrations after a timed-out mount.
          try { await release() }
          catch (cause) { mountBlocked = true; log('unmount', cause); throw error('upgrade-required', 'Stale Remote mount cleanup failed') }
          throw error('mount-expired', 'Discarded a late Remote mount')
        }
        unmount = release
      }).catch(cause => { mountTask = undefined; throw cause })
    }
    return mountTask
  }
  function clearRetry() {
    if (retryTimer !== undefined) cancelTimer(retryTimer)
    retryTimer = undefined
    if (!disposed) io.model.connectionState({ retryScheduled: false })
  }
  function schedule(run) {
    if (!current(run) || retryTimer !== undefined) return
    const exhausted = retryIndex >= backoff.length
    // After bounded fast retries, only a status-verified, notification-degraded
    // connection keeps low-frequency reconciliation. Failed status reads stop.
    if (exhausted && !(run.statusReady && run.streamFailed)) return
    const delay = exhausted ? degradedPollMs : backoff[retryIndex++]
    io.model.connectionState({ retryScheduled: true })
    retryTimer = later(() => {
      retryTimer = undefined
      if (current(run)) begin(false)
    }, delay)
  }
  function closeStream(run) {
    const slot = run?.stream
    if (!slot) return Promise.resolve()
    if (slot.timer !== undefined) cancelTimer(slot.timer)
    slot.timer = undefined
    if (!slot.closing) {
      slot.closing = wait(() => slot.value.dispose(), undefined, cleanupMs, 'stream-dispose-timeout')
        .catch(cause => {
          log('stream-dispose', cause)
          if (current(run)) io.model.connectionState({ notificationIssue: 'notifications-unavailable' })
        })
    }
    return slot.closing
  }
  function streamFailed(run, cause) {
    if (!current(run) || run.streamFailed) return
    run.streamFailed = true
    log('follow', cause)
    io.model.connectionState({ notificationIssue: 'notifications-unavailable' })
    // Loss of the carrier invalidates old readiness. A fresh successful status
    // can restore it independently of notification recovery.
    run.statusReady = false
    io.model.unavailable('', codeOf(cause, 'notifications-unavailable'))
    track(closeStream(run))
    // If the initial status is already underway, it will reconcile this failure.
    // Otherwise revalidate immediately, before scheduling bounded fast recovery.
    if (run.statusStarted && !run.probe) track(checkStatus(run))
  }
  function checkStatus(run) {
    if (run.probe) return run.probe
    run.statusStarted = true
    const authority = run.authority ?? 0
    const probeAbort = new AbortController()
    run.probeAbort = probeAbort
    const signal = AbortSignal.any([run.abort.signal, probeAbort.signal])
    io.model.connectionState({ checking: true })
    run.probe = (async () => {
      try {
        const frame = io.parseFrame(await wait(requestSignal => io.status(requestSignal), signal, timeoutMs, 'status-timeout'))
        if (frame.type !== 'baseline') throw error('invalid-status', 'Status must return a deletion baseline')
        if (!current(run) || (run.authority ?? 0) !== authority) return
        if (!io.canProbe()) throw error('access-unavailable', 'Deletion access withdrawn')
        run.statusReady = frame.ready
        await wait(() => io.model.frame(frame), signal)
        if (!current(run) || (run.authority ?? 0) !== authority) return
        if (frame.ready && run.streamHealthy && !run.streamFailed) { retryIndex = 0; clearRetry() }
        else if (!frame.ready || run.streamFailed) schedule(run)
      } catch (cause) {
        if (!current(run) || (run.authority ?? 0) !== authority) return
        log('status', cause)
        run.statusReady = false
        io.model.unavailable('', codeOf(cause, 'status-failed'))
        schedule(run)
      } finally {
        run.probe = undefined
        if (current(run)) io.model.connectionState({ checking: false })
      }
    })()
    return run.probe
  }
  function startStream(run) {
    try {
      const value = io.createStream(cause => streamFailed(run, cause))
      const slot = { value, closing: undefined, timer: undefined }
      run.stream = slot
      slot.timer = later(() => streamFailed(run, error('notifications-timeout', 'No deletion notification baseline')), timeoutMs)
      track((async () => {
        try {
          const iterator = value[Symbol.asyncIterator]()
          let generation
          while (current(run) && !run.streamFailed) {
            const item = await wait(() => iterator.next(), run.abort.signal)
            if (!current(run) || run.streamFailed) return
            if (item.done) throw error('notifications-ended', 'Deletion notification stream ended')
            const frame = io.parseFrame(item.value.value)
            if (generation !== item.value.generation) {
              if (frame.type !== 'baseline') throw error('invalid-baseline', 'Missing deletion notification baseline')
              if (generation !== undefined) {
                io.model.resetJobs()
                run.statusReady = false
                io.model.unavailable('', 'checking')
                slot.reconnected = true
              }
              generation = item.value.generation
              item.value.accept()
            }
            if (slot.timer !== undefined) cancelTimer(slot.timer)
            slot.timer = undefined
            run.streamHealthy = true
            io.model.connectionState({ notificationIssue: null })
            // Status owns readiness. Follow always reconciles tombstones, and a
            // changed capability prompts a fresh status read, including after
            // automatic retry exhaustion. It never enables an old Host lacking status.
            if (frame.type === 'baseline') {
              const previousCapability = slot.capability
              slot.capability = frame
              const changed = previousCapability && (frame.ready !== previousCapability.ready
                || frame.unavailableCode !== previousCapability.unavailableCode)
              if (!frame.ready) {
                run.statusReady = false
                io.model.unavailable(frame.unavailableReason ?? '', frame.unavailableCode ?? 'host-unavailable')
              }
              if (!frame.ready || changed || slot.reconnected) {
                slot.reconnected = false
                // Negative notifications, including the first baseline, revoke
                // older in-flight status authority. Recheck in place so initial
                // baseline/status ordering cannot cause stream restart loops.
                clearRetry()
                if (changed) retryIndex = 0
                run.authority = (run.authority ?? 0) + 1
                run.probeAbort?.abort(error('probe-superseded', 'A newer Host capability frame arrived'))
                const pending = run.probe
                track(Promise.resolve(pending).then(() => { if (current(run)) return checkStatus(run) }))
              }
            }
            await wait(() => io.model.frame(frame, false), run.abort.signal)
            if (!current(run)) return
            if (run.statusReady) { retryIndex = 0; clearRetry() }
          }
        } catch (cause) { if (current(run)) streamFailed(run, cause) }
        finally { await closeStream(run) }
      })())
    } catch (cause) { streamFailed(run, cause) }
  }
  function begin(reset) {
    if (disposed) return Promise.resolve()
    if (reset) retryIndex = 0
    clearRetry()
    const previous = attempt
    previous?.abort.abort(error('probe-cancelled', 'Deletion status probe superseded'))
    if (previous) track(closeStream(previous))
    const run = { epoch: ++epoch, abort: new AbortController(), stream: undefined, streamFailed: false, streamHealthy: false, statusReady: false }
    attempt = run
    io.model.resetJobs(!io.canProbe())
    io.model.connectionState({ checking: true, notificationIssue: null })
    io.model.unavailable('', 'checking')
    if (!io.canProbe()) {
      io.model.unavailable('', 'access-unavailable')
      io.model.connectionState({ checking: false })
      return Promise.resolve()
    }
    return track((async () => {
      try {
        await wait(() => mounted(), run.abort.signal, timeoutMs, 'mount-timeout')
        if (!current(run)) return
        startStream(run)
        await checkStatus(run)
      } catch (cause) {
        if (!current(run)) return
        log('mount', cause)
        if (cause?.code === 'mount-timeout') mountExpired = true
        io.model.unavailable('', codeOf(cause, 'mount-failed'))
        schedule(run)
      } finally {
        if (current(run)) io.model.connectionState({ checking: false })
      }
    })())
  }
  return {
    start: () => begin(true),
    restart: () => begin(true),
    retry: () => begin(true),
    async dispose() {
      if (disposed) return
      disposed = true
      clearRetry()
      attempt?.abort.abort(error('probe-cancelled', 'Deletion connection disposed'))
      await closeStream(attempt)
      await Promise.allSettled([...jobs])
      await releaseMount()
      // $mount has no cancellation API. Its late disposer is observed by
      // mounted(), without holding plugin shutdown forever on that promise.
    },
  }
}
