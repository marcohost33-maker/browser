// What the kernel says about a running box, read from outside it. Nothing here asks the
// box, the browser or bubblewrap: every value comes from /proc and /sys/fs/cgroup of the
// supervisor.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';

const NAMESPACES = ['user', 'mnt', 'pid', 'net', 'ipc', 'uts', 'cgroup'];
// File systems that live in memory or show kernel objects; no byte written there
// outlives the box.
const VOLATILE = new Set(['tmpfs', 'proc', 'devpts']);
const DEVICE_NODES = new Set(['null', 'zero', 'full', 'random', 'urandom', 'tty'].map((name) => `/dev/${name}`));

export function parseMounts(text) {
  return text.trim().split('\n').map((line) => {
    const fields = line.split(' ');
    const [type] = fields.slice(fields.indexOf('-') + 1);
    // Spaces, tabs, newlines and backslashes are octal escapes.
    const target = fields[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    return { target, type, writable: !fields[5].split(',').includes('ro') };
  });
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
  const field = (name) => new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(text)?.[1] ?? '';
  return {
    name: field('Name'),
    parent: Number(field('PPid')),
    uids: field('Uid').split(/\s+/).map(Number),
    noNewPrivileges: field('NoNewPrivs') === '1',
    filters: Number(field('Seccomp_filters') || 0),
    capabilities: BigInt(`0x${field('CapEff') || '0'}`) | BigInt(`0x${field('CapBnd') || '0'}`),
  };
}

const read = (...parts) => readFileSync(path.join(...parts.map(String)), 'utf8');

export function namespacesOf(pid) {
  return Object.fromEntries(NAMESPACES.map((name) => [name, readlinkSync(`/proc/${pid}/ns/${name}`)]));
}

/** The process and everything below it. A process may end while it is being read. */
export function processesBelow(root) {
  const all = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // The start time tells a process from a later one that got the same number.
      const started = read('/proc', entry, 'stat').replace(/^.*\) /s, '').split(' ')[19];
      all.set(Number(entry), { pid: Number(entry), started, ...parseStatus(read('/proc', entry, 'status')) });
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  const belongs = (pid) => pid === root || (all.has(pid) && belongs(all.get(pid).parent));
  return [...all.values()].filter(({ pid }) => belongs(pid)).flatMap((entry) => {
    try {
      return [{ ...entry, namespaces: namespacesOf(entry.pid) }];
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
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
  const events = (name) => Object.fromEntries((file(name) ?? '').split('\n').filter(Boolean)
    .map((line) => line.split(' ')).map(([key, value]) => [key, Number(value)]));
  return {
    group,
    memoryMax: file('memory.max'),
    swapMax: file('memory.swap.max'),
    tasksMax: file('pids.max'),
    cpuMax: file('cpu.max'),
    memoryPeak: Number(file('memory.peak')),
    tasksPeak: Number(file('pids.peak')),
    memoryEvents: events('memory.events'),
    tasksEvents: events('pids.events'),
  };
}

export function observeBox(initPid) {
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
  };
}

/** The box gets a root folder of its own, and making it read-only is the last step. */
export const isComplete = ({ mounts }) => mounts
  .some(({ target, type, writable }) => target === '/' && type === 'tmpfs' && !writable);

/**
 * Everything that keeps an observation from being the box that was asked for.
 * `expected`: {hostNamespaces, uid, cgroup, network, filtered}.
 */
export function problemsOf(observation, expected) {
  const problems = [];
  const { processes, mounts, interfaces, routes, controlGroup } = observation;
  const shared = expected.network === 'host';

  if (processes.length === 0) problems.push('no process of the box was found');
  for (const { pid, name, uids, namespaces, noNewPrivileges, filters } of processes) {
    const about = `${name} (${pid})`;
    for (const kind of NAMESPACES) {
      if (kind === 'net' && shared) continue;
      if (namespaces[kind] === expected.hostNamespaces[kind]) problems.push(`${about} is in the ${kind} namespace of the host`);
    }
    if (uids.some((uid) => uid !== expected.uid)) problems.push(`${about} runs as ${uids.join('/')} instead of ${expected.uid}`);
    if (!noNewPrivileges) problems.push(`${about} can gain privileges`);
    if (expected.filtered && filters < 1) problems.push(`${about} has no system call filter`);
  }
  // The browser's own sandbox gives processes capabilities in namespaces of their own.
  if (processes[0]?.capabilities) problems.push('the first process of the box has capabilities');

  if (!shared) {
    if (interfaces.join() !== 'lo') problems.push(`network interfaces: ${interfaces.join(', ') || 'none'}`);
    if (routes.length > 0) problems.push(`routes over ${routes.join(', ')}`);
  }

  for (const { target, type, writable } of mounts) {
    if (writable && !VOLATILE.has(type) && !(type === 'devtmpfs' && DEVICE_NODES.has(target))) {
      problems.push(`${target} (${type}) is writable`);
    }
  }
  if (!isComplete(observation)) problems.push('the root folder is not the read-only one of the box');

  if (expected.cgroup) {
    const { memoryBytes, tasks, cpuPercent } = expected.cgroup;
    const [quota, period] = (controlGroup?.cpuMax ?? '').split(' ').map(Number);
    const limits = [
      ['memory', controlGroup?.memoryMax, String(memoryBytes)],
      ['swap', controlGroup?.swapMax, '0'],
      ['tasks', controlGroup?.tasksMax, String(tasks)],
      ['cpu', String((quota * 100) / period), String(cpuPercent)],
    ];
    for (const [name, actual, wanted] of limits) {
      if (actual !== wanted) problems.push(`the ${name} limit is ${actual ?? 'missing'} instead of ${wanted}`);
    }
  }
  return problems;
}
