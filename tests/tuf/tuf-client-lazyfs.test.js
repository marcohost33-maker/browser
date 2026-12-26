// Power loss MEASURED on a filesystem that loses unsynced data: LazyFS.
//
// tuf-client-process-kill.test.js kills a refresh before every step, but a SIGKILL
// keeps the kernel page cache, so a missing fsync is invisible there.
// tuf-client-power-loss.test.js models a power cut (ALICE-style, P1-P3) instead of
// measuring one. This file measures the data half on LazyFS (lazyfs-support.mjs),
// with the Jepsen pattern "kill, then lose unsynced writes":
//
//   for every kill point k of the single-kill matrix:
//     durable copy of the old state into the LazyFS mount;
//     SIGKILL the refresh before step k (or after the last step);
//     unsynced canary beside it, then `lazyfs::clear-cache` (the power cut);
//     the canary must be empty, or this cut lost nothing and proves nothing;
//     a fresh process checks K1-K5 (crash-matrix-support.mjs);
//   after the last step (the refresh returned): K6, the state is the new one.
//
// Controls, so that a green matrix cannot be vacuous:
//   calibration    LazyFS loses unsynced data, keeps synced data, never rolls
//                  back a rename or unlink (measured, not assumed);
//   negative       the same refresh with every file fsync acknowledged but not
//                  performed (process-kill-worker.mjs `lie`): identical steps, no
//                  barrier. It must be caught by a failed contract assertion, at
//                  every kill point after the first rename and at none before;
//   null backend   that negative control on a backend that loses nothing goes
//                  unseen (runs without LazyFS too): the detection comes from lost
//                  data, not from the harness;
//   blind spot     a directory sync acknowledged but not performed is NOT seen by
//                  LazyFS (metadata goes straight to the backing filesystem). That
//                  half stays with the ALICE model; if LazyFS ever starts to lose
//                  directory entries, this test says so.
//
// Without LazyFS (BROWSER_LAZYFS_BIN unset) the LazyFS tests skip; with
// BROWSER_REQUIRE_LAZYFS=1 (.github/workflows/power-loss-lazyfs.yml) they fail
// instead. Evidence rows go to BROWSER_TUF_KILL_REPORT when it is set, bound to the
// LazyFS build by BROWSER_LAZYFS_PROVENANCE (scripts/build-lazyfs.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { release } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MATRIX_SKIP, scenarios, writeReport } from './crash-matrix-support.mjs';
import {
  canarySize,
  firstPublished,
  LAZYFS_BIN,
  LAZYFS_REQUIRED,
  lazyfsMatrix,
  lazyfsUnavailable,
  mountLazyFs,
  nullBackend,
  writeCanary,
} from './lazyfs-support.mjs';

const UNAVAILABLE = lazyfsUnavailable();
const LAZYFS_SKIP = MATRIX_SKIP || (!LAZYFS_REQUIRED && UNAVAILABLE);
const K1_VIOLATION = /\.json is neither the old nor the new file/;

function requireLazyFs() {
  assert.equal(UNAVAILABLE, null, `BROWSER_REQUIRE_LAZYFS=1, but ${UNAVAILABLE}`);
}

/**
 * What ran, for the evidence: backend, backing filesystem, kernel, FUSE, and the
 * LazyFS build (scripts/build-lazyfs.mjs writes BROWSER_LAZYFS_PROVENANCE). The
 * binary that mounted is bound to that build by its SHA-256.
 */
