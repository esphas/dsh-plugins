// Run first in a fresh Electron Node process, without resolver hooks or a profile.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadLimit } from '../adapters/load-limit.js';

const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const ownerURL = pathToFileURL(installed.resolve('@deepseek-ai/dsh-session-persistence-jsonl'));
const owner = createRequire(ownerURL);
const url = pathToFileURL(owner.resolve('p-limit')).href;
const pending = import(url);
await Promise.resolve(); // ESM job registered, but its dependencies have not finished loading.
const concurrent = [loadLimit(ownerURL), loadLimit(ownerURL)];
assert.throws(() => owner('p-limit'), { code: 'ERR_REQUIRE_ESM_RACE_CONDITION' },
  'The legacy bridge must hit the actual Desktop race for this cold-start check to be meaningful');
const { default: expected } = await pending;
for (const limit of await Promise.all(concurrent)) {
  assert.equal(limit, expected);
  assert.equal(await limit(1)(() => 'ready'), 'ready');
}
assert.equal(await loadLimit(ownerURL), expected);
console.log('PASS: old require reproduced ERR_REQUIRE_ESM_RACE_CONDITION; concurrent and warm imports share Desktop p-limit.');
