// Exercise the shipped client. The repository validator loads the Host through DSH's real link resolver.
import assert from 'node:assert/strict'
import { realpath, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(process.argv[2])
assert.equal(root, await realpath(fileURLToPath(new URL('../', import.meta.url))))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.equal(pkg.name, 'dsh-composer-enter-bindings')
assert.equal(pkg.exports['./client'], './client.js')
assert.equal(pkg.dsh.client.platform, 'web')
await import('../test/plan.test.mjs')
await import('../test/apply.test.mjs')
console.log(`PASS: linked ${pkg.name}@${pkg.version}`)
