/**
 * Host half of the composer Enter bindings bundle.
 *
 * The row only carries the durable preference. The browser half reads it
 * through `ctx.configForms` (entry id `composer-enter-bindings`) and performs
 * the actual key remapping.
 *
 * Schemastery ships with the Harness installation. This bundle is linked from
 * a workspace path, so a bare import would resolve from the workspace instead
 * of the running installation; resolve it from the installation anchor
 * instead. `DSH_INSTALL_DIR` is present in CLI shells but not necessarily in
 * the Electron Host process, so the packaged resources path is the primary
 * anchor and the environment variable is the fallback.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

function installAnchors() {
  const anchors = []
  if (process.resourcesPath) {
    anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    anchors.push(join(process.resourcesPath, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  if (process.env.DSH_INSTALL_DIR) anchors.push(process.env.DSH_INSTALL_DIR)
  if (process.execPath) {
    anchors.push(join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return anchors
}

let z
const tried = []
for (const anchor of installAnchors()) {
  const manifest = join(anchor, 'package.json')
  tried.push(manifest)
  if (!existsSync(manifest)) continue
  try {
    z = createRequire(manifest)('@deepseek-ai/schemastery')
    break
  } catch (_error) {
    // Try the next anchor.
  }
}
if (z === undefined) {
  throw new Error(`composer-enter-bindings: could not resolve @deepseek-ai/schemastery; tried ${tried.join(', ')}`)
}

export const Config = z.object({
  enterMode: z.union(['send', 'newline']).default('send').volatile(),
})

export function apply() {}
