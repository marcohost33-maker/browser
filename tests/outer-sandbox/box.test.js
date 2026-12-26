// What a box is asked to be, without building one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { planBox } from '../../spike/outer-sandbox/box.js';

const LIMITS = { seconds: 10, openFiles: 64, scratchBytes: 8192, cgroup: null };
const plan = (options) => planBox({ program: '/usr/bin/true', limits: LIMITS, superuser: false, arch: 'x64', ...options });
const resource = (path, text = path) => {
  const bytes = Buffer.from(text);
  return { path, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
};

test('without a word about it there is no network, and only a control may share one', () => {
  assert.ok(plan().argv.includes('--unshare-net'));
  assert.ok(!plan({ network: 'host' }).argv.includes('--unshare-net'));
  for (const network of ['', 'None', null, true]) assert.throws(() => plan({ network }), /unknown network/);
});

test('limits have to be given; leaving out the control group has to be said', () => {
  for (const limits of [undefined, {}, { ...LIMITS, cgroup: undefined }, { ...LIMITS, seconds: 0 }, { ...LIMITS, openFiles: Infinity },
    { ...LIMITS, scratchBytes: '1' }, { ...LIMITS, cgroup: {} }, { ...LIMITS, cgroup: { memoryBytes: 1, tasks: 1 } }]) {
    assert.throws(() => plan({ limits }), /limits/);
  }
  // Node's timers end at 2^31 ms, and fire at once beyond it.
  assert.ok(plan({ limits: { ...LIMITS, seconds: 2_147_483 } }));
  for (const name of ['seconds', 'setupSeconds']) {
    assert.throws(() => plan({ limits: { ...LIMITS, [name]: 2_147_484 } }), /more than 2147483/);
  }
  assert.equal(plan().argv[0], 'prlimit');
  const { argv } = plan({ limits: { ...LIMITS, cgroup: { memoryBytes: 4096, tasks: 5, cpuPercent: 50 } } });
  assert.deepEqual(argv.slice(0, argv.indexOf('--')), [
    'systemd-run', '--user', '--scope', '--quiet', '--collect', '--property=MemoryMax=4096', '--property=MemorySwapMax=0',
    '--property=OOMPolicy=kill', '--property=TasksMax=5', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=25',
  ]);
});

test('the superuser never gets into the box', () => {
  const { argv, account } = plan({ superuser: true });
  assert.deepEqual(argv.slice(0, 5), ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--']);
  assert.deepEqual(account, { uid: 65534, gid: 65534, groups: [] });
});

test('only bytes with the right digest get in, as a copy, and under a plain name', () => {
  const good = resource('assets/app.js', 'let a;');
  const { argv, resources } = plan({ resources: [resource('index.html'), good] });
  good.bytes.fill(0);
  assert.equal(resources[1].bytes.toString(), 'let a;');
  assert.deepEqual(argv.slice(argv.indexOf('--ro-bind-data'), argv.indexOf('--ro-bind-data') + 6),
    ['--ro-bind-data', '7', '/package/index.html', '--ro-bind-data', '8', '/package/assets/app.js']);
  assert.throws(() => plan({ resources: [{ ...resource('a'), bytes: Buffer.from('b') }] }), /digest mismatch: a/);
  assert.throws(() => plan({ resources: [resource('a', '1'), resource('a', '2')] }), /listed twice/);
  for (const path of ['../usr/bin/x', '/etc/x', 'a/../../x', 'a//b', 'a/.', '', 'a\0b', 'a b', '...', undefined]) {
    assert.throws(() => plan({ resources: [{ ...resource('x'), path }] }), /plain relative resource path/, String(path));
  }
});

test('only folders of installed programs are shared, by their full name', () => {
  const { argv } = plan({ readOnlyFolders: ['/opt/google'] });
  assert.equal(argv[argv.indexOf('/opt/google') - 1], '--ro-bind');
  for (const folder of ['/', '/opt', '/opt/', 'opt/a', '/opt/../etc', '/opt/a/', '/run', '/home/a/opt/b']) {
    assert.throws(() => plan({ readOnlyFolders: [folder] }), /not a folder below/, folder);
  }
  // bubblewrap must not have to create anything inside a shared folder (CVE-2026-87766).
  for (const folders of [['/opt/a', '/opt/a/b'], ['/opt/a/b/c', '/opt/a']]) {
    assert.throws(() => plan({ readOnlyFolders: folders }), /lies in another shared folder/);
  }
  assert.ok(plan({ readOnlyFolders: ['/opt/a', '/opt/ab'] }));
  assert.throws(() => plan({ program: 'true' }), /absolute path/);
});

test('the plan names every mount, so that one more can be noticed', () => {
  const { argv, mounts, same } = plan({ readOnlyFolders: ['/opt/google'], resources: [resource('a/b.js')] });
  assert.deepEqual(same.filter((name) => !name.startsWith('/etc/')), [
    '/usr', '/opt/google', '/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty',
  ]);
  assert.deepEqual(Object.keys(mounts).filter((name) => mounts[name].writable).sort(),
    ['/dev/full', '/dev/null', '/dev/pts', '/dev/random', '/dev/shm', '/dev/tty', '/dev/urandom', '/dev/zero', '/proc', '/tmp']);
  assert.deepEqual(mounts['/package/a/b.js'], { type: 'tmpfs' });
  assert.deepEqual([mounts['/tmp'], mounts['/dev/shm']], Array(2).fill({ type: 'tmpfs', writable: true, bytes: 8192 }));
  const targets = argv.flatMap((word, index) => (
    { '--ro-bind': [argv[index + 2]], '--ro-bind-data': [argv[index + 2]], '--tmpfs': [argv[index + 1]], '--proc': ['/proc'], '--dev': ['/dev'] }[word] ?? []
  ));
  assert.deepEqual(Object.keys(mounts).filter((name) => name !== '/' && !/^\/dev\/(?!shm)/.test(name)).sort(), targets.sort());
});

test('more than bubblewrap can take is refused with the reason', () => {
  const many = (count) => Array.from({ length: count }, (_, index) => resource(`r/${index}`, 'x'));
  assert.throws(() => plan({ resources: many(26) }), /openFiles is too low to hand in 26 resources: 64/);
  assert.ok(plan({ resources: many(25) }));
  const limits = { ...LIMITS, openFiles: 8192 };
  assert.ok(plan({ limits, resources: many(2900) }));
  assert.throws(() => plan({ limits, resources: many(3000) }), /too many resources or arguments: \d+ words for bubblewrap, which takes 9000/);
});

test('nothing in the command line hands the program an option of bubblewrap', () => {
  const { argv } = plan({ args: ['--share-net', '--bind', '/', '/'] });
  assert.deepEqual(argv.slice(argv.lastIndexOf('--')), ['--', '/usr/bin/true', '--share-net', '--bind', '/', '/']);
});
