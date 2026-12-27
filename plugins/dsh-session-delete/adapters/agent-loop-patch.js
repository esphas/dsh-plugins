import { createHash } from 'node:crypto'
import { dshRange } from './compatibility.js'
import pin from './upstream-hashes.json' with { type: 'json' }

/** Source compatibility is deliberately stricter than package semver. */
export const AGENT_LOOP_SOURCE_SHA256 = pin.hashes['dsh-agent-loop/src/index.ts']

const runtimeContract = `/** dsh-session-delete: shared state is supplied by the Host coordinator. */
interface SessionDeletionAgentRuntime {
  runActivation<T>(id: SessionId, operation: () => Promise<T>, options?: { parentId?: SessionId | undefined }): Promise<T>
  trackHandle(handle: AgentHandle): AgentHandle
  /** Must not throw; forget only the exact Agent, never a replacement with the same id. */
  forgetHandle(agent: Agent, failure?: Error): void
  registerCapability(name: string, value: object): () => void
}

`

const stateAccessor = `  /** Read through the original loop context, never the calling fiber's traced context. */
  private sessionDeletionState(): SessionDeletionAgentRuntime {
    const state = (this.runtime.ctx as unknown as {
      get(name: 'sessionDeletionRuntime'): SessionDeletionAgentRuntime | undefined
    }).get('sessionDeletionRuntime')
    if (state === undefined) throw new Error('session deletion runtime is unavailable')
    return state
  }

  /** The registry has already transferred ownership even if admission fails. */
  private async admitSessionData(data: SessionData, publish: () => Promise<AgentHandle>): Promise<AgentHandle> {
    let started = false
    try {
      const { id, origin, parentSession } = data.header
      return await this.sessionDeletionState().runActivation(id, () => {
        started = true
        return publish()
      }, { parentId: origin === 'subagent' ? parentSession : undefined })
    } catch (error: unknown) {
      // After handover the upstream preparation/rollback or live disposer owns
      // close. Before handover we must drain it ourselves, including on refusal.
      if (!started) await closeWriter(this.runtime.ctx, data)
      throw error
    }
  }

`

function uniqueIndex(source, anchor, label) {
  const first = source.indexOf(anchor)
  if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) {
    throw new Error(`AgentLoop patch refused: ${label} must occur exactly once`)
  }
  return first
}

function replaceOnce(source, before, after, label) {
  const at = uniqueIndex(source, before, label)
  return source.slice(0, at) + after + source.slice(at + before.length)
}

/**
 * Build-time only; never modifies installed files or a running provider.
 *
 * Runtime contract:
 * - runActivation registers the actual operation before invoking it; it rejects
 *   deleting/deleted ids before any prepare/create/open. Its inflight lifetime
 *   includes late-success disposal, not just the original promise resolution.
 * - trackHandle records and returns the same complete handle. It is called in
 *   initializeAgent's rollback-covered block, after publication, for EVERY path.
 * - forgetHandle is nonthrowing and exact-Agent-aware. It runs after session
 *   detachment even when the owner, rather than the deletion service, disposes.
 *
 * The original create/open cancellation helper may release an abandoned backend
 * handle asynchronously. The persistence adapter must also gate/track backend
 * operations; factory inflight accounting alone is not a storage drain barrier.
 *
 * @param {string} source Exact installed dsh-agent-loop/src/index.ts contents.
 * @returns {string} Patched TypeScript, with original imports and implementation.
 */
export function patchAgentLoop(source) {
  if (typeof source !== 'string') throw new TypeError('AgentLoop source must be a string')
  const normalized = source.replace(/\r\n/g, '\n')
  const digest = createHash('sha256').update(normalized).digest('hex')
  if (digest !== AGENT_LOOP_SOURCE_SHA256) {
    throw new Error(`AgentLoop patch refused: expected ${dshRange} source SHA256 ${AGENT_LOOP_SOURCE_SHA256}, received ${digest}`)
  }
  let output = replaceOnce(normalized,
    "  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData']",
    "  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData', 'sessionDeletionRuntime']",
    'required services')
  const typeAnchor = '/** Concrete agent driver service that registers its creation factory on `ctx.agents`. */'
  output = replaceOnce(output, typeAnchor, runtimeContract + typeAnchor, 'runtime type')
  output = replaceOnce(output, '  protected async [Service.init](): Promise<void> {',
    stateAccessor + '  protected async [Service.init](): Promise<void> {', 'runtime accessor')
  output = replaceOnce(output,
    "    ctx.effect(() => ctx.agents.setFactory(this.factory), 'agentLoop.setFactory()')",
    "    ctx.effect(() => ctx.agents.setFactory(this.factory), 'agentLoop.setFactory()')\n    ctx.effect(() => this.sessionDeletionState().registerCapability('agentLoop', this), 'sessionDeletion.agentLoop()')",
    'factory readiness capability')

  // AgentRegistry now owns identity allocation. Gate the single factory start
  // before writer acquisition; data handover already owns a writer on entry.
  output = replaceOnce(output, '      const published = this.startAgent(ownerCtx, request)',
    `      const start = () => this.startAgent(ownerCtx, request)
      const meta = request.kind === 'create' ? request.meta : undefined
      const published = request.kind === 'data'
        ? this.admitSessionData(request.data, start)
        : this.sessionDeletionState().runActivation(request.sessionId, start,
          { parentId: meta?.origin === 'subagent' ? meta.parentSession : undefined })`, 'factory start')

  output = replaceOnce(output,
    '    let disposing: Promise<void> | undefined',
    '    let disposing: Promise<void> | undefined\n    let deletionState: SessionDeletionAgentRuntime | undefined',
    'tracked runtime capture')
  output = replaceOnce(output,
    '      } finally {\n        untrack()\n      }\n      throwCollectedFailures(failures, `agent "${id}" disposal failed`)',
    '      } finally {\n        untrack()\n        if (machine !== undefined) deletionState?.forgetHandle(machine,\n          failures.length > 0 ? new AggregateError(failures, `agent "${id}" disposal failed`) : undefined)\n      }\n      throwCollectedFailures(failures, `agent "${id}" disposal failed`)',
    'complete teardown forget')
  output = replaceOnce(output,
    '          ready = true\n          callerSignal?.removeEventListener(\'abort\', onCallerAbort)\n          return { agent, dispose }',
    '          ready = true\n          callerSignal?.removeEventListener(\'abort\', onCallerAbort)\n          deletionState = this.sessionDeletionState()\n          return deletionState.trackHandle({ agent, dispose })',
    'rollback-covered handle publication')
  return output
}
