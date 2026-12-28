// LazyFS driver for the power-loss tests (tests/tuf/tuf-client-lazyfs.test.js and
// tests/activation/activation-store-lazyfs.test.js). Not a test file.
//
// LazyFS (dsrhaslab/lazyfs; Ramos et al., "When Amnesia Strikes", PVLDB 17(11),
// 2024) is a FUSE filesystem with its own page cache. `lazyfs::clear-cache` drops
// every byte that was written but not fsynced: the data half of a power cut. The
// build this driver is written against (commit 3edad01, built by
// .github/workflows/power-loss-lazyfs.yml) was read for these properties, and the
// calibration test measures them on every run before the matrix counts:
//
//   - unsynced file data is lost; data made durable by fsync survives;
//   - metadata operations (create, rename, unlink, mkdir) go straight to the
//     backing filesystem and are never rolled back, and there is no FSYNCDIR
//     handler (the kernel turns its ENOSYS into success). LazyFS therefore cannot
//     see a missing directory sync; the models cover that half
//     (tuf-client-power-loss.test.js, spike/activation-store/harness/model-fs.js);
//   - a hard link shares the cached data of its file, through the inode number;
//   - fsync opens the file again by its path, for writing, and ignores a failure. For a
//     read-only file of an unprivileged user it then reports success and writes nothing,
//     so the build action gives the binary (not the tests) CAP_DAC_OVERRIDE. The mount
//     has default_permissions, so that the kernel still refuses what a mode forbids.
//
// Commands go to the faults FIFO, one per write, newline-terminated (LazyFS reads at
// most 255 bytes per command). LazyFS opens the completion FIFO once, for writing,
// at start-up; one reader stays open for the whole mount, or later confirmations
// are lost.
//
// Environment:
//   BROWSER_LAZYFS_BIN      the built lazyfs binary. Naming one asks for the measurement:
//                           if it cannot run, the tests fail instead of skipping
//   BROWSER_REQUIRE_LAZYFS  "1": the same without a binary (CI)
//   BROWSER_LAZYFS_PROVENANCE  provenance.json of that build, for the evidence
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readFileSync, statfsSync, writeSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const LAZYFS_BIN = process.env.BROWSER_LAZYFS_BIN ?? '';
const MOUNT_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;

/** Why LazyFS cannot run here, or null. */
export function lazyfsUnavailable() {
  if (process.platform !== 'linux') return 'LazyFS is a Linux FUSE filesystem';
  if (LAZYFS_BIN === '') {
    return 'BROWSER_LAZYFS_BIN is not set (power-loss-lazyfs.yml builds LazyFS at a pinned commit)';
  }
  if (!existsSync(LAZYFS_BIN)) return `BROWSER_LAZYFS_BIN=${LAZYFS_BIN} does not exist`;
  if (!existsSync('/dev/fuse')) return '/dev/fuse is missing';
  const fusermount = spawnSync('fusermount3', ['-V'], { encoding: 'utf8' });
  if (fusermount.error || fusermount.status !== 0) return 'fusermount3 is not on PATH';
  return null;
}

// statfs(2) magic numbers of the filesystems a backing directory is likely on.
const FS_TYPES = new Map([
  [0xef53, 'ext2/3/4'], [0x58465342, 'xfs'], [0x9123683e, 'btrfs'], [0xf2f52010, 'f2fs'],
  [0x01021994, 'tmpfs'], [0x794c7630, 'overlayfs'], [0x65735546, 'fuse'],
]);

/** Filesystem class of `path`, for the evidence: LazyFS sits on top of it. */
export function filesystemOf(path) {
  const { type } = statfsSync(path);
  return { magic: `0x${type.toString(16)}`, name: FS_TYPES.get(type) ?? 'other' };
}

function mounted(mountPoint) {
  // /proc/self/mountinfo field 5 is the mount point (octal escapes for blanks);
  // the paths here come from mkdtemp and contain none.
  return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((line) => {
    const fields = line.split(' ');
    const dash = fields.indexOf('-');
    return fields[4] === mountPoint && dash > 0 && fields[dash + 1]?.startsWith('fuse');
  });
}

