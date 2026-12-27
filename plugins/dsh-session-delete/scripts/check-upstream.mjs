// Read-only upgrade probe. Report all source differences even on an unknown release.
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertDsh, expectedPeer, providers } from '../adapters/compatibility.js';
import pin from '../adapters/upstream-hashes.json' with { type: 'json' };

export async function fingerprints(base, worker) {
  const hashes = {};
  async function add(key, path) {
    hashes[key] = createHash('sha256').update(await readFile(path)).digest('hex');
  }
  async function walk(prefix) {
    for (const item of await readdir(join(base, prefix), { withFileTypes: true })) {
      const key = `${prefix}/${item.name}`;
      if (item.isDirectory()) await walk(key);
      else if (item.isFile()) await add(key, join(base, key));
      else throw new Error(`Unexpected source entry: ${key}`);
    }
  }
  for (const pkg of providers) await walk(`${pkg}/src`);
  await add('dsh-workspace/src/index.ts', join(base, 'dsh-workspace/src/index.ts'));
  await add('worker.cjs', worker);
  return hashes;
}

export function checkHashes(actual, expected = pin.hashes) {
  const changes = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (actual[key] !== expected[key]) {
      changes.push(`${!expected[key] ? 'added' : !actual[key] ? 'missing' : 'changed'}: ${key}`);
    }
  }
  if (changes.length) throw new Error(`Review upstream changes before rebuilding:\n${changes.join('\n')}`);
}

export async function checkInstallation(anchor) {
  const base = resolve(anchor, '..');
  const readPackage = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const { name, version } = await readPackage(anchor);
  if (name !== '@deepseek-ai/dsh' || !version) throw new Error('Invalid DSH installation anchor');
  const hashes = await fingerprints(base, join(base, 'dsh-session-persistence-jsonl/lib/worker.cjs'));
  checkHashes(hashes);
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const peers = Object.keys(manifest.peerDependencies);
  for (const pkg of peers) {
    const host = await readPackage(join(base, pkg.slice('@deepseek-ai/'.length)));
    if (host.name !== pkg || host.version !== expectedPeer(pkg, version)) throw new Error(`Unexpected ${pkg}: ${host.name}@${host.version}`);
  }
  console.log(`DSH ${version}: ${Object.keys(hashes).length} matching fingerprints, ${peers.length} Host peers consistent.`);
  return assertDsh(version);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await checkInstallation(process.env.DSH_INSTALL_DIR);
