import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  join,
  resolve,
} from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  DEFAULT_LIMITS,
  sha256,
  TufSpikeError,
  validateTargetPath,
  verifyBootstrapRoot,
  verifyRetainedMetadataDescriptor,
  verifyRetainedRoleMetadata,
  verifyTargetBytes,
} from '../tuf-offline.js';
import {
  parseTufMetadataBytes,
  verifyTopLevelMetadataBytes,
} from '../strict-json.js';

let tempCounter = 0;

export class TufClientError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'TufClientError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = undefined) {
  throw new TufClientError(code, message, details);
}

function limitValue(limits, name) {
  const value = limits?.[name] ?? DEFAULT_LIMITS[name];
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('INVALID_LIMIT', `${name} must be a positive safe integer`);
  }
  return value;
}

async function syncDirectory(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    await handle.sync();
    return true;
  } catch (error) {
    if (process.platform === 'win32'
        && ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(error?.code)) {
      return false;
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Crash-safe single-file replacement: write same-directory temp, fsync the file,
 * rename atomically, then fsync the directory where the platform supports it.
 *
 * This is not a multi-file transaction and does not yet couple package activation
 * to metadata persistence.
 */
/**
 * mkdir({ recursive: true }) adds one directory entry to the parent of EVERY
 * directory it creates. Each of those entries is durable only after an fsync of
 * the directory that holds it, i.e. of every missing directory's parent, up to
 * and including the nearest pre-existing ancestor. Returns those parents
 * deepest-first; empty when `parent` already exists.
 *
 * Determined by walking up with lstat BEFORE mkdir rather than from mkdir's
 * return value, whose form is platform-specific (Windows returns a \\?\ path).
 * A directory created concurrently by someone else only adds a harmless extra
 * fsync; it can never drop one we need.
 */
async function parentsOfMissingDirectories(parent) {
  const parents = [];
  let dir = resolve(parent);
  while (true) {
    try {
      await lstat(dir);
      return parents;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const up = dirname(dir);
    if (up === dir) return parents;
    parents.push(up);
    dir = up;
  }
}

/**
 * `afterMkdir(parent)` runs once the parent directory exists and before any byte
 * is written; initClient() uses it to check the location again (see there).
 */
export async function atomicWriteFile(path, bytes, { afterMkdir } = {}) {
  const data = Buffer.from(bytes);
  const parent = dirname(path);
  const ancestorsToSync = await parentsOfMissingDirectories(parent);
  // Private from the start (P2-BR59-01): a group-writable umask must not
  // produce a trusted-state directory that the next load refuses.
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await afterMkdir?.(parent);
  const directorySyncs = [];
  for (const directory of ancestorsToSync) {
    directorySyncs.push({ path: directory, synced: await syncDirectory(directory) });
  }

  const tempPath = join(
    parent,
    `.${basename(path)}.tmp-${process.pid}-${tempCounter += 1}`,
  );

  let handle;
  let renamed = false;
  try {
    handle = await open(tempPath, 'wx', 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;

    await rename(tempPath, path);
    renamed = true;
    directorySyncs.push({ path: resolve(parent), synced: await syncDirectory(parent) });
    return {
      path,
      bytes: data.length,
      fileSynced: true,
      // true only if EVERY directory entry this call created or replaced was synced.
      directorySynced: directorySyncs.every((entry) => entry.synced),
      directorySyncs,
    };
  } finally {
    await handle?.close();
    if (!renamed) {
      try {
        await unlink(tempPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
}

/**
 * Temp files of a refresh that was killed (BR64-04). atomicWriteFile removes its
 * temp in `finally`, which a SIGKILL, an OOM kill or a power cut never reaches; the
 * process-kill matrix left one behind at every kill point between `create` and
 * `rename`, and nothing ever removed it, so every crash added one. They are never
 * read as state (role files are opened by exact name), they only accumulate.
 *
 * Removed only when all of this holds: the name is exactly one this client creates
 * (`.<role>.json.tmp-<pid>-<n>` for a trusted-state file), the pid is not this
 * process and is not alive (ESRCH; EPERM counts as alive), and the entry is a
 * regular file, checked without following links. A live writer's temp is never
 * touched; a reused pid only postpones the removal to a later refresh. Removing
 * garbage needs no durability, so there is no directory sync.
 *
 * Limit: liveness is judged in this process's pid namespace. If one metadata
 * directory is shared between containers, a writer that is alive in another
 * namespace can look dead here; its temp is then removed, its rename fails with
 * ENOENT and that refresh fails closed. No state is lost or mixed by this, but such
 * a deployment also has no cross-process lock and is not supported by this spike.
 */
const TRUSTED_TEMP_NAME = /^\.(?:root|timestamp|snapshot|targets|rollback-reset)\.json\.tmp-(\d+)-\d+$/;

function processMayBeAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function sweepStaleTemps(directory, tempName) {
  const removed = [];
  for (const name of (await readdir(directory)).sort()) {
    const match = tempName.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid < 1 || processMayBeAlive(pid)) continue;
    const path = join(directory, name);
    const entry = await lstatMaybe(path);
    if (entry === null || !entry.isFile()) continue;
    try {
      await unlink(path);
      removed.push(name);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

export async function sweepStaleTempFiles(metadataDir) {
  return sweepStaleTemps(metadataDir, TRUSTED_TEMP_NAME);
}

/**
 * The same sweep for ONE target (download kill matrix): a download killed between
 * `create` and `rename` of the target left `.<file>.tmp-<pid>-<n>` beside it, and
 * unlike the metadata directory nothing ever removed it, so every interrupted
 * download of a large target kept a full or partial copy for good.
 *
 * Narrower than the metadata sweep on purpose, because the target directory is
 * the caller's and not trusted state: only temps of exactly this output file,
 * only in its own directory, and with the same three conditions (dead pid, regular
 * file, no link followed). A file with that exact name that the caller put there
 * is indistinguishable and is removed; it carries the client's temp name.
 * A missing directory (first download) has nothing to sweep.
 */
export async function sweepStaleTargetTemps(outputPath) {
  const file = basename(outputPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return await sweepStaleTemps(dirname(outputPath), new RegExp(`^\\.${file}\\.tmp-(\\d+)-\\d+$`));
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
}

function rolePath(metadataDir, role) {
  return join(metadataDir, `${role}.json`);
}

/**
 * A retained timestamp/snapshot is a rollback floor only while it still verifies
 * against the trusted root. TUF 1.0.35 section 5.3.11: "If the timestamp and / or
 * snapshot keys have been rotated, then delete the trusted timestamp and snapshot
 * metadata files." The core applies that reset when the rotation happens inside
 * one refresh; but root.json is persisted first (5.3.8), so a crash before the
 * new timestamp is written leaves old-key files next to the new root. Checking
 * them against the loaded root on every load makes the reset survive that crash
 * without a multi-file transaction: files signed by rotated-out keys are treated
 * as deleted (both of them, as 5.3.11 requires), exactly as if the refresh had
 * completed. Other failures (unreadable/invalid JSON) still fail closed.
 */
function retainedRollbackFloorValid(metadata, root, role, limits) {
  try {
    verifyRetainedRoleMetadata(metadata, root, role, limits);
    return true;
  } catch (error) {
    if (error instanceof TufSpikeError) return false;
    throw error;
  }
}

/**
 * Durable 5.3.11 reset marker (#59 review). The signature check above cannot
 * carry the reset past the timestamp write: once the NEW timestamp is on disk it
 * verifies, and with only the timestamp keys rotated the OLD snapshot still
 * verifies under the unchanged snapshot keys, so a fast-forwarded snapshot floor
 * would come back (SNAPSHOT_ROLLBACK on the recovery chain). It also cannot see a
 * rotation whose old signatures still meet the new threshold, while the core
 * decides "rotated" by key set (sameRoleKeys).
 *
 * The marker is written atomically BEFORE root.json whenever a refresh persists
 * under a reset, and removed only after timestamp, snapshot AND targets are all
 * in place. While present it resets timestamp and snapshot (and with them the
 * targets floor) on every load. A marker naming a NEWER root than the one on disk
 * is from a crash before root.json and is ignored: that refresh never committed,
 * the old files are still the floors of the old root, and the next refresh
 * re-detects the rotation. Anything malformed fails closed.
 */
const ROLLBACK_RESET_MARKER = 'rollback-reset';
const ROLLBACK_RESET_MARKER_MAX_BYTES = 256;

async function readRollbackResetMarker(metadataDir, boundary, probes = {}) {
  const bytes = await readTrustedFileOnce(rolePath(metadataDir, ROLLBACK_RESET_MARKER), {
    label: `${ROLLBACK_RESET_MARKER}.json`,
    boundary,
    maxBytes: ROLLBACK_RESET_MARKER_MAX_BYTES,
    probes,
  });
  if (bytes === null) return null;
  let parsed;
  try {
    if (bytes.length > ROLLBACK_RESET_MARKER_MAX_BYTES) throw new Error('oversized');
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('INVALID_LOCAL_STATE', `${ROLLBACK_RESET_MARKER}.json is not a valid reset marker`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1
      || !Number.isSafeInteger(parsed.root_version) || parsed.root_version < 1) {
    fail('INVALID_LOCAL_STATE', `${ROLLBACK_RESET_MARKER}.json is not a valid reset marker`);
  }
  return { rootVersion: parsed.root_version };
}

async function removeRollbackResetMarker(metadataDir) {
  try {
    await unlink(rolePath(metadataDir, ROLLBACK_RESET_MARKER));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  return {
    path: resolve(metadataDir),
    removed: `${ROLLBACK_RESET_MARKER}.json`,
    directorySynced: await syncDirectory(metadataDir),
  };
}

/**
 * Account boundary of the trusted state (P2-BR59-01, cross-family review
 * 2026-10-13).
 *
 * The rollback floors are only as strong as the files that hold them. Whoever
 * can write this directory can delete timestamp/snapshot/targets.json or write
 * a reset marker, and either one clears the floors. Whoever can write a
 * directory ABOVE it can rename it away and put another one in its place. TUF
 * has no defence against an attacker with local control of the trusted
 * metadata store (specification issue #107, open since 2020), and this client
 * has none either. What it CAN enforce is that no OTHER account has that
 * control, following the "secure directory" rule of SEI CERT FIO15-C (the same
 * idea as OpenSSH StrictModes):
 *
 * - the metadata directory and every trusted file belong to the running
 *   (effective) account, are not writable by group or others, and are a real
 *   directory or regular file, not a link;
 * - every directory above it, up to the file-system root, belongs to that
 *   account or to the superuser, and nobody else can rename or replace entries
 *   in it: group/other write is accepted only together with the sticky bit (as
 *   on /tmp), which limits renaming and deleting an entry to its owner;
 * - after the check, all IO goes through the canonical (realpath) directory,
 *   so a link among the ancestors cannot be re-pointed between check and use.
 *
 * Anything else is INSECURE_LOCAL_STATE before a byte is read. The running
 * account itself (and any administrator) stays inside the boundary; protecting
 * the floors against it needs an externally anchored monotonic backstop, which
 * this spike does not have.
 *
 * Windows has no POSIX uid or mode bits: there only the link/type rule for the
 * metadata directory and its files applies, the path is not canonicalised, and
 * ACLs are not inspected (a documented gap).
 */
export function trustedStateEntryProblem(stat, { directory, uid, posix }) {
  if (directory ? !stat.isDirectory() : !stat.isFile()) {
    return directory ? 'is not a real directory' : 'is not a regular file';
  }
  if (uid !== null && stat.uid !== uid) return 'is owned by another account';
  if (posix && (stat.mode & 0o022) !== 0) return 'is writable by group or others';
  return null;
}

const STICKY_BIT = 0o1000;

/** The rule for a directory above the metadata directory (see above). */
export function ancestorDirectoryProblem(stat, { uid, posix }) {
  if (!stat.isDirectory()) return 'is not a directory';
  if (!posix) return null;
  if (uid !== null && stat.uid !== uid && stat.uid !== 0) return 'is owned by another account';
  if ((stat.mode & 0o022) !== 0 && (stat.mode & STICKY_BIT) === 0) {
    return 'is writable by group or others without the sticky bit';
  }
  return null;
}

function accountBoundary() {
  let uid = null;
  // Files this process creates belong to its EFFECTIVE uid.
  if (typeof process.geteuid === 'function') uid = process.geteuid();
  else if (typeof process.getuid === 'function') uid = process.getuid();
  return { uid, posix: process.platform !== 'win32' };
}

async function lstatMaybe(path, options = undefined) {
  try {
    return await lstat(path, options);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function insecure(label, problem, path, stat) {
  fail('INSECURE_LOCAL_STATE', `${label} ${problem}`, {
    path,
    uid: stat.uid,
    mode: Number(stat.mode) & 0o7777,
  });
}

/**
 * Checks the location of the trusted state and returns the directory path that
 * ALL further IO must use. A metadata directory that does not exist yet (init)
 * is checked through its nearest existing ancestor; atomicWriteFile() creates
 * the missing tail with mode 0700.
 *
 * Only the PARENT is canonicalised: realpath() of the leaf would follow a link
 * there, and the entry rule must see that link. The entry rule is then judged on
 * the canonical path that all further IO uses, never on the requested one, so a
 * link above the directory that is re-pointed during the check cannot make the
 * client approve one directory and use another (SEI CERT FIO15-C: canonicalise
 * first, then check and use the same name).
 *
 * The ancestors are walked from the leaf upwards (as OpenSSH's safe_path() does).
 * The order does not matter for the verdict: an attack needs some directory on
 * the canonical path that the attacker can write; the topmost such directory
 * cannot be replaced by the attacker (its parent is not theirs) and cannot be
 * made secure by them (chmod/chown need its owner or the superuser), so it fails
 * the rule whenever the walk reaches it.
 *
 * `probes.afterCanonicalize()` is a test seam, never set in production.
 */
async function secureMetadataDir(metadataDir, probes = {}) {
  const boundary = accountBoundary();
  const absolute = resolve(metadataDir);

  let directory = absolute;
  if (boundary.posix) {
    let existing = dirname(absolute);
    const missing = [basename(absolute)];
    while ((await lstatMaybe(existing)) === null) {
      const up = dirname(existing);
      if (up === existing) break;
      missing.unshift(basename(existing));
      existing = up;
    }
    const canonicalExisting = await realpath(existing);
    let ancestor = canonicalExisting;
    while (true) {
      const stat = await lstat(ancestor);
      const problem = ancestorDirectoryProblem(stat, boundary);
      if (problem !== null) insecure(`ancestor directory ${ancestor}`, problem, ancestor, stat);
      const up = dirname(ancestor);
      if (up === ancestor) break;
      ancestor = up;
    }
    directory = join(canonicalExisting, ...missing);
    await probes.afterCanonicalize?.();
  }

  const leaf = await lstatMaybe(directory);
  if (leaf !== null) {
    const problem = trustedStateEntryProblem(leaf, { directory: true, ...boundary });
    if (problem !== null) insecure('metadata directory', problem, directory, leaf);
    for (const role of TRUSTED_METADATA_ROLES) {
      const path = rolePath(directory, role);
      const stat = await lstatMaybe(path);
      if (stat === null) continue;
      const problem = trustedStateEntryProblem(stat, { directory: false, ...boundary });
      if (problem !== null) insecure(`${role}.json`, problem, path, stat);
    }
  }
  return directory;
}

// O_NOFOLLOW refuses a link in the last path component; O_NONBLOCK keeps a FIFO
// from blocking the open before its type can be checked on the descriptor.
// Neither constant exists on Windows, where the checks below carry the rule alone.
const TRUSTED_READ_FLAGS = fsConstants.O_RDONLY
  | (fsConstants.O_NOFOLLOW ?? 0)
  | (fsConstants.O_NONBLOCK ?? 0);

// Errors with which O_NOFOLLOW reports a link (ELOOP; EMLINK on FreeBSD).
const LINK_REFUSED_CODES = Object.freeze(new Set(['ELOOP', 'EMLINK']));

function sameObject(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function contentStamp(stat) {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// trustedStateEntryProblem() compares numbers; the identity checks need bigint
// stats, because an NTFS file id does not fit a double.
function entryView(stat) {
  return {
    isFile: () => stat.isFile(),
    isDirectory: () => stat.isDirectory(),
    uid: Number(stat.uid),
    mode: Number(stat.mode),
  };
}

async function readAtMost(handle, maxBytes) {
  const chunks = [];
  let total = 0;
  // One byte past the limit is enough for the caller's own size check to fire.
  while (total <= maxBytes) {
    const { bytesRead, buffer } = await handle.read({
      buffer: Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total)),
    });
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

/**
 * The one way trusted state is read (R46, threat model in THREAT-MODEL.md): check
 * the path, open once, check the DESCRIPTOR, read once from that descriptor, and
 * hand back exactly those bytes. Whatever a later step verifies is what was read;
 * there is no second open of the path.
 *
 * - dev/ino of the descriptor must equal the lstat() before the open, and type,
 *   owner and mode are checked again on the descriptor, so an object swapped in
 *   between the two is not read. A swapped-in object that breaks the rules is
 *   INSECURE_LOCAL_STATE; one that merely is another object (a concurrent atomic
 *   replacement looks the same) is LOCAL_STATE_CHANGED. Both fail closed, and
 *   neither says who caused it.
 * - size, mtime and ctime must be unchanged after the read, so a writer holding the
 *   file open is noticed unless it restores all three. A same-account writer can;
 *   see the threat model. A rename over the file during the read also fails here,
 *   although the bytes are intact: it takes a link from the open inode, which moves
 *   its ctime. That is the fail-closed side of "names no cause", not a defect.
 *
 * `null` means no such file, including one removed between lstat and open: that is
 * the state a deletion leaves, and deleting is already inside the account boundary
 * (equivalence test in tuf-client-trust-boundary.test.js).
 *
 * `probes` are test seams at the two windows, never set in production.
 */
export async function readTrustedFileOnce(path, {
  label,
  boundary = accountBoundary(),
  maxBytes = DEFAULT_LIMITS.metadataBytes,
  probes = {},
}) {
  const before = await lstatMaybe(path, { bigint: true });
  if (before === null) return null;
  const checkEntry = (stat, when) => {
    const problem = trustedStateEntryProblem(entryView(stat), { directory: false, ...boundary });
    if (problem !== null) insecure(`${label} ${when}`, problem, path, entryView(stat));
  };
  checkEntry(before, 'before open');
  await probes.afterLstat?.();

  let handle;
  try {
    handle = await open(path, TRUSTED_READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (LINK_REFUSED_CODES.has(error?.code)) {
      fail('INSECURE_LOCAL_STATE', `${label} became a link between check and open`, { path });
    }
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    checkEntry(opened, 'on the open descriptor');
    if (!sameObject(before, opened)) {
      fail('LOCAL_STATE_CHANGED', `${label} is another file than the one checked`, { path });
    }
    const bytes = await readAtMost(handle, maxBytes);
    await probes.afterRead?.();
    const after = await handle.stat({ bigint: true });
    if (contentStamp(after) !== contentStamp(opened)) {
      fail('LOCAL_STATE_CHANGED', `${label} changed while it was read`, { path });
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Every role file of one directory instance, each read once. The directory's own
 * identity is compared across all reads: Node has no openat(), so a rename of the
 * directory between two reads could otherwise mix the files of two instances. An
 * account that may do this is either refused by the ancestor rule or inside the
 * boundary already; the comparison makes the mix fail closed instead of being
 * verified file by file. See "Linux openat2" in THREAT-MODEL.md for the option
 * that would remove the window instead of detecting it.
 */
export async function readTrustedRoleFiles(metadataDir, limits, probes = {}) {
  const boundary = accountBoundary();
  const directoryBefore = await lstat(metadataDir, { bigint: true });
  const maxBytes = limitValue(limits, 'metadataBytes');
  const read = (role) => readTrustedFileOnce(rolePath(metadataDir, role), {
    label: `${role}.json`,
    boundary,
    // One byte past the limit reaches parseTufMetadataBytes, which owns the error.
    maxBytes,
    probes: probes.file ?? {},
  });
  const files = {};
  for (const role of ['root', 'timestamp', 'snapshot', 'targets']) {
    files[role] = await read(role);
    await probes.afterRole?.(role);
  }
  const marker = await readRollbackResetMarker(metadataDir, boundary, probes.file ?? {});
  const directoryAfter = await lstatMaybe(metadataDir, { bigint: true });
  if (directoryAfter === null || !sameObject(directoryBefore, directoryAfter)) {
    fail('LOCAL_STATE_CHANGED', 'metadata directory was replaced while it was read', {
      metadataDir,
    });
  }
  return { files, marker };
}

/**
 * Bounded, fresh re-read after LOCAL_STATE_CHANGED (BR64-02).
 *
 * The descriptor checks refuse a concurrent atomic replacement although the bytes
 * read are intact (THREAT-MODEL.md, step 5), so a refresh in another process can
 * make a read of the same account fail. That refusal stays: no attempt is ever
 * accepted with a changed object. What changes is who retries: the whole read is
 * repeated from the start, at most LOCAL_STATE_READ_ATTEMPTS times in total, with
 * a short pause, and every attempt
 * - re-runs the directory boundary check (a replaced directory is a new object
 *   that must pass the rules again),
 * - re-reads every role file and the marker through new descriptors,
 * - keeps nothing from an earlier attempt: no bytes, no stat, no partial state.
 * Only LOCAL_STATE_CHANGED is retried. INSECURE_LOCAL_STATE, parse errors and
 * everything else fail on the first attempt. After the last attempt the error of
 * that attempt is thrown with `details.attempts`.
 *
 * A retry can still read a state between two writes of one refresh (for instance
 * the new timestamp.json with the old snapshot.json). That is the same state a
 * crash leaves, and it is handled the same way: loadTrustedState treats it as a
 * resumable update, and the read-back (loadVerifiedChain) refuses it.
 */
const LOCAL_STATE_READ_ATTEMPTS = 3;
const LOCAL_STATE_RETRY_PAUSE_MS = Object.freeze([10, 50]);

async function readSettledTrustedState(requestedDir, limits, probes) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await probes.beforeAttempt?.(attempt);
      // Rules and reads both inside the attempt: a retry is a full fresh read.
      const metadataDir = await secureMetadataDir(requestedDir, probes.directory);
      const read = await readTrustedRoleFiles(metadataDir, limits, probes);
      return { metadataDir, ...read, attempts: attempt };
    } catch (error) {
      if (error?.code !== 'LOCAL_STATE_CHANGED') throw error;
      if (attempt >= LOCAL_STATE_READ_ATTEMPTS) {
        error.details = { ...(error.details ?? {}), attempts: attempt };
        throw error;
      }
      await sleep(LOCAL_STATE_RETRY_PAUSE_MS[attempt - 1] ?? LOCAL_STATE_RETRY_PAUSE_MS.at(-1));
    }
  }
}

/**
 * `probes` are test seams (see readTrustedFileOnce, readTrustedRoleFiles and
 * secureMetadataDir via `probes.directory`, plus `beforeAttempt(attempt)`), never
 * set in production.
 */
export async function loadTrustedState(requestedDir, limits = DEFAULT_LIMITS, probes = {}) {
  const {
    metadataDir,
    files: {
      root: rootBytes,
      timestamp: timestampBytes,
      snapshot: snapshotBytes,
      targets: targetsBytes,
    },
    marker,
    attempts: readAttempts,
  } = await readSettledTrustedState(requestedDir, limits, probes);
  if (rootBytes === null) {
    fail('MISSING_TRUSTED_ROOT', 'metadata directory has no root.json');
  }
  const root = verifyBootstrapRoot(
    parseTufMetadataBytes(rootBytes, limits, 'trusted-root'),
    limits,
  );

  if (snapshotBytes !== null && timestampBytes === null) {
    fail('INCOMPLETE_LOCAL_STATE', 'snapshot.json exists without timestamp.json');
  }
  if (targetsBytes !== null && snapshotBytes === null) {
    fail('INCOMPLETE_LOCAL_STATE', 'targets.json exists without snapshot.json');
  }

  const parsedTimestamp = timestampBytes === null
    ? null
    : parseTufMetadataBytes(timestampBytes, limits, 'trusted-timestamp');
  const parsedSnapshot = snapshotBytes === null
    ? null
    : parseTufMetadataBytes(snapshotBytes, limits, 'trusted-snapshot');
  const targets = targetsBytes === null
    ? null
    : parseTufMetadataBytes(targetsBytes, limits, 'trusted-targets');

  const rotatedOut = [
    ['timestamp', parsedTimestamp],
    ['snapshot', parsedSnapshot],
  ].filter(([role, metadata]) => (
    metadata !== null && !retainedRollbackFloorValid(metadata, root, role, limits)
  )).map(([role]) => role);
  const resetPendingSinceRoot = marker !== null && marker.rootVersion <= root.signed.version
    ? marker.rootVersion
    : null;
  const rollbackStateReset = rotatedOut.length > 0 || resetPendingSinceRoot !== null;
  const timestamp = rollbackStateReset ? null : parsedTimestamp;
  const snapshot = rollbackStateReset ? null : parsedSnapshot;
  // The targets rollback floor is the version the trusted snapshot recorded
  // (5.5.5). A retained targets.json counts only while that snapshot pins its
  // exact bytes; otherwise it is a cache miss (#55). This also carries the
  // 5.3.11 reset across a crash after root.json: with the snapshot rotated out,
  // a fast-forwarded targets.json can no longer resurrect its floor (#57).
  const retainedTargets = targets !== null
    && snapshot !== null
    && retainedTargetsPinned(targets, targetsBytes, snapshot, limits)
    ? targets
    : null;

  return {
    // The checked, canonical directory: callers persist through this path only.
    metadataDir,
    // 1 normally; 2 or 3 after a concurrent change was refused and re-read (BR64-02).
    readAttempts,
    trustedState: {
      root,
      versions: {
        timestamp: timestamp?.signed.version ?? 0,
        snapshot: snapshot?.signed.version ?? 0,
        targets: retainedTargets?.signed.version ?? 0,
      },
      snapshotMeta: snapshot?.signed.meta ?? {},
    },
    raw: {
      root: rootBytes,
      timestamp: rollbackStateReset ? null : timestampBytes,
      snapshot: rollbackStateReset ? null : snapshotBytes,
      // Raw bytes stay available as bundle input: every use re-verifies them
      // against the snapshot descriptor, so an unpinned file fails there and
      // triggers the resume path instead of a second round of requests.
      targets: targetsBytes,
    },
    parsed: { root, timestamp, snapshot, targets: retainedTargets },
    rollbackStateReset: rollbackStateReset ? { rotatedOut, resetPendingSinceRoot } : null,
    targetsUnpinned: targets !== null && retainedTargets === null,
  };
}

function retainedTargetsPinned(targets, targetsBytes, snapshot, limits) {
  const descriptor = snapshot.signed.meta?.['targets.json'];
  if (descriptor === undefined) return false;
  try {
    verifyRetainedMetadataDescriptor(targets, targetsBytes, descriptor, 'targets', limits);
    return true;
  } catch (error) {
    if (error instanceof TufSpikeError) return false;
    throw error;
  }
}

function baseUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('INVALID_URL', `${label} is not a valid URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    fail('INVALID_URL', `${label} must use http or https`);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.search = '';
  url.hash = '';
  return url;
}

function childUrl(base, path) {
  return new URL(path.split('/').map(encodeURIComponent).join('/'), base).href;
}

export async function fetchBounded(
  url,
  {
    maxBytes,
    allowNotFound = false,
    timeoutMs = 15_000,
    fetchImpl = globalThis.fetch,
  },
) {
  if (typeof fetchImpl !== 'function') fail('NO_FETCH', 'fetch implementation is unavailable');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) fail('INVALID_LIMIT', 'maxBytes is invalid');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'error' });
    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) {
      fail('HTTP_STATUS', `HTTP ${response.status} for ${url}`, { status: response.status, url });
    }

    const declared = response.headers.get('content-length');
    if (declared !== null) {
      const value = Number(declared);
      if (!Number.isSafeInteger(value) || value < 0 || value > maxBytes) {
        fail('DOWNLOAD_TOO_LARGE', `declared response exceeds limit for ${url}`);
      }
    }

    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);

    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Limit failure is authoritative even if transport cancellation fails.
        }
        fail('DOWNLOAD_TOO_LARGE', `response exceeds limit for ${url}`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error?.name === 'AbortError') {
      fail('DOWNLOAD_TIMEOUT', `request timed out for ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function rootVersionFromRaw(bytes, limits) {
  return parseTufMetadataBytes(bytes, limits, 'root-candidate').signed.version;
}

async function fetchRootChain({
  metadataBase,
  startingVersion,
  limits,
  fetchBytes,
}) {
  const roots = [];
  let nextVersion = startingVersion + 1;
  const rootUpdateLimit = limitValue(limits, 'rootUpdates');
  for (let count = 0; count < rootUpdateLimit; count += 1, nextVersion += 1) {
    const bytes = await fetchBytes(
      childUrl(metadataBase, `${nextVersion}.root.json`),
      { maxBytes: limitValue(limits, 'metadataBytes'), allowNotFound: true },
    );
    if (bytes === null) return roots;

    const observedVersion = rootVersionFromRaw(bytes, limits);
    if (observedVersion !== nextVersion) {
      fail('ROOT_FILENAME_VERSION', 'root metadata version does not match requested filename', {
        expected: nextVersion,
        actual: observedVersion,
      });
    }
    roots.push(bytes);
  }
  return roots;
}

function consistentSnapshotFromRoots(trustedRoot, roots, limits) {
  if (roots.length === 0) return trustedRoot.signed.consistent_snapshot === true;
  const last = parseTufMetadataBytes(roots.at(-1), limits, 'root-candidate-final');
  return last.signed.consistent_snapshot === true;
}

function metadataFilename(role, version, consistentSnapshot) {
  if (!consistentSnapshot || role === 'timestamp') return `${role}.json`;
  return `${version}.${role}.json`;
}

/**
 * `rollbackResetSinceRoot`: this refresh verified with the timestamp/snapshot
 * floors cleared (null: it did not). Then the reset marker goes down before
 * root.json and comes off only after the last role file (see
 * readRollbackResetMarker). A complete write without a reset also clears a stale
 * marker first, so a marker from a refresh that never committed its root cannot
 * apply to a later, unrelated root.
 */
async function persistVerifiedMetadata(
  metadataDir,
  verified,
  bundle,
  { rollbackResetSinceRoot = null } = {},
) {
  const writes = [];
  const complete = verified.status === 'metadata-verified';
  const rollbackReset = rollbackResetSinceRoot !== null;

  if (complete && rollbackReset) {
    writes.push(await atomicWriteFile(
      rolePath(metadataDir, ROLLBACK_RESET_MARKER),
      Buffer.from(`${JSON.stringify({ root_version: rollbackResetSinceRoot })}\n`, 'utf8'),
    ));
  } else if (complete) {
    const removed = await removeRollbackResetMarker(metadataDir);
    if (removed !== null) writes.push(removed);
  }

  if (bundle.roots.length > 0) {
    writes.push(await atomicWriteFile(rolePath(metadataDir, 'root'), bundle.roots.at(-1)));
  }

  if (complete) {
    // Each role replacement is atomic. Cross-role transactionality is intentionally
    // not claimed yet; ordering preserves the normal TUF progression.
    writes.push(await atomicWriteFile(rolePath(metadataDir, 'timestamp'), bundle.timestamp));
    writes.push(await atomicWriteFile(rolePath(metadataDir, 'snapshot'), bundle.snapshot));
    writes.push(await atomicWriteFile(rolePath(metadataDir, 'targets'), bundle.targets));
    if (rollbackReset) {
      const removed = await removeRollbackResetMarker(metadataDir);
      if (removed !== null) writes.push(removed);
    }
  }

  return writes;
}

/**
 * The root version a reset marker written by this refresh must name, or null
 * when the refresh is not under a reset.
 *
 * A reset already in force on the LOADED state is pending since the root on disk
 * (or since the earlier root its marker names). It must keep applying even if
 * this refresh dies before its own root.json lands, so the marker keeps that
 * older version. Naming the new root instead would make the marker look like an
 * uncommitted refresh after such a crash; it would be ignored and the
 * fast-forwarded floors would return (C5). Only a reset that THIS refresh found
 * in its new root chain is tied to the new root: before that root.json is down
 * the rotation has not committed, and the next refresh detects it again.
 */
function rollbackResetSinceRoot(verified, local) {
  if (local.rollbackStateReset !== null) {
    return local.rollbackStateReset.resetPendingSinceRoot ?? local.parsed.root.signed.version;
  }
  if (verified.metadataRollbackStateReset === true) {
    return verified.trustedRoot.signed.version;
  }
  return null;
}

/**
 * An equal timestamp version ends the update cycle without new metadata
 * (TUF 1.0.35 section 5.4.3), after which the client keeps USING its retained
 * timestamp, snapshot and targets (5.7). Those must still be valid as final
 * metadata against the current trusted root: python-tuf keeps the old timestamp
 * and still raises ExpiredMetadataError from _check_final_timestamp(), and only
 * reuses local snapshot/targets that pass _check_final_snapshot() and the
 * targets signature/expiry checks. Without this, a repository or mirror that
 * keeps serving the same timestamp version past its expiry freezes the client
 * on stale targets (5.4.4/5.5.6/5.6.5 freeze protection).
 *
 * The retained files are re-run through the generic verifier with only the
 * timestamp rollback floor cleared, so no signature, hash, version or expiry
 * check is skipped; the snapshot/targets rollback floors stay in force.
 */
function assertRetainedMetadataFinal({ verified, local, now, limits }) {
  if (local.raw.timestamp === null || local.raw.snapshot === null || local.raw.targets === null) {
    fail('INCOMPLETE_LOCAL_STATE', 'no-update requires retained timestamp, snapshot and targets');
  }
  verifyTopLevelMetadataBytes({
    trustedState: {
      ...local.trustedState,
      root: verified.trustedState.root,
      versions: { ...local.trustedState.versions, timestamp: 0 },
    },
    bundle: {
      roots: [],
      timestamp: local.raw.timestamp,
      snapshot: local.raw.snapshot,
      targets: local.raw.targets,
    },
    now,
    limits,
  });
}

const TRUSTED_METADATA_ROLES = Object.freeze([
  'root', 'timestamp', 'snapshot', 'targets', ROLLBACK_RESET_MARKER,
]);

async function existingTrustedMetadata(metadataDir) {
  const present = [];
  for (const role of TRUSTED_METADATA_ROLES) {
    try {
      await lstat(rolePath(metadataDir, role));
      present.push(`${role}.json`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return present;
}

/**
 * Bootstrap trust (TUF 5.2) into an EMPTY metadata directory.
 *
 * Replacing only root.json would keep timestamp/snapshot/targets and their
 * rollback versions from the previous trust domain; an equal-version timestamp
 * from the new repository would then yield no-update over those stale files.
 * Re-initialisation is therefore refused rather than silently merged; the
 * operator removes the old state explicitly.
 *
 * `probes.beforeWrite()` is a test seam between the check and the first write,
 * never set in production.
 */
export async function initClient(requestedDir, trustedRootPath, limits = DEFAULT_LIMITS, probes = {}) {
  const trustedRootBytes = await readFile(trustedRootPath);
  const metadataDir = await secureMetadataDir(requestedDir);
  const present = await existingTrustedMetadata(metadataDir);
  if (present.length > 0) {
    fail('METADATA_DIR_INITIALIZED', 'metadata directory already holds trusted state', {
      metadataDir,
      present,
    });
  }
  // Fail closed BEFORE anything is persisted: the file must be a strict-JSON TUF
  // root of this POUF that is signed by a threshold of its own root keys.
  verifyBootstrapRoot(parseTufMetadataBytes(trustedRootBytes, limits, 'trusted-root'), limits);
  await probes.beforeWrite?.();
  return atomicWriteFile(rolePath(metadataDir, 'root'), trustedRootBytes, {
    // mkdir -p succeeds on a directory that is already there, whoever made it. In
    // a sticky parent such as /tmp another account can plant the missing metadata
    // directory (or a link) after the check above, so the location is checked
    // again once it exists, before the first trusted byte is written.
    async afterMkdir() {
      const recheck = await secureMetadataDir(requestedDir);
      if (recheck !== metadataDir) {
        fail('LOCAL_STATE_CHANGED', 'metadata directory resolved elsewhere after it was created', {
          checked: metadataDir,
          created: recheck,
        });
      }
    },
  });
}

/**
 * Codes that mean "the retained snapshot/targets are not the files the trusted
 * timestamp/snapshot pin" - the signature of persistence interrupted between two
 * role files (single-file crash safety only). Re-downloading can repair exactly
 * this; for anything else (expiry, signatures) the pinned bytes would be the same,
 * so the original error stands.
 */
const INTERRUPTED_PERSISTENCE_CODES = Object.freeze(new Set([
  'INCOMPLETE_LOCAL_STATE',
  'METADATA_LENGTH',
  'METADATA_HASH',
  'SNAPSHOT_VERSION',
  'TARGETS_VERSION',
]));

async function fetchSnapshotAndTargets({
  metadataBase,
  snapshotVersion,
  consistentSnapshot,
  limits,
  fetchBytes,
}) {
  const snapshot = await fetchBytes(
    childUrl(metadataBase, metadataFilename('snapshot', snapshotVersion, consistentSnapshot)),
    { maxBytes: limitValue(limits, 'metadataBytes') },
  );

  const parsedSnapshot = parseTufMetadataBytes(snapshot, limits, 'remote-snapshot');
  const targetsDescriptor = parsedSnapshot.signed.meta?.['targets.json'];
  if (!targetsDescriptor || !Number.isSafeInteger(targetsDescriptor.version)) {
    fail('INVALID_SNAPSHOT_META', 'snapshot does not provide targets version');
  }

  const targets = await fetchBytes(
    childUrl(metadataBase, metadataFilename(
      'targets',
      targetsDescriptor.version,
      consistentSnapshot,
    )),
    { maxBytes: limitValue(limits, 'metadataBytes') },
  );
  return { snapshot, targets };
}

/**
 * Equal timestamp version (5.4.3.1): the new timestamp is discarded and the
 * TRUSTED one stays in use. If the retained snapshot/targets are not the files it
 * pins (persistence was interrupted after timestamp.json), complete the update
 * from that trusted timestamp (5.5/5.6) instead of failing until the repository
 * happens to publish a newer timestamp. The trusted timestamp is re-verified in
 * full by the generic core (only its own equal-version floor is lifted); the
 * snapshot/targets rollback floors stay in force.
 */
async function finishNoUpdate({
  verified,
  local,
  metadataDir,
  metadataBase,
  consistentSnapshot,
  now,
  limits,
  fetchBytes,
}) {
  try {
    assertRetainedMetadataFinal({ verified, local, now, limits });
    return null;
  } catch (error) {
    if (!INTERRUPTED_PERSISTENCE_CODES.has(error?.code) || local.parsed.timestamp === null) {
      throw error;
    }
    try {
      verifyRetainedRoleMetadata(
        local.parsed.timestamp,
        verified.trustedState.root,
        'timestamp',
        limits,
        { now },
      );
    } catch {
      throw error;
    }
  }

  const snapshotDescriptor = local.parsed.timestamp.signed.meta?.['snapshot.json'];
  if (!snapshotDescriptor || !Number.isSafeInteger(snapshotDescriptor.version)) {
    fail('INVALID_TIMESTAMP_META', 'trusted timestamp does not provide snapshot version');
  }
  const { snapshot, targets } = await fetchSnapshotAndTargets({
    metadataBase,
    snapshotVersion: snapshotDescriptor.version,
    consistentSnapshot,
    limits,
    fetchBytes,
  });
  const bundle = { roots: [], timestamp: local.raw.timestamp, snapshot, targets };
  const resumed = verifyTopLevelMetadataBytes({
    trustedState: {
      ...local.trustedState,
      root: verified.trustedState.root,
      versions: { ...local.trustedState.versions, timestamp: 0 },
    },
    bundle,
    now,
    limits,
  });
  const writes = await persistVerifiedMetadata(metadataDir, resumed, bundle, {
    rollbackResetSinceRoot: rollbackResetSinceRoot(resumed, local),
  });
  return { verified: resumed, writes, bundle };
}

export async function refreshClient({
  metadataDir: requestedDir,
  metadataUrl,
  now = new Date(),
  limits = DEFAULT_LIMITS,
  fetchImpl = globalThis.fetch,
}) {
  const local = await loadTrustedState(requestedDir, limits);
  // Every write below goes to the directory the boundary check approved.
  const { metadataDir } = local;
  const staleTempsRemoved = await sweepStaleTempFiles(metadataDir);
  const metadataBase = baseUrl(metadataUrl, 'metadata URL');
  const fetchBytes = (url, options) => fetchBounded(url, { ...options, fetchImpl });

  const roots = await fetchRootChain({
    metadataBase,
    startingVersion: local.parsed.root.signed.version,
    limits,
    fetchBytes,
  });

  const timestamp = await fetchBytes(childUrl(metadataBase, 'timestamp.json'), {
    maxBytes: limitValue(limits, 'metadataBytes'),
  });
  const parsedTimestamp = parseTufMetadataBytes(timestamp, limits, 'remote-timestamp');
  const snapshotDescriptor = parsedTimestamp.signed.meta?.['snapshot.json'];
  if (!snapshotDescriptor || !Number.isSafeInteger(snapshotDescriptor.version)) {
    fail('INVALID_TIMESTAMP_META', 'timestamp does not provide snapshot version');
  }

  const consistentSnapshot = consistentSnapshotFromRoots(local.parsed.root, roots, limits);
  const finish = (verified) => finishNoUpdate({
    verified,
    local,
    metadataDir,
    metadataBase,
    consistentSnapshot,
    now,
    limits,
    fetchBytes,
  });

  // With no root transition, an equal timestamp is a complete no-update signal
  // after its signature/rollback checks. Use the existing local snapshot/targets
  // as inert bundle members so we do not make unnecessary repository requests.
  // A lower timestamp still reaches the verifier and fails rollback closed.
  if (roots.length === 0
      && local.raw.snapshot !== null
      && local.raw.targets !== null
      && parsedTimestamp.signed.version <= local.trustedState.versions.timestamp) {
    const bundle = {
      roots,
      timestamp,
      snapshot: local.raw.snapshot,
      targets: local.raw.targets,
    };
    const verified = verifyTopLevelMetadataBytes({
      trustedState: local.trustedState,
      bundle,
      now,
      limits,
    });
    const writes = await persistVerifiedMetadata(metadataDir, verified, bundle, {
      rollbackResetSinceRoot: rollbackResetSinceRoot(verified, local),
    });
    return completeRefresh({
      verified, writes, finish, consistentSnapshot, bundle, metadataDir, now, limits,
      staleTempsRemoved,
    });
  }
  const { snapshot, targets } = await fetchSnapshotAndTargets({
    metadataBase,
    snapshotVersion: snapshotDescriptor.version,
    consistentSnapshot,
    limits,
    fetchBytes,
  });

  const bundle = { roots, timestamp, snapshot, targets };
  const verified = verifyTopLevelMetadataBytes({
    trustedState: local.trustedState,
    bundle,
    now,
    limits,
  });

  // Root progress is already persisted (5.3.8) before the retained
  // snapshot/targets are checked against that root in finishNoUpdate().
  const writes = await persistVerifiedMetadata(metadataDir, verified, bundle, {
    rollbackResetSinceRoot: rollbackResetSinceRoot(verified, local),
  });
  return completeRefresh({
    verified, writes, finish, consistentSnapshot, bundle, metadataDir, now, limits,
    staleTempsRemoved,
  });
}

/**
 * Trusted state as it is on disk NOW, verified as one chain from the bytes this
 * call read (R46): timestamp -> snapshot -> targets under the root on disk, with
 * signatures, pins and expiry and without any retained floor, because the point is
 * what these bytes are, not how they compare to what came before. Anything but a
 * complete, reset-free state is refused.
 */
async function loadVerifiedChain(metadataDir, now, limits) {
  const state = await loadTrustedState(metadataDir, limits);
  const { root, timestamp, snapshot, targets } = state.raw;
  if (state.rollbackStateReset !== null || state.targetsUnpinned
      || timestamp === null || snapshot === null || targets === null) {
    fail('PERSISTED_STATE_UNVERIFIED', 'trusted state on disk is not one complete chain', {
      rollbackStateReset: state.rollbackStateReset,
      targetsUnpinned: state.targetsUnpinned,
    });
  }
  let outcome;
  try {
    outcome = verifyTopLevelMetadataBytes({
      trustedState: {
        root: state.parsed.root,
        versions: { timestamp: 0, snapshot: 0, targets: 0 },
        snapshotMeta: {},
      },
      bundle: { roots: [], timestamp, snapshot, targets },
      now,
      limits,
    });
  } catch (error) {
    // One answer for "the disk is not one verifiable chain", whichever check of the
    // chain caught it first (BR64-04: a refresh killed between timestamp.json and
    // snapshot.json leaves a pin mismatch, METADATA_HASH). The verifier's own code
    // stays available as the cause.
    if (typeof error?.code !== 'string') throw error;
    fail('PERSISTED_STATE_UNVERIFIED', `trusted state on disk does not verify: ${error.message}`, {
      cause: error.code,
    });
  }
  if (outcome.status !== 'metadata-verified') {
    fail('PERSISTED_STATE_UNVERIFIED', `read-back verification ended as ${outcome.status}`);
  }
  return {
    state,
    readBack: {
      status: 'verified-from-read-bytes',
      sha256: {
        root: sha256(root),
        timestamp: sha256(timestamp),
        snapshot: sha256(snapshot),
        targets: sha256(targets),
      },
    },
  };
}

/**
 * Offline start check: is the trusted state on disk, as read NOW, one complete
 * chain that verifies without the network? Same read and verification as the one
 * `download` authorises from (loadVerifiedChain), exposed for a runtime that
 * starts with updates disabled, and for the process-kill matrix
 * (tests/tuf/tuf-client-process-kill.test.js), which uses it as the observer of
 * the state a killed refresh left. It never writes and never repairs: anything
 * but a complete, reset-free chain is PERSISTED_STATE_UNVERIFIED (or the load
 * error), and repairing is the job of the next refresh.
 */
export async function verifyTrustedStateOffline(metadataDir, {
  now = new Date(),
  limits = DEFAULT_LIMITS,
} = {}) {
  const { state, readBack } = await loadVerifiedChain(metadataDir, now, limits);
  return { metadataDir: state.metadataDir, ...readBack };
}

/** The refresh must have left the bytes it verified, not merely valid ones. */
function assertReadBackIs(readBack, bundle) {
  const expected = {
    root: bundle.roots.at(-1),
    timestamp: bundle.timestamp,
    snapshot: bundle.snapshot,
    targets: bundle.targets,
  };
  for (const [role, bytes] of Object.entries(expected)) {
    if (bytes !== undefined && readBack.sha256[role] !== sha256(bytes)) {
      fail('PERSISTED_STATE_UNVERIFIED', `${role}.json on disk is not the verified file`, { role });
    }
  }
}

async function completeRefresh({
  verified, writes, finish, consistentSnapshot, bundle, metadataDir, now, limits,
  staleTempsRemoved = [],
}) {
  const resumed = verified.status === 'no-update' ? await finish(verified) : null;
  const { readBack } = await loadVerifiedChain(metadataDir, now, limits);
  if (resumed !== null) {
    assertReadBackIs(readBack, resumed.bundle);
  } else if (verified.status === 'metadata-verified') {
    assertReadBackIs(readBack, bundle);
  }
  if (resumed === null) {
    return { ...verified, writes, consistentSnapshot, readBack, staleTempsRemoved };
  }
  return {
    ...resumed.verified,
    resumedFromTrustedTimestamp: true,
    writes: [...writes, ...resumed.writes],
    consistentSnapshot,
    readBack,
    staleTempsRemoved,
  };
}

function targetFetchPath(targetPath, descriptor, consistentSnapshot, limits) {
  // Same configured limits as refresh validation; the default-only call here
  // rejected signed targets that the caller's raised limits admit.
  validateTargetPath(targetPath, limits);
  if (!consistentSnapshot) return targetPath;

  const digest = descriptor?.hashes?.sha256;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    fail('INVALID_TARGET_DESCRIPTOR', 'consistent-snapshot target requires SHA-256');
  }
  const components = targetPath.split('/');
  components[components.length - 1] = `${digest}.${components.at(-1)}`;
  return components.join('/');
}

// What `open` reports when the output path cannot be a cached target at all: no
// such file, a link (O_NOFOLLOW), a directory, a socket.
const NOT_A_CACHED_TARGET_CODES = Object.freeze(
  new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ENXIO', ...LINK_REFUSED_CODES]),
);

/**
 * A cache hit is decided on ONE open descriptor, so there is no window between a
 * check and the read. Measured before this rule (2026-11-16): a link at the output
 * path was served as the cached target, a file over 2 GiB failed the download with
 * ERR_FS_FILE_TOO_LARGE, and a FIFO blocked it for good.
 *
 * - The path is opened without following a link and without blocking.
 * - The descriptor must be a regular file.
 * - At most the authorised length plus one byte is read, whatever is there, so a
 *   foreign or huge file is never loaded into memory; one byte too many already
 *   fails the length check of verifyTargetBytes.
 *
 * Anything else is "not cached": the target is fetched and renamed over whatever
 * is there. Windows has no O_NOFOLLOW; there a link at the output path is followed,
 * and the bytes behind it are still verified against the signed descriptor.
 */
const CACHED_TARGET_READ_FLAGS = TRUSTED_READ_FLAGS;

async function readVerifiedCachedTarget(path, descriptor, limits) {
  const length = descriptor?.length;
  // The read below is sized by the signed length; keep it under the caller's
  // ceiling as well, the same one the fetch of this target would have to meet.
  if (!Number.isSafeInteger(length) || length < 0
      || length > limitValue(limits, 'targetBytes')) return null;

  let handle;
  try {
    handle = await open(path, CACHED_TARGET_READ_FLAGS);
  } catch (error) {
    if (NOT_A_CACHED_TARGET_CODES.has(error?.code)) return null;
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) return null;
    const bytes = await readAtMost(handle, length);
    try {
      return verifyTargetBytes(bytes, descriptor, limits);
    } catch {
      return null;
    }
  } finally {
    await handle.close();
  }
}

export async function downloadTargets({
  metadataDir,
  metadataUrl,
  targetBaseUrl,
  targetDir,
  targetNames,
  now = new Date(),
  limits = DEFAULT_LIMITS,
  fetchImpl = globalThis.fetch,
}) {
  if (!Array.isArray(targetNames) || targetNames.length === 0) {
    fail('TARGET_REQUIRED', 'at least one target name is required');
  }

  const refresh = await refreshClient({
    metadataDir,
    metadataUrl,
    now,
    limits,
    fetchImpl,
  });
  // Authorise from exactly the bytes verified here, not from a later read.
  const { state: local } = await loadVerifiedChain(metadataDir, now, limits);
  if (local.parsed.targets === null) fail('MISSING_TARGETS', 'trusted targets metadata is unavailable');

  const targetBase = baseUrl(targetBaseUrl, 'target base URL');
  const downloaded = [];

  for (const targetName of targetNames) {
    validateTargetPath(targetName, limits);
    const descriptor = local.parsed.targets.signed.targets?.[targetName];
    if (!descriptor) fail('TARGET_NOT_FOUND', `target is not authorized: ${targetName}`);

    const outputPath = join(targetDir, ...targetName.split('/'));
    const staleTempsRemoved = await sweepStaleTargetTemps(outputPath);
    const cached = await readVerifiedCachedTarget(outputPath, descriptor, limits);
    if (cached !== null) {
      downloaded.push({
        targetName, outputPath, cached: true, bytes: cached.length, staleTempsRemoved,
      });
      continue;
    }

    const remotePath = targetFetchPath(
      targetName,
      descriptor,
      refresh.consistentSnapshot,
      limits,
    );
    const bytes = await fetchBounded(childUrl(targetBase, remotePath), {
      maxBytes: limitValue(limits, 'targetBytes'),
      fetchImpl,
    });
    // Persist exactly the private copy that was hashed (verifyTargetBytes).
    const verifiedBytes = verifyTargetBytes(bytes, descriptor, limits);
    const write = await atomicWriteFile(outputPath, verifiedBytes);
    downloaded.push({
      targetName,
      outputPath,
      cached: false,
      bytes: verifiedBytes.length,
      write,
      staleTempsRemoved,
    });
  }

  return { refresh, downloaded };
}
