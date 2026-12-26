import { Service } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

export function parseRequest(request) {
  const { sessionId, action, enabled, runId } = request ?? {}
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || /[\x00-\x1f]/.test(sessionId) ||
    !['status', 'set', 'frame'].includes(action) || Object.keys(request).length !== (action === 'status' ? 2 : 3) ||
    (action === 'set' && typeof enabled !== 'boolean') ||
    (action === 'frame' && (typeof runId !== 'string' || !/^[0-9a-f]{32}$/.test(runId)))) throw new TypeError('Invalid Multiverse request')
  return request
}

const codec = (typeSymbol, parse) => ({ mode: 'strict', typeSymbol, create: () => ({ parse }), decode: parse })
const descriptor = {
  id: 'multiverse#multiverse.control', namespace: 'multiverse', method: 'control', service: 'multiverse',
  invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
  parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('DesktopRequest', parseRequest) }],
  result: codec('DesktopState', value => value),
}

export function bridge(state) {
  class Multiverse extends TypertRemoteService {
    static inject = ['typert']
    constructor(ctx) { super(ctx, 'multiverse') }
    [Service.init]() {
      this.ctx.typert.register({ package: 'multiverse', face: 'host', schemas: [], invocations: [descriptor],
        model: { services: [], events: [], objects: [] } })
    }
    async control(request, signal) {
      if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') {
        throw new RemoteError('gateway/bad-request', 'Only the Host owner can control Multiverse.', {})
      }
      return state.control(parseRequest(request), signal)
    }
  }
  // Standard method decorator, applied here without a TypeScript build step.
  Remote(Multiverse.prototype.control, { name: 'control', kind: 'method', private: false, static: false,
    addInitializer(fn) { fn.call(Object.create(Multiverse.prototype)) } })
  return Multiverse
}
