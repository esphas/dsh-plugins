import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';
import { DeletionRuntime } from './runtime.js';
import { DeletionJournal } from './journal.js';
import { SessionWriteLease } from './dist/lease.js';
import { assertProviders, auditedServices } from './adapters/compatibility.js';

export const name = 'session-deletion-runtime';
export const Config = z.object({ stateRoot: z.string().required() });
export async function apply(ctx, config) {
  // Reject a DSH upgrade before replacing any provider with unverified code.
  const require = createRequire(import.meta.url);
  const versions = {};
  for (const pkg of [...auditedServices, 'cordis']) {
    const manifest = JSON.parse(await readFile(require.resolve(`@deepseek-ai/${pkg}/package.json`), 'utf8'));
    if (manifest.name !== `@deepseek-ai/${pkg}`) throw new Error(`Unexpected Host package: ${manifest.name}`);
    versions[pkg] = manifest.version;
  }
  assertProviders(versions);
  const runtime = new DeletionRuntime();
  const journal = new DeletionJournal(config.stateRoot, (directory, id) => SessionWriteLease.acquire(directory, id));
  await journal.load();
  runtime.journal = journal;
  runtime.markDeleted(journal.data.deletedIds);
  for (const operation of journal.data.operations) {
    runtime.block(operation.ids, operation.rootId);
    runtime.commitBlock(operation.rootId);
  }
  let previousAdmission;
  runtime.refreshAdmission = () => {
    // Atomic snapshots keep cooperating Host processes from recreating an old ID.
    // Do not overwrite this process's journal transaction object while it is saving.
    const snapshot = journal.readAdmission();
    if (snapshot === previousAdmission) return;
    runtime.markDeleted(snapshot.deletedIds);
    for (const operation of snapshot.operations) {
      runtime.block(operation.ids, operation.rootId);
      runtime.commitBlock(operation.rootId);
    }
    previousAdmission = snapshot;
  };
  ctx.provide('sessionDeletionRuntime', runtime);
}
