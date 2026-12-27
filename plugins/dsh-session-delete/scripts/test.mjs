import { spawn } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = (await readdir(join(root, 'test'))).filter(name => /\.test\.(mjs|js)$/.test(name)).sort().map(name => join(root, 'test', name));
files.push(...['test-batch.mjs', 'test-client-queue.mjs'].map(name => join(root, 'scripts', name)));
const child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit', env: {
  ...process.env,
  TEMP: await realpath(tmpdir()),
  DSH_AGENT_LOOP_SOURCE: join(root, '.build', 'original', 'dsh-agent-loop', 'src', 'index.ts'),
  DSH_SCHEDULE_SOURCE_ROOT: join(root, '.build', 'original', 'dsh-schedule', 'src'),
} });
child.on('error', error => { console.error(error); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
