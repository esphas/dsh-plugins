import test from 'node:test';
import assert from 'node:assert/strict';
import manifest from '../package.json' with { type: 'json' };
import { assertDsh, assertManifest, assertProviders, dshRange, expectedPeer, fixedPeers, auditedServices as providers, supportedDsh } from '../adapters/compatibility.js';
import { checkHashes } from '../scripts/check-upstream.mjs';

test('loader gate and peer declarations agree with the audited release list', () => {
  assertManifest(manifest);
  assert.equal(manifest.engines.dsh, supportedDsh.map(v => '=' + v).join(' || '));
  assert.deepEqual(supportedDsh, ['0.4.0-rc.1', '0.4.0-rc.2']);
  for (const version of supportedDsh) {
    assert.equal(expectedPeer('@deepseek-ai/dsh-session', version), version);
    assert.equal(expectedPeer('@deepseek-ai/cordis', version), fixedPeers['@deepseek-ai/cordis']);
  }
});

test('stale, overly broad or incomplete declarations fail before release', () => {
  for (const edit of [
    m => { m.engines.dsh = '*'; },
    m => { m.peerDependencies['@deepseek-ai/dsh-agent'] = supportedDsh[0]; },
    m => { m.peerDependencies['@deepseek-ai/cordis'] = dshRange; },
    m => { delete m.peerDependencies['@deepseek-ai/dsh-schedule']; },
    m => { delete m.peerDependenciesMeta['@deepseek-ai/dsh-session']; },
  ]) {
    const copy = structuredClone(manifest); edit(copy);
    assert.throws(() => assertManifest(copy), /engines.dsh|Host peer/);
  }
});

test('only homogeneous audited providers are admitted, even if the loader was bypassed', () => {
  const versions = version => ({ ...Object.fromEntries(providers.map(pkg => [pkg, version])), cordis: fixedPeers['@deepseek-ai/cordis'] });
  for (const version of supportedDsh) {
    assertProviders(versions(version));
    for (const name of [...providers, 'cordis']) {
      assert.throws(() => assertProviders({ ...versions(version), [name]: '9.9.9' }));
    }
  }
  for (const version of supportedDsh) {
    for (const other of supportedDsh.filter(v => v !== version)) {
      for (const name of providers) {
        assert.throws(() => assertProviders({ ...versions(version), [name]: other }), /requires/);
      }
    }
  }
  for (const version of ['0.3.0-rc.5', '0.4.0-rc.1+dev', '0.4.0-rc.3', '0.3.0', '0.4.0', undefined]) {
    assert.throws(() => assertDsh(version), /Unsupported/);
    assert.throws(() => assertProviders(versions(version)), /Unsupported/);
  }
});

test('upgrade audit reports added, missing and changed artifacts in one pass', () => {
  const expected = { unchanged: 'x', removed: 'y', 'worker.cjs': 'z' };
  checkHashes({ ...expected }, expected);
  assert.throws(() => checkHashes({ unchanged: 'x', extra: 'y', 'worker.cjs': 'b' }, expected),
    /missing: removed\nchanged: worker.cjs\nadded: extra/);
});
