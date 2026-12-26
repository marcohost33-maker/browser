// The judgement over a box, on kernel texts recorded from a running one. Whether the
// kernel shows a real box this way is the question of tests/e2e/outer-sandbox.e2e.test.js.
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  familyOf, identitiesOf, isComplete, parseCounters, parseLimits, parseMounts, parseStatus, problemsOf,
} from '../../spike/outer-sandbox/observe.js';

const MOUNTS = `94 57 0:48 /newroot / ro,nosuid,nodev,relatime - tmpfs tmpfs rw,uid=1001,gid=1001
95 94 254:0 /usr /usr ro,nosuid,nodev,relatime shared:1 master:2 - ext4 /dev/vda rw,discard
98 94 254:0 /opt/a\\040b /opt/a\\040b ro,nosuid,nodev,relatime - ext4 /dev/vda rw,discard
99 94 0:49 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw
100 94 0:50 / /dev ro,nosuid,nodev,relatime - tmpfs tmpfs rw,mode=755
101 100 0:6 /null /dev/null rw,nosuid,relatime - devtmpfs devtmpfs rw,size=8225780k
107 100 0:51 / /dev/pts rw,nosuid,noexec,relatime - devpts devpts rw,mode=620
108 94 0:52 / /tmp rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=262144k
`;
const STATUS = `Name:\tchrome
Umask:\t0022
PPid:\t8040
Uid:\t1001\t1001\t1001\t1001
Gid:\t100\t100\t100\t100
Groups:\t4 27 
CapEff:\t0000000000000000
CapBnd:\t0000000000000000
NoNewPrivs:\t1
Seccomp:\t2
Seccomp_filters:\t2
`;
const PROCESS_LIMITS = `Limit                     Soft Limit           Hard Limit           Units
Max stack size            8388608              unlimited            bytes
Max core file size        1                    1                    bytes
Max open files            4096                 4096                 files
Max nice priority         0                    0
`;
const KINDS = ['user', 'mnt', 'pid', 'net', 'ipc', 'uts', 'cgroup'];
const namespaces = (side) => Object.fromEntries(KINDS.map((kind) => [kind, `${kind}:[${side}]`]));
const LIMITS = { memoryBytes: 1 << 26, tasks: 32, cpuPercent: 7 };
const EXPECTED = {
  hostNamespaces: namespaces('host'),
  account: { uid: 1001, gid: 100, groups: [4, 27] },
  descriptors: 7,
  network: 'none',
  cgroup: LIMITS,
  openFiles: 4096,
  filtered: true,
  identities: { '/usr': '65024:2', '/opt/a b': '65024:3' },
  mounts: {
    '/': { type: 'tmpfs' }, '/usr': {}, '/opt/a b': {}, '/proc': { type: 'proc', writable: true }, '/dev': { type: 'tmpfs' },
    '/dev/null': { type: 'devtmpfs', writable: true }, '/dev/pts': { type: 'devpts', writable: true },
    '/tmp': { type: 'tmpfs', writable: true, bytes: 1 << 28 },
  },
};

/** A box in order, with `change` applied to it. */
function box(change = () => {}) {
  const observation = {
    processes: [
      { pid: 8040, ...parseStatus(STATUS), name: 'bwrap', filters: 1, namespaces: namespaces('box') },
      { pid: 8041, ...parseStatus(STATUS), namespaces: namespaces('renderer') },
    ],
    mounts: parseMounts(MOUNTS),
    interfaces: ['lo'],
    routes: [],
    controlGroup: { memoryMax: '67108864', swapMax: '0', endsTogether: '1', tasksMax: '32', cpuMax: '7000 100000' },
    limits: parseLimits(PROCESS_LIMITS),
    identities: { ...EXPECTED.identities },
    corePattern: '|/usr/bin/handler %p\n',
    descriptors: [{ number: 6, target: 'socket:[1]' }, { number: 9, target: '/proc' }],
  };
  change(observation);
  return observation;
}