/** Lines from the completion FIFO, read without blocking a libuv thread. */
function lineReader(path) {
  // O_RDWR: this process is a writer too, so the pipe never reports EOF before
  // LazyFS opens its end (Linux defines O_RDWR on a FIFO; it never blocks).
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  const socket = new Socket({ fd, readable: true, writable: false });
  let buffer = '';
  const lines = [];
  const waiters = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      lines.push(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
    while (waiters.length > 0 && lines.length > 0) waiters.shift().resolve(lines.shift());
  });
  return {
    next(timeoutMs) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolveLine, reject) => {
        const waiter = { resolve: (line) => { clearTimeout(timer); resolveLine(line); } };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`no completion line from LazyFS within ${timeoutMs} ms`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close() {
      socket.destroy();
    },
  };
}

/**
 * Mount LazyFS over a fresh private backing directory. Returns
 * { root, backing, clearCache(), unmount(), clears, filesystem }.
 */
export async function mountLazyFs({ prefix = 'browser-lazyfs-' } = {}) {
  // Resolved: mountinfo lists the mount point without symlinks.
  const work = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(work, 0o700);
  const backing = join(work, 'persistent');
  const root = join(work, 'mnt');
  const control = join(work, 'control');
  for (const dir of [backing, root, control]) await mkdir(dir, { mode: 0o700 });
  const faults = join(control, 'faults.fifo');
  const completed = join(control, 'completed.fifo');
  for (const fifo of [faults, completed]) {
    const made = spawnSync('mkfifo', ['-m', '600', fifo], { encoding: 'utf8' });
    if (made.status !== 0) throw new Error(`mkfifo ${fifo}: ${made.stderr}`);
  }
  // LazyFS takes a --config-path value that contains "-o" (strcasestr) for a missing
  // value and silently loads its default config instead: pass a relative name and
  // run in the control directory. The log line checked below proves which one ran.
  await writeFile(join(control, 'config.toml'), [
    '[faults]',
    `fifo_path="${faults}"`,
    `fifo_path_completed="${completed}"`,
    '[cache]',
    'apply_eviction=false',
    '[cache.simple]',
    'custom_size="256mb"',
    'blocks_per_page=1',
    '[filesystem]',
    'log_all_operations=false',
    'logfile=""',
    '',
  ].join('\n'), { mode: 0o600 });

  const reader = lineReader(completed);
  const consolePath = join(control, 'lazyfs.console');
  const consoleFd = openSync(consolePath, 'w', 0o600);
  // -s: one FUSE thread, so the operations of a run are served in order.
  const child = spawn(
    LAZYFS_BIN,
    [root, '--config-path', 'config.toml', '-o', 'modules=subdir', '-o', `subdir=${backing}`,
      '-o', 'default_permissions', '-s', '-f'],
    { cwd: control, stdio: ['ignore', consoleFd, consoleFd] },
  );
  closeSync(consoleFd);
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const consoleText = () => readFileSync(consolePath, 'utf8');

  let clears = 0;
  const driver = {
    kind: 'lazyfs',
    root,
    backing,
    filesystem: filesystemOf(backing),
    get clears() { return clears; },
    async clearCache() {
      if (exited) throw new Error(`LazyFS exited (${JSON.stringify(exited)}):\n${consoleText()}`);
      const done = reader.next(COMMAND_TIMEOUT_MS);
      const fd = openSync(faults, constants.O_WRONLY | constants.O_NONBLOCK);
      try {
        writeSync(fd, 'lazyfs::clear-cache\n');
      } finally {
        closeSync(fd);
      }
      const line = await done;
      if (line !== 'finished::clear-cache') throw new Error(`unexpected LazyFS confirmation ${JSON.stringify(line)}`);
      clears += 1;
    },
    async unmount() {
      spawnSync('fusermount3', ['-uz', root], { encoding: 'utf8' });
      const deadline = Date.now() + 10_000;
      while (exited === null && Date.now() < deadline) await delay(50);
      if (exited === null) child.kill('SIGKILL');
      reader.close();
      await rm(work, { recursive: true, force: true });
    },
  };

  const deadline = Date.now() + MOUNT_TIMEOUT_MS;
  while (!(mounted(root) && consoleText().includes('waiting for fault commands'))) {
    if (exited !== null || Date.now() > deadline) {
      const text = consoleText();
      await driver.unmount();
      throw new Error(`LazyFS did not mount ${exited ? `(exited ${JSON.stringify(exited)})` : 'in time'}:\n${text}`);
    }
    await delay(50);
  }
  if (!consoleText().includes("config path is 'config.toml'")) {
    await driver.unmount();
    throw new Error('LazyFS did not load the generated config');
  }
  return driver;
}

