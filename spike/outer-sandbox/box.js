// The outer box: a program without network, without a writable file of the host and
// with limits, built by an ordinary account with bubblewrap (README.md).
//
// The box is complete before the program starts. bubblewrap reads the system call filter
// last, after it has made every namespace and mount. The supervisor holds the filter back
// until it has checked from outside what the kernel says (observe.js). Without a filter
// there is no start, so this gate also stays shut when the supervisor dies. bubblewrap's
// own gate, --block-fd, does not: it takes the end of the file for the signal to go on.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
// The plan is for Linux, also where only its tests run.
import { posix as path } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  accountOf, CORE_LIMIT, DEVICE_NODES, identify, identitiesOf, inheritedDescriptors, insideBox, isComplete, isRunning,
  namespacesOf, observeBox, problemsOf,
} from './observe.js';
import { filterBytes } from './syscall-filter.js';

export const PACKAGE_FOLDER = '/package';
/** The program finds its two extra channels here, as Chromium's pipe expects them. */
export const CHANNELS = Object.freeze({ toProgram: 3, fromProgram: 4 });
const STATUS = 5;
const FILTER = 6;
const FIRST_RESOURCE = 7;
// What bubblewrap opens for itself, on top of one descriptor for each resource.
const SETUP_FILES = 32;

const SETUP_SECONDS = 10;
const SETTLE_MS = 500;
const CLEANUP_MS = 10_000;
// A timer of Node takes no more: beyond it, it fires at once.
const MAX_SECONDS = Math.floor((2 ** 31 - 1) / 1000);
const INNER_ID = '1000';
// Used only when the supervisor itself is the superuser: the box never is.
const NOBODY = 65534;
// What bubblewrap accepts ("Exceeded maximum number of arguments"), its own name included.
const MAX_ARGUMENTS = 9000;
const SYSTEM_FILES = ['/etc/ld.so.cache', '/etc/fonts']; // shared if the host has them
const SCRATCH = ['/dev/shm', '/tmp'];
const WITHOUT_DESCRIPTORS = fileURLToPath(new URL('./without-descriptors.sh', import.meta.url));

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isCount = (value) => Number.isSafeInteger(value) && value > 0;
const check = (condition, message) => { if (!condition) throw new TypeError(message); };

function checkedResources(resources) {
  const seen = new Set();
  return resources.map(({ path: name, bytes, sha256 }) => {
    check(typeof name === 'string' && /^[\w.-]+(\/[\w.-]+)*$/.test(name) && !name.split('/').some((part) => /^\.+$/.test(part)),
      `not a plain relative resource path: ${JSON.stringify(name)}`);
    check(!seen.has(name), `resource listed twice: ${name}`);
    seen.add(name);
    // A copy, so that the bytes that were checked are the bytes that are mounted.
    const copy = Buffer.from(bytes);
    check(sha256Of(copy) === sha256, `digest mismatch: ${name}`);
    return { target: `${PACKAGE_FOLDER}/${name}`, bytes: copy, sha256 };
  });
}

