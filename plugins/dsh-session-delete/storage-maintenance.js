import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { scheduler } from 'node:timers/promises'

const canonical = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/u
const materializationTemp = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?\.[a-f0-9]{12}\.tmp$/u
const migrationTemp = /^session\.migration\.[a-f0-9]{16}\.jsonl(?:\.zstd)?\.tmp$/u
const projectName = /^(?:_no-cwd|--[^/\\]+--)$/u

function unsafe(message) {
  const error = new Error(`Unsafe session deletion path: ${message}`)
  error.code = 'SESSION_DELETE_UNSAFE_PATH'
  return error
}

function key(path) {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function optionalLstat(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function sameArtifact(left, right) {
  return sameIdentity(left, right) && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

/** Classify only filenames owned by the pinned JSONL backend. Unknown files survive. */
export function classifySessionArtifact(name) {
  const match = canonical.exec(name)
  if (match) {
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (Number.isSafeInteger(version)) return { kind: 'log', version }
    return undefined
  }
  if (materializationTemp.test(name) || migrationTemp.test(name)) return { kind: 'temporary' }
  return undefined
}

async function assertPlainDirectory(path, info) {
  if (info.isSymbolicLink() || !info.isDirectory()) throw unsafe(`not a plain directory: ${path}`)
  // realpath checks the full path, including redirected ancestors and Windows aliases.
  if (key(await realpath(path)) !== key(path)) throw unsafe(`redirected directory: ${path}`)
}

/** Check every existing ancestor, including the configured root's ancestors. Never follow links. */
async function assertDirectoryChain(path, allowMissing) {
  const absolute = resolve(path)
  const volume = parse(absolute).root
  const parts = relative(volume, absolute).split(sep).filter(Boolean)
  let cursor = volume
  let missing = false
  for (const part of ['', ...parts]) {
    if (part) cursor = join(cursor, part)
    if (missing) continue
    const info = await optionalLstat(cursor)
    if (info === undefined) {
      if (!allowMissing) throw unsafe(`directory is missing: ${cursor}`)
      missing = true
      continue
    }
    await assertPlainDirectory(cursor, info)
  }
  return !missing
}

function assertSessionLayout(root, directory, encodedId) {
  if (typeof root !== 'string' || typeof directory !== 'string' || !isAbsolute(root) || !isAbsolute(directory)) {
    throw unsafe('root and directory must be absolute')
  }
  if (typeof encodedId !== 'string' || !encodedId || encodedId === '.' || encodedId === '..'
      || !/^[A-Za-z0-9._~-]+$/u.test(encodedId)) throw unsafe('invalid encoded session id')
  if (process.platform === 'win32' && (/[. ]$/u.test(encodedId)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(encodedId))) {
    throw unsafe('Windows-normalized session id')
  }
  const absoluteRoot = resolve(root)
  const absoluteDirectory = resolve(directory)
  const child = relative(absoluteRoot, absoluteDirectory)
  const parts = child.split(sep)
  if (isAbsolute(child) || parts.length !== 2 || parts[0] === '..'
      || !projectName.test(parts[0]) || parts[1] !== encodedId || basename(absoluteDirectory) !== encodedId) {
    throw unsafe('target is not the expected root/project/session directory')
  }
}

async function assertSessionLock(directory) {
  const lock = await optionalLstat(join(directory, 'session.lock'))
  if (lock && (lock.isSymbolicLink() || !lock.isFile() || lock.nlink > 1n)) {
    // POSIX lease.open('w') must never truncate a link to some unrelated file.
    throw unsafe('session.lock is not an unshared regular file')
  }
}

/** Validate a root/project/encoded-id path computed by the backend, not a request-supplied path. */
export async function assertSafeSessionDirectory(root, directory, encodedId, { allowMissing = true } = {}) {
  assertSessionLayout(root, directory, encodedId)
  const exists = await assertDirectoryChain(directory, allowMissing)
  if (exists) await assertSessionLock(directory)
  return exists
}

/** Inspect all entries before any unlink, rejecting symlinks, junctions and artifact-valued directories. */
export async function inspectSessionArtifacts(root, directory, encodedId) {
  const exists = await assertSafeSessionDirectory(root, directory, encodedId)
  if (!exists) return []
  return readArtifacts(directory)
}

async function readArtifacts(directory, inventoryOnly = false) {
  const files = []
  for (const name of await readdir(directory)) {
    // The read-only walk below checks the lock once, after the listing, including
    // its link count. Keep the independent checks on the actual deletion path.
    if (inventoryOnly && name === 'session.lock') continue
    const path = join(directory, name)
    const info = await optionalLstat(path)
    if (info === undefined) {
      if (inventoryOnly && classifySessionArtifact(name)?.kind === 'log') throw unsafe(`log vanished during inventory: ${path}`)
      continue
    }
    if (info.isSymbolicLink()) throw unsafe(`linked entry: ${name}`)
    const artifact = classifySessionArtifact(name)
    if (!artifact) continue
    if (!info.isFile()) throw unsafe(`artifact is not a regular file: ${name}`)
    files.push({ name, path, ...artifact, identity: info })
  }
  return inventoryOnly ? files : files.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Strict read-only inventory independent of configured compression or supported Session version.
 * Checks even directories the normal backend enumeration may skip because they are links.
 * Unknown ordinary files and directories containing no canonical logs are not conversations.
 */
export async function inspectDeletionInventory(root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw unsafe('root must be absolute')
  if (!await assertDirectoryChain(root, true)) return []
  const directories = []
  let visited = 0
  for (const project of await readdir(root)) {
    if (!projectName.test(project)) continue
    const projectPath = join(root, project)
    const projectInfo = await optionalLstat(projectPath)
    if (!projectInfo) continue
    if (projectInfo.isSymbolicLink()) throw unsafe(`linked project directory: ${project}`)
    if (!projectInfo.isDirectory()) continue
    // One read-only walk, not one walk from the drive root for each sibling.
    // Each child still has its own lstat and full realpath check. Revalidate the
    // shared project identity afterwards; no checks are reused by lease/unlink.
    await assertPlainDirectory(projectPath, projectInfo)
    for (const encodedId of await readdir(projectPath)) {
      if (++visited % 64 === 0) await scheduler.yield()
      const directory = join(projectPath, encodedId)
      const info = await optionalLstat(directory)
      if (!info) continue
      if (info.isSymbolicLink()) throw unsafe(`linked session directory: ${encodedId}`)
      if (info.isFile() && /\.jsonl(?:\.zstd)?$/u.test(encodedId)) throw unsafe('unsupported legacy flat session log')
      if (!info.isDirectory()) continue
      assertSessionLayout(root, directory, encodedId)
      await assertPlainDirectory(directory, info)
      const files = await readArtifacts(directory, true)
      await assertSessionLock(directory)
      if (files.some(file => file.kind === 'log')) directories.push(directory)
    }
    const after = await optionalLstat(projectPath)
    if (!after || !sameIdentity(projectInfo, after)) throw unsafe(`project changed during inventory: ${projectPath}`)
    await assertPlainDirectory(projectPath, after)
  }
  await assertDirectoryChain(root, false)
  return directories.sort()
}

/** Discover only the backend's canonical project/session layout; do not read log bodies. */
export async function findSessionDeletionDirectories(root, encodedId) {
  if (!isAbsolute(root)) throw unsafe('root must be absolute')
  if (!await assertDirectoryChain(root, true)) return []
  const matches = []
  for (const name of await readdir(root)) {
    if (!projectName.test(name)) continue
    const project = join(root, name)
    const info = await optionalLstat(project)
    if (!info) continue
    if (info.isSymbolicLink()) throw unsafe(`linked project directory: ${name}`)
    if (!info.isDirectory()) continue
    const directory = join(project, encodedId)
    const files = await inspectSessionArtifacts(root, directory, encodedId)
    // Journal recovery may run without an inventory scan. Never mistake an
    // obsolete flat log for an absent session and publish a false tombstone.
    for (const suffix of ['.jsonl', '.jsonl.zstd']) {
      if (await optionalLstat(join(project, encodedId + suffix))) throw unsafe('unsupported legacy flat session log')
    }
    const present = await optionalLstat(directory)
    // Unknown entries still make this an existing candidate. The backend must not call it absent.
    if (files.length || (present && (await readdir(directory)).some(name => name !== 'session.lock'))) matches.push(directory)
  }
  return matches
}

/**
 * Prepare a file-only deletion while the caller owns the in-process claim and original kernel lease.
 * Never acquires ownership, routes events, deletes a directory, or removes session.lock.
 * Revalidation prevents ordinary path changes; OS-level malicious rename races require native openat APIs.
 */
export async function prepareSessionFileDeletion(root, directory, encodedId) {
  await assertSafeSessionDirectory(root, directory, encodedId, { allowMissing: false })
  const identities = await Promise.all([root, dirname(directory), directory].map(path => lstat(path, { bigint: true })))
  const preflight = new Map((await inspectSessionArtifacts(root, directory, encodedId)).map(file => [file.name, file.identity]))
  return async function deleteFiles() {
    await assertSafeSessionDirectory(root, directory, encodedId, { allowMissing: false })
    const current = await Promise.all([root, dirname(directory), directory].map(path => lstat(path, { bigint: true })))
    if (current.some((value, index) => !sameIdentity(value, identities[index]))) throw unsafe('directory identity changed')
    // Full preflight happens before removing even the first file.
    const files = await inspectSessionArtifacts(root, directory, encodedId)
    for (const file of files) {
      const expected = preflight.get(file.name)
      if (!expected || !sameArtifact(expected, file.identity)) throw unsafe(`artifact changed after preflight: ${file.name}`)
    }
    for (const file of files) {
      await assertSafeSessionDirectory(root, directory, encodedId, { allowMissing: false })
      const parents = await Promise.all([root, dirname(directory), directory].map(path => lstat(path, { bigint: true })))
      if (parents.some((value, index) => !sameIdentity(value, identities[index]))) throw unsafe('directory identity changed')
      const info = await optionalLstat(file.path)
      if (info === undefined) continue
      if (info.isSymbolicLink() || !info.isFile() || !sameArtifact(info, file.identity)) {
        throw unsafe(`artifact identity changed: ${file.name}`)
      }
      await unlink(file.path)
    }
    if (process.platform !== 'win32') {
      const handle = await open(directory, 'r')
      try { await handle.sync() }
      finally { await handle.close() }
    }
  }
}
