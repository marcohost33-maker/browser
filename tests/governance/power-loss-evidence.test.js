// The evaluation of the power-loss runs (tests/support/power-loss-evidence.mjs) without
// LazyFS: what counts as a proven cut, a proven lie and a proven crash, and who may skip.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

import { assertCrashed } from '../../spike/activation-store/harness/crash-matrix.js';
import { createLyingIo } from '../../spike/activation-store/harness/fault-injection.js';
import { cutProblems, lazyfsGate, lieProblem, reachedSyncs } from '../support/power-loss-evidence.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '..', '..');
const LAZYFS_TESTS = ['tests/tuf/tuf-client-lazyfs.test.js', 'tests/activation/activation-store-lazyfs.test.js'];

const trace = [
  { kind: 'create', path: '/tmp/obj-1' },
  { kind: 'sync', path: '/tmp/obj-1' },
  { kind: 'rename', path: '/tmp/obj-1 -> /objects/1' },
];
const row = (crashAt, cuts = [true, true], violations = []) => ({ crashAt, state: 'old', cuts, violations });
const complete = () => [row(1), row(2), row(3, [true], ['active-invalid']), row(4)];

test('cuts count once every crash point is there and every canary was lost', () => {
  assert.deepEqual(cutProblems({ trace, rows: complete() }, { clears: 7 }), []);
  assert.deepEqual(cutProblems({ trace, rows: [row(1), row(2), row(3), row(4)] }, { clears: 8, bothCuts: true }), []);
});

test('a cut without effect, a missing cut and a missing crash point are each named', () => {
  const broken = (index, replacement) => complete().map((entry, at) => (at === index ? replacement : entry));
  const cases = [
    ['first cut lost nothing, where the lie is not exposed', broken(0, row(1, [false, true])), 7, /point 1: cut 1 lost no/],
    ['second cut lost nothing', broken(3, row(4, [true, false])), 7, /point 4: cut 2 lost no/],
    ['lost nothing at a point with a violation', broken(2, row(3, [false], ['active-invalid'])), 7, /point 3: cut 1 lost no/],
    ['no second cut although nothing was wrong', broken(1, row(2, [true])), 6, /point 2: 1 cuts/],
    ['no cut at all', broken(2, row(3, [], ['active-invalid'])), 6, /point 3: 0 cuts/],
    ['canary answer that is not a boolean', broken(0, row(1, [1, true])), 7, /point 1: cut 1 lost no/],
    ['crash point left out', complete().slice(1), 5, /crash points \[2,3,4\], expected 1 to 4/],
    ['crash point twice', [...complete(), row(4)], 9, /expected 1 to 4/],
    ['no crash point', [], 0, /crash points \[\], expected 1 to 4/],
    ['cut the backend did not confirm', complete(), 6, /7 cuts in the rows, 6 confirmed/],
  ];
  for (const [name, rows, clears, expected] of cases) {
    const problems = cutProblems({ trace, rows }, { clears });
    assert.equal(problems.length, 1, `${name}: ${JSON.stringify(problems)}`);
    assert.match(problems[0], expected, name);
  }
  assert.match(cutProblems({ trace, rows: complete() }, { clears: 7, bothCuts: true }).join(), /point 3: 1 cuts/);
});

test('the syncs a lie had to leave out follow from the trace, and a lying io reports each one', async () => {
  // The uninterrupted run and the crash points 3 and 4 get past the sync.
  assert.equal(reachedSyncs({ trace, rows: complete() }, (file) => file.includes('obj-')), 3);
  assert.equal(reachedSyncs({ trace, rows: complete() }, (file) => file.includes('lock-')), 0);

  const performed = [];
  const io = {
    syncDir: async (file) => performed.push(['syncDir', file]),
    syncFile: async (file) => performed.push(['syncFile', file]),
    createExclusive: async (file) => ({ write: async () => {}, close: async () => {}, sync: async () => performed.push(['sync', file]) }),
  };
  const skipped = [];
  const lie = (file) => file === 'lied';
  const lying = createLyingIo(io, {
    skipFileSync: lie, skipDirectorySync: lie, skipPublishedSync: lie, onSkip: (kind, file) => skipped.push([kind, file]),
  });
  for (const file of ['lied', 'honest']) {
    await (await lying.createExclusive(file, 0o600)).sync();
    await lying.syncFile(file);
    await lying.syncDir(file);
  }
  const all = (file) => [['sync', file], ['syncFile', file], ['syncDir', file]];
  assert.deepEqual({ skipped, performed }, { skipped: all('lied'), performed: all('honest') });
});

