// One direct Gateway call shared by the Host and the browser bundle.
/** @returns {import('@deepseek-ai/dsh-typert-protocol').TypertCodec} */
const codec = (typeSymbol, parse) => ({ mode: 'strict', typeSymbol, create: () => ({ parse }), decode: parse })

function sessionId(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value)) throw new TypeError('Invalid session ID')
  return value
}

/** @type {import('@deepseek-ai/dsh-typert-protocol').TypertRemoteContribution} */
export const remote = {
  package: 'dsh-session-delete',
  descriptors: [{
    id: 'dsh-session-delete#sessionDeletion.deleteSession',
    namespace: 'sessionDeletion', service: 'sessionDeletion', method: 'deleteSession',
    invocation: { kind: 'direct' },
    parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId', sessionId) }],
    cancellation: { parameter: 'signal' },
    result: codec('SessionIdList', ids => {
      if (!Array.isArray(ids)) throw new TypeError('Expected deleted session IDs')
      return ids.map(sessionId)
    }),
  }],
}
