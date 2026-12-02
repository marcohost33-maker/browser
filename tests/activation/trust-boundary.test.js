// Store trust boundary (SEI CERT FIO15-C "secure directory").
//
// Two kinds of evidence:
// 1. a differential over every type/owner/mode combination against the independent
//    implementation of the same rule in the TUF client spike;
// 2. real-filesystem cases for the store root and the directories above it.

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  openActivationStore,
  storeAncestorProblem,
  storeRootProblem,
} from '../../spike/activation-store/activation-store.js';
import { createNodeIo } from '../../spike/activation-store/node-io.js';
import {
  ancestorDirectoryProblem,
  trustedStateEntryProblem,
} from '../../spike/tuf-offline-metadata/client/client-core.mjs';

const STORE_ID = 'org.coworkerz.test-app';
const POSIX = process.platform !== 'win32';

const rejectsWith = (code, pattern = undefined) => (error) => {
  assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
  if (pattern !== undefined) assert.match(error.message, pattern);
  return true;
};

async function workspace(t) {
  // Canonical, so that the test's own paths equal the ones the store reports.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'activation-boundary-test-')));
  t.after(async () => {
    await chmod(directory, 0o700).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function open(root, options = {}) {
  return openActivationStore({ root, storeId: STORE_ID, ...options });
}

// The TUF client takes a node Stats object, the store its adapter's lstat result.
function asNodeStats({ type, uid, mode }) {
  return {
    uid,
    mode,
    isDirectory: () => type === 'dir',
    isFile: () => type === 'file',
  };
}

test('both secure-directory implementations decide identically over every type, owner and mode', () => {
  const types = ['dir', 'file', 'symlink', 'other'];
  let compared = 0;
  let refused = 0;
  let accepted = 0;
  for (const account of [1000, 0]) {
    for (const boundaryUid of [account, null]) {
      for (const posix of [true, false]) {
        const boundary = { uid: boundaryUid, posix };
        for (const type of types) {
          for (const uid of new Set([account, 0, 1001])) {
            for (let mode = 0; mode <= 0o7777; mode += 1) {
              const stat = { type, uid, mode };
              const root = storeRootProblem(stat, boundary);
              const ancestor = storeAncestorProblem(stat, boundary);
              assert.equal(
                root,
                trustedStateEntryProblem(asNodeStats(stat), { directory: true, ...boundary }),
                `root rule differs for ${JSON.stringify({ stat, boundary })}`,
              );
              assert.equal(
                ancestor,
                ancestorDirectoryProblem(asNodeStats(stat), boundary),
                `ancestor rule differs for ${JSON.stringify({ stat, boundary })}`,
              );
              compared += 2;
              if (root === null) accepted += 1; else refused += 1;
              if (ancestor === null) accepted += 1; else refused += 1;
            }
          }
        }
      }
    }
  }
  // A differential that only ever saw one verdict would prove nothing.
  // accounts 1000 (three owners) and 0 (two), two boundary uids, POSIX or not,
  // four types, 4096 modes, two rules.
  assert.equal(compared, (3 + 2) * 2 * 2 * 4 * 4096 * 2);
  assert.ok(accepted > 10_000 && refused > 10_000, `${accepted} accepted, ${refused} refused`);
});

test('the rule itself: owner, group/other write and the sticky bit', () => {
  const me = { uid: 1000, posix: true };
  const dir = (uid, mode) => ({ type: 'dir', uid, mode });

  assert.equal(storeRootProblem(dir(1000, 0o700), me), null);
  assert.equal(storeRootProblem(dir(1000, 0o755), me), null);
  assert.match(storeRootProblem(dir(1000, 0o720), me), /writable by group or others/);
  assert.match(storeRootProblem(dir(1000, 0o702), me), /writable by group or others/);
  assert.match(storeRootProblem(dir(1000, 0o1777), me), /writable/, 'the sticky bit never excuses the root itself');
  assert.match(storeRootProblem(dir(0, 0o700), me), /another account/, 'not even the superuser owns the root');
  assert.match(storeRootProblem({ type: 'symlink', uid: 1000, mode: 0o777 }, me), /not a real directory/);

  assert.equal(storeAncestorProblem(dir(0, 0o755), me), null, 'the superuser may own an ancestor');
  assert.equal(storeAncestorProblem(dir(1000, 0o755), me), null);
  assert.equal(storeAncestorProblem(dir(0, 0o1777), me), null, 'sticky and world-writable, as /tmp');
  assert.match(storeAncestorProblem(dir(0, 0o777), me), /without the sticky bit/);
  assert.match(storeAncestorProblem(dir(0, 0o775), me), /without the sticky bit/);
  assert.match(storeAncestorProblem(dir(1001, 0o755), me), /another account/);
  assert.match(storeAncestorProblem({ type: 'file', uid: 0, mode: 0o644 }, me), /not a directory/);

  // Unknown account or unknown mode bits switch off only the check that needs them.
  assert.equal(storeRootProblem(dir(1001, 0o700), { uid: null, posix: true }), null);
  assert.match(storeRootProblem(dir(1001, 0o770), { uid: null, posix: true }), /writable/);
  assert.equal(storeRootProblem({ type: 'dir', uid: undefined, mode: undefined }, me), null);
  // Windows: type rule only.
  assert.equal(storeRootProblem(dir(1001, 0o777), { uid: null, posix: false }), null);
  assert.equal(storeAncestorProblem(dir(1001, 0o777), { uid: null, posix: false }), null);
});

test('a store root writable by group or others is refused', { skip: !POSIX }, async (t) => {
  const root = join(await workspace(t), 'store');
  await open(root, { create: true });

  for (const mode of [0o770, 0o720, 0o702, 0o777, 0o1777]) {
    await chmod(root, mode);
    await assert.rejects(open(root), rejectsWith('STORE_ROOT_INVALID', /writable by group or others/), `mode ${mode.toString(8)}`);
    await assert.rejects(open(root, { create: true }), rejectsWith('STORE_ROOT_INVALID'), 'create does not bypass the rule');
  }
  await chmod(root, 0o750);
  await open(root);
});

test('a directory above the store root that others can rename entries in is refused', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const parent = join(directory, 'shared');
  await mkdir(parent, { mode: 0o700 });
  const root = join(parent, 'store');
  await open(root, { create: true });

  for (const mode of [0o770, 0o777, 0o702]) {
    await chmod(parent, mode);
    await assert.rejects(open(root), rejectsWith('STORE_ROOT_INVALID', /ancestor directory.*without the sticky bit/), `mode ${mode.toString(8)}`);
  }
  // The same holds two levels up.
  await chmod(parent, 0o700);
  await chmod(directory, 0o770);
  await assert.rejects(open(root), rejectsWith('STORE_ROOT_INVALID', /ancestor directory/));
  await chmod(directory, 0o700);

  // With the sticky bit only the owner of an entry can rename or delete it.
  await chmod(parent, 0o1777);
  await open(root);
});

test('nothing is created below an insecure directory', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const parent = join(directory, 'shared');
  await mkdir(parent, { mode: 0o700 });
  await chmod(parent, 0o777);
  await assert.rejects(open(join(parent, 'store'), { create: true }), rejectsWith('STORE_ROOT_INVALID', /ancestor directory/));
  assert.deepEqual(await readdir(parent), []);
});

test('an ancestor owned by another account is refused, one owned by the superuser is not', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const root = join(directory, 'store');
  await open(root, { create: true });
  const io = createNodeIo();
  // Ownership cannot be changed without privileges, so the adapter reports it. It
  // also plays an ordinary account: everything the real account owns appears as
  // owned by `me`, so the verdicts do not depend on whether the suite runs as the
  // superuser (for whom "my account" and "the superuser" would be the same case).
  const realAccount = io.currentUserId;
  const me = realAccount + 1000;
  const stranger = me + 4242;
  const ownedBy = (uid) => ({
    ...io,
    currentUserId: me,
    async lstat(target) {
      const stat = await io.lstat(target);
      if (stat === null) return stat;
      if (target === directory) return { ...stat, uid };
      return stat.uid === realAccount ? { ...stat, uid: me } : stat;
    },
  });

  await open(root, { io: ownedBy(me) });
  await assert.rejects(open(root, { io: ownedBy(stranger) }), rejectsWith('STORE_ROOT_INVALID', /ancestor directory.*another account/));
  await open(root, { io: ownedBy(0) });
  await open(root, { io: { ...ownedBy(stranger), currentUserId: null } }, 'an unknown account is not a mismatch');
});