test('the texts of the kernel are read as they are meant', () => {
  const mounts = parseMounts(MOUNTS);
  assert.deepEqual(mounts[1], { target: '/usr', type: 'ext4', writable: false, nosuid: true, nodev: true });
  assert.equal(mounts[2].target, '/opt/a b');
  assert.deepEqual(mounts.at(-1), { target: '/tmp', type: 'tmpfs', writable: true, nosuid: true, nodev: true, bytes: 1 << 28 });
  assert.deepEqual(parseLimits(PROCESS_LIMITS), {
    'Max stack size': ['8388608', 'unlimited'], 'Max core file size': ['1', '1'], 'Max open files': ['4096', '4096'], 'Max nice priority': ['0', '0'],
  });
  assert.deepEqual(mounts.filter(({ writable }) => writable).map(({ target }) => target), ['/proc', '/dev/null', '/dev/pts', '/tmp']);
  assert.deepEqual(parseStatus(STATUS), {
    name: 'chrome', parent: 8040, uids: [1001, 1001, 1001, 1001], gids: [100, 100, 100, 100], groups: [4, 27],
    noNewPrivileges: true, filters: 2, capabilities: 0n,
  });
  assert.deepEqual(parseStatus(STATUS.replace('4 27', '')).groups, []);
  assert.equal(parseStatus(STATUS.replace('CapBnd:\t0', 'CapBnd:\t2')).capabilities, 1n << 61n);
  assert.deepEqual(parseCounters('Tcp: MaxConn ActiveOpens\nTcp: -1 30\nUdp: NoPorts\nUdp: 5\n'), {
    Tcp: { MaxConn: -1, ActiveOpens: 30 }, Udp: { NoPorts: 5 },
  });
});

test('a box in order has no problems', () => {
  assert.deepEqual(problemsOf(box(), EXPECTED), []);
  assert.equal(isComplete(box()), true);
});

const mount = (target, change) => ({ mounts }) => Object.assign(mounts.find((entry) => entry.target === target), change);
const SHARED = { type: 'ext4', writable: false, nosuid: true, nodev: true };
const DEFECTS = {
  'no process': [({ processes }) => processes.splice(0), 'no process of the box was found'],
  ...Object.fromEntries(KINDS.map((kind) => [`${kind} namespace of the host`, [
    ({ processes }) => { processes[1].namespaces[kind] = `${kind}:[host]`; }, `chrome (8041) is in the ${kind} namespace of the host`,
  ]])),
  'another account': [({ processes }) => { processes[1].uids = [1001, 0, 1001, 1001]; }, 'chrome (8041) runs as 1001/0/1001/1001 instead of 1001'],
  'another group': [({ processes }) => { processes[1].gids = [100, 100, 0, 100]; }, 'chrome (8041) runs in group 100/100/0/100 instead of 100'],
  'a further group': [
    ({ processes }) => { processes[1].groups = [4, 27, 999]; }, 'chrome (8041) has the further groups 4/27/999 instead of 4/27',
  ],
  'a descriptor of the supervisor': [
    ({ descriptors }) => descriptors.push({ number: 7, target: '/var/lock' }), 'the program would get descriptor 7 (/var/lock)',
  ],
  'setuid programs work': [({ processes }) => { processes[1].noNewPrivileges = false; }, 'chrome (8041) can gain privileges'],
  'no filter': [({ processes }) => { processes[1].filters = 0; }, 'chrome (8041) has no system call filter'],
  capabilities: [({ processes }) => { processes[0].capabilities = 1n; }, 'the first process of the box has capabilities'],
  'a second interface': [({ interfaces }) => interfaces.push('eth0'), 'network interfaces: lo, eth0'],
  'a route': [({ routes }) => routes.push('eth0'), 'routes over eth0'],
  'a writable folder of the host': [mount('/usr', { writable: true }), '/usr (ext4) is writable'],
  'more places for scratch files': [mount('/dev', { writable: true }), '/dev (tmpfs) is writable'],
  'setuid files count': [mount('/usr', { nosuid: false }), '/usr (ext4) honours setuid files'],
  'devices open anywhere': [mount('/tmp', { nodev: false }), '/tmp (tmpfs) opens devices'],
  'a mount nobody asked for': [
    ({ mounts }) => mounts.push({ ...SHARED, target: '/srv' }), '/srv (ext4) was not asked for',
  ],
  'a mount with the name of a property': [
    ({ mounts }) => mounts.push({ ...SHARED, target: 'constructor' }), 'constructor (ext4) was not asked for',
  ],
  'a second mount over the first': [
    ({ mounts }) => mounts.push({ ...SHARED, target: '/usr' }), '/usr is mounted more than once',
  ],
  'a missing mount': [({ mounts }) => mounts.splice(-1), 'not mounted: /tmp'],
  'another kind of file system': [mount('/tmp', { type: 'proc' }), '/tmp is proc instead of tmpfs'],
  'scratch space without a limit': [mount('/tmp', { bytes: undefined }), '/tmp holds any number of bytes instead of 268435456'],
  'more scratch space': [mount('/tmp', { bytes: (1 << 28) + 65_536 }), '/tmp holds 268500992 bytes instead of 268435456'],
  'another folder in its place': [
    (observation) => { observation.identities['/usr'] = '65024:9'; }, '/usr is not the one of the host',
  ],
  'more open files': [
    ({ limits }) => { limits['Max open files'] = ['4096', '8192']; }, 'the open files limit is 4096/8192 instead of 4096',
  ],
  'no word about open files': [({ limits }) => { delete limits['Max open files']; }, 'the open files limit is missing instead of 4096'],
  'core dumps': [({ limits }) => { limits['Max core file size'] = ['1', 'unlimited']; }, 'core dumps are possible'],
  'core dumps to a program': [({ limits }) => { limits['Max core file size'] = ['0', '0']; }, 'core dumps are possible'],
  'core dumps to a socket': [(observation) => { observation.corePattern = '@/run/dumps.socket\n'; }, 'core dumps are possible'],
  'a writable root': [mount('/', { writable: true }), '/ (tmpfs) is writable', 'the root folder is not the read-only one of the box'],
  'the root of the host': [mount('/', { type: 'ext4' }), '/ is ext4 instead of tmpfs', 'the root folder is not the read-only one of the box'],
  'no control group': [(observation) => { observation.controlGroup = null; }, 'the memory limit is missing instead of 67108864'],
  'more memory': [({ controlGroup }) => { controlGroup.memoryMax = 'max'; }, 'the memory limit is max instead of 67108864'],
  swap: [({ controlGroup }) => { controlGroup.swapMax = null; }, 'the swap limit is missing instead of 0'],
  'survivors of an out-of-memory': [
    ({ controlGroup }) => { controlGroup.endsTogether = '0'; }, 'the out-of-memory group limit is 0 instead of 1',
  ],
  'more tasks': [({ controlGroup }) => { controlGroup.tasksMax = '33'; }, 'the tasks limit is 33 instead of 32'],
  'more cpu': [({ controlGroup }) => { controlGroup.cpuMax = 'max 100000'; }, 'the cpu limit is NaN instead of 7'],
};
for (const [name, [change, ...wanted]] of Object.entries(DEFECTS)) {
  test(`found: ${name}`, () => {
    const problems = problemsOf(box(change), EXPECTED);
    assert.deepEqual(name === 'no control group' ? problems.slice(0, 1) : problems, wanted);
  });
}

