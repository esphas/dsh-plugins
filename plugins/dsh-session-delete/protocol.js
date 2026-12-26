const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0);
export function parseRequest(value) {
  if (!record(value) || typeof value.sessionId !== 'string' || value.sessionId.length === 0 || value.sessionId.length > 512
    || /[\x00-\x1f]/.test(value.sessionId) || Object.keys(value).some(key => key !== 'sessionId')) throw new TypeError('Invalid delete request');
  return value;
}
export function parseReceipt(value) {
  if (!record(value) || !ids(value.deletedIds) || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new TypeError('Invalid deletion receipt');
  return value;
}
export function parseResult(value) {
  if (!record(value) || typeof value.ok !== 'boolean') throw new TypeError('Invalid delete result');
  if (value.ok) return parseReceipt(value);
  if (typeof value.code !== 'string' || typeof value.message !== 'string'
    || (value.blockers !== undefined && (!Array.isArray(value.blockers) || value.blockers.some(item => !record(item) || typeof item.id !== 'string' || typeof item.title !== 'string')))) throw new TypeError('Invalid delete failure');
  return value;
}
export function parseDismiss(value) {
  if (!record(value) || typeof value.operationId !== 'string' || !value.operationId || value.operationId.length > 128
    || Object.keys(value).some(key => key !== 'sessionId' && key !== 'operationId')) throw new TypeError('Invalid dismissal');
  parseRequest({ sessionId: value.sessionId });
  return value;
}
export function parseEnqueue(value) {
  if (!record(value) || Object.keys(value).some(key => key !== 'sessionId' && key !== 'retryOperationId')) throw new TypeError('Invalid deletion submission');
  parseRequest({ sessionId: value.sessionId });
  if (value.retryOperationId !== undefined) parseDismiss({ sessionId: value.sessionId, operationId: value.retryOperationId });
  return value;
}
export function parseAccepted(value) {
  if (value?.ok !== true) return parseResult(value);
  parseDismiss({ sessionId: value.sessionId, operationId: value.operationId });
  return value;
}
const jobPhases = new Set(['queued', 'checking', 'closing', 'deleting', 'cleanup', 'rejected', 'incomplete']);
export function parseJob(job) {
  if (!record(job) || !jobPhases.has(job.phase)) throw new TypeError('Invalid deletion job');
  parseDismiss({ sessionId: job.sessionId, operationId: job.operationId });
  if (job.phase === 'rejected' || job.phase === 'incomplete') parseResult({ ...job, ok: false });
  return job;
}
export function parseFrame(value) {
  parseReceipt(value);
  if (!['baseline', 'deleted'].includes(value.type)) throw new TypeError('Invalid deletion frame');
  if (value.type === 'baseline' && (typeof value.ready !== 'boolean'
    || (value.unavailableReason !== undefined && typeof value.unavailableReason !== 'string')
    || (value.unavailableCode !== undefined && typeof value.unavailableCode !== 'string'))) throw new TypeError('Invalid deletion capability');
  if (value.jobs !== undefined || value.jobRevision !== undefined) {
    if (!Array.isArray(value.jobs) || !Number.isSafeInteger(value.jobRevision) || value.jobRevision < 0) throw new TypeError('Invalid deletion jobs');
    value.jobs.forEach(parseJob);
  }
  return value;
}
const codec = (typeSymbol, parse) => ({ mode: 'strict', typeSymbol, create: () => ({ parse }), decode: parse });
export const descriptors = [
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
];
export const TYPERT = { package: 'dsh-session-delete', face: 'host', schemas: [], invocations: descriptors, model: { services: [], events: [], objects: [] } };