function provenance(backend) {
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

async function writeUnsynced(path, bytes) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

async function writeSynced(path, bytes, flags = 'wx') {
  const handle = await open(path, flags, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function sizeOrAbsent(path) {
  try {
    return (await readFile(path)).length;
  } catch (error) {
    if (error?.code === 'ENOENT') return 'absent';
    throw error;
  }
}

test('LazyFS calibration: unsynced data is lost, synced data survives, renames and unlinks are never rolled back', {
  skip: LAZYFS_SKIP,
  timeout: 60_000,
}, async (t) => {
  requireLazyFs();
  const backend = await mountLazyFs();
  try {
    const dir = join(backend.root, 'calibration');
    await mkdir(dir, { mode: 0o700 });
    const bytes = Buffer.alloc(5000, 0x61);

    // Temp file, no fsync, renamed over the name: the zero-length-file bug.
    await writeUnsynced(join(dir, 'unsynced.tmp'), bytes);
    await rename(join(dir, 'unsynced.tmp'), join(dir, 'unsynced'));
    // The client's protocol: fsync before the rename.
    await writeSynced(join(dir, 'synced.tmp'), bytes);
    await rename(join(dir, 'synced.tmp'), join(dir, 'synced'));
    // Synced, then extended without fsync: only the tail is lost.
    await writeSynced(join(dir, 'grown'), bytes.subarray(0, 1000));
    const grown = await open(join(dir, 'grown'), 'a');
    await grown.writeFile(bytes.subarray(0, 1000));
    await grown.close();
    // Synced and removed: the unlink stays.
    await writeSynced(join(dir, 'removed'), bytes);
    await unlink(join(dir, 'removed'));

    await backend.clearCache();
    assert.equal(await sizeOrAbsent(join(dir, 'unsynced')), 0, 'unsynced data survived clear-cache');
    assert.equal(await sizeOrAbsent(join(dir, 'unsynced.tmp')), 'absent', 'the rename was rolled back');
    assert.deepEqual(await readFile(join(dir, 'synced')), bytes, 'fsynced data was lost');
    assert.equal(await sizeOrAbsent(join(dir, 'synced.tmp')), 'absent');
    assert.equal(await sizeOrAbsent(join(dir, 'grown')), 1000, 'only the unsynced tail may be lost');
    assert.equal(await sizeOrAbsent(join(dir, 'removed')), 'absent', 'the unlink was rolled back');

    // A second cut is confirmed too (one completion reader for the whole mount).
    await writeCanary(join(dir, 'second.canary'));
    await backend.clearCache();
    assert.equal(await canarySize(join(dir, 'second.canary')), 0);
    assert.equal(backend.clears, 2);
    const ran = provenance(backend);
    // In the log as well: the evidence artifact is not the only record of what ran.
    t.diagnostic(`LazyFS ${ran.lazyfsCommit ?? '(no provenance)'} (binary ${ran.lazyfsBinarySha256?.slice(0, 16)}), `
      + `backing ${ran.backingFilesystem.name} ${ran.backingFilesystem.magic}, kernel ${ran.kernel}, ${ran.fusermount}`);
    await writeReport('lazyfs-calibration', { ...ran, clears: backend.clears });
  } finally {
    await backend.unmount();
  }
});

for (const index of [0, 1, 2]) {
  test(`power loss on LazyFS before every refresh step leaves old, new or refused state; a returned refresh survives (K1-K6, scenario ${index + 1})`, {
    skip: LAZYFS_SKIP,
    timeout: 600_000,
  }, async (t) => {
    requireLazyFs();
    const { fx, list } = await scenarios();
    const scenario = list[index];
    const backend = await mountLazyFs();
    try {
      const { steps, rows } = await lazyfsMatrix(backend, fx, scenario);
      const count = (value) => rows.filter((row) => row.state === value).length;
      t.diagnostic(`${scenario.name}: ${steps.length} steps, ${rows.length} power-loss points, `
        + `old ${count('old')}, between ${count('between')}, new ${count('new')}, `
        + `canary lost ${rows.filter((row) => row.canaryLost).length}/${rows.length}`);
      assert.equal(rows.length, steps.length + 1, 'every kill point was cut');
      assert.equal(backend.clears, rows.length, 'one confirmed cut per kill point');
      assert.ok(rows.every((row) => row.canaryLost && !row.cutChangedPublished), 'every cut lost data, none published data');
      assert.ok(count('old') > 0 && count('between') > 0 && count('new') > 0, 'every class reached');
      await writeReport(`lazyfs-${scenario.name}`, {
        ...provenance(backend), scenario: scenario.name, steps, rows,
      });
    } finally {
      await backend.unmount();
    }
  });
}

test('negative control on LazyFS: file fsyncs acknowledged but not performed are caught after the first rename, and never before', {
  skip: LAZYFS_SKIP,
  timeout: 600_000,
}, async (t) => {
  requireLazyFs();
  const { fx, list } = await scenarios();
  const scenario = list[0];
  const backend = await mountLazyFs();
  try {
    const { steps, rows } = await lazyfsMatrix(backend, fx, scenario, { lie: { fileSync: true } });
    const published = firstPublished(steps);
    assert.ok(published > 1, 'the trace has a rename of a temp file');
    const caught = rows.filter((row) => row.violation !== null);
    t.diagnostic(`${scenario.name}: ${caught.length}/${rows.length} power-loss points caught, `
      + `first rename completes before kill point ${published}`);
    for (const row of rows) {
      // The mechanism: the cut empties a published file exactly once one was
      // published without a barrier.
      assert.equal(row.cutChangedPublished, row.killAt >= published, `kill ${row.killAt} (${row.point}): cut`);
      if (row.killAt < published) {
        assert.equal(row.violation, null, `kill ${row.killAt} (${row.point}): flagged before anything was published`);
      } else {
        assert.notEqual(row.violation, null, `kill ${row.killAt} (${row.point}): unsynced published data went unseen`);
        // A detection is a failed contract check, not a crashed observer.
        assert.doesNotMatch(row.violation, /observer process failed/, `kill ${row.killAt}: ${row.violation}`);
      }
    }
    // The returned refresh published every replaced role file without a barrier:
    // K1 names the empty file, not some other symptom.
    assert.match(rows.at(-1).violation, K1_VIOLATION);
    await writeReport('lazyfs-negative-file-sync', {
      ...provenance(backend), scenario: scenario.name, lie: 'fileSync', firstPublished: published, steps, rows,
    });
  } finally {
    await backend.unmount();
  }
});

test('blind spot on LazyFS: directory fsyncs acknowledged but not performed go unseen (the ALICE model covers them)', {
  skip: LAZYFS_SKIP,
  timeout: 120_000,
}, async () => {
  requireLazyFs();
  const { fx, list } = await scenarios();
  const scenario = list[0];
  const backend = await mountLazyFs();
  try {
    const { steps, rows } = await lazyfsMatrix(backend, fx, scenario, {
      lie: { directorySync: true },
      lastOnly: true,
    });
    const [row] = rows;
    assert.equal(
      row.violation,
      null,
      'LazyFS now loses directory entries that were never synced: update the blind-spot note in '
        + 'client/THREAT-MODEL.md and make this a negative control',
    );
    assert.equal(row.state, 'new');
    await writeReport('lazyfs-blind-spot-directory-sync', {
      ...provenance(backend), scenario: scenario.name, lie: 'directorySync', steps, rows,
    });
  } finally {
    await backend.unmount();
  }
});

test('without LazyFS the same unperformed file fsyncs go unseen: the LazyFS detection comes from lost data, not from the harness', {
  skip: MATRIX_SKIP,
  timeout: 120_000,
}, async () => {
  const { fx, list } = await scenarios();
  const scenario = list[0];
  const backend = await nullBackend();
  try {
    const { rows } = await lazyfsMatrix(backend, fx, scenario, {
      lie: { fileSync: true },
      lastOnly: true,
    });
    const [row] = rows;
    assert.equal(row.canaryLost, false, 'the null backend lost data');
    assert.equal(row.cutChangedPublished, false, 'the null backend changed a published file');
    assert.equal(row.violation, null, `the harness flagged a state that lost nothing: ${row.violation}`);
    assert.equal(row.state, 'new');
  } finally {
    await backend.unmount();
  }
});
