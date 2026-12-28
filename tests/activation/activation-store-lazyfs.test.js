// The activation store's crash matrix with MEASURED power loss, on LazyFS.
//
// crash-matrix.test.js models power loss (harness/model-fs.js) and crashes processes on
// the real filesystem, where nothing that was written is ever lost. This file cuts the
// power on a filesystem that loses unsynced data (../support/lazyfs.mjs), at every crash
// point of every scenario (runPowerLossMatrix in harness/crash-matrix.js):
//
//   crash, cut, recover, cut again, recover again, repeat the operation
//
// Controls, so that a green matrix cannot be vacuous:
//   canary         every cut proves that it lost unsynced data;
//   calibration    hard links and read-only files, which the TUF client does not use:
//                  the store publishes its lock by link and creates objects with mode
//                  0444 (the calibration of the TUF test does the rest);
//   three lies     the sync of lock, object or commit files acknowledged but not
//                  performed: each is caught exactly at the crash points at which such a
//                  file has its public name and no other sync covers it;
//   null backend   without lost data the same lie goes unseen.
//
// Not measured: directory syncs. LazyFS never takes back a name, so a missing one is
// invisible here; the models cover that half, and the blind-spot test of the TUF client
// (tests/tuf/tuf-client-lazyfs.test.js) would notice if LazyFS changed.
//
// Without LazyFS the tests skip; with BROWSER_REQUIRE_LAZYFS=1
// (.github/workflows/power-loss-lazyfs.yml) they fail instead. Evidence goes to
// BROWSER_LAZYFS_EVIDENCE when it is set.
import assert from 'node:assert/strict';
import { link, mkdir, open, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { runPowerLossMatrix, SCENARIOS } from '../../spike/activation-store/harness/crash-matrix.js';
import { createLyingIo } from '../../spike/activation-store/harness/fault-injection.js';
import {
  cutPower,
  describeProvenance,
  durableCopy,
  LAZYFS_REQUIRED,
  lazyfsUnavailable,
  mountLazyFs,
  nullBackend,
  provenance,
} from '../support/lazyfs.mjs';

const UNAVAILABLE = lazyfsUnavailable();
const LAZYFS_SKIP = !LAZYFS_REQUIRED && UNAVAILABLE;

const isCommit = ({ kind, path }) => kind === 'rename' && path.endsWith('/state/CURRENT');
const LIES = [
  {
    name: 'lock',
    unsynced: /[\\/]tmp[\\/]lock-/,
    // While the lock is held: an empty lock names no owner, so nobody may break it.
    exposed: (done) => done.filter(({ kind, path }) => kind === 'link' && path.endsWith('/state/LOCK')).length
      > done.filter(({ kind, path }) => kind === 'unlink' && path === '/state/LOCK').length,
    violation: 'recover-failed:STORE_LOCKED',
  },
  {
    name: 'object',
    unsynced: /[\\/]tmp[\\/]obj-/,
    // Once a commit refers to them. Before, they are garbage that staging replaces.
    exposed: (done) => done.some(isCommit),
    violation: 'active-invalid',
  },
  {
    name: 'commit',
    unsynced: /[\\/]\.tmp-commit-/,
    // Until the sync under the new name.
    exposed: (done) => isCommit(done.at(-1) ?? {}),
    violation: 'recover-failed:COMMIT_INVALID',
  },
];

const lying = (lie) => (io) => createLyingIo(io, { skipFileSync: (path) => lie.unsynced.test(path) });
const update = SCENARIOS.filter(({ name }) => name === 'update');

const diskOn = (backend) => ({
  root: backend.root,
  copyDurably: durableCopy,
  cut: (directory) => cutPower(backend, directory),
});

async function withBackend(start, run) {
  const backend = await start();
  try {
    return await run(backend);
  } finally {
    await backend.unmount();
  }
}

function onLazyFs(run) {
  assert.equal(UNAVAILABLE, null, `BROWSER_REQUIRE_LAZYFS=1, but ${UNAVAILABLE}`);
  return withBackend(mountLazyFs, run);
}

async function writeEvidence(name, evidence) {
  if (!process.env.BROWSER_LAZYFS_EVIDENCE) return;
  await writeFile(join(process.env.BROWSER_LAZYFS_EVIDENCE, `${name}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
}

const at = (trace, crashAt) => (crashAt > trace.length
  ? 'after the last call'
  : `before ${trace[crashAt - 1].kind} ${trace[crashAt - 1].path}`);

test('LazyFS calibration: hard links and read-only files keep what was synced and lose the rest', {
  skip: LAZYFS_SKIP,
  timeout: 60_000,
}, () => onLazyFs(async (backend) => {
  const directory = join(backend.root, 'calibration');
  await mkdir(directory, { mode: 0o700 });
  const bytes = Buffer.alloc(5000, 0x61);
  // The two modes of the store: records and the lock, objects.
  for (const mode of [0o600, 0o444]) {
    for (const synced of [true, false]) {
      const name = `${mode.toString(8)}-${synced ? 'synced' : 'unsynced'}`;
      const handle = await open(join(directory, `${name}.tmp`), 'wx', mode);
      try {
        await handle.writeFile(bytes);
        if (synced) await handle.sync();
      } finally {
        await handle.close();
      }
      await link(join(directory, `${name}.tmp`), join(directory, `${name}.first`));
      await link(join(directory, `${name}.tmp`), join(directory, `${name}.second`));
      await unlink(join(directory, `${name}.tmp`));
    }
  }
  assert.equal(await cutPower(backend, directory), true, 'the cut lost no unsynced data');
  const left = {};
  for (const name of (await readdir(directory)).filter((entry) => !entry.startsWith('canary-')).sort()) {
    const content = await readFile(join(directory, name));
    left[name] = content.equals(bytes) ? 'all' : `${content.length} bytes`;
  }
  assert.deepEqual(left, {
    '444-synced.first': 'all',
    '444-synced.second': 'all',
    '444-unsynced.first': '0 bytes',
    '444-unsynced.second': '0 bytes',
    '600-synced.first': 'all',
    '600-synced.second': 'all',
    '600-unsynced.first': '0 bytes',
    '600-unsynced.second': '0 bytes',
  });
  assert.equal((await stat(join(directory, '600-synced.second'))).nlink, 2);
  // LazyFS itself may write any file (CAP_DAC_OVERRIDE), its users may not. A superuser may.
  if (process.getuid() !== 0) {
    await assert.rejects(open(join(directory, '444-synced.first'), 'r+'), { code: 'EACCES' });
  }
}));

test('power loss on LazyFS at every crash point, and again after recovery, leaves the store in the old or the new state', {
  skip: LAZYFS_SKIP,
  timeout: 900_000,
}, (t) => onLazyFs(async (backend) => {
  const results = await runPowerLossMatrix({ disk: diskOn(backend) });
  assert.deepEqual(results.map(({ scenario }) => scenario), SCENARIOS.map(({ name }) => name));
  const ran = provenance(backend);
  t.diagnostic(describeProvenance(ran));
  await writeEvidence('activation-store-matrix', { ...ran, results });
  let points = 0;
  for (const { scenario, trace, rows } of results) {
    assert.equal(rows.length, trace.length + 1, `${scenario}: every crash point was cut`);
    for (const { crashAt, cuts, violations } of rows) {
      const point = `${scenario} ${crashAt} (${at(trace, crashAt)})`;
      assert.deepEqual(violations, [], point);
      assert.deepEqual(cuts, [true, true], `${point}: a cut lost no unsynced data`);
    }
    const count = (state) => rows.filter((row) => row.state === state).length;
    t.diagnostic(`${scenario}: ${rows.length} points, old ${count('old')}, new ${count('new')}`);
    points += rows.length;
  }
  assert.equal(backend.clears, 2 * points, 'two confirmed cuts per crash point');
  t.diagnostic(`${points} crash points, ${backend.clears} power cuts`);
}));

for (const lie of LIES) {
  test(`negative control on LazyFS: ${lie.name} files whose sync is not performed are caught, exactly where nothing else covers them`, {
    skip: LAZYFS_SKIP,
    timeout: 300_000,
  }, (t) => onLazyFs(async (backend) => {
    const [{ trace, rows }] = await runPowerLossMatrix({ disk: diskOn(backend), scenarios: update, wrap: lying(lie) });
    await writeEvidence(`activation-store-unsynced-${lie.name}`, { ...provenance(backend), trace, rows });
    const caught = rows.filter(({ violations }) => violations.length > 0);
    t.diagnostic(`${caught.length} of ${rows.length} crash points caught`);
    assert.ok(caught.length > 0 && caught.length < rows.length);
    for (const { crashAt, violations } of rows) {
      const point = `${crashAt} (${at(trace, crashAt)}): ${JSON.stringify(violations)}`;
      if (lie.exposed(trace.slice(0, crashAt - 1))) assert.ok(violations.includes(lie.violation), point);
      else assert.deepEqual(violations, [], point);
    }
  }));
}

test('without lost data the same unperformed syncs go unseen: the detection comes from the cut, not from the harness', {
  skip: process.platform === 'win32' ? 'the power cut is emulated for POSIX only' : false,
  timeout: 120_000,
}, () => withBackend(nullBackend, async (backend) => {
  const [{ trace, rows }] = await runPowerLossMatrix({
    disk: diskOn(backend),
    scenarios: update,
    wrap: (io) => createLyingIo(io, { skipFileSync: () => true }),
  });
  assert.equal(rows.length, trace.length + 1);
  for (const { crashAt, cuts, violations } of rows) {
    assert.deepEqual({ cuts, violations }, { cuts: [false, false], violations: [] }, `${crashAt} (${at(trace, crashAt)})`);
  }
}));
