// Test/build harness only. Production package resolution is owned by the DSH loader.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
if (!process.env.DSH_INSTALL_DIR) throw new Error('DSH_INSTALL_DIR is required');
const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
let resolvingFallback = false;
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || specifier.includes('://')) throw error;
    if (resolvingFallback) throw error;
    resolvingFallback = true;
    try { return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true }; }
    finally { resolvingFallback = false; }
  }
} });
