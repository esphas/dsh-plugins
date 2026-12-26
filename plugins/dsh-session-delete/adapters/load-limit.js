import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Resolve from JSONL's own package, but join the ESM loader's in-flight job.
// A synchronous require() can race other providers importing the same file.
export async function loadLimit(ownerURL) {
  const file = createRequire(ownerURL).resolve('p-limit');
  const { default: limit } = await import(pathToFileURL(file).href);
  if (typeof limit !== 'function') throw new TypeError('Expected a p-limit default function');
  return limit;
}
