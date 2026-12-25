// What a box is asked to be, without building one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { planBox } from '../../spike/outer-sandbox/box.js';

const LIMITS = { seconds: 10, openFiles: 64, scratchBytes: 4096, cgroup: null };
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
  assert.equal(plan().argv[0], 'prlimit');
  const { argv } = plan({ limits: { ...LIMITS, cgroup: { memoryBytes: 4096, tasks: 5, cpuPercent: 50 } } });
  assert.deepEqual(argv.slice(0, argv.indexOf('--')), [
    'systemd-run', '--user', '--scope', '--quiet', '--collect', '--property=MemoryMax=4096', '--property=MemorySwapMax=0',
    '--property=OOMPolicy=kill', '--property=TasksMax=5', '--property=CPUQuota=50%', '--property=RuntimeMaxSec=15',
  ]);
});

test('the superuser never gets into the box', () => {
  const { argv, uid } = plan({ superuser: true });
  assert.deepEqual(argv.slice(0, 5), ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--']);
  assert.equal(uid, 65534);
});

test('only bytes with the right digest get in, as a copy, and under a plain name', () => {
  const good = resource('assets/app.js', 'let a;');
  const { argv, resources } = plan({ resources: [resource('index.html'), good] });
  good.bytes.fill(0);
  assert.equal(resources[1].toString(), 'let a;');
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
  assert.throws(() => plan({ program: 'true' }), /absolute path/);
});

test('nothing in the command line hands the program an option of bubblewrap', () => {
  const { argv } = plan({ args: ['--share-net', '--bind', '/', '/'] });
  assert.deepEqual(argv.slice(argv.lastIndexOf('--')), ['--', '/usr/bin/true', '--share-net', '--bind', '/', '/']);
});
