/** Pure deletion state machine. Mirrored verbatim into the standalone lazy client bundle; a test enforces parity. */
export function createDeletionModel(io) {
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