test('a lie of the TUF worker counts only if exactly the syncs before the kill were left out', () => {
  const steps = ['create .a.tmp', 'fsync .a.tmp', 'rename .a.tmp -> a', 'fsync-dir <metadata-dir>'];
  const file = { lied: 'fsync .a.tmp' };
  const directory = { lied: 'fsync-dir <metadata-dir>' };
  assert.equal(lieProblem([{ step: 2, label: 'fsync .a.tmp' }, file], steps, 5, { fileSync: true }), null);
  assert.equal(lieProblem([directory], steps, 5, { directorySync: true }), null);
  assert.equal(lieProblem([], steps, 2, { fileSync: true }), null, 'killed before the first sync');
  assert.match(lieProblem([], steps, 5, { fileSync: true }), /unperformed syncs \[\], expected/);
  assert.match(lieProblem([file], steps, 5, { directorySync: true }), /unperformed syncs/);
  assert.match(lieProblem([], steps, 5, { directorySnyc: true }), /names no sync/);
});

test('a crash point counts only if the crash happened there', () => {
  const calls = (count) => Array.from({ length: count }, () => ({}));
  assertCrashed({ crashed: true, trace: calls(1) }, 2, 3);
  assertCrashed({ crashed: false, trace: calls(3) }, 4, 3);
  assert.throws(() => assertCrashed({ crashed: false, trace: calls(3) }, 2, 3), /point 2 of 3: not crashed after 3/);
  assert.throws(() => assertCrashed({ crashed: false, trace: calls(1) }, 2, 3), /not crashed after 1/);
  assert.throws(() => assertCrashed({ crashed: true, trace: calls(3) }, 4, 3), /crashed after 3/);
  assert.throws(() => assertCrashed({ crashed: false, trace: calls(4) }, 4, 3), /after 4/);
});

test('whoever names a LazyFS build or requires one gets a measurement or a failure, never a skip', () => {
  const gate = (env, unavailable, otherwise) => {
    const { skip, refusal } = lazyfsGate(env, unavailable, otherwise);
    return skip ? 'skip' : refusal ?? 'run';
  };
  const bin = { BROWSER_LAZYFS_BIN: '/opt/lazyfs' };
  assert.equal(gate({}, 'no FUSE'), 'skip');
  assert.equal(gate({ BROWSER_LAZYFS_BIN: '', BROWSER_REQUIRE_LAZYFS: '' }, 'no FUSE'), 'skip');
  assert.equal(gate({ BROWSER_REQUIRE_LAZYFS: '0' }, 'no FUSE'), 'skip');
  assert.equal(gate({}, null, 'mutation study'), 'skip');
  assert.equal(gate(bin, null), 'run');
  assert.equal(gate(bin, null, 'mutation study'), 'run');
  assert.equal(gate(bin, 'no FUSE'), 'BROWSER_LAZYFS_BIN=/opt/lazyfs, but no FUSE');
  assert.equal(gate(bin, 'no FUSE', 'Windows'), 'BROWSER_LAZYFS_BIN=/opt/lazyfs, but no FUSE');
  for (const value of ['1', 'true', 'yes']) {
    assert.equal(gate({ BROWSER_REQUIRE_LAZYFS: value }, 'no FUSE'), `BROWSER_REQUIRE_LAZYFS=${value}, but no FUSE`);
  }
});

test('a LazyFS build that cannot run fails every LazyFS test file instead of skipping it', () => {
  const env = {
    ...process.env, BROWSER_LAZYFS_BIN: path.join(repositoryRoot, 'no-such-lazyfs'), BROWSER_REQUIRE_LAZYFS: '',
  };
  // Set by the surrounding run; the child would then report to that one.
  delete env.NODE_TEST_CONTEXT;
  for (const file of LAZYFS_TESTS) {
    const { status, stdout } = spawnSync(process.execPath, [
      '--test', '--test-reporter=tap', '--test-name-pattern=LazyFS calibration', file,
    ], { cwd: repositoryRoot, encoding: 'utf8', env, timeout: 120_000 });
    assert.equal(status, 1, stdout);
    assert.match(stdout, /BROWSER_LAZYFS_BIN=.*no-such-lazyfs, but /, file);
  }
});
