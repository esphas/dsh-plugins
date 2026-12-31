// One audited source set (upstream-hashes.json) for every release in this list.
// Never infer approval from the installed version or a successful hash comparison.
export const supportedDsh = Object.freeze(['0.4.0-rc.1', '0.4.0-rc.2']);
export const providers = Object.freeze(['dsh-agent-loop', 'dsh-session-persistence-jsonl', 'dsh-schedule']);
export const auditedServices = Object.freeze([...providers, 'dsh-workspace']);
export const fixedPeers = Object.freeze({
  '@deepseek-ai/cordis': '4.3.0',
  '@deepseek-ai/node-addon-system': '0.1.2',
  '@deepseek-ai/schemastery': '3.21.0',
});

// Reject ranges and build metadata: semver disregards +metadata in comparisons.
if (!supportedDsh.length || new Set(supportedDsh).size !== supportedDsh.length ||
    supportedDsh.some(v => !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(v))) {
  throw new Error('Expected unique, exact DSH versions');
}
export const dshRange = supportedDsh.map(v => `=${v}`).join(' || ');

export function assertDsh(version) {
  if (!supportedDsh.includes(version)) throw new Error(`Unsupported DSH ${version}; audited releases: ${dshRange}`);
  return version;
}

export function expectedPeer(name, dshVersion) {
  if (name.startsWith('@deepseek-ai/dsh-')) return dshVersion;
  if (Object.hasOwn(fixedPeers, name)) return fixedPeers[name];
  throw new Error(`Unclassified Host peer: ${name}`);
}

export function assertManifest(manifest) {
  if (manifest.engines?.dsh !== dshRange) throw new Error(`Expected engines.dsh ${dshRange}`);
  const peers = manifest.peerDependencies ?? {};
  const required = [...auditedServices.map(pkg => `@deepseek-ai/${pkg}`), ...Object.keys(fixedPeers)];
  for (const name of new Set([...required, ...Object.keys(peers)])) {
    if (peers[name] !== expectedPeer(name, dshRange) || manifest.peerDependenciesMeta?.[name]?.optional !== true) {
      throw new Error(`Incorrect Host peer declaration: ${name}`);
    }
  }
}

export function assertProviders(versions) {
  const version = assertDsh(versions['dsh-agent-loop']);
  for (const pkg of [...auditedServices, 'cordis']) {
    const expected = expectedPeer(`@deepseek-ai/${pkg}`, version);
    if (versions[pkg] !== expected) throw new Error(`Session deletion requires ${pkg}@${expected}; got ${versions[pkg]}`);
  }
}
