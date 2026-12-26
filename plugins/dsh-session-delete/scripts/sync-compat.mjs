// Explicit source maintenance. Builds only validate; they never grant support.
import { readFile, writeFile } from 'node:fs/promises';
import { assertManifest, dshRange, expectedPeer, supportedDsh } from '../adapters/compatibility.js';

const file = name => new URL(`../${name}`, import.meta.url);
const read = name => readFile(file(name), 'utf8');
const manifest = JSON.parse(await read('package.json'));
manifest.engines.dsh = dshRange;
for (const name of Object.keys(manifest.peerDependencies)) {
  manifest.peerDependencies[name] = expectedPeer(name, dshRange);
}
assertManifest(manifest);
const outputs = new Map([['package.json', JSON.stringify(manifest, null, 2) + '\n']]);
let client = await read('client.js');
for (const lang of ['en', 'zh']) {
  const path = `locale/${lang}.json`;
  const text = await read(path);
  const old = JSON.parse(text).meta.description;
  const pattern = /DSH \d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?(?: \/ \d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?)*/;
  if (!pattern.test(old) || !client.includes(JSON.stringify(old))) throw new Error(`Unexpected ${lang} description mirror`);
  const next = old.replace(pattern, `DSH ${supportedDsh.join(' / ')}`);
  outputs.set(path, text.replace(JSON.stringify(old), JSON.stringify(next)));
  client = client.replace(JSON.stringify(old), JSON.stringify(next));
}
outputs.set('client.js', client);
for (const [name, text] of outputs) if (await read(name) !== text) await writeFile(file(name), text);
console.log(`Generated package and locale requirements: ${dshRange}`);
