// Explicit maintenance step only. Never invoked by prepare/build/install.
// Review a new upstream release and every adaptation before creating a new pin.
import { readFile, writeFile } from 'node:fs/promises';
import { fingerprints } from './check-upstream.mjs';
import { providers } from '../adapters/compatibility.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = resolve(process.env.DSH_INSTALL_DIR, '..');
const { version } = JSON.parse(await readFile(join(base, 'dsh/package.json'), 'utf8'));
for (const pkg of providers) {
  const manifest = JSON.parse(await readFile(join(base, pkg, 'package.json'), 'utf8'));
  if (manifest.version !== version || manifest.name !== `@deepseek-ai/${pkg}`) throw new Error(`Unexpected ${pkg} version`);
}
const hashes = await fingerprints(base, join(base, 'dsh-session-persistence-jsonl/lib/worker.cjs'));
const output = join(root, '.build', `review-${version}.json`);
await writeFile(output, JSON.stringify({ hashes: Object.fromEntries(Object.entries(hashes).sort()) }, null, 2), { flag: 'wx' });
console.log(`Review ${output}; the audited pins were not modified.`);
