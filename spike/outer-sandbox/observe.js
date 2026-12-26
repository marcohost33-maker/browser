// What the kernel says about a running box, read from outside it. Nothing here asks the
// box, the browser or bubblewrap: every value comes from /proc and /sys/fs/cgroup of the
// supervisor.
import { readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The limit, in bytes, that means no core dump. Not 0: when the machine hands dumps to a
 * program, as Ubuntu and Fedora do, the kernel ignores every limit but this one
 * (fs/coredump.c). It is also too small for a file.
 */
export const CORE_LIMIT = 1;

const NAMESPACES = ['user', 'mnt', 'pid', 'net', 'ipc', 'uts', 'cgroup'];
export const DEVICE_NODES = Object.freeze(['null', 'zero', 'full', 'random', 'urandom', 'tty'].map((name) => `/dev/${name}`));
// The kernel rounds the size of a tmpfs up to a page, which is at most this large.
const LARGEST_PAGE = 65_536;

export function parseMounts(text) {
  return text.trim().split('\n').map((line) => {
    const fields = line.split(' ');
    const [type, , options] = fields.slice(fields.indexOf('-') + 1);
    // Spaces, tabs, newlines and backslashes are octal escapes.
    const target = fields[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    const size = /(?:^|,)size=(\d+)k(?:,|$)/.exec(options)?.[1];
    const flags = fields[5].split(',');
    return {
      target, type, writable: !flags.includes('ro'), nosuid: flags.includes('nosuid'), nodev: flags.includes('nodev'),
      ...(size && { bytes: Number(size) * 1024 }),
    };
  });
}

/** /proc/<pid>/limits: {name: [soft, hard]}. */
export function parseLimits(text) {
  return Object.fromEntries([...text.matchAll(/^(Max [a-z ]+?) {2,}(\S+) +(\S+)/gm)].map(([, name, soft, hard]) => [name, [soft, hard]]));
}

/** /proc/<pid>/net/snmp: a line of names and a line of values for each protocol. */
export function parseCounters(text) {
  const counters = {};
  const lines = text.trim().split('\n').map((line) => line.split(/:?\s+/));
  for (let index = 0; index < lines.length; index += 2) {
    const [protocol, ...names] = lines[index];
    counters[protocol] = Object.fromEntries(names.map((name, at) => [name, Number(lines[index + 1][at + 1])]));
  }
  return counters;
}

export function parseStatus(text) {
  const field = (name) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(text)?.[1] ?? '';
  const numbers = (name) => (field(name).match(/\d+/g) ?? []).map(Number);
  return {
    name: field('Name'),
    parent: Number(field('PPid')),
    uids: numbers('Uid'),
    gids: numbers('Gid'),
    groups: numbers('Groups'),
    noNewPrivileges: field('NoNewPrivs') === '1',
    filters: Number(field('Seccomp_filters') || 0),
    capabilities: BigInt(`0x${field('CapEff') || '0'}`) | BigInt(`0x${field('CapBnd') || '0'}`),
  };
}

const read = (...parts) => readFileSync(path.join(...parts.map(String)), 'utf8');

export function namespacesOf(pid) {
  return Object.fromEntries(NAMESPACES.map((name) => [name, readlinkSync(`/proc/${pid}/ns/${name}`)]));
}

/**
 * Of all `processes` ({pid, parent}) the one with the number `root`, first, and everything
 * below it. Not by number: when the kernel starts again at the low ones, a child has a
 * lower number than its parent.
 */
export function familyOf(processes, root) {
  const children = Map.groupBy(processes, ({ parent }) => parent);
  const family = processes.filter(({ pid }) => pid === root);
  // The program decides how long a chain of processes is, so without recursion. The list
  // is not of one moment, so a number may come up twice.
  const seen = new Set([root]);
  for (const pid of seen) {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      family.push(child);
    }
  }
  return family;
}

// The start time tells a process from a later one that got the same number.
function lifeOf(pid) {
  const [state, ...fields] = read('/proc', pid, 'stat').replace(/^.*\) /s, '').split(' ');
  return { ended: state === 'Z' || state === 'X', started: fields[18] };
}

/** {uid, gid, groups} of a process, as the box shall have it too. */
export function accountOf(pid) {
  const { uids: [uid], gids: [gid], groups } = parseStatus(read('/proc', pid, 'status'));
  return { uid, gid, groups };
}

/** What tells this process from every other one, before and after it. */
export const identify = (pid) => ({ pid, started: lifeOf(pid).started });

const isGone = (error) => ['ENOENT', 'ESRCH'].includes(error.code);

