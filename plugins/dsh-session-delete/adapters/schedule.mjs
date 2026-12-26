import { createHash } from 'node:crypto'
import { assertDsh, supportedDsh } from './compatibility.js'
import pin from './upstream-hashes.json' with { type: 'json' }

/** The build passes the staged version. Standalone source tests use the latest audited version. */
export const SCHEDULE_VERSION = supportedDsh.at(-1)
export const SCHEDULE_SOURCE_HASHES = Object.freeze({
  index: pin.hashes['dsh-schedule/src/index.ts'],
  runtime: pin.hashes['dsh-schedule/src/runtime.ts'],
  domain: pin.hashes['dsh-schedule/src/domain.ts'],
  sourceError: pin.hashes['dsh-schedule/src/source-error.ts'],
})

function auditedSource(source, kind, version) {
  assertDsh(version)
  if (typeof source !== 'string') throw new TypeError('Schedule source must be a string')
  const normalized = source.replace(/\r\n/g, '\n')
  const actual = createHash('sha256').update(normalized).digest('hex')
  if (actual !== SCHEDULE_SOURCE_HASHES[kind]) {
    throw new Error(`dsh-schedule ${kind} source mismatch for ${version}: ${actual}`)
  }
  return normalized
}

function replaceOnce(source, anchor, replacement) {
  const first = source.indexOf(anchor)
  if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) {
    throw new Error(`Schedule patch anchor is missing or ambiguous: ${anchor.slice(0, 100)}`)
  }
  return source.slice(0, first) + replacement + source.slice(first + anchor.length)
}

// The shipped schedule tool uses instanceof ScheduleInputError. Keep all public
// constructors identical to that module's exports; importing it does not mount
// its Service. Leave the remaining (including non-public) domain helpers intact.
export function patchScheduleDomain(source, version = SCHEDULE_VERSION) {
  const next = auditedSource(source, 'domain', version)
  const start = next.indexOf('/** Error from malformed or transition-invalid durable Schedule data. */')
  const end = next.indexOf('/** One latest-only recurring decision derived without enumerating a backlog. */')
  if (start < 0 || end <= start) throw new Error('Schedule domain error declarations not found')
  const imports = replaceOnce(next.slice(0, start), '  ScheduleInputErrorCode,\n', '')
  return replaceOnce(imports, "import { brandString } from '@deepseek-ai/dsh-brand'",
    "import { brandString } from '@deepseek-ai/dsh-brand'\n"
    + "import { ScheduleInputError, ScheduleLogError } from '@deepseek-ai/dsh-schedule'")
    + 'export { ScheduleInputError, ScheduleLogError }\n\n' + next.slice(end)
}

export function patchScheduleSourceError(source, version = SCHEDULE_VERSION) {
  auditedSource(source, 'sourceError', version)
  return "export { SourceError } from '@deepseek-ai/dsh-schedule'\n"
}

const guardHelper = `/** Required shared deletion state; absence must never silently permit activation. */
function sessionDeletionRuntime(ctx: Context): { assertTargetAvailable(id: string): void } {
  const runtime = ctx.get('sessionDeletionRuntime') as { assertTargetAvailable(id: string): void } | undefined
  if (runtime === undefined || typeof runtime.assertTargetAvailable !== 'function') {
    throw new Error('session-delete: shared deletion runtime is unavailable')
  }
  return runtime
}

`

const checker = `  /**
   * Read-only deletion preflight, ordered after all earlier management/delivery writes.
   * Do not pre-block targets: an earlier admitted delivery must finish normally.
   * If clear, onClear installs the shared target fence synchronously inside this
   * FIFO slot, before any later create/retarget/delivery can enter. The caller
   * retains that fence until deletion commits or is abandoned. Never await
   * lifecycle teardown here: a stopping Agent may itself be waiting on Schedule.
   */
  async checkSessionDeletion(ids: readonly SessionId[], onClear?: () => void): Promise<{ id: ScheduleId; title: string }[]> {
    sessionDeletionRuntime(this.ctx)
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || id.length === 0)) {
      throw new TypeError('session-delete: expected non-empty Session identities')
    }
    const deleting = new Set(ids)
    return this.serialize(async () => {
      const tasks = (await this.getDomain()).table('tasks')
      const blockers: { id: ScheduleId; title: string }[] = []
      for (const [, task] of tasks.entries()) {
        const target = task.target
        const fixedTarget = target.kind === 'session' || target.kind === 'new_once'
          ? target.sessionId : undefined
        const pendingTarget = task.pendingDelivery?.targetSessionId
        if ((fixedTarget !== undefined && deleting.has(fixedTarget))
          || (pendingTarget !== undefined && deleting.has(pendingTarget))) {
          blockers.push({ id: task.record.id, title: task.record.title })
        }
      }
      if (blockers.length === 0 && onClear !== undefined) {
        // Callbacks must install only a synchronous fence, never return disposal.
        const result: unknown = onClear()
        if (result !== null && (typeof result === 'object' || typeof result === 'function')
          && typeof (result as { then?: unknown }).then === 'function') {
          // Observe an accidental async rejection without holding this FIFO.
          void Promise.resolve(result).catch(() => {})
          throw new TypeError('session-delete: deletion fence callback must be synchronous')
        }
      }
      return blockers
    })
  }

`

