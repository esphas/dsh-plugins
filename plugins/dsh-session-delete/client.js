/** Standalone lazy Client factory. No Harness UI runtime imports, native dialogs, or external DOM writes. */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'sessionDeletion'
    /* BEGIN MODEL MIRROR */
function createDeletionModel(io) {
  let disposed = false
  let state = Object.freeze({ ready: false, reason: '', unavailableCode: 'checking', checking: false,
    retryScheduled: false, notificationIssue: null, dialog: null, busy: false, error: null, revision: 0,
    jobs: new Map(), jobRevision: -1 })
  const listeners = new Set()
  const deleted = new Set()
  let reconciliation, refreshTimer, refreshAgain = false
  const dismissing = new Set()
  const failed = job => job?.phase === 'rejected' || job?.phase === 'incomplete'
  const pending = id => state.jobs.has(id) && !failed(state.jobs.get(id))
  const publish = (patch) => {
    if (disposed) return
    state = Object.freeze({ ...state, ...patch })
    for (const listener of [...listeners]) listener()
  }
  const validIds = value => Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
  // Only ids expresses Host membership. byId also contains projected/retained
  // children; parentId alone does not make a side, rewind or old fork a child.
  const isChild = (id, row) => row.origin === 'subagent' || io.subagentAddress(id) !== undefined
  const targetError = (id, retryId) => {
    const job = state.jobs.get(id)
    if (deleted.has(id)) return 'not-found'
    if (pending(id)) return 'deleting'
    if (retryId && retryId !== job?.operationId) return 'not-found'
    const { ids, byId } = io.getList()
    // A partial cleanup can have removed the row already. Only the matching
    // durable operation may be resumed without ordinary Host list membership.
    if (!ids.includes(id) || !Object.hasOwn(byId, id) || !byId[id]) {
      return retryId && job.phase === 'incomplete' ? undefined : 'not-found'
    }
    return isChild(id, byId[id]) ? 'subagent_not_supported' : undefined
  }
  const errorOf = error => ({
    code: typeof error?.code === 'string' ? error.code : 'request_failed',
    message: typeof error?.message === 'string' ? error.message : '',
    blockers: Array.isArray(error?.blockers) ? error.blockers.filter(item => typeof item?.id === 'string') : [],
  })
  const refreshDeleted = () => {
    if (reconciliation) return reconciliation
    const run = async () => {
      if (disposed) return
      // refresh() joins an existing pull. Drain that pull, THEN request a new
      // one: the second request cannot have begun before this deletion notice.
      try { await io.refresh() } catch (_) { /* The fresh pull below is authoritative. */ }
      // A commit during the fresh pull needs another pull, not another full
      // reconciliation. Commits during the initial drain are already covered.
      do {
        if (disposed) return
        refreshAgain = false
        await io.refresh()
      } while (refreshAgain)
      if (disposed) return
      const list = io.getList()
      if (list.ids.some(id => deleted.has(id))) throw new Error('deleted_rows_still_listed')
      // retainInfo is identity-stable even after a full pull removes the row.
      // Read it now so a user navigation during refresh is never overwritten.
      const current = [...deleted].find(id => io.isMain(id))
      if (current !== undefined) {
        const archived = new Set(io.getArchivedIds())
        const next = list.ids.find(id => {
          const row = list.byId[id]
          return row && !row.blank && row.origin !== 'side' && !deleted.has(id) && !archived.has(id)
            && (!state.jobs.has(id) || state.jobs.get(id).phase === 'rejected') && !isChild(id, row)
        })
        if (next === undefined) io.startSession()
        else io.openSession(next)
      }
    }
    reconciliation = Promise.resolve().then(run).finally(() => { reconciliation = undefined })
    return reconciliation
  }
  const reconcileSoft = async () => {
    try { await refreshDeleted() } catch (error) {
      if (!disposed) io.onSyncError(error, refreshDeleted)
    }
  }
  const scheduleRefresh = () => {
    if (reconciliation) {
      refreshAgain = true
      return io.refreshDelay ? undefined : reconciliation.catch(() => {})
    }
    if (!io.refreshDelay) return reconcileSoft()
    // A bounded window, not a debounce: a long batch still makes progress.
    // Never stall follow() behind a list fetch or an earlier workspace pull.
    if (refreshTimer === undefined) refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (!disposed) void reconcileSoft()
    }, io.refreshDelay)
  }
  const completeConfirmedDeletion = async () => {
    await reconcileSoft()
    publish({ busy: false, dialog: null, error: null })
    return !disposed
  }
  const acceptDeleted = (ids, revision, patch = {}) => {
    let changed = revision > state.revision
    for (const id of ids) {
      if (!deleted.has(id)) changed = true
      deleted.add(id)
    }
    const jobs = patch.jobs ?? state.jobs
    if ([...jobs.keys()].some(id => deleted.has(id))) {
      patch.jobs = new Map([...jobs].filter(([id]) => !deleted.has(id)))
    }
    publish({ ...patch, revision: Math.max(state.revision, revision) })
    return changed
  }
  return {
    getSnapshot: () => state,
    hasTarget: id => !disposed && targetError(id) === undefined,
    pending,
    // jobRevision is scoped to one Host process. A new carrier must accept
    // its baseline even when the restarted Host begins counting at zero.
    resetJobs(clear = false) {
      publish({ jobRevision: -1, ...(clear ? { jobs: new Map(), dialog: null, error: null, busy: false } : {}) })
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    unavailable(reason = '', unavailableCode = 'status-failed') { publish({ ready: false, reason, unavailableCode }) },
    connectionState(patch) {
      const next = {}
      for (const key of ['checking', 'retryScheduled', 'notificationIssue']) if (Object.hasOwn(patch, key)) next[key] = patch[key]
      publish(next)
    },
    async frame(frame, updateReadiness = true) {
      if (disposed) return
      if (!frame || !['baseline', 'deleted'].includes(frame.type) || !Number.isSafeInteger(frame.revision)
        || frame.revision < 0 || !validIds(frame.deletedIds)) throw new Error('invalid_deletion_frame')
      if (frame.type === 'baseline' && (typeof frame.ready !== 'boolean'
        || (frame.unavailableCode !== undefined && typeof frame.unavailableCode !== 'string')
        || (frame.unavailableReason !== undefined && typeof frame.unavailableReason !== 'string'))) throw new Error('invalid_deletion_baseline')
      const patch = {}
      if (frame.type === 'baseline' && frame.jobs !== undefined && frame.jobRevision > state.jobRevision) {
        patch.jobRevision = frame.jobRevision
        patch.jobs = new Map(frame.jobs.map(job => [job.sessionId, job]))
      }
      if (frame.type === 'baseline' && updateReadiness) Object.assign(patch, { ready: frame.ready,
        reason: frame.ready ? '' : frame.unavailableReason ?? '',
        unavailableCode: frame.ready ? '' : frame.unavailableCode ?? 'host-unavailable' })
      const changed = acceptDeleted(frame.deletedIds, frame.revision, patch)
      // A successful follow receipt overrides even a briefly coexisting job.
      // A phase change alone never incurs a full Session list refresh.
      if (changed) await scheduleRefresh()
      const target = state.dialog
      if (target && (!state.busy || io.enqueue) && (deleted.has(target.sessionId) || pending(target.sessionId)
        || target.retryId !== state.jobs.get(target.sessionId)?.operationId)) publish({ dialog: null, busy: false, error: null })
    },
    request(target) {
      // Unavailable users can inspect status in this same single confirmation.
      // Only confirm(), never opening the dialog, requires a ready Host.
      if (disposed || state.busy || !io.canDelete(target.sessionId)) return false
      const job = state.jobs.get(target.sessionId)
      if (target.operationId && job?.operationId !== target.operationId) return false
      if (targetError(target.sessionId, job?.operationId)) return false
      publish({ dialog: { sessionId: target.sessionId, displayTitle: target.displayTitle, retryId: job?.operationId },
        error: failed(job) ? errorOf(job) : null })
      return true
    },
    async dismiss(job) {
      const { sessionId, operationId } = job
      const current = () => state.jobs.get(sessionId)?.operationId === operationId && state.jobs.get(sessionId)?.phase === 'rejected'
      if (disposed || !current() || !io.canDelete(sessionId) || dismissing.has(operationId)) return false
      dismissing.add(operationId)
      try {
        const result = await io.dismiss({ sessionId, operationId })
        if (disposed || !current()) return !disposed
        if (result?.ok !== true) throw new Error('dismiss_failed')
        const jobs = new Map(state.jobs)
        jobs.delete(sessionId)
        publish({ jobs })
        return true
      } catch {
        if (!disposed && current()) io.onDismissError?.()
        return false
      } finally { dismissing.delete(operationId) }
    },
    cancel() {
      if (state.busy) return false
      publish({ dialog: null, error: null })
      return true
    },
    async confirm() {
      const target = state.dialog
      if (disposed || state.busy || target === null) return false
      // A follow receipt can arrive while its list refresh is still pending.
      // It is authoritative even if this view has not closed its dialog yet.
      if (deleted.has(target.sessionId)) return completeConfirmedDeletion()
      if (!state.ready || !io.canDelete(target.sessionId)) {
        publish({ error: { code: 'unavailable', message: '', blockers: [] } })
        return false
      }
      const code = targetError(target.sessionId, target.retryId)
      if (code) {
        publish({ error: { code, message: '', blockers: [] } })
        return false
      }
      const acknowledged = () => {
        const job = state.jobs.get(target.sessionId)
        return deleted.has(target.sessionId) || (job && (!failed(job) || job.operationId !== target.retryId))
      }
      const finishAdmission = patch => {
        publish({ busy: false, dialog: null, error: null, ...patch })
        return true
      }
      publish({ busy: true, error: null })
      try {
        const result = io.enqueue ? await io.enqueue(target.sessionId, target.retryId) : await io.deleteSession(target.sessionId)
        if (disposed || state.dialog !== target) return Boolean(!disposed && io.enqueue && acknowledged())
        if (io.enqueue) {
          // Do not resurrect an earlier phase if follow beat the unary response.
          if (acknowledged()) return finishAdmission()
          if (result?.ok === true) {
            if (result.sessionId !== target.sessionId || typeof result.operationId !== 'string' || !result.operationId) {
              throw new Error('invalid_admission')
            }
            const jobs = new Map(state.jobs)
            jobs.set(target.sessionId, { sessionId: target.sessionId, operationId: result.operationId, phase: 'queued' })
            return finishAdmission({ jobs })
          }
        }
        if (!result || result.ok !== true) {
          if (deleted.has(target.sessionId)) return completeConfirmedDeletion()
          publish({ busy: false, error: errorOf(result) })
          return false
        }
        if (!validIds(result.deletedIds) || !result.deletedIds.includes(target.sessionId)
          || !Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error('invalid_deletion_result')
        acceptDeleted(result.deletedIds, result.revision)
        // Deletion is committed. A list/navigation failure must never invite a
        // second destructive call or be reported as a failed deletion.
        return completeConfirmedDeletion()
      } catch (error) {
        if (disposed || state.dialog !== target) return Boolean(!disposed && io.enqueue && acknowledged())
        if (io.enqueue && acknowledged()) return finishAdmission()
        // A lost unary response does not undo an independently confirmed
        // deletion. Never turn that committed outcome into a destructive retry.
        if (deleted.has(target.sessionId)) return completeConfirmedDeletion()
        publish({ busy: false, error: io.enqueue ? { ...errorOf(error), code: 'request_failed' } : errorOf(error) })
        if (io.enqueue) io.recheck?.()
        return false
      }
    },
    retryRefresh: refreshDeleted,
    dispose() {
      disposed = true
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      listeners.clear()
    },
  }
}
    /* END MODEL MIRROR */
    /* BEGIN CONNECTION MIRROR */
function createDeletionConnection(io, options = {}) {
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
    /* END CONNECTION MIRROR */
    const EN = {
  "meta": {
    "title": "Delete sessions",
    "description": "Delete a conversation and its subagents from the session menu; independent forks are preserved. Supports only DSH 0.3.0-rc.3 / 0.3.0-rc.4 / 0.3.0-rc.5 and replaces core providers. Fully exit DSH before linking the release directory or replacing its contents. Associated scheduled tasks block deletion and are never modified automatically."
  },
  "delete": "Delete",
  "unavailableMenu": "Delete (view status)",
  "confirmTitle": "Delete this conversation?",
  "confirmDescription": "This conversation and all its local subagents will be permanently deleted in the background. This cannot be undone.",
  "submitting": "Submitting deletion…",
  "queueTitle": "Background deletions",
  "queueUncertain": "Deletion status unknown · Check again",
  "attention": "Deletions needing attention",
  "queued": "Queued for deletion",
  "checking": "Checking for blockers…",
  "closing": "Closing conversation…",
  "cleanup": "Cleaning up…",
  "rejected": "Not deleted",
  "incomplete": "Deletion incomplete. This conversation remains unavailable.",
  "retryDelete": "Retry deletion…",
  "dismiss": "Dismiss",
  "dismissFailed": "Could not dismiss the notice. Check the status again.",
  "identityChanged": "The conversation or its ownership changed. Check the conversation before retrying.",
  "cancel": "Cancel",
  "deleting": "Deleting…",
  "unavailable": "Deletion is unavailable. Reconnect or restart DSH and try again.",
  "failed": "Deletion did not finish. Please try again.",
  "requestFailed": "Could not confirm acceptance. Check the deletion status before retrying.",
  "schedules": "Remove the associated scheduled tasks before deleting this conversation.",
  "busy": "The conversation or deletion queue is in use, possibly by another Host. Check the status again shortly.",
  "queueUnavailable": "The deletion queue is unavailable. Check storage access and free space, then restart DSH.",
  "deletingElsewhere": "This conversation is being deleted. Please wait.",
  "alreadyDeleted": "This conversation has already been deleted.",
  "notFound": "This conversation no longer exists.",
  "unmanaged": "Deletion cannot manage this conversation yet. Restart DSH and try again.",
  "closeFailed": "Conversation resources could not be fully released. Restart DSH and try again.",
  "subagent": "Delete subagents with their parent conversation.",
  "syncFailed": "Conversation deleted. Could not refresh the session list.",
  "retryRefresh": "Refresh",
  "blockersLabel": "Associated scheduled tasks",
  "checkingStatus": "Checking deletion service…",
  "retryStatus": "Check again",
  "automaticRetry": "A status check will retry automatically.",
  "statusDetails": "Host details",
  "mountTimeout": "The deletion interface did not finish loading in 8 seconds. Try checking again.",
  "mountFailed": "The deletion interface could not be initialized. Check again; if it persists, restart DSH after updating the plugin.",
  "statusTimeout": "The Host did not answer the status check within 8 seconds. Check the connection and try again.",
  "statusFailed": "Could not read deletion status from the Host. Check the connection and try again.",
  "upgradeRequired": "The Host deletion interface is missing or incompatible. Update the complete plugin, restart DSH, then reload this page.",
  "accessUnavailable": "This connection is not authorized to delete conversations.",
  "notificationsUnavailable": "Deletion notifications could not connect. The Host status will be checked separately.",
  "notificationsDegraded": "The Host reports deletion is ready, but live notifications are unavailable. Status is checked periodically; you can retry the notification connection.",
  "hostStopping": "The deletion service is stopping. Reconnect after DSH has restarted.",
  "storageUnavailable": "The deletion storage adapter is unavailable. Restart DSH after updating the complete plugin.",
  "scheduleUnavailable": "The scheduled-task safety adapter is unavailable. Restart DSH after updating the complete plugin.",
  "lifecycleUnavailable": "The conversation lifecycle adapter is unavailable. Restart DSH after updating the complete plugin.",
  "hostUnavailable": "The Host reports that deletion is not ready. Check again or inspect the Host details."
}
    const ZH = {
  "meta": {
    "title": "删除会话",
    "description": "从会话菜单删除对话及其子代理，保留独立 fork。仅支持 DSH 0.3.0-rc.3 / 0.3.0-rc.4 / 0.3.0-rc.5，会替换核心服务。请完全退出 DSH 后再绑定或更新独立发布目录。存在关联定时任务时拒绝删除，不会自动修改定时任务。"
  },
  "delete": "删除",
  "unavailableMenu": "删除（查看状态）",
  "confirmTitle": "删除此会话？",
  "confirmDescription": "将在后台永久删除此会话及其所有本地子代理，无法撤销。",
  "submitting": "正在提交删除请求…",
  "queueTitle": "后台删除",
  "queueUncertain": "删除状态未知 · 重新检查",
  "attention": "删除需要处理",
  "queued": "等待删除",
  "checking": "正在检查能否删除…",
  "closing": "正在关闭会话…",
  "cleanup": "正在清理会话关联…",
  "rejected": "未删除",
  "incomplete": "删除未完成，会话仍处于隔离状态。",
  "retryDelete": "重试删除…",
  "dismiss": "忽略提示",
  "dismissFailed": "未能忽略此提示，请重新检查状态。",
  "identityChanged": "会话身份或归属发生变化，请核对会话后再重试。",
  "cancel": "取消",
  "deleting": "正在删除…",
  "unavailable": "删除功能暂不可用，请重新连接或重启 DSH 后重试。",
  "failed": "删除未能完成，请重试。",
  "requestFailed": "无法确认是否已受理。请先检查删除状态，再决定是否重试。",
  "schedules": "请先清理关联定时任务，再删除会话。",
  "busy": "会话资源被占用，或另一台 Host 正在处理删除。请稍后重新检查状态。",
  "queueUnavailable": "删除队列不可用。请检查存储权限和剩余空间，然后重启 DSH。",
  "deletingElsewhere": "此会话正在删除，请稍候。",
  "alreadyDeleted": "此会话已删除。",
  "notFound": "此会话已不存在。",
  "unmanaged": "删除插件尚未接管此会话，请重启 DSH 后重试。",
  "closeFailed": "会话资源未能完全释放，请重启 DSH 后重试。",
  "subagent": "请随所属会话一起删除子代理。",
  "syncFailed": "会话已删除，但列表刷新失败。",
  "retryRefresh": "刷新",
  "blockersLabel": "关联定时任务",
  "checkingStatus": "正在检查删除服务…",
  "retryStatus": "重新检查",
  "automaticRetry": "将自动重试状态检查。",
  "statusDetails": "Host 详细信息",
  "mountTimeout": "删除接口加载超过 8 秒，请重新检查。",
  "mountFailed": "删除接口初始化失败。请重新检查；若持续失败，请更新完整插件后重启 DSH。",
  "statusTimeout": "Host 在 8 秒内没有响应状态检查，请检查连接后重试。",
  "statusFailed": "无法读取 Host 的删除状态，请检查连接后重试。",
  "upgradeRequired": "Host 删除接口缺失或版本不匹配。请更新完整插件、重启 DSH，再刷新此页面。",
  "accessUnavailable": "当前连接没有删除会话的权限。",
  "notificationsUnavailable": "删除通知连接不可用，将单独检查 Host 状态。",
  "notificationsDegraded": "Host 已确认可以删除，但实时通知暂不可用。状态会定期对账，也可重新检查以恢复通知连接。",
  "hostStopping": "删除服务正在关闭，请在 DSH 重启后重新连接。",
  "storageUnavailable": "删除存储适配尚未就绪，请更新完整插件后重启 DSH。",
  "scheduleUnavailable": "定时任务安全检查适配尚未就绪，请更新完整插件后重启 DSH。",
  "lifecycleUnavailable": "会话生命周期适配尚未就绪，请更新完整插件后重启 DSH。",
  "hostUnavailable": "Host 报告删除服务尚未就绪，可重新检查或展开详细信息。"
}

    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
    function parseRequest(value) {
      if (!record(value) || typeof value.sessionId !== 'string' || value.sessionId.length === 0 || value.sessionId.length > 512
        || /[\x00-\x1f]/.test(value.sessionId) || Object.keys(value).some(key => key !== 'sessionId')) throw new TypeError('Invalid delete request')
      return value
    }
    function parseReceipt(value) {
      if (!record(value) || !ids(value.deletedIds) || !Number.isSafeInteger(value.revision) || value.revision < 0) {
        throw new TypeError('Invalid deletion receipt')
      }
      return value
    }
    function parseResult(value) {
      if (!record(value) || typeof value.ok !== 'boolean') throw new TypeError('Invalid delete result')
      if (value.ok) return parseReceipt(value)
      if (typeof value.code !== 'string' || typeof value.message !== 'string'
        || (value.blockers !== undefined && (!Array.isArray(value.blockers)
          || value.blockers.some(item => !record(item) || typeof item.id !== 'string' || typeof item.title !== 'string')))) {
        throw new TypeError('Invalid delete failure')
      }
      return value
    }
    function parseDismiss(value) {
      if (!record(value) || typeof value.operationId !== 'string' || !value.operationId || value.operationId.length > 128
        || Object.keys(value).some(key => key !== 'sessionId' && key !== 'operationId')) throw new TypeError('Invalid dismissal')
      parseRequest({ sessionId: value.sessionId })
      return value
    }
    function parseEnqueue(value) {
      if (!record(value) || Object.keys(value).some(key => key !== 'sessionId' && key !== 'retryOperationId')) throw new TypeError('Invalid enqueue request')
      parseRequest({ sessionId: value.sessionId })
      if (value.retryOperationId !== undefined) parseDismiss({ sessionId: value.sessionId, operationId: value.retryOperationId })
      return value
    }
    function parseAccepted(value) {
      if (value?.ok !== true) return parseResult(value)
      parseDismiss({ sessionId: value.sessionId, operationId: value.operationId })
      return value
    }
    const jobPhases = new Set(['queued', 'checking', 'closing', 'deleting', 'cleanup', 'rejected', 'incomplete'])
    const isFailure = job => job.phase === 'rejected' || job.phase === 'incomplete'
    function parseFrame(value) {
      parseReceipt(value)
      if (value.type !== 'baseline' && value.type !== 'deleted') throw new TypeError('Invalid deletion frame')
      if (value.type === 'baseline' && (typeof value.ready !== 'boolean'
        || (value.unavailableReason !== undefined && typeof value.unavailableReason !== 'string')
        || (value.unavailableCode !== undefined && typeof value.unavailableCode !== 'string'))) {
        throw new TypeError('Invalid deletion capability')
      }
      if (value.jobs !== undefined || value.jobRevision !== undefined) {
        if (!Array.isArray(value.jobs) || !Number.isSafeInteger(value.jobRevision) || value.jobRevision < 0) throw new TypeError('Invalid deletion jobs')
        for (const job of value.jobs) {
          if (!record(job) || !jobPhases.has(job.phase)) throw new TypeError('Invalid deletion job')
          parseDismiss({ sessionId: job.sessionId, operationId: job.operationId })
          if (isFailure(job)) parseResult({ ...job, ok: false })
        }
      }
      return value
    }
    function parseQueueFrame(value) {
      const frame = parseFrame(value)
      if (frame.type === 'baseline' && !frame.jobs) throw Object.assign(new Error('Missing deletion queue'), { code: 'upgrade-required' })
      return frame
    }
    const codec = (typeSymbol, parse) => ({ mode: 'strict', typeSymbol, create: () => ({ parse }), decode: parse })
    const REMOTE = {
      package: 'dsh-session-delete',
      descriptors: [
        {
          id: 'dsh-session-delete#sessionDeletion.delete', namespace: 'sessionDeletion', method: 'delete', service: 'sessionDeletion',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('DeleteRequest', parseRequest) }],
          cancellation: { parameter: 'signal' }, result: codec('DeleteResult', parseResult),
        },
        {
          id: 'dsh-session-delete#sessionDeletion.follow', namespace: 'sessionDeletion', method: 'follow', service: 'sessionDeletion',
          invocation: { kind: 'direct' }, parameters: [], mode: 'stream',
          cancellation: { parameter: 'signal' }, result: codec('DeletionFrame', parseFrame),
        },
        {
          id: 'dsh-session-delete#sessionDeletion.status', namespace: 'sessionDeletion', method: 'status', service: 'sessionDeletion',
          invocation: { kind: 'direct' }, parameters: [],
          cancellation: { parameter: 'signal' }, result: codec('DeletionFrame', parseFrame),
        },
        {
          id: 'dsh-session-delete#sessionDeletion.enqueue', namespace: 'sessionDeletion', method: 'enqueue', service: 'sessionDeletion',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('EnqueueRequest', parseEnqueue) }],
          cancellation: { parameter: 'signal' }, result: codec('EnqueueResult', parseAccepted),
        },
        {
          id: 'dsh-session-delete#sessionDeletion.dismiss', namespace: 'sessionDeletion', method: 'dismiss', service: 'sessionDeletion',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('DismissRequest', parseDismiss) }],
          cancellation: { parameter: 'signal' }, result: codec('DismissResult', value => value?.ok === true ? value : parseResult(value)),
        },
      ],
    }
    const CSS = `
.dsh-session-delete-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;pointer-events:auto;background:color-mix(in srgb,var(--dsw-alias-label-primary) 24%,transparent)}
.dsh-session-delete-dialog{box-sizing:border-box;width:420px;max-width:100%;max-height:calc(100dvh - 48px);overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);padding:24px;font:inherit}
.dsh-session-delete-title{font-size:18px;line-height:26px;font-weight:600;margin:0 0 12px}
.dsh-session-delete-name{font-size:14px;line-height:22px;overflow-wrap:anywhere;margin:0 0 8px;color:var(--dsw-alias-label-primary);max-height:88px;overflow:auto}
.dsh-session-delete-description{font-size:14px;line-height:22px;margin:0;color:var(--dsw-alias-label-secondary)}
.dsh-session-delete-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:24px}
.dsh-session-delete-button{appearance:none;min-height:36px;padding:6px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer}
.dsh-session-delete-button:not(:disabled):hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.dsh-session-delete-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-session-delete-button:disabled{opacity:.55;cursor:default}
.dsh-session-delete-danger,.dsh-session-delete-error{color:var(--dsw-alias-state-error-primary)}
.dsh-session-delete-error{font-size:13px;line-height:20px;margin-top:16px;overflow-wrap:anywhere}
.dsh-session-delete-blockers{margin:8px 0 0;padding-left:20px}
.dsh-session-delete-status{font-size:13px;line-height:20px;margin-top:16px;color:var(--dsw-alias-label-secondary)}
.dsh-session-delete-queue{position:fixed;inset-block-start:56px;inset-inline-end:16px;max-width:min(352px,calc(100vw - 32px));background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-sizing:border-box;font:inherit;font-size:13px;line-height:20px;pointer-events:auto;overflow-wrap:anywhere}
.dsh-session-delete-queue>summary{padding:8px 12px;cursor:pointer}
.dsh-session-delete-queue summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);border-radius:8px}
.dsh-session-delete-queue-list{max-height:45dvh;overflow:auto;overscroll-behavior:contain}
.dsh-session-delete-queue-item{padding:10px 12px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-session-delete-queue-item .dsh-session-delete-button{margin:8px 8px 0 0;min-height:30px;padding:3px 10px;font-size:13px}
.dsh-session-delete-queue-item .dsh-session-delete-error{margin-top:4px}
.dsh-session-delete-queue-item progress{display:block;margin-top:6px;width:100%;height:4px;accent-color:var(--dsw-alias-brand-primary)}
`
    async function waitWhileAlive(operation, signal) {
      signal.throwIfAborted()
      let stop
      const aborted = new Promise((_, reject) => {
        stop = () => reject(signal.reason)
        signal.addEventListener('abort', stop, { once: true })
      })
      try { return await Promise.race([operation(), aborted]) }
      finally { signal.removeEventListener('abort', stop) }
    }
    function errorText(error, t) {
      // Business codes are semantic, not substring matches. In particular,
      // `busy` means resources prevented continuation; only `deleting` proves
      // another deletion is running. Host diagnostics may use another locale.
      const keys = {
        unmanaged: 'unmanaged',
        busy: 'busy',
        'queue-unavailable': 'queueUnavailable',
        'delete-failed': 'failed',
        'not-found': 'notFound',
        'identity-changed': 'identityChanged',
        scheduled: 'schedules',
        schedules_exist: 'schedules',
        subagent: 'subagent',
        subagent_not_supported: 'subagent',
        unavailable: 'unavailable',
        'close-failed': 'closeFailed',
        'dispose-failed': 'closeFailed',
        deleting: 'deletingElsewhere',
        deleted: 'alreadyDeleted',
        request_failed: 'requestFailed',
        'gateway/internal': 'requestFailed',
        'gateway/cancelled': 'requestFailed',
      }
      const code = error?.code
      return t(Object.prototype.hasOwnProperty.call(keys, code) ? keys[code] : 'failed')
    }
    function statusText(state, t) {
      if (state.checking) return t('checkingStatus')
      const keys = {
        checking: 'checkingStatus', 'mount-timeout': 'mountTimeout', 'mount-failed': 'mountFailed',
        'status-timeout': 'statusTimeout', 'status-failed': 'statusFailed', 'upgrade-required': 'upgradeRequired',
        'access-unavailable': 'accessUnavailable', 'notifications-unavailable': 'notificationsUnavailable',
        stopping: 'hostStopping', 'storage-unavailable': 'storageUnavailable', 'queue-unavailable': 'queueUnavailable',
        'schedule-unavailable': 'scheduleUnavailable', 'lifecycle-unavailable': 'lifecycleUnavailable',
      }
      return t(Object.prototype.hasOwnProperty.call(keys, state.unavailableCode) ? keys[state.unavailableCode] : 'hostUnavailable')
    }
    function RowIndicator({ sessionId, useDeletionState, t, hover }) {
      const phase = useDeletionState(state => state.jobs.get(sessionId)?.phase)
      if (!phase) return null
      const label = t(phase)
      if (hover) return h('div', null, label)
      const failed = phase === 'rejected' || phase === 'incomplete'
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', role: 'img', 'aria-label': label,
        stroke: failed ? 'var(--dsw-alias-state-error-primary)' : 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' },
      h('title', null, label), h('circle', { cx: 8, cy: 8, r: 6 }), h('path', { d: failed ? 'M8 5v3.5M8 11v.1' : 'M8 4.5V8l2.5 1.5' }))
    }
    function queueSummary(state, t, failureCount) {
      if (!state.checking && (!state.ready || state.notificationIssue)) return t('queueUncertain')
      return failureCount ? `${t('attention')} · ${failureCount}/${state.jobs.size}` : `${t('queueTitle')} · ${state.jobs.size}`
    }
    function QueueNotice({ state, t, model, connection, useQueueRows, returnFocus }) {
      // Subscribe only while the notice exists. A restored job can precede
      // the first ordinary list pull, including its title and retry eligibility.
      const rows = useQueueRows(list => list)
      const titleFor = id => {
        const title = rows.byId[id]?.title
        return typeof title === 'string' && title.trim() ? title : id
      }
      const jobs = [...state.jobs.values()]
      const failures = jobs.filter(isFailure)
      const [expanded, setExpanded] = React.useState(false)
      // Reveal a newly failed operation once. Keep subsequent progress frames
      // from reopening the notice after the user has collapsed it.
      const previousFailures = React.useRef(new Set())
      React.useEffect(() => {
        if (failures.some(job => !previousFailures.current.has(job.operationId))) setExpanded(true)
        previousFailures.current = new Set(failures.map(job => job.operationId))
      }, [state.jobs])
      const retry = (job, trigger) => {
        if (!model.request({ ...job, displayTitle: titleFor(job.sessionId) })) { void connection.retry(); return }
        returnFocus.current = trigger
        if (!state.ready && !state.checking) void connection.retry()
      }
      return h('details', { className: 'dsh-session-delete-queue', open: expanded, hidden: !!state.dialog, inert: !!state.dialog,
        onToggle: event => setExpanded(event.currentTarget.open) },
        h('summary', null, h('span', { role: 'status' }, queueSummary(state, t, failures.length))),
        h('style', null, CSS),
        h('div', { className: 'dsh-session-delete-queue-list' },
          !state.ready || state.notificationIssue ? h('div', { className: 'dsh-session-delete-queue-item' },
            h('div', null, !state.ready ? statusText(state, t) : t('notificationsDegraded')),
            h('button', { type: 'button', className: 'dsh-session-delete-button', disabled: state.checking,
              onClick: () => { void connection.retry() } }, t('retryStatus'))) : null,
          [...failures, ...jobs.filter(job => !isFailure(job))].map(job => h('div', {
            key: job.operationId, className: 'dsh-session-delete-queue-item',
          }, h('strong', { title: job.sessionId }, titleFor(job.sessionId)),
          isFailure(job) ? h('div', { className: 'dsh-session-delete-error' },
            h('div', null, t(job.phase)), h('div', null, errorText(job, t)),
            job.blockers?.length ? h('ul', { className: 'dsh-session-delete-blockers', 'aria-label': t('blockersLabel') },
              job.blockers.map(item => h('li', { key: item.id }, item.title ? `${item.title} (${item.id})` : item.id))) : null,
            job.phase === 'rejected' ? h('button', { type: 'button', className: 'dsh-session-delete-button',
              onClick: () => { void model.dismiss(job) } }, t('dismiss')) : null,
            job.phase === 'incomplete' || model.hasTarget(job.sessionId) ? h('button', { type: 'button',
              className: 'dsh-session-delete-button', onClick: event => retry(job, event.currentTarget) }, t('retryDelete')) : null,
          ) : h('div', null, t(job.phase), h('progress', { 'aria-label': t(job.phase) })),
          )),
        ))
    }
    function DeletionOverlay({ useDeletionState, t, model, connection, useQueueRows }) {
      const state = useDeletionState(value => value)
      const returnFocus = React.useRef(null)
      const shared = { state, t, model, connection, returnFocus }
      return h(React.Fragment, null,
        state.jobs.size ? h(QueueNotice, { ...shared, useQueueRows }) : null,
        state.dialog ? h(ConfirmDialog, shared) : null)
    }
    function ConfirmDialog({ state, t, model, connection, returnFocus }) {
      const dialogRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const titleId = React.useId()
      const nameId = React.useId()
      const descriptionId = React.useId()
      React.useEffect(() => {
        if (state.dialog === null) return undefined
        const previous = returnFocus.current ?? document.activeElement
        returnFocus.current = null
        cancelRef.current?.focus()
        return () => {
          if (previous?.isConnected && typeof previous.focus === 'function') previous.focus()
        }
      }, [state.dialog?.sessionId])
      React.useEffect(() => {
        const dialog = dialogRef.current
        if (!dialog || state.dialog === null) return
        // Retry can become disabled or disappear after recovery. Keep focus
        // in the dialog without ever auto-focusing the destructive action.
        const focused = document.activeElement
        if (state.busy || !dialog.contains(focused) || focused?.matches?.(':disabled')) {
          if (state.busy) dialog.focus()
          else cancelRef.current?.focus()
        }
      }, [state.dialog?.sessionId, state.busy, state.checking, state.ready, state.notificationIssue])
      const close = () => { model.cancel() }
      const onKeyDown = (event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
        if (event.key !== 'Tab') return
        const buttons = Array.from(dialogRef.current.querySelectorAll('button:not(:disabled), summary'))
        if (buttons.length === 0) { event.preventDefault(); dialogRef.current.focus(); return }
        const first = buttons[0]
        const last = buttons.at(-1)
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
          event.preventDefault(); last.focus()
        } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) {
          event.preventDefault(); first.focus()
        }
      }
      return h('div', {
        className: 'dsh-session-delete-backdrop',
        onClick: event => { if (event.target === event.currentTarget) close() },
        onKeyDown,
      }, h('style', null, CSS), h('section', {
        className: 'dsh-session-delete-dialog', ref: dialogRef, role: 'alertdialog', tabIndex: -1,
        'aria-modal': true, 'aria-labelledby': titleId,
        'aria-describedby': state.dialog.displayTitle ? `${nameId} ${descriptionId}` : descriptionId, 'aria-busy': state.busy,
      },
      h('h2', { className: 'dsh-session-delete-title', id: titleId }, t('confirmTitle')),
      state.dialog.displayTitle ? h('p', { className: 'dsh-session-delete-name', id: nameId }, state.dialog.displayTitle) : null,
      h('p', { className: 'dsh-session-delete-description', id: descriptionId }, t('confirmDescription')),
      !state.ready && !state.busy ? h('div', { className: 'dsh-session-delete-status', role: 'status' },
        statusText(state, t),
        state.retryScheduled && !state.checking ? h('p', null, t('automaticRetry')) : null,
        state.reason ? h('details', null, h('summary', null, t('statusDetails')), state.reason) : null,
      ) : null,
      state.ready && state.notificationIssue && !state.busy
        ? h('div', { className: 'dsh-session-delete-status', role: 'status' }, t('notificationsDegraded')) : null,
      state.busy ? h('div', { className: 'dsh-session-delete-status', role: 'status' }, t('submitting')) : null,
      state.error ? h('div', { className: 'dsh-session-delete-error', role: 'alert' },
        errorText(state.error, t),
        state.error.blockers?.length ? h('ul', { className: 'dsh-session-delete-blockers', 'aria-label': t('blockersLabel') },
          state.error.blockers.map(item => h('li', { key: item.id }, item.title || item.id))) : null,
      ) : null,
      h('div', { className: 'dsh-session-delete-footer' },
        h('button', { type: 'button', ref: cancelRef, className: 'dsh-session-delete-button', disabled: state.busy, onClick: close }, t('cancel')),
        (!state.ready || state.notificationIssue || ['request_failed', 'busy'].includes(state.error?.code)) ? h('button', { type: 'button', className: 'dsh-session-delete-button',
          disabled: state.busy || state.checking, onClick: () => { void connection.retry() } }, t('retryStatus')) : null,
        h('button', { type: 'button', className: 'dsh-session-delete-button dsh-session-delete-danger', disabled: state.busy || !state.ready,
          onClick: () => { void model.confirm() } }, t(state.busy ? 'submitting' : 'delete')),
      )))
    }
    return {
      inject: ['remote', 'remoteAccess', 'sessions', 'workspaces', 'uiWorkspace', 'slots', 'locale', 'contextMenus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }))
        const t = ctx.locale.bind(NS)
        const access = ctx.remoteAccess.source('global', '', 'sessionDeletion/enqueue')
        const lifetime = new AbortController()
        let active = true
        let binding
        let shutdownJob
        const mounts = new Set()
        const jobs = new Set()
        const scopedRemote = () => {
          if (!active || !binding) throw Object.assign(new Error('Deletion Remote namespace is not available'), { code: 'gateway/service-unavailable' })
          return binding.value
        }
        const permitted = () => active && ctx.remote.$host.isLoopback === true && access.getSnapshot() === true
        const submit = async invoke => {
          if (!permitted()) throw new Error('access-unavailable')
          const timeout = new AbortController()
          const signal = AbortSignal.any([lifetime.signal, timeout.signal])
          const timer = setTimeout(() => timeout.abort(), 8000)
          const call = waitWhileAlive(() => invoke(signal), signal)
          jobs.add(call)
          try {
            const result = await call
            if (!result.ok) throw result.error
            return result.value
          } finally { clearTimeout(timer); jobs.delete(call) }
        }
        const model = createDeletionModel({
          canDelete: permitted,
          enqueue: async (sessionId, retryOperationId) => parseAccepted(await submit(signal => scopedRemote().enqueue(
            retryOperationId ? { sessionId, retryOperationId } : { sessionId }, signal))),
          dismiss: request => submit(signal => scopedRemote().dismiss(request, signal)),
          recheck: () => { void connection.retry() },
          onDismissError: () => {
            ctx.contextMenus.notify(t('dismissFailed'), false)
            void connection.retry()
          },
          refreshDelay: 120,
          refresh: () => waitWhileAlive(() => ctx.sessions.refresh(), lifetime.signal),
          getList: () => ctx.sessions.list.getSnapshot(),
          subagentAddress: id => ctx.sessions.subagentAddress(id),
          getArchivedIds: () => ctx.workspaces.list.getSnapshot().archivedSessionIds,
          isMain: id => ctx.sessions.binding(id) !== undefined
            && (ctx.sessions.retainInfo(id).getSnapshot().retainedBy.mainView ?? 0) > 0,
          openSession: id => ctx.uiWorkspace.openSession(id),
          startSession: () => ctx.uiWorkspace.startSession(),
          onSyncError: (_error, retry) => ctx.contextMenus.notify(t('syncFailed'), false, {
            label: t('retryRefresh'), run: retry, failureLabel: t('syncFailed'),
          }),
        })
        const connection = createDeletionConnection({
          model, canProbe: permitted, parseFrame: parseQueueFrame,
          mount: async () => {
            const releaseRemote = await ctx.remote.$mount(REMOTE)
            const lease = { scope: undefined, closing: false, released: undefined, release: undefined }
            lease.release = () => {
              if (lease.released) return lease.released
              lease.closing = true
              if (binding?.lease === lease) binding = undefined
              lease.released = (async () => {
                try { await lease.scope?.dispose() }
                finally {
                  try { await releaseRemote() }
                  finally { mounts.delete(lease) }
                }
              })()
              return lease.released
            }
            mounts.add(lease)
            if (!active) { await lease.release(); return lease.release }
            let ready
            let activated = false
            const available = new Promise(resolve => { ready = resolve })
            try {
              // A generated namespace is a distinct Cordis service. Declaring
              // only `remote` does not authorize outerctx.remote.sessionDeletion.
              // Mount first, then inject dynamically: static self-injection
              // would wait forever for the namespace this plugin must create.
              lease.scope = ctx.inject(['remote.sessionDeletion'], inner => {
                const current = { lease, value: inner.remote.sessionDeletion }
                if (!active || lease.closing) return
                binding = current
                inner.effect(() => () => {
                  if (binding !== current) return
                  binding = undefined
                  model.unavailable('', 'mount-failed')
                  if (active && !lease.closing) void connection.restart()
                }, 'session-delete: injected namespace lifetime')
                ready()
                if (activated) void connection.restart()
                activated = true
              })
              // Cordis disposes child fibers in reverse registration order.
              // This later guard stops requests/streams before their injected
              // namespace and owned Remote mount can be structurally released.
              ctx.effect(() => shutdown, 'session-delete: stop before remote scope')
              await waitWhileAlive(() => Promise.all([lease.scope, available]), lifetime.signal)
              return lease.release
            } catch (error) {
              await lease.release()
              throw error
            }
          },
          status: async signal => {
            const result = await scopedRemote().status(signal)
            if (!result.ok) throw result.error
            return result.value
          },
          createStream: carrierFailed => ctx.remote.$stream({
            name: 'Session deletion notifications',
            open: signal => scopedRemote().follow(signal),
            ended: () => new Error('Session deletion notification stream ended'),
            carrierFailed,
          }),
          log: (stage, error) => ctx.logger.warn(`Session deletion ${stage} failed`, error),
        })
        const shutdown = () => {
          if (shutdownJob) return shutdownJob
          active = false
          model.dispose()
          lifetime.abort()
          shutdownJob = (async () => {
            await connection.dispose()
            // A namespace can still be pending when its mount probe times out.
            // Release those leases too; do not await a namespace that never loads.
            const results = await Promise.allSettled([...mounts].map(lease => lease.release()))
            for (const result of results) if (result.status === 'rejected') ctx.logger.warn('Session deletion remote scope cleanup failed', result.reason)
            await Promise.allSettled([...jobs])
          })()
          return shutdownJob
        }
        // Register cleanup synchronously, before starting any asynchronous mount.
        ctx.effect(() => shutdown, 'session-delete: model lifetime')
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-deletion.confirm', locale: NS,
          inject: () => ({ hooks: { deletionState: model, queueRows: ctx.sessions.list }, model, connection }),
        }, DeletionOverlay)), 'session-delete: confirmation')
        // The shipped sidebar offers decorations, not a row filter. Install
        // them only while there are jobs: idle rows never subscribe or retain.
        ctx.effect(() => {
          const releases = []
          const clear = () => { for (const release of releases.splice(0)) release() }
          const sync = () => {
            if (!model.getSnapshot().jobs.size) { clear(); return }
            if (releases.length) return
            for (const seat of ['trailing', 'hover']) {
              const name = `sidebar.session.row.${seat}`
              try {
                releases.push(ctx.slots.inject(name, () => ctx.slots.register({
                  name, id: `session-deletion.${seat}`, locale: NS,
                  inject: () => ({ hooks: { deletionState: model }, hover: seat === 'hover' }),
                }, RowIndicator)))
              } catch (error) { ctx.logger.warn('Session deletion row decoration unavailable', error) }
            }
          }
          const unsubscribe = model.subscribe(sync)
          return () => { unsubscribe(); clear() }
        }, 'session-delete: optional queue decorations')
        ctx.effect(() => ctx.contextMenus.register({
          // Workspace's archive/unarchive action (600) starts the final group.
          id: 'session.delete', target: 'session', order: 601,
          observe: () => [access, model, ctx.sessions.list, ctx.locale],
          resolve: target => {
            if (!permitted()) return []
            const state = model.getSnapshot()
            const job = state.jobs.get(target.sessionId)
            if (!job && !model.hasTarget(target.sessionId)) return []
            const pending = model.pending(target.sessionId)
            const label = pending ? job.phase : !state.ready ? 'unavailableMenu' : job ? 'retryDelete' : 'delete'
            return [{ id: 'delete', label: t(label), danger: !pending,
              icon: { key: 'workspace.delete' }, afterContent: true, disabled: state.busy || pending,
              run: () => {
                if (model.request(target) && !state.ready && !state.checking) void connection.retry()
              },
            }]
          },
        }), 'session-delete: menu')
        const restart = () => { void connection.restart() }
        ctx.effect(() => access.subscribe(restart), 'session-delete: access changes')
        ctx.on('connection/reset', restart)
        void connection.start()
      },
      __test: { createDeletionModel, createDeletionConnection, parseRequest, parseResult, parseEnqueue, parseAccepted, parseDismiss, parseFrame, parseQueueFrame, REMOTE, EN, ZH, errorText, statusText, queueSummary, waitWhileAlive },
    }
  },
})
