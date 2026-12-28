#!/usr/bin/env node
// Whole refreshes for the comparison with the Updater of python-tuf: a client starts with
// root version 1 and refreshes against one repository state after the other, keeping what
// it stored. That is what a single decision (generate-corpus.mjs) cannot show: what a
// client keeps when a refresh fails, and how it recovers after a key rotation (5.3.11).
//
// Each step names what both clients have to answer and, if they refuse, why. After an
// accepted step all four stored versions are compared, after a refused one the root
// version only: the Updater also stores a timestamp or snapshot whose successor was
// refused, this client does not, on purpose (see refreshClient in client-core.mjs).
//
// A step with `now` runs at that time, all others at the one time of the corpus.
//
// `control`: every scenario with a refusal names one that differs only in the reason for
// it and is accepted in the same place.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { buildChain, encode, KEYS, NOW, PAST, rawMetadata, resign, rootMetadata } from './corpus-metadata.mjs';

const FAST_FORWARD = 1000;
// One day after NOW, the second before it, and the day after it.
const SOON = '2026-09-28T19:45:00Z';
const JUST_BEFORE = '2026-09-28T19:44:59Z';
const LATER = '2026-09-29T19:45:00Z';

/** The files a repository serves: newer roots and one chain, or no chain at all. */
function repository(roots, chain) {
  const files = Object.fromEntries(roots.map((root) => [`${root.signed.version}.root.json`, rawMetadata(root)]));
  if (chain) {
    files['timestamp.json'] = chain.raw.timestampRaw;
    files[`${chain.objects.snapshot.signed.version}.snapshot.json`] = chain.raw.snapshotRaw;
    files[`${chain.objects.targets.signed.version}.targets.json`] = chain.raw.targetsRaw;
  }
  return Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, encode(bytes)]));
}

const accept = (root, timestamp, snapshot, targets) => ({ decision: 'accept', versions: { root, timestamp, snapshot, targets } });
const refuse = (root, browserCode, pythonError) => ({ decision: 'reject', versions: { root }, browser_code: browserCode, python_error: pythonError });

const chain = (timestampVersion, snapshotVersion, targetsVersion, changes = {}) => buildChain({ timestampVersion, snapshotVersion, targetsVersion, ...changes });
const TIMESTAMP_B = { timestampSigner: 'timestampB' };
const SNAPSHOT_B = { snapshotSigner: 'snapshotB' };
const BOTH_B = { ...TIMESTAMP_B, ...SNAPSHOT_B };
const root2 = (changes = {}) => rootMetadata({ version: 2, ...changes });
const rotateTimestamp = root2({ timestampName: 'timestampB' });
const rotateSnapshot = root2({ snapshotName: 'snapshotB' });
const rotateBoth = root2({ timestampName: 'timestampB', snapshotName: 'snapshotB' });

/** Three root keys, the third has not signed yet: tuf-on-ci publishes that as `sig: ""`. */
function rootWithPlaceholder(version, { snapshotThreshold = 1 } = {}) {
  const root = rootMetadata({ version, rootNames: ['rootA', 'rootB', 'rootC'] });
  root.signed.roles.snapshot.threshold = snapshotThreshold;
  resign(root, ['rootA', 'rootB']);
  root.signatures.push({ keyid: KEYS.rootC.keyId, sig: '' });
  return root;
}

/** Signed by its threshold, once in capitals, next to signatures that count for nothing. */
function rootWithOtherSignatures(version) {
  const root = rootMetadata({ version, rootNames: ['rootA', 'rootB', 'rootC'], signerNames: ['rootA', 'rootB'] });
  root.signatures[1].sig = root.signatures[1].sig.toUpperCase();
  root.signatures.push({ keyid: KEYS.rootC.keyId, sig: '00' }, { keyid: 'f'.repeat(64), sig: '30'.repeat(71) });
  return root;
}

/** Its snapshot role names a key that `keys` does not have. */
function rootWithMissingKey(version) {
  const root = rootMetadata({ version });
  root.signed.roles.snapshot.keyids = ['f'.repeat(64)];
  resign(root, ['rootA', 'rootB']);
  return root;
}

