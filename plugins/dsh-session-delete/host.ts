import { type Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/types'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { remote } from './protocol.js'

type SessionId = Parameters<WorkspaceRegistry['deleteSession']>[0]

export default class SessionDeletion extends TypertRemoteService {
  static inject = ['typert', 'workspaceRegistry']

  constructor(ctx: Context) { super(ctx, 'sessionDeletion') }

  protected [Service.init]() {
    this.ctx.typert.register({
      package: remote.package, face: 'host', schemas: [], invocations: remote.descriptors,
      model: { services: [], events: [], objects: [] },
    })
  }

  @Remote
  async deleteSession(sessionId: SessionId, signal: AbortSignal) {
    if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') {
      throw new RemoteError('remote-access/denied', 'Only the owner can delete sessions.', {
        action: 'sessionDeletion/deleteSession', reason: 'owner only',
      })
    }
    signal.throwIfAborted()
    return this.ctx.workspaceRegistry.deleteSession(sessionId)
  }
}
