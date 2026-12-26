// DSH Desktop 0.3.0-rc.5, Electron run-as-node. Synthetic records only.
// One mode per process. Never opens a profile, session or network connection.
'use strict';
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { zstdDecompressSync } = require('node:zlib');
const { getHeapStatistics } = require('node:v8');
const mode = process.argv[2];
assert(['serial', 'parallel', 'chunked'].includes(mode));
assert(process.versions.electron && global.gc && process.env.DSH_INSTALL_DIR);
const installed = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const { checkSessionLog, buildSessionHeader } = installed('@deepseek-ai/dsh-session');
const { materializeAppendBatch } = installed('@deepseek-ai/dsh-session-persistence');
const { sessionFormatCatalog } = installed('@deepseek-ai/dsh-session-format-catalog');
const mib = bytes => Math.round(bytes / 1048576 * 10) / 10;
const hash = () => createHash('sha256');

async function run() {
  const entry = installed.resolve('@deepseek-ai/dsh-session-persistence-jsonl');
  const { JsonlSessionPersistence } = await import(pathToFileURL(entry).href);
  // Exercise the shipped encoder, not a reimplementation. Private entry points
  // are intentionally specific to this build. Never instantiate the service.
  const proto = JsonlSessionPersistence.prototype;
  const encoder = { compression: 'zstd' };
  const first = proto.encodeMaterialization.bind(encoder);
  const append = proto.encodeEventBatch.bind(encoder);
  const parent = Array.from({ length: 6144 }, (_, seq) => ({
    type: 'plugin/record', seq, time: 1798080000000,
    data: { text: Array.from({ length: 4 }, () => String(seq).padStart(7, '0')
      + 'A'.repeat(891) + (seq % 4 ? '汉'.repeat(30) : 'Z'.repeat(90))).join('') },
  }));
  const expected = hash();
  let bytes = 0;
  for (const event of parent) {
    const row = JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event)) + '\n';
    expected.update(row);
    bytes += Buffer.byteLength(row);
  }
  const digest = expected.digest('hex');
  global.gc();
  const initial = process.memoryUsage().heapUsed;
  let high = initial;
  const sample = () => { high = Math.max(high, process.memoryUsage().heapUsed); };
  async function measured(promise) {
    sample();
    const frame = await promise;
    sample();
    return frame;
  }
  async function child(i) {
    const id = `lab-${i}`;
    const header = buildSessionHeader(id, { isSeeded: true, createdAt: 1798080000000 });
    const data = checkSessionLog(id, header, parent.slice(), parent.length, 'snapshot');
    const copy = materializeAppendBatch(data.events);
    const parts = [];
    if (mode === 'chunked') {
      parts.push(await measured(first(data.header, parent.length, [])));
      for (let j = 0; j < copy.length; j += 256) {
        parts.push(await measured(append(copy.slice(j, j + 256))));
      }
    } else {
      parts.push(await measured(first(data.header, parent.length, copy)));
    }
    return { data, copy, parts };
  }
  const jobs = [];
  for (let i = 0; i < 3; i++) {
    const pending = child(i);
    jobs.push(pending);
    if (mode === 'serial') await pending;
  }
  const results = await Promise.all(jobs);
  const peakRSS = process.resourceUsage().maxRSS * 1024;
  global.gc();
  const after = process.memoryUsage().heapUsed;
  // Verification runs outside the recorded memory window. Compare the actual
  // decoded byte stream including the independently encoded child header.
  for (const { data, copy, parts } of results) {
    assert.equal(copy.length, parent.length);
    const decoded = zstdDecompressSync(Buffer.concat(parts));
    const header = zstdDecompressSync(await first(data.header, parent.length, []));
    assert.deepEqual(decoded.subarray(0, header.length), header);
    const payload = decoded.subarray(header.length);
    assert.equal(payload.length, bytes);
    assert.equal(hash().update(payload).digest('hex'), digest);
  }
  console.log(JSON.stringify({ mode, verified: results.length, perChildMiB: mib(bytes),
    heapLimitMiB: mib(getHeapStatistics().heap_size_limit), baseMiB: mib(initial),
    sampledHeapHighMiB: mib(high), peakRSSMiB: mib(peakRSS), afterGcMiB: mib(after) }));
}
run().catch(error => { console.error(error); process.exitCode = 1; });
