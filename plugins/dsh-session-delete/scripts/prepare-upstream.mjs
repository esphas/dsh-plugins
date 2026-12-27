import { readFile, mkdir, readdir, writeFile, copyFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { providers } from '../adapters/compatibility.js';
import { checkInstallation } from './check-upstream.mjs';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const anchor = process.env.DSH_INSTALL_DIR;
if (!anchor) throw new Error('DSH_INSTALL_DIR is required. Run with the DSH Electron runtime for Desktop ASAR installs.');
const version = await checkInstallation(anchor);
// Gateway sources are copied only for the isolated real-Client transport smoke.
const packages = [...providers, 'dsh-api-gateway'];
async function copyTree(source, target) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Unexpected source symlink: ${entry.name}`);
    if (entry.isDirectory()) await copyTree(join(source, entry.name), join(target, entry.name));
    else if (entry.isFile()) await writeFile(join(target, entry.name), await readFile(join(source, entry.name)));
  }
}
for (const name of packages) {
  const source = resolve(anchor, '..', name);
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  if (manifest.version !== version || manifest.name !== `@deepseek-ai/${name}`) throw new Error(`Version mismatch: ${name}`);
  const target = join(here, '.build', 'original', name);
  await copyTree(join(source, 'src'), join(target, 'src'));
  await writeFile(join(target, 'package.json'), JSON.stringify(manifest, null, 2));
  if (name === 'dsh-schedule') {
    await mkdir(join(target, 'lib'), { recursive: true });
    await writeFile(join(target, 'lib', 'typert.host.js'), await readFile(join(source, 'lib', 'typert.host.js')));
  }
  if (name === 'dsh-session-persistence-jsonl') {
    await mkdir(join(here, 'dist'), { recursive: true });
    await writeFile(join(here, 'dist', 'worker.cjs'), await readFile(join(source, 'lib', 'worker.cjs')));
  }
}
await mkdir(join(here, '.build', 'original', 'cordis'), { recursive: true });
const workspace = join(here, '.build', 'original', 'dsh-workspace', 'src');
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, 'index.ts'), await readFile(resolve(anchor, '..', 'dsh-workspace/src/index.ts')));
await writeFile(join(here, '.build', 'original', 'cordis', 'fiber.ts'), await readFile(resolve(anchor, '..', 'cordis', 'src', 'fiber.ts')));
console.log(`Prepared pinned sources under ${join(here, '.build', 'original')}`);
