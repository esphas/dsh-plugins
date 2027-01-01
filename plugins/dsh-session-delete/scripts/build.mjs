import { build } from 'esbuild'
import { resolve } from 'node:path'

const common = { absWorkingDir: resolve(import.meta.dirname, '..'), bundle: true }
await build({ ...common, entryPoints: ['host.ts'], outfile: 'dist/index.js',
  platform: 'node', target: 'node22', format: 'esm', packages: 'external' })
await build({ ...common, entryPoints: ['client.js'], outfile: 'dist/client.js',
  platform: 'browser', target: 'es2022', format: 'iife' })