/** Is this process, {pid, started}, still running? */
export function isRunning({ pid, started }) {
  try {
    const now = lifeOf(pid);
    return now.started === started && !now.ended;
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}

/** The process and its family, read now. A process may end while it is being read. */
export function runningBelow(root) {
  const all = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const { started } = lifeOf(entry);
      all.push({ pid: Number(entry), started, ...parseStatus(read('/proc', entry, 'status')) });
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
  return familyOf(all, root);
}

/** The same with the namespaces of each process. */
export function processesBelow(root, readNamespaces = namespacesOf) {
  return runningBelow(root).flatMap((entry) => {
    try {
      return [{ ...entry, namespaces: readNamespaces(entry.pid) }];
    } catch (error) {
      // For a process that has just ended the kernel says EACCES as well (fs/proc/
      // namespaces.c). For a running one that is an answer nobody may overlook.
      if (!isGone(error) && !(error.code === 'EACCES' && !isRunning(entry))) throw error;
      return [];
    }
  });
}

// Bits of `flags` in /proc/<pid>/fdinfo, the same on x64 and arm64.
const O_CLOEXEC = 0o2000000;

/** Which descriptors of a process a program it starts would get: [{number, target}]. */
export function inheritedDescriptors(pid) {
  return readdirSync(`/proc/${pid}/fd`).flatMap((number) => {
    try {
      const flags = parseInt(/^flags:\s*(\d+)$/m.exec(read('/proc', pid, 'fdinfo', number))[1], 8);
      return flags & O_CLOEXEC ? [] : [{ number: Number(number), target: readlinkSync(`/proc/${pid}/fd/${number}`) }];
    } catch (error) {
      if (!isGone(error)) throw error;
      return [];
    }
  });
}

/** The limits and the usage of the process's control group; null without cgroup v2. */
export function readControlGroup(pid) {
  const group = /^0::(\/.+)$/m.exec(read('/proc', pid, 'cgroup'))?.[1];
  if (!group) return null;
  const file = (name) => {
    try {
      return read('/sys/fs/cgroup', group, name).trim();
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  return {
    group,
    memoryMax: file('memory.max'),
    swapMax: file('memory.swap.max'),
    endsTogether: file('memory.oom.group'),
    tasksMax: file('pids.max'),
    cpuMax: file('cpu.max'),
    tasksPeak: Number(file('pids.peak')),
    refusedTasks: Number(/^max (\d+)$/m.exec(file('pids.events'))?.[1]),
  };
}

/** Which files or folders these are, whatever path leads to them: {name: identity}. */
export const identitiesOf = (names, locate = (name) => name) => Object.fromEntries(names.map((name) => {
  const { dev, ino } = statSync(locate(name), { bigint: true });
  return [name, `${dev}:${ino}`];
}));

/** A path of the box as the supervisor can open it. */
export const insideBox = (initPid, target) => path.join('/proc', String(initPid), 'root', target);

/** `shared`: the paths of the host that the box is meant to show. */
export function observeBox(initPid, shared) {
  const net = (name) => {
    try {
      return read('/proc', initPid, 'net', name).trim().split('\n');
    } catch (error) {
      // A kernel without IPv6 has no table for it.
      if (error.code === 'ENOENT' && name === 'ipv6_route') return [];
      throw error;
    }
  };
  return {
    processes: processesBelow(initPid),
    mounts: parseMounts(read('/proc', initPid, 'mountinfo')),
    interfaces: net('dev').slice(2).map((line) => line.split(':')[0].trim()),
    // Routes over the loopback interface lead back into the box.
    routes: [
      ...net('route').slice(1).map((line) => line.split('\t')[0]),
      ...net('ipv6_route').filter(Boolean).map((line) => line.trim().split(/\s+/).at(-1)),
    ].filter((name) => name !== 'lo'),
    counters: parseCounters(read('/proc', initPid, 'net', 'snmp')),
    controlGroup: readControlGroup(initPid),
    limits: parseLimits(read('/proc', initPid, 'limits')),
    identities: identitiesOf(shared, (target) => insideBox(initPid, target)),
    corePattern: read('/proc/sys/kernel/core_pattern'),
    descriptors: inheritedDescriptors(initPid),
  };
}

/** The box gets a root folder of its own, and making it read-only is the last step. */
export const isComplete = ({ mounts }) => mounts
  .some(({ target, type, writable }) => target === '/' && type === 'tmpfs' && !writable);

/**
 * Everything that keeps an observation from being the box that was asked for.
 * `expected`: {hostNamespaces, account: {uid, gid, groups}, cgroup, network, openFiles,
 * descriptors, mounts, identities, filtered}. `descriptors` is how many the box is given;
 * `mounts` is as planBox() returns them ({target: {type?, writable?, bytes?}});
 * `identities` are taken from the host before the start: a file replaced later is no defect.
 */
export function problemsOf(observation, expected) {
  const problems = [];
  const { processes, mounts, interfaces, routes, controlGroup, limits, identities, corePattern, descriptors } = observation;
  const shared = expected.network === 'host';

  if (processes.length === 0) problems.push('no process of the box was found');
  const { uid, gid, groups } = expected.account;
  for (const { pid, name, uids, gids, groups: others, namespaces, noNewPrivileges, filters } of processes) {
    const about = `${name} (${pid})`;
    for (const kind of NAMESPACES) {
      if (kind === 'net' && shared) continue;
      if (namespaces[kind] === expected.hostNamespaces[kind]) problems.push(`${about} is in the ${kind} namespace of the host`);
    }
    if (uids.some((id) => id !== uid)) problems.push(`${about} runs as ${uids.join('/')} instead of ${uid}`);
    if (gids.some((id) => id !== gid)) problems.push(`${about} runs in group ${gids.join('/')} instead of ${gid}`);
    if (others.join() !== groups.join()) problems.push(`${about} has the further groups ${others.join('/') || 'none'} instead of ${groups.join('/') || 'none'}`);
    if (!noNewPrivileges) problems.push(`${about} can gain privileges`);
    if (expected.filtered && filters < 1) problems.push(`${about} has no system call filter`);
  }
  // Only the first: the browser's own sandbox gives processes capabilities in namespaces
  // of their own.
  if (processes[0]?.capabilities) problems.push('the first process of the box has capabilities');

  if (!shared) {
    if (interfaces.join() !== 'lo') problems.push(`network interfaces: ${interfaces.join(', ') || 'none'}`);
    if (routes.length > 0) problems.push(`routes over ${routes.join(', ')}`);
  }

  // What the supervisor itself was started with, a lock file for example, would go through
  // every mount: an open folder leads to the host. bubblewrap holds its own /proc until
  // just before the start.
  for (const { number, target } of descriptors) {
    if (number >= expected.descriptors && target !== '/proc') problems.push(`the program would get descriptor ${number} (${target})`);
  }

  // Exactly the mounts that were asked for, each once: one more may show anything.
  const missing = new Set(Object.keys(expected.mounts));
  for (const { target, type, writable, nosuid, nodev, bytes } of mounts) {
    const wanted = Object.hasOwn(expected.mounts, target) ? expected.mounts[target] : undefined;
    if (!wanted) problems.push(`${target} (${type}) was not asked for`);
    else if (!missing.delete(target)) problems.push(`${target} is mounted more than once`);
    else if (wanted.type && type !== wanted.type) problems.push(`${target} is ${type} instead of ${wanted.type}`);
    if (writable && !wanted?.writable) problems.push(`${target} (${type}) is writable`);
    if (!nosuid) problems.push(`${target} (${type}) honours setuid files`);
    // Where the box has its few devices, this flag is missing.
    if (!nodev && !['devtmpfs', 'devpts'].includes(type)) problems.push(`${target} (${type}) opens devices`);
    if (wanted?.bytes && !(bytes < wanted.bytes + LARGEST_PAGE)) {
      problems.push(`${target} holds ${bytes ?? 'any number of'} bytes instead of ${wanted.bytes}`);
    }
  }
  if (missing.size > 0) problems.push(`not mounted: ${[...missing].join(', ')}`);
  for (const [target, wanted] of Object.entries(expected.identities)) {
    if (identities[target] !== wanted) problems.push(`${target} is not the one of the host`);
  }
  if (!isComplete(observation)) problems.push('the root folder is not the read-only one of the box');

  const files = String(expected.openFiles);
  if (limits['Max open files']?.join() !== [files, files].join()) {
    problems.push(`the open files limit is ${limits['Max open files']?.join('/') ?? 'missing'} instead of ${files}`);
  }
  // A core dump would hand the memory of the browser to the host. No limit stops one that
  // the kernel sends to a socket.
  if (limits['Max core file size']?.join() !== `${CORE_LIMIT},${CORE_LIMIT}` || corePattern.startsWith('@')) {
    problems.push('core dumps are possible');
  }

  if (expected.cgroup) {
    const { memoryBytes, tasks, cpuPercent } = expected.cgroup;
    const [quota, period] = (controlGroup?.cpuMax ?? '').split(' ').map(Number);
    const wanted = [
      ['memory', controlGroup?.memoryMax, String(memoryBytes)],
      ['swap', controlGroup?.swapMax, '0'],
      ['out-of-memory group', controlGroup?.endsTogether, '1'],
      ['tasks', controlGroup?.tasksMax, String(tasks)],
      ['cpu', String((quota * 100) / period), String(cpuPercent)],
    ];
    for (const [name, actual, value] of wanted) {
      if (actual !== value) problems.push(`the ${name} limit is ${actual ?? 'missing'} instead of ${value}`);
    }
  }
  return problems;
}