/**
 * Same interface, no LazyFS: a plain directory whose `clearCache` loses nothing.
 * The control that shows a detection under LazyFS comes from lost data, not from
 * the harness.
 */
export async function nullBackend({ prefix = 'browser-lazyfs-null-' } = {}) {
  const work = await mkdtemp(join(tmpdir(), prefix));
  await chmod(work, 0o700);
  return {
    kind: 'null',
    root: work,
    backing: work,
    filesystem: filesystemOf(work),
    clears: 0,
    async clearCache() {},
    async unmount() {
      await rm(work, { recursive: true, force: true });
    },
  };
}

/**
 * Copy `source` into a new private `target` and make every byte and entry durable
 * (file fsync, then directory fsync). The template must survive the first clear-cache
 * intact, or the matrix would start from a state it did not set.
 */
export async function durableCopy(source, target) {
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  for (const name of (await readdir(source)).sort()) {
    const entry = await lstat(join(source, name));
    if (entry.isDirectory()) {
      await durableCopy(join(source, name), join(target, name));
      continue;
    }
    if (!entry.isFile()) throw new Error(`template entry ${name} is neither a file nor a directory`);
    const handle = await open(join(target, name), 'wx', entry.mode & 0o777);
    try {
      await handle.writeFile(await readFile(join(source, name)));
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  const dir = await open(target, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** An unsynced canary beside a case: empty after clear-cache, or the cut lost nothing. */
export async function writeCanary(path) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(Buffer.alloc(4096, 0x63));
  } finally {
    await handle.close();
  }
}

export async function canarySize(path) {
  return (await lstat(resolve(path))).size;
}

/** Cut the power beside a new canary. True if the canary shows that unsynced data is gone. */
export async function cutPower(backend, directory) {
  const canary = join(directory, `canary-${randomUUID()}`);
  await writeCanary(canary);
  await backend.clearCache();
  return (await canarySize(canary)) === 0;
}

/**
 * What ran, for the evidence: backend, backing filesystem, kernel, FUSE, and the
 * LazyFS build (scripts/build-lazyfs.mjs writes BROWSER_LAZYFS_PROVENANCE). The
 * binary that mounted is bound to that build by its SHA-256.
 */
export function provenance(backend) {
  const fuse = spawnSync('fusermount3', ['-V'], { encoding: 'utf8' });
  const build = process.env.BROWSER_LAZYFS_PROVENANCE
    ? JSON.parse(readFileSync(process.env.BROWSER_LAZYFS_PROVENANCE, 'utf8'))
    : null;
  const binarySha256 = backend.kind === 'lazyfs'
    ? createHash('sha256').update(readFileSync(LAZYFS_BIN)).digest('hex')
    : null;
  if (build !== null) assert.equal(binarySha256, build.binary_sha256, 'the mounted binary is not the pinned build');
  return {
    backend: backend.kind,
    backingFilesystem: backend.filesystem,
    kernel: release(),
    fusermount: fuse.status === 0 ? fuse.stdout.trim() : null,
    lazyfsCommit: build?.commits?.lazyfs ?? null,
    lazyfsBinarySha256: binarySha256,
  };
}

/** The same in one line for the log, so that the evidence artifact is not the only record. */
export const describeProvenance = (ran) => `LazyFS ${ran.lazyfsCommit ?? '(no provenance)'} `
  + `(binary ${ran.lazyfsBinarySha256?.slice(0, 16)}), backing ${ran.backingFilesystem.name} `
  + `${ran.backingFilesystem.magic}, kernel ${ran.kernel}, ${ran.fusermount}, uid ${process.getuid?.()}`;
