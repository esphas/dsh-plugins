import { build } from 'esbuild';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { patchAgentLoop } from '../adapters/agent-loop-patch.js';
import { patchSchedule, patchRuntime, patchScheduleDomain, patchScheduleSourceError } from '../adapters/schedule.mjs';
import { patchPersistence } from '../adapters/persistence.js';
import { assertDsh, assertManifest, providers as packages, supportedDsh } from '../adapters/compatibility.js';
import { checkHashes, fingerprints as collectHashes } from './check-upstream.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sources = join(root, '.build', 'original');
const stage = join(root, '.build', 'upstream');
const dist = join(root, 'dist');
await mkdir(dist, { recursive: true });
const fingerprints = {};
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assertManifest(manifest);
const version = assertDsh(JSON.parse(await readFile(join(sources, 'dsh-agent-loop/package.json'), 'utf8')).version);
const pin = JSON.parse(await readFile(join(root, 'adapters', 'upstream-hashes.json'), 'utf8'));
async function checkInventory(directory, prefix) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const key = `${prefix}/${item.name}`;
    if (item.isDirectory()) await checkInventory(join(directory, item.name), key);
    else if (!item.isFile() || !Object.hasOwn(pin.hashes, key)) throw new Error(`Unexpected upstream source: ${key}`);
  }
}
checkHashes(await collectHashes(sources, join(dist, 'worker.cjs')));
for (const pkg of packages) {
  const original = join(sources, pkg);
  const manifest = JSON.parse(await readFile(join(original, 'package.json'), 'utf8'));
  if (manifest.name !== `@deepseek-ai/${pkg}` || manifest.version !== version) throw new Error(`Unexpected upstream ${pkg}`);
  await cp(join(original, 'src'), join(stage, pkg, 'src'), { recursive: true, force: true });
  await checkInventory(join(stage, pkg, 'src'), `${pkg}/src`);
  const input = await readFile(join(original, 'src', 'index.ts'), 'utf8');
  fingerprints[pkg] = createHash('sha256').update(input.replace(/\r\n/g, '\n')).digest('hex');
  const patch = pkg === 'dsh-agent-loop' ? patchAgentLoop : pkg === 'dsh-schedule' ? patchSchedule : patchPersistence;
  let patched = pkg === 'dsh-schedule' ? patch(input, version) : patch(input);
  if (pkg === 'dsh-agent-loop') {
    // FiberState is a public const enum, not a runtime Cordis export. esbuild
    // cannot inline const enums across external modules; retain the audited values.
    const cordis = await readFile(join(sources, 'cordis', 'fiber.ts'), 'utf8');
    const members = cordis.match(/export const enum FiberState \{([^}]+)\}/)?.[1].replace(/\s/g, '');
    if (members !== 'PENDING,LOADING,ACTIVE,FAILED,DISPOSED,UNLOADING,') throw new Error('Unsupported Cordis FiberState const enum.');
    const anchor = "import { Context, FiberState, Service } from '@deepseek-ai/cordis'";
    if (patched.split(anchor).length !== 2) throw new Error('AgentLoop Cordis import drift.');
    patched = patched.replace(anchor, "import { Context, Service } from '@deepseek-ai/cordis'\nconst enum FiberState { PENDING = 0, LOADING = 1, ACTIVE = 2, FAILED = 3, DISPOSED = 4, UNLOADING = 5 }");
  }
  await writeFile(join(stage, pkg, 'src', 'index.ts'), patched);
  if (pkg === 'dsh-schedule') {
    for (const [file, adapt] of [['runtime.ts', patchRuntime], ['domain.ts', patchScheduleDomain], ['source-error.ts', patchScheduleSourceError]]) {
      await writeFile(join(stage, pkg, 'src', file), adapt(await readFile(join(original, 'src', file), 'utf8'), version));
    }
  }
}

// Keep DSH singleton modules external. Resolve each transitive library from its
// owning installed package, not the profile's incidental dependency hoisting.
const hostPeers = new Set();
function ownerDependencies(owner) {
  return {
    name: 'upstream-owner-dependencies',
    setup(builder) {
      builder.onResolve({ filter: /^(p-limit|zod|@js-temporal\/polyfill|koffi)$/ }, args => ({ path: args.path, namespace: 'owner-dependency' }));
      builder.onLoad({ filter: /.*/, namespace: 'owner-dependency' }, args => {
        // import.meta.resolve() is not an import edge in esbuild's metafile.
        hostPeers.add(`@deepseek-ai/${owner}`);
        if (args.path === 'p-limit') {
          return { resolveDir: root, loader: 'js', contents: `
            import { loadLimit } from './adapters/load-limit.js';
            export default await loadLimit(import.meta.resolve('@deepseek-ai/${owner}'));
          ` };
        }
        // zod, Temporal and the lazy native koffi binding have CJS entries.
        const named = args.path === 'zod' ? 'export const z = dependency.z;' : args.path === '@js-temporal/polyfill' ? 'export const Temporal = dependency.Temporal;' : '';
        return { contents: `import { createRequire } from 'node:module';\nconst dependency = createRequire(import.meta.resolve('@deepseek-ai/${owner}'))(${JSON.stringify(args.path)});\nexport default dependency.default ?? dependency;\n${named}`, loader: 'js' };
      });
    },
  };
}
async function bundle(entry, filename, owner = 'dsh-agent-loop') {
  const { metafile } = await build({ entryPoints: [entry], outfile: join(dist, filename), bundle: true, format: 'esm', platform: 'node', target: 'node22', metafile: true,
    packages: 'external', plugins: [ownerDependencies(owner)], sourcemap: true, keepNames: true,
    banner: { js: `// Built from pinned DSH ${version} MIT sources and local deletion adapters. See NOTICE.` },
  });
  for (const output of Object.values(metafile.outputs)) {
    for (const { path, external } of output.imports) {
      if (external && path.startsWith('@deepseek-ai/')) hostPeers.add(path.split('/').slice(0, 2).join('/'));
    }
  }
}
await bundle(join(stage, 'dsh-agent-loop', 'src', 'index.ts'), 'agent-loop.js');
await bundle(join(stage, 'dsh-session-persistence-jsonl', 'src', 'index.ts'), 'persistence.js', 'dsh-session-persistence-jsonl');
await bundle(join(stage, 'dsh-session-persistence-jsonl', 'src', 'lease.ts'), 'lease.js', 'dsh-session-persistence-jsonl');
await bundle(join(stage, 'dsh-schedule', 'src', 'index.ts'), 'schedule.js', 'dsh-schedule');
await bundle(join(root, 'host.ts'), 'host.js');
for (const name of hostPeers) {
  if (!manifest.peerDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional !== true) {
    throw new Error(`Missing host-supplied peer for linked installs: ${name} (declare it and prevent pnpm auto-install)`);
  }
}
// Test artifact only, not distributed or used by the production client.
await build({ entryPoints: [join(sources, 'dsh-api-gateway', 'src', 'client', 'index.ts')],
  outfile: join(root, '.build', 'client-gateway-test.mjs'), bundle: true, format: 'esm',
  platform: 'node', target: 'node22', packages: 'external', sourcemap: true, keepNames: true });
await writeFile(join(dist, 'build-info.json'), JSON.stringify({ dshVersion: version, supportedDsh, fingerprints }, null, 2));
console.log('Built lifecycle, persistence, schedule and Host service adapters.');
