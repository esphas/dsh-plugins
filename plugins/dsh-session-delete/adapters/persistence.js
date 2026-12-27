/** Exact source adapter for the JSONL sources pinned in upstream-hashes.json. */
function replaceOnce(source, before, after, label) {
  const first = source.indexOf(before)
  if (first < 0 || source.indexOf(before, first + before.length) >= 0) {
    throw new Error(`JSONL source drift at ${label}; refusing to build deletion adapter`)
  }
  return source.slice(0, first) + after + source.slice(first + before.length)
}

const maintenance = String.raw`
  private deletionClosing = false
  private readonly deletionPending = new Set<Promise<unknown>>()
  private readonly deletionReleases = new Set<() => Promise<void>>()

  /** Capture one submission identity, never the deletion scope. Unlike stat(),
   * this does not initiate a root encoding check or fingerprint a legacy corpus. */
  async getDeletionHeader(id: SessionId): Promise<SessionHeader | undefined> {
    if (this.deletionClosing) throw new Error('session persistence is closing')
    const pending = this.tracker.pendingOf(id)
    if (pending !== undefined) {
      assertStoredId(id, pending.header)
      return { ...pending.header }
    }
    const selected = await this.findLog(id)
    if (!selected) return undefined
    // Validate the exact target before opening its first frame. All projects,
    // generation identities and related sessions are rechecked by the worker.
    const files = await inspectSessionArtifacts(this.root, dirname(selected.sourcePath), encodeSegment(id))
    if (!files.some(file => file.kind === 'log' && file.path === selected.sourcePath)) {
      throw new SessionPersistenceCorruptionError('session deletion target changed during lookup')
    }
    const metadata = await this.readGenerationHeader(selected, id)
    if (this.deletionClosing) throw new Error('session persistence is closing')
    if (!metadata) throw new SessionPersistenceCorruptionError('session deletion target has an unreadable or missing header')
    return metadata.header
  }

  /** Strict deletion inventory: unlike the UI list, never hide an unreadable selected header. */
  async listDeletionHeaders(): Promise<SessionHeader[]> {
    if (this.deletionClosing) throw new Error('session persistence is closing')
    // Snapshot first so materialization during disk enumeration cannot leave a visibility hole.
    const pending = [...this.tracker.pendingEntries()]
    const inventory = await inspectDeletionInventory(this.root)
    // Keep this independent pass: the backend checks *all* project names and
    // both encodings, and may see later publications. listArtifacts() instead
    // caches headers and intentionally skips malformed/unsupported sessions.
    const generations = await this.listCheckedGenerations()
    const selectedDirectories = new Set<string>()
    let visited = 0
    for (const selected of generations) {
      if (++visited % 1024 === 0) await scheduler.yield()
      selectedDirectories.add(dirname(selected.sourcePath))
    }
    for (const directory of inventory) {
      if (++visited % 1024 === 0) await scheduler.yield()
      if (!selectedDirectories.has(directory)) {
        throw new SessionPersistenceCorruptionError('session deletion inventory contains a log directory omitted by the backend')
      }
    }
    const headers = new Map<SessionId, SessionHeader>()
    // Share the backend's limiter without enqueueing a whole corpus ahead of
    // interactive reads. Settle each small batch before surfacing any error.
    const batchSize = 4
    for (let start = 0; start < generations.length; start += batchSize) {
      if (start && start % 64 === 0) await scheduler.yield()
      if (this.deletionClosing) throw new Error('session persistence is closing')
      const batch = generations.slice(start, start + batchSize)
      const outcomes = await settleLimited(this.listLimit, batch, selected => this.readGenerationHeader(selected))
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason
        if (outcome.value === undefined) {
          throw new SessionPersistenceCorruptionError('session deletion inventory contains an unreadable or missing header')
        }
        const header = outcome.value.header
        if (headers.has(header.id)) throw new Error('duplicate session id in deletion inventory')
        headers.set(header.id, header)
      }
    }
    for (const [id, entry] of pending) {
      if (++visited % 1024 === 0) await scheduler.yield()
      assertStoredId(id, entry.header)
      const previous = headers.get(id)
      if (previous !== undefined && (previous.createdAt !== entry.header.createdAt
          || previous.cwd !== entry.header.cwd || previous.parentSession !== entry.header.parentSession
          || previous.origin !== entry.header.origin)) {
        throw new Error('pending and stored session identities disagree in deletion inventory')
      }
      if (previous === undefined) headers.set(id, entry.header)
    }
    if (this.deletionClosing) throw new Error('session persistence is closing')
    return [...headers.values()]
  }

  /** Internal Host maintenance capability: never expose raw headers/paths as RPC arguments. */
  async acquireDeletion(id: SessionId, headerHint?: SessionHeader): Promise<{
    directory: string | undefined
    deleteFiles(): Promise<void>
    release(): Promise<void>
  }> {
    if (this.deletionClosing) throw new Error('session persistence is closing')
    const result = this.acquireDeletionOwned(id, headerHint)
    this.deletionPending.add(result)
    void result.then(() => this.deletionPending.delete(result), () => this.deletionPending.delete(result))
    return result
  }

  private async acquireDeletionOwned(id: SessionId, headerHint?: SessionHeader): Promise<{
    directory: string | undefined
    deleteFiles(): Promise<void>
    release(): Promise<void>
  }> {
    const encodedId = encodeSegment(id)
    if (headerHint !== undefined) {
      assertStoredId(id, headerHint)
      if (!Number.isSafeInteger(headerHint.createdAt) || headerHint.createdAt < 0) {
        throw new Error('deletion header createdAt must identify a valid session generation')
      }
      if (headerHint.cwd !== undefined && (typeof headerHint.cwd !== 'string' || !isAbsolute(headerHint.cwd))) {
        throw new Error('deletion header cwd must be absolute')
      }
    }
    // Reserve synchronously before the first await; this slot routes no session/event.
    this.tracker.claimWrite(id)
    let lease: SessionWriteLease | undefined
    let releasing: Promise<void> | undefined
    let deleting: Promise<void> | undefined
    let finished = false
    const clear = async (directory?: string): Promise<void> => {
      this.coldLogMemo.delete(id)
      const migration = this.migrationPreparations.get(id)
      if (migration !== undefined) {
        migration.controller.abort(new Error('session is being deleted'))
        await migration.promise.catch(() => undefined)
        if (this.migrationPreparations.get(id) === migration) this.migrationPreparations.delete(id)
      }
      this.coldLogMemo.delete(id)
      // The backend caches both positive and negative per-generation listing results.
      for (const [path, listed] of this.listedHeaders) {
        if (listed.metadata?.header.id === id || dirname(path) === directory) this.listedHeaders.delete(path)
      }
    }
    const release = (): Promise<void> => releasing ??= (async () => {
      // Prevent release from racing an already-running unlink sequence.
      if (deleting !== undefined) await deleting.catch(() => undefined)
      try { await lease?.release() }
      finally {
        this.tracker.releaseClaim(id)
        this.deletionReleases.delete(release)
      }
    })()
    this.deletionReleases.add(release)
    try {
      const matches = await findSessionDeletionDirectories(this.root, encodedId)
      if (matches.length > 1) throw new Error('duplicate session id in multiple storage directories')
      const expected = headerHint === undefined ? undefined : sessionDir(this.root, headerHint.cwd, id)
      const directory = expected ?? matches[0]
      if (directory === undefined) {
        // A cancelled late startup may have neither bytes nor a surviving header hint.
        await clear()
        if (this.deletionClosing) throw new Error('session persistence is closing')
        return {
          directory: undefined,
          deleteFiles: async () => {
            if (releasing !== undefined) throw new Error('deletion ownership has been released')
            if ((await findSessionDeletionDirectories(this.root, encodedId)).length > 0) {
              throw new Error('previously absent session acquired storage before deletion')
            }
          },
          release,
        }
      }
      if (matches[0] !== undefined && matches[0] !== directory) {
        throw new Error('deletion header does not identify the stored session directory')
      }
      await assertSafeSessionDirectory(this.root, directory, encodedId)
      lease = await SessionWriteLease.acquire(directory, id)
      await assertSafeSessionDirectory(this.root, directory, encodedId, { allowMissing: false })
      // A competing process could publish while we waited for the lease. Resolve again under ownership.
      const lockedMatches = await findSessionDeletionDirectories(this.root, encodedId)
      if (lockedMatches.length > 1 || (lockedMatches[0] !== undefined && lockedMatches[0] !== directory)) {
        throw new Error('session storage identity changed while acquiring deletion ownership')
      }
      let identity = headerHint
      const verifyHeaders = async (): Promise<void> => {
        const artifacts = await inspectSessionArtifacts(this.root, directory, encodedId)
        if (!identity && !artifacts.some(file => file.kind === 'log')) {
          throw new Error('existing session directory has no identifiable header')
        }
        for (const file of artifacts) {
          if (file.kind !== 'log') continue
          // Resolve every generation through the installed catalog, not just the
          // latest. This translates old physical headers without migrating bodies
          // or constructing the v3->v4 child catalog, even on journal recovery.
          if (parseGenerationLogFilename(file.name, this.compression) !== file.version) {
            throw new Error('session artifact has an unexpected encoding or generation')
          }
          const metadata = await this.readGenerationHeader({
            sourcePath: file.path, sourceVersion: file.version,
            currentPath: join(directory, generationLogFilename(SESSION_FORMAT_VERSION, this.compression)),
          }, id)
          if (!metadata) throw new Error('session artifact has no identifiable header')
          const value = metadata.header
          if (value.id !== id || value.version !== SESSION_FORMAT_VERSION
              || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
              || (value.cwd !== undefined && (typeof value.cwd !== 'string' || !isAbsolute(value.cwd)))) {
            throw new Error('session artifact header does not identify its id/version/directory/createdAt')
          }
          if (identity && value.createdAt !== identity.createdAt) {
            throw new Error('session identity changed: createdAt does not match the deletion operation')
          }
          if (identity && (identity.cwd !== value.cwd || identity.origin !== value.origin
              || identity.parentSession !== value.parentSession)) {
            throw new Error('session identity changed: cwd or ownership does not match the deletion operation')
          }
          if (sessionDir(this.root, value.cwd, id) !== directory) {
            throw new Error('session artifact header cwd does not identify its directory')
          }
          identity ??= value
        }
      }
      await clear(directory)
      await verifyHeaders()
      const remove = await prepareSessionFileDeletion(this.root, directory, encodedId)
      if (this.deletionClosing) throw new Error('session persistence is closing')
      return {
        directory,
        deleteFiles: () => {
          if (releasing !== undefined) return Promise.reject(new Error('deletion ownership has been released'))
          if (finished) return Promise.resolve()
          return deleting ??= (async () => {
            await verifyHeaders()
            await remove()
            await clear(directory)
            finished = true
          })().finally(() => { deleting = undefined })
        },
        release,
      }
    } catch (error) {
      try { await release() }
      catch (releaseError) { throw new AggregateError([error, releaseError], 'deletion acquisition and cleanup failed') }
      throw error
    }
  }

  private deletionRuntime(): {
    assertTargetAvailable(id: SessionId): void
    runPersistence<T>(id: SessionId, operation: () => Promise<T>, options?: { parentId?: SessionId }): Promise<T>
  } {
    const runtime = this.ctx.get('sessionDeletionRuntime')
    if (runtime === undefined) throw new Error('session deletion runtime is unavailable')
    return runtime
  }

`