/** The command line and the bytes for its descriptors. Starts nothing. */
export function planBox({
  program,
  args = [],
  readOnlyFolders = [],
  resources = [],
  // 'host' exists for the positive control of a test: the same box, but with network.
  network = 'none',
  limits,
  superuser = process.getuid() === 0,
  arch = process.arch,
}) {
  check(path.isAbsolute(program ?? ''), 'program must be an absolute path');
  check(['none', 'host'].includes(network), `unknown network: ${network}`);
  const { seconds, setupSeconds = SETUP_SECONDS, openFiles, scratchBytes, cgroup } = limits ?? {};
  check([seconds, setupSeconds, openFiles, scratchBytes].every(isCount), 'limits need seconds, openFiles and scratchBytes');
  check(Math.max(seconds, setupSeconds) <= MAX_SECONDS, `limits.seconds is more than ${MAX_SECONDS}`);
  // `null` has to be said: a box without these limits is a choice, not an oversight.
  check(cgroup === null || [cgroup?.memoryBytes, cgroup?.tasks, cgroup?.cpuPercent].every(isCount),
    'limits.cgroup needs memoryBytes, tasks and cpuPercent, or null for none');
  // A read-only mount does not keep a program from connecting to a socket file in it, so
  // folders with sockets of the host, such as /run, must stay out. Programs live in /opt.
  for (const folder of readOnlyFolders) {
    check(/^\/opt\/./.test(folder) && path.resolve(folder) === folder, `not a folder below /opt: ${folder}`);
    // A mount point inside a shared folder is where a link in that folder can lead the
    // setup astray: CVE-2026-87766, open in bubblewrap before 0.12.0.
    check(!readOnlyFolders.some((other) => folder.startsWith(`${other}/`)), `lies in another shared folder: ${folder}`);
  }
  const files = checkedResources(resources);
  check(openFiles >= FIRST_RESOURCE + files.length + SETUP_FILES,
    `limits.openFiles is too low to hand in ${files.length} resources: ${openFiles}`);

  const scope = cgroup === null ? [] : [
    'systemd-run', ...(superuser ? [] : ['--user']), '--scope', '--quiet', '--collect',
    `--property=MemoryMax=${cgroup.memoryBytes}`,
    '--property=MemorySwapMax=0',
    // Out of memory ends the whole box at once. The default depends on the machine, and
    // the kernel alone would pick one process and leave the rest running.
    '--property=OOMPolicy=kill',
    `--property=TasksMax=${cgroup.tasks}`,
    `--property=CPUQuota=${cgroup.cpuPercent}%`,
    // Still ends the box when the supervisor is stuck. This clock starts before the setup
    // and the one of the supervisor after it.
    `--property=RuntimeMaxSec=${setupSeconds + seconds + 5}`,
    '--',
  ];
  const account = superuser ? ['setpriv', `--reuid=${NOBODY}`, `--regid=${NOBODY}`, '--clear-groups', '--'] : [];
  const shared = ['/usr', ...SYSTEM_FILES.filter((name) => existsSync(name)), ...readOnlyFolders];

  const bubblewrap = [
    'bwrap',
    '--unshare-user', '--uid', INNER_ID, '--gid', INNER_ID,
    '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup',
    ...(network === 'none' ? ['--unshare-net'] : []),
    '--hostname', 'box', '--chdir', '/tmp', '--die-with-parent', '--new-session',
    '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin', '--setenv', 'LANG', 'C.UTF-8',
    ...shared.flatMap((name) => ['--ro-bind', name, name]),
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...files.flatMap(({ target }, index) => ['--ro-bind-data', String(FIRST_RESOURCE + index), target]),
    '--proc', '/proc', '--dev', '/dev',
    ...SCRATCH.flatMap((folder) => ['--size', String(scratchBytes), '--tmpfs', folder]),
    '--remount-ro', '/dev', '--remount-ro', '/',
    '--json-status-fd', String(STATUS), '--seccomp', String(FILTER),
    '--', program, ...args,
  ];
  check(bubblewrap.length <= MAX_ARGUMENTS,
    `too many resources or arguments: ${bubblewrap.length} words for bubblewrap, which takes ${MAX_ARGUMENTS}`);

  const mounts = {
    '/': { type: 'tmpfs' },
    ...Object.fromEntries(shared.map((name) => [name, {}])),
    ...Object.fromEntries(files.map(({ target }) => [target, { type: 'tmpfs' }])),
    // Written to, these show or change what belongs to the kernel, or keep nothing.
    '/proc': { type: 'proc', writable: true },
    '/dev': { type: 'tmpfs' },
    ...Object.fromEntries(DEVICE_NODES.map((name) => [name, { type: 'devtmpfs', writable: true }])),
    '/dev/pts': { type: 'devpts', writable: true },
    ...Object.fromEntries(SCRATCH.map((folder) => [folder, { type: 'tmpfs', writable: true, bytes: scratchBytes }])),
  };
  return {
    argv: [...scope, ...account, 'prlimit', `--nofile=${openFiles}:${openFiles}`, `--core=${CORE_LIMIT}:${CORE_LIMIT}`, '--', ...bubblewrap],
    filter: filterBytes(arch),
    resources: files,
    // What has to be the very same in the box as on the host.
    same: [...shared, ...DEVICE_NODES],
    mounts,
    account: superuser ? { uid: NOBODY, gid: NOBODY, groups: [] } : null, // null: the one of the supervisor
  };
}

/**
 * Build the box, check it and start the program in it. Rejects, with nothing left
 * running, if the kernel does not confirm the box within the setup time.
 */