test('ancestors are checked from the file-system root down, and a vanished one is refused', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const root = join(directory, 'store');
  await open(root, { create: true });
  const io = createNodeIo();

  const seen = [];
  await open(root, {
    io: {
      ...io,
      async lstat(target) {
        if (!target.startsWith(root)) seen.push(target);
        return io.lstat(target);
      },
    },
  });
  const expected = [];
  for (let current = directory; ; current = dirname(current)) {
    expected.unshift(current);
    if (dirname(current) === current) break;
  }
  assert.deepEqual(seen, expected, 'root to leaf (FIO15-C), every directory exactly once');

  const vanishing = {
    ...io,
    async lstat(target) {
      return target === directory ? null : io.lstat(target);
    },
  };
  await assert.rejects(open(root, { io: vanishing }), rejectsWith('STORE_ROOT_INVALID', /disappeared/));
});

test('a link among the ancestors is resolved once; the store then uses the canonical path', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const real = join(directory, 'real');
  const decoy = join(directory, 'decoy');
  await mkdir(real, { mode: 0o700 });
  await mkdir(decoy, { mode: 0o700 });
  const link = join(directory, 'link');
  await symlink(real, link);

  const store = await open(join(link, 'store'), { create: true });
  assert.equal(store.root, join(real, 'store'));

  // Re-pointing the link afterwards does not move an open store.
  await rm(link);
  await symlink(decoy, link);
  assert.equal((await store.status()).active, null, 'still readable through the canonical path');
  assert.deepEqual(await readdir(decoy), []);

  // A link whose target lies below an insecure directory is judged by the target.
  await chmod(real, 0o777);
  await rm(link);
  await symlink(real, link);
  await assert.rejects(open(join(link, 'store')), rejectsWith('STORE_ROOT_INVALID', /ancestor directory/));
  await chmod(real, 0o700);

  // The root itself is never allowed to be a link.
  await symlink(join(real, 'store'), join(directory, 'store-link'));
  await assert.rejects(open(join(directory, 'store-link')), rejectsWith('STORE_ROOT_INVALID', /not a real directory/));
});

test('an adapter without realpath (the crash-matrix model) keeps the root rule and skips ancestors', { skip: !POSIX }, async (t) => {
  const directory = await workspace(t);
  const root = join(directory, 'store');
  await open(root, { create: true });
  const { realpath: omitted, ...io } = createNodeIo();
  assert.equal(typeof omitted, 'function');

  await chmod(directory, 0o770);
  await open(root, { io });
  await chmod(root, 0o770);
  await assert.rejects(open(root, { io }), rejectsWith('STORE_ROOT_INVALID', /writable by group or others/));
});