/** Transform only audited anchors; every mismatch fails closed rather than silently losing a gate. */
export function patchPersistence(source) {
  // The native reservation removes a whole directory and does not participate
  // in our schedule fence, generation checks or recovery journal. Refuse both
  // workspaceRegistry.deleteSession and direct reservations before taking locks.
  const start = source.indexOf('  /**\n   * Report the optional operations this backend supports.')
  const end = source.indexOf('  /**\n   * Remove one deletion residue directory.', start)
  if (start < 0 || end <= start || !source.slice(start, end).includes('async reserveDeletion(')) {
    throw new Error('JSONL source drift at native deletion contract')
  }
  source = source.slice(0, start) + `  capabilities(): SessionPersistenceCapabilities {
    return { delete: false }
  }

  async reserveDeletion(_id: SessionId, options?: SessionPersistenceReserveDeletionOptions): Promise<SessionDeletionReservation> {
    options?.signal?.throwIfAborted()
    throw new Error('Native deletion disabled: use the session deletion queue')
  }

` + source.slice(end)
  source = replaceOnce(source,
    "import { dirname, join, resolve } from 'node:path'",
    "import { dirname, isAbsolute, join, resolve } from 'node:path'\nimport { assertSafeSessionDirectory, findSessionDeletionDirectories, inspectDeletionInventory, inspectSessionArtifacts, prepareSessionFileDeletion } from 'dsh-session-delete/storage-maintenance'",
    'maintenance imports')
  source = replaceOnce(source,
    '    this.assertUsableRoot()\n  }',
    `    this.assertUsableRoot()
    ctx.effect(() => async () => {
      this.deletionClosing = true
      await Promise.allSettled([...this.deletionPending])
      const settled = await Promise.allSettled([...this.deletionReleases].map(release => release()))
      const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length > 0) throw new AggregateError(failures, 'session deletion leases failed to release')
    }, 'session-delete maintenance leases')
  }`,
    'maintenance teardown')
  source = replaceOnce(source,
    '  // --- SessionPersistence service API ---',
    maintenance + '  // --- SessionPersistence service API ---',
    'maintenance methods')
  source = replaceOnce(source,
    '  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {',
    `  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    // A fork can store its seed before agents.createFromData().
    // Only an owned child participates in the parent's admission/drain fence.
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    const parentId = snapshot.origin === 'subagent' ? snapshot.parentSession : undefined
    return this.deletionRuntime().runPersistence(snapshot.id, () => this.createForDeletionGate(snapshot, options),
      parentId === undefined ? undefined : { parentId })
  }

  private async createForDeletionGate(snapshot: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {`,
    'create entry')
  source = replaceOnce(source,
    '    const snapshot = materializeCreateHeader(header)\n    const source = options?.parentSource',
    '    const source = options?.parentSource',
    'snapshot before asynchronous admission')
  source = replaceOnce(source,
    '    this.tracker.registerCreated(snapshot, inheritedEventCount)',
    '    this.deletionRuntime().assertTargetAvailable(snapshot.id)\n    this.tracker.registerCreated(snapshot, inheritedEventCount)',
    'lazy create final admission')
  source = replaceOnce(source,
    '  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {',
    `  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    if (access === 'write') return this.deletionRuntime().runPersistence(id, () => this.openForDeletionGate(id, access, options))
    return this.openForDeletionGate(id, access, options)
  }

  private async openForDeletionGate(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {`,
    'write open entry')
  // Use the original two-line anchor so the independent maintenance claim is deliberately not gated.
  source = replaceOnce(source,
    '    this.tracker.claimWrite(id)\n    let lease: SessionWriteLease | undefined\n    try {',
    '    this.deletionRuntime().assertTargetAvailable(id)\n    this.tracker.claimWrite(id)\n    let lease: SessionWriteLease | undefined\n    try {',
    'write open final admission')
  source = replaceOnce(source,
    "export const name = 'session-persistence-jsonl'",
    "export const name = 'session-persistence-jsonl'\n\n/** Gate is mounted before the storage provider becomes injectable. */\nexport const inject = ['sessionDeletionRuntime']",
    'runtime dependency')
  return source
}