/** Return an audited ScheduleService source with a read-only FIFO deletion barrier. */
export function patchSchedule(source, version = SCHEDULE_VERSION) {
  let next = auditedSource(source, 'index', version)
  next = replaceOnce(next,
    "  static inject = ['agents', 'sessions', 'storageDomain', 'sessionPersistence']",
    "  static inject = ['agents', 'sessions', 'storageDomain', 'sessionPersistence', 'sessionDeletionRuntime']")
  next = replaceOnce(next,
    '/** Configuration for the Host Schedule domain. */',
    guardHelper + '/** Configuration for the Host Schedule domain. */')
  next = replaceOnce(next,
    '  async [Service.init](): Promise<void> {\n    await this.initialized\n  }',
    '  async [Service.init](): Promise<void> {\n    await this.initialized\n    sessionDeletionRuntime(this.ctx)\n  }\n\n' + checker.trimEnd())
  next = replaceOnce(next,
    '  private async validateTarget(target: ScheduleTarget, signal?: AbortSignal): Promise<void> {\n',
    '  private async validateTarget(target: ScheduleTarget, signal?: AbortSignal): Promise<void> {\n'
      + '    const deletion = sessionDeletionRuntime(this.ctx)\n'
      + "    if (target.kind !== 'new') deletion.assertTargetAvailable(target.sessionId)\n")
  next = replaceOnce(next,
    '    if (stored === undefined) {\n      if (target.kind === \'new_once\') this.requireSessionCreation()',
    '    deletion.assertTargetAvailable(target.sessionId)\n'
      + '    if (stored === undefined) {\n      if (target.kind === \'new_once\') this.requireSessionCreation()')
  return next
}

/** Timers, manual runs and submitted observations share target resolution and delivery. */
export function patchRuntime(source, version = SCHEDULE_VERSION) {
  let next = auditedSource(source, 'runtime', version)
  const runtimeAnchor = '/** Fixed per-task delivery floor interval,'
  next = replaceOnce(next,
    runtimeAnchor, guardHelper + runtimeAnchor)
  next = replaceOnce(next,
    "    const reserved = target.kind === 'new' ? task.pendingDelivery?.targetSessionId : target.sessionId\n",
    "    const reserved = target.kind === 'new' ? task.pendingDelivery?.targetSessionId : target.sessionId\n"
      + '    const deletion = sessionDeletionRuntime(this.ctx)\n'
      + '    if (reserved !== undefined) deletion.assertTargetAvailable(reserved)\n')
  next = replaceOnce(next,
    '      sessionId = brandString<SessionIdType>(`session-${randomUUID()}`)\n      await this.commit({ ...task, pendingDelivery: { targetSessionId: sessionId } })',
    '      sessionId = brandString<SessionIdType>(`session-${randomUUID()}`)\n'
      + '      deletion.assertTargetAvailable(sessionId)\n'
      + '      await this.commit({ ...task, pendingDelivery: { targetSessionId: sessionId } })')
  next = replaceOnce(next,
    '    agent ??= await this.createAgent(sessionId, target.create)\n',
    '    deletion.assertTargetAvailable(sessionId)\n    agent ??= await this.createAgent(sessionId, target.create)\n')
  next = replaceOnce(next,
    '  private activate(sessionId: SessionIdType): Promise<Agent> {\n',
    '  private activate(sessionId: SessionIdType): Promise<Agent> {\n'
      + '    sessionDeletionRuntime(this.ctx).assertTargetAvailable(sessionId)\n')
  next = replaceOnce(next,
    '    const controller = await this.sessionController()\n',
    '    const deletion = sessionDeletionRuntime(this.ctx)\n'
      + '    deletion.assertTargetAvailable(sessionId)\n'
      + '    const controller = await this.sessionController()\n'
      + '    deletion.assertTargetAvailable(sessionId)\n')
  next = replaceOnce(next,
    '  private async send(agent: Agent, text: string, held: readonly ScheduleId[]): Promise<SentReminder> {\n',
    '  private async send(agent: Agent, text: string, held: readonly ScheduleId[]): Promise<SentReminder> {\n'
      + '    sessionDeletionRuntime(this.ctx).assertTargetAvailable(agent.id)\n')
  next = replaceOnce(next,
    '      if (agent.status === \'idle\') {\n        // A restored inbox does not wake an idle Agent by itself.',
    '      if (agent.status === \'idle\') {\n'
      + '        sessionDeletionRuntime(this.ctx).assertTargetAvailable(receipt.targetSessionId)\n'
      + '        // A restored inbox does not wake an idle Agent by itself.')
  return next
}