export async function openBox(options) {
  const { argv, filter, resources, same, mounts, account } = planBox(options);
  const { cgroup, seconds, setupSeconds = SETUP_SECONDS, openFiles } = options.limits;
  // Node keeps its own descriptors to itself, but not every one it was started with: a lock
  // file on 200, for example, would go to the program, and an open folder leads past every
  // mount. They are closed on the way and not here, where somebody may need them.
  const inherited = inheritedDescriptors('self').map(({ number }) => String(number));
  const command = inherited.length > 0 ? ['bash', WITHOUT_DESCRIPTORS, ...inherited, '--', ...argv] : argv;
  const expected = {
    hostNamespaces: namespacesOf('self'),
    identities: identitiesOf(same),
    network: options.network ?? 'none',
    descriptors: FIRST_RESOURCE,
    account: account ?? accountOf('self'),
    cgroup, openFiles, mounts,
  };
  const child = spawn(command[0], command.slice(1), {
    stdio: ['ignore', 'pipe', 'pipe', ...Array(FIRST_RESOURCE - 3 + resources.length).fill('pipe')],
    // Nothing else of ours, no token for example: --clearenv only empties the environment
    // of the program, and the program can read that of bubblewrap in /proc/1/environ.
    // systemd-run --user finds the manager of the account in XDG_RUNTIME_DIR; a service
    // has no login session that would have set it.
    env: {
      PATH: process.env.PATH,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`,
    },
  });
  // Without descriptors left, Node returns a child that has no streams.
  const failed = new Promise((resolve) => { child.once('error', resolve); });
  if (!child.stdio) throw new Error(`no box: ${(await failed).message}`);
  const output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) {
    child[name].on('data', (chunk) => { output[name] = (output[name] + chunk).slice(-16_384); });
  }
  // The box may end at any moment; what is still being written to it is then void.
  for (const stream of child.stdio) stream?.on('error', () => {});
  resources.forEach(({ bytes }, index) => child.stdio[FIRST_RESOURCE + index].end(bytes));

  let status = '';
  child.stdio[STATUS].on('data', (chunk) => { status += chunk; });
  let timedOut = false;
  const drained = Promise.all([child.stdout, child.stderr].map((stream) => new Promise((resolve) => {
    stream.once('close', resolve);
  })));
  // Not `close`: that also waits until somebody has read the program's own channels.
  const ended = new Promise((resolve) => {
    failed.then((error) => resolve({ code: null, signal: null, failure: error.message }));
    child.once('exit', (code, signal) => drained.then(() => resolve({ code, signal })));
  }).then((how) => ({ ...how, timedOut, ...output }));
  let over = false;
  ended.then(() => { over = true; });

  let init;
  // bubblewrap dies with its parent and takes the first process of the box along, and the
  // kernel lets that one go only after everything else in the box, whatever detached
  // itself. Only in the moment between the gate and its first instruction does the first
  // process not yet hang on its parent.
  async function end(deadline) {
    // Before anything that can fail, such as a look at /proc without descriptors left.
    child.kill('SIGKILL');
    child.stdio[FILTER].destroy();
    for (;;) {
      let doubt = 'it is still running';
      try {
        if (!init) break;
        process.kill(init.pid, 0); // does it exist? This takes no descriptor
        if (!isRunning(init)) break;
        process.kill(init.pid, 'SIGKILL');
      } catch (error) {
        if (error.code === 'ESRCH') break; // ended in between
        doubt = error.message;
      }
      if (Date.now() > deadline) throw new Error(`the end of the box is not certain: ${doubt}`);
      await sleep(20);
    }
    // Only now: whoever is left holds the output open.
    return ended;
  }
  const stop = () => end(Date.now() + CLEANUP_MS);

  let problems = ['the box did not start'];
  let deadline = Date.now() + setupSeconds * 1000;
  let complete = false;
  while (!over && problems.length > 0 && Date.now() < deadline) {
    await sleep(5);
    if (!status.includes('\n')) continue;
    try {
      init ??= identify(JSON.parse(status.split('\n')[0])['child-pid']);
      const observation = observeBox(init.pid, same);
      problems = problemsOf(observation, expected);
      // After its last mount bubblewrap only gives up its capabilities. What is wrong
      // beyond that moment stays wrong.
      if (!complete && isComplete(observation)) {
        complete = true;
        deadline = Date.now() + SETTLE_MS;
      }
    } catch (error) {
      problems = [`the box cannot be observed: ${error.message}`];
    }
  }
  // What the program will read, and not only what was sent: a pipe can break halfway.
  if (!over && problems.length === 0) {
    try {
      problems = resources
        .filter(({ target, sha256 }) => sha256Of(readFileSync(insideBox(init.pid, target))) !== sha256)
        .map(({ target }) => `${target} has other bytes than were given`);
    } catch (error) {
      problems = [`the package cannot be read: ${error.message}`];
    }
  }
  const refuse = async () => {
    const { stderr, failure } = await stop();
    throw new Error(`no box: ${[...problems, failure, stderr.trim()].filter(Boolean).join('; ')}`);
  };
  if (over || problems.length > 0) await refuse();

  // Tries for as long as something is left: there is nobody it could report to.
  const timer = setTimeout(() => { timedOut = true; end(Infinity); }, seconds * 1000);
  ended.then(() => clearTimeout(timer));
  child.stdio[FILTER].end(filter);

  // Like the check before the start, but now the filter has to be in place as well.
  const problemsNow = () => problemsOf(observeBox(init.pid, same), { ...expected, filtered: true });
  deadline = Date.now() + SETTLE_MS;
  do {
    try {
      problems = problemsNow();
    } catch (error) {
      problems = [`the box cannot be observed: ${error.message}`];
    }
    if (problems.length > 0) await sleep(5);
  } while (!over && problems.length > 0 && Date.now() < deadline);
  // Nothing can be said any more about a program that has done its work by now.
  if (!over && problems.length > 0) await refuse();

  return {
    child,
    toProgram: child.stdio[CHANNELS.toProgram],
    fromProgram: child.stdio[CHANNELS.fromProgram],
    ended,
    observe: () => observeBox(init.pid, same),
    problems: problemsNow,
    stop,
  };
}