export function scenarios() {
  const honest = { mirror: repository([], chain(2, 2, 2)), expect: accept(1, 2, 2, 2) };
  const forwarded = (timestamp, snapshot, targets) => ({
    mirror: repository([], chain(timestamp, snapshot, targets)),
    expect: accept(1, timestamp, snapshot, targets),
  });
  const rotated = { mirror: repository([rotateTimestamp], chain(3, 3, 3, TIMESTAMP_B)), expect: accept(2, 3, 3, 3) };
  // Whoever holds the revoked timestamp key can still sign for the old root.
  const revokedKey = (expect) => ({ mirror: repository([], chain(9, 9, 9)), expect });

  const EXPIRED = refuse(1, 'EXPIRED_METADATA', 'ExpiredMetadataError');
  const shortTimestamp = (now = NOW, expect = accept(1, 2, 2, 2)) => (
    { now, mirror: repository([], chain(2, 2, 2, { timestampExpires: SOON })), expect });

  return [
    // A signed root is published for good and every client has to pass through it. One
    // that is refused although it is signed locks the client out of all later ones.
    {
      name: 'a-root-with-an-unsigned-placeholder-is-accepted',
      steps: [honest, { mirror: repository([rootWithPlaceholder(2)], chain(3, 3, 3)), expect: accept(2, 3, 3, 3) }],
    },
    {
      name: 'a-signed-root-is-accepted-whatever-else-is-in-its-signatures',
      steps: [honest, { mirror: repository([rootWithOtherSignatures(2)], chain(3, 3, 3)), expect: accept(2, 3, 3, 3) }],
    },
    {
      name: 'a-role-that-names-a-missing-key-is-repaired-by-the-next-root',
      control: 'a-root-with-an-unsigned-placeholder-is-accepted',
      steps: [
        honest,
        { mirror: repository([rootWithMissingKey(2)], chain(3, 3, 3)), expect: refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError') },
        { mirror: repository([rootWithMissingKey(2), root2({ version: 3 })], chain(3, 3, 3)), expect: accept(3, 3, 3, 3) },
      ],
    },
    {
      name: 'a-role-nobody-can-sign-is-repaired-by-the-next-root',
      control: 'a-root-with-an-unsigned-placeholder-is-accepted',
      steps: [
        honest,
        {
          mirror: repository([rootWithPlaceholder(2, { snapshotThreshold: 2 })], chain(3, 3, 3)),
          expect: refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError'),
        },
        {
          mirror: repository([rootWithPlaceholder(2, { snapshotThreshold: 2 }), rootWithPlaceholder(3)], chain(3, 3, 3)),
          expect: accept(3, 3, 3, 3),
        },
      ],
    },
    {
      name: 'rotated-timestamp-key-clears-its-floor',
      steps: [forwarded(FAST_FORWARD, 2, 2), rotated],
    },
    {
      name: 'without-rotation-the-timestamp-floor-stays',
      control: 'rotated-timestamp-key-clears-its-floor',
      steps: [
        forwarded(FAST_FORWARD, 2, 2),
        { mirror: repository([], chain(3, 3, 3)), expect: refuse(1, 'TIMESTAMP_ROLLBACK', 'BadVersionNumberError') },
      ],
    },
    {
      name: 'another-root-key-alone-clears-no-floor',
      control: 'rotated-timestamp-key-clears-its-floor',
      steps: [
        forwarded(FAST_FORWARD, 2, 2),
        {
          mirror: repository([root2({ rootNames: ['rootB', 'rootC'], signerNames: ['rootA', 'rootB', 'rootC'] })], chain(3, 3, 3)),
          expect: refuse(2, 'TIMESTAMP_ROLLBACK', 'BadVersionNumberError'),
        },
      ],
    },
    {
      name: 'both-rotated-clear-a-forwarded-snapshot',
      steps: [
        forwarded(FAST_FORWARD, FAST_FORWARD, 2),
        { mirror: repository([rotateBoth], chain(3, 3, 3, BOTH_B)), expect: accept(2, 3, 3, 3) },
      ],
    },
    {
      name: 'rotated-snapshot-key-clears-the-targets-floor',
      steps: [
        forwarded(2, 2, FAST_FORWARD),
        { mirror: repository([rotateSnapshot], chain(3, 3, 3, SNAPSHOT_B)), expect: accept(2, 3, 3, 3) },
      ],
    },
    {
      name: 'without-rotation-the-targets-floor-stays',
      control: 'rotated-snapshot-key-clears-the-targets-floor',
      steps: [
        forwarded(2, 2, FAST_FORWARD),
        { mirror: repository([], chain(3, 3, 3)), expect: refuse(1, 'TARGETS_ROLLBACK', 'BadVersionNumberError') },
      ],
    },
    // The forwarded files were signed with the old snapshot key, and only that key was
    // replaced, so the replayed timestamp is still valid and its snapshot is not.
    {
      name: 'a-replayed-timestamp-without-a-valid-snapshot-is-no-floor',
      control: 'a-new-snapshot-key-is-accepted',
      steps: [
        honest,
        {
          mirror: repository([rotateSnapshot], chain(FAST_FORWARD, FAST_FORWARD, 2)),
          expect: refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError'),
        },
        {
          mirror: repository([rotateSnapshot], chain(3, 3, 3, SNAPSHOT_B)),
          expect: accept(2, 3, 3, 3),
          // python-tuf stored the replayed timestamp at once (5.4.5) and refuses every
          // honest one from then on.
          python_differs: refuse(2, null, 'BadVersionNumberError'),
        },
      ],
    },
    {
      name: 'a-new-snapshot-key-is-accepted',
      steps: [honest, { mirror: repository([rotateSnapshot], chain(3, 3, 3, SNAPSHOT_B)), expect: accept(2, 3, 3, 3) }],
    },
    {
      name: 'rotated-snapshot-key-clears-a-forwarded-snapshot',
      control: 'both-rotated-clear-a-forwarded-snapshot',
      steps: [
        forwarded(2, FAST_FORWARD, 2),
        {
          mirror: repository([rotateSnapshot], chain(3, 3, 3, SNAPSHOT_B)),
          expect: accept(2, 3, 3, 3),
          // 5.3.11 deletes both files if either key changed. python-tuf keeps a timestamp
          // that still verifies, and with it the snapshot version recorded there; its own
          // test says that this recovery needs both keys to be rotated.
          python_differs: refuse(2, null, 'BadVersionNumberError'),
        },
      ],
    },
    {
      name: 'a-verified-root-survives-a-failed-refresh',
      control: 'without-the-new-root-the-old-key-still-counts',
      steps: [
        honest,
        { mirror: repository([rotateTimestamp]), expect: refuse(2, 'HTTP_STATUS', 'DownloadHTTPError') },
        revokedKey(refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError')),
        rotated,
      ],
    },
    {
      name: 'without-the-new-root-the-old-key-still-counts',
      control: 'rotated-timestamp-key-clears-its-floor',
      steps: [
        honest,
        { mirror: {}, expect: refuse(1, 'HTTP_STATUS', 'DownloadHTTPError') },
        revokedKey(accept(1, 9, 9, 9)),
      ],
    },
    {
      name: 'a-verified-root-survives-a-forged-one-after-it',
      control: 'two-roots-in-one-refresh',
      steps: [
        honest,
        {
          mirror: repository([rotateTimestamp, rootMetadata({ version: 3, timestampName: 'timestampB', signerNames: ['rootC'] })], chain(3, 3, 3, TIMESTAMP_B)),
          expect: refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError'),
        },
        revokedKey(refuse(2, 'SIGNATURE_THRESHOLD', 'UnsignedMetadataError')),
      ],
    },
    {
      name: 'two-roots-in-one-refresh',
      steps: [
        honest,
        {
          mirror: repository([rotateTimestamp, rootMetadata({ version: 3, timestampName: 'timestampB' })], chain(3, 3, 3, TIMESTAMP_B)),
          expect: accept(3, 3, 3, 3),
        },
      ],
    },
    {
      name: 'an-expired-root-is-kept-and-ends-the-refresh',
      control: 'two-roots-in-one-refresh',
      steps: [
        honest,
        {
          mirror: repository([root2({ timestampName: 'timestampB', expires: PAST })], chain(3, 3, 3, TIMESTAMP_B)),
          expect: refuse(2, 'EXPIRED_METADATA', 'ExpiredMetadataError'),
        },
        {
          mirror: repository([rootMetadata({ version: 3, timestampName: 'timestampB' })], chain(3, 3, 3, TIMESTAMP_B)),
          expect: accept(3, 3, 3, 3),
        },
      ],
    },
    // A mirror that keeps serving the same files holds the client at an old state. The
    // refresh has nothing to store then, and has to notice by the clock alone (5.4.4).
    {
      name: 'the-same-timestamp-is-accepted-until-the-second-before-it-expires',
      steps: [shortTimestamp(), shortTimestamp(JUST_BEFORE)],
    },
    {
      name: 'the-same-timestamp-is-refused-from-the-second-it-expires',
      control: 'the-same-timestamp-is-accepted-until-the-second-before-it-expires',
      steps: [
        shortTimestamp(),
        shortTimestamp(SOON, EXPIRED),
        { now: LATER, mirror: repository([], chain(3, 2, 2)), expect: accept(1, 3, 2, 2) },
      ],
    },
    {
      name: 'a-newer-timestamp-replaces-an-expired-one',
      steps: [shortTimestamp(), { now: LATER, mirror: repository([], chain(3, 3, 3)), expect: accept(1, 3, 3, 3) }],
    },
    {
      name: 'an-expired-timestamp-is-still-a-floor',
      control: 'a-newer-timestamp-replaces-an-expired-one',
      steps: [
        { mirror: repository([], chain(FAST_FORWARD, 2, 2, { timestampExpires: SOON })), expect: accept(1, FAST_FORWARD, 2, 2) },
        { now: LATER, mirror: repository([], chain(3, 3, 3)), expect: refuse(1, 'TIMESTAMP_ROLLBACK', 'BadVersionNumberError') },
      ],
    },
    {
      name: 'a-new-timestamp-does-not-extend-an-expired-snapshot',
      control: 'a-newer-timestamp-replaces-an-expired-one',
      steps: [
        { mirror: repository([], chain(2, 2, 2, { snapshotExpires: SOON })), expect: accept(1, 2, 2, 2) },
        { now: LATER, mirror: repository([], chain(3, 2, 2, { snapshotExpires: SOON })), expect: EXPIRED },
        { now: LATER, mirror: repository([], chain(4, 3, 2)), expect: accept(1, 4, 3, 2) },
      ],
    },
    {
      name: 'a-new-snapshot-does-not-extend-expired-targets',
      control: 'a-newer-timestamp-replaces-an-expired-one',
      steps: [
        { mirror: repository([], chain(2, 2, 2, { targetsExpires: SOON })), expect: accept(1, 2, 2, 2) },
        { now: LATER, mirror: repository([], chain(3, 3, 2, { targetsExpires: SOON })), expect: EXPIRED },
        { now: LATER, mirror: repository([], chain(4, 4, 3)), expect: accept(1, 4, 4, 3) },
      ],
    },
    {
      name: 'a-root-that-expires-later-ends-the-refresh-until-its-successor',
      control: 'a-newer-timestamp-replaces-an-expired-one',
      steps: [
        { mirror: repository([root2({ expires: SOON })], chain(2, 2, 2)), expect: accept(2, 2, 2, 2) },
        { now: LATER, mirror: repository([root2({ expires: SOON })], chain(3, 3, 3)), expect: { ...EXPIRED, versions: { root: 2 } } },
        { now: LATER, mirror: repository([root2({ expires: SOON }), root2({ version: 3 })], chain(3, 3, 3)), expect: accept(3, 3, 3, 3) },
      ],
    },
    // The limit of all of the above, in both clients: the clock is not checked against
    // anything, so setting it back makes expired metadata valid again.
    {
      name: 'a-clock-set-back-revives-expired-metadata',
      control: 'the-same-timestamp-is-accepted-until-the-second-before-it-expires',
      steps: [shortTimestamp(), shortTimestamp(LATER, EXPIRED), shortTimestamp()],
    },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outputPath = process.argv[2];
  if (!outputPath) throw new Error('usage: node generate-refresh-corpus.mjs <output.json>');
  const list = scenarios();
  writeFileSync(outputPath, `${JSON.stringify({
    schema_version: 1,
    now: NOW,
    trusted_root_b64: encode(rawMetadata(rootMetadata())),
    scenarios: list,
  }, null, 2)}\n`);
  console.log(`wrote ${list.length} refresh scenarios to ${outputPath}`);
}