test('a device that stores something counts as writable', () => {
  const observation = box(({ mounts }) => mounts.push({ target: '/dev/vda', type: 'devtmpfs', writable: true, nosuid: true }));
  assert.deepEqual(problemsOf(observation, EXPECTED), ['/dev/vda (devtmpfs) was not asked for', '/dev/vda (devtmpfs) is writable']);
});

test('the size of scratch space may be rounded up to a page', () => {
  assert.deepEqual(problemsOf(box(mount('/tmp', { bytes: (1 << 28) + 65_535 })), EXPECTED), []);
});

test('the first process comes first, even if a later one has a lower number', () => {
  const processes = [[1, 0], [12, 900], [13, 12], [40, 1], [900, 40], [901, 40]].map(([pid, parent]) => ({ pid, parent }));
  assert.deepEqual(familyOf(processes, 900).map(({ pid }) => pid), [900, 12, 13]);
  assert.deepEqual(familyOf(processes, 7), []);
  // The first process has gone: what it left behind is still found by its parent's number.
  assert.deepEqual(familyOf(processes.slice(0, 4), 900).map(({ pid }) => pid), [12, 13]);
  // A list that is not of one moment may seem to go in a circle.
  assert.deepEqual(familyOf([[1, 2], [2, 1]].map(([pid, parent]) => ({ pid, parent })), 1).map(({ pid }) => pid), [1, 2]);
});

test('a chain of processes can be as long as the program likes', () => {
  const chain = Array.from({ length: 200_000 }, (_, index) => ({ pid: index + 1, parent: index }));
  assert.equal(familyOf(chain, 1).length, chain.length);
});

test('a file is recognised by what it is and not by its path', (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'identities-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const [one, link, other] = ['one', 'link', 'other'].map((name) => path.join(folder, name));
  writeFileSync(one, 'same');
  writeFileSync(other, 'same');
  linkSync(one, link);
  assert.deepEqual(identitiesOf([one]), identitiesOf([one], () => link));
  assert.notDeepEqual(identitiesOf([one]), identitiesOf([one], () => other));
});

test('what was not asked for is not demanded, and only the network can be shared', () => {
  assert.deepEqual(problemsOf(box(({ controlGroup }) => { controlGroup.memoryMax = 'max'; }), { ...EXPECTED, cgroup: null }), []);
  assert.deepEqual(problemsOf(box(({ processes }) => { processes[0].filters = 0; }), { ...EXPECTED, filtered: undefined }), []);
  const shared = box(({ interfaces, processes }) => {
    interfaces.push('eth0');
    processes[0].namespaces.net = 'net:[host]';
    processes[0].namespaces.pid = 'pid:[host]';
  });
  assert.deepEqual(problemsOf(shared, { ...EXPECTED, network: 'host' }), ['bwrap (8040) is in the pid namespace of the host']);
});
