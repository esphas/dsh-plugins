import test from 'node:test';
import assert from 'node:assert/strict';
import { DeletionRuntime } from '../runtime.js';
import { DeletionCoordinator } from '../coordinator.js';
import { descriptors, parseFrame } from '../protocol.js';

test('capability registration and removal notify after publishing readiness; unsubscribe is idempotent', () => {
  const runtime = new DeletionRuntime(); const observed = [];
  const unsubscribe = runtime.subscribeCapabilities(() => observed.push(runtime.capabilities.has('agentLoop')));
  const release = runtime.registerCapability('agentLoop', {});
  release(); release(); unsubscribe(); unsubscribe();
  runtime.registerCapability('agentLoop', {});
  assert.deepEqual(observed, [true, false]);
});

test('observer failure cannot break capability ownership or prevent other listeners', t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const runtime = new DeletionRuntime(); let received = 0;
  runtime.subscribeCapabilities(() => { throw new Error('observer'); });
  runtime.subscribeCapabilities(() => { received++; });
  const release = runtime.registerCapability('agentLoop', {});
  assert.equal(runtime.capabilities.has('agentLoop'), true);
  release(); assert.equal(runtime.capabilities.has('agentLoop'), false);
  assert.equal(received, 2); assert.equal(warning.mock.calls.length, 2);
});

test('rejected duplicate capability emits nothing; an old disposer cannot remove its replacement', () => {
  const runtime = new DeletionRuntime(); let count = 0;
  runtime.subscribeCapabilities(() => count++);
  const release = runtime.registerCapability('agentLoop', {});
  assert.throws(() => runtime.registerCapability('agentLoop', {}), /Duplicate/);
  assert.equal(count, 1);
  release(); const replacement = {}; runtime.registerCapability('agentLoop', replacement);
  release(); assert.equal(runtime.capabilities.get('agentLoop'), replacement); assert.equal(count, 3);
});

test('readiness uses stable localized codes and never calls destructive or inventory methods', () => {
  const runtime = new DeletionRuntime();
  const forbidden = () => { throw new Error('Readiness must not perform maintenance'); };
  const persistence = { acquireDeletion: forbidden, listDeletionHeaders: forbidden };
  const schedule = { checkSessionDeletion: forbidden };
  const coordinator = new DeletionCoordinator({ runtime, persistence, schedule });
  assert.equal(coordinator.readinessFailure().code, 'lifecycle-unavailable');
  const release = runtime.registerCapability('agentLoop', {});
  assert.equal(coordinator.readinessFailure(), undefined);
  assert.equal(coordinator.readiness(), undefined);
  schedule.checkSessionDeletion = undefined;
  assert.equal(coordinator.readinessFailure().code, 'schedule-unavailable');
  persistence.acquireDeletion = undefined;
  assert.equal(coordinator.readinessFailure().code, 'storage-unavailable');
  coordinator.accepting = false;
  assert.equal(coordinator.readinessFailure().code, 'stopping');
  assert.equal(coordinator.readinessFailure(true).code, 'storage-unavailable');
  release();
});

test('readonly status has its own cancellable unary descriptor and validates readiness codes', () => {
  const status = descriptors.find(item => item.method === 'status');
  assert.ok(status); assert.equal(status.mode, undefined);
  assert.deepEqual(status.parameters, []); assert.equal(status.cancellation.parameter, 'signal');
  assert.equal(status.result.typeSymbol, 'DeletionFrame');
  assert.equal(parseFrame({ type: 'baseline', ready: false, revision: 0, deletedIds: [], unavailableCode: 'lifecycle-unavailable' }).unavailableCode, 'lifecycle-unavailable');
  assert.throws(() => parseFrame({ type: 'baseline', ready: false, revision: 0, deletedIds: [], unavailableCode: {} }));
});
