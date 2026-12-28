#!/usr/bin/env node
// Source-bound mutation study for the TUF spike (#59 review).
//
// Each mutant is one exact, anchored edit of a guard in the code under test.
// Anchors carry no line ending, so the study works on LF and CRLF checkouts.
// The study copies spike/tuf-offline-metadata, tests/tuf and scripts/lib into a
// temporary root, applies the edit there (never in the checkout) and asks the
// selected detectors about the copy:
//
//   unit          the witness: the one test that has to notice this mutant. It counts
//                 only if an assertion in it failed (scripts/lib/mutation-verdict.js);
//                 a test that merely threw did not say what it expected
//   differential  corpus -> Browser oracle, every decision vs. expected_browser
//   python        the same corpus through python_tuf_oracle.py and
//                 compare-results.mjs, and whole refreshes through the Updater
//                 (compare-refresh.mjs; needs --python <interpreter>)
//
// `detectableBy` is a claim and is checked: a mutant is `killed` when exactly the
// detectors it names noticed it. `misattributed` means that one of them saw nothing or
// that another one did; `crashed` that a detector gave no verdict (syntax error, oracle
// exit != 0, a witness that threw, hung, was skipped or does not exist). Neither is a
// kill, so a broken edit cannot pass for a detected one.
//
// First the unchanged source: every witness has to pass in the environment its mutant
// gets, or no mutant is judged.
//
// Usage:
//   node mutation-study.mjs <report.json> [--python <exe>]
//        [--detectors unit,differential,python] [--mutants id,id]
//        [--require-all]
// Exit 1 if the baseline is not clean, an evaluated mutant is not `killed`, or (with
// --require-all) a mutant could not be evaluated because its detector was not selected.

import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyEdits, isBaseline, VERDICTS } from '../../../scripts/lib/mutation-verdict.js';
import { inParallel, runInGroup, runWitness, stopOnSignals } from '../../../scripts/lib/witness-run.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SPIKE = 'spike/tuf-offline-metadata';
const DIFF = `${SPIKE}/differential`;
const CLIENT = `${SPIKE}/client/client-core.mjs`;
const ALL_DETECTORS = ['unit', 'differential', 'python'];

export const MUTANTS = Object.freeze([
  {
    id: 'role-binding-removed',
    description: 'verifyRoleSignatures counts any key in root.keys (role.keyids check removed)',
    file: `${SPIKE}/tuf-offline.js`,
    find: '    if (!role.keyids.includes(signature.keyid)) continue;',
    replace: '    // MUTANT: role.keyids check removed',
    witness: { file: 'tuf-offline-hardening.test.js', test: 'timestamp signed by the snapshotA key' },
    detectableBy: ['unit', 'differential', 'python'],
  },
  {
    id: 'role-binding-skipped-for-root',
    description: 'verifyRoleSignatures skips the role.keyids check for the root role only',
    file: `${SPIKE}/tuf-offline.js`,
    find: '    if (!role.keyids.includes(signature.keyid)) continue;',
    replace: "    if (roleName !== 'root' && !role.keyids.includes(signature.keyid)) continue; // MUTANT",
    witness: { file: 'tuf-differential-gates.test.js', test: 'root v2 signed-by-timestampA-snapshotA-keys' },
    detectableBy: ['unit', 'differential', 'python'],
  },
  {
    id: 'keyid-non-canonical',
    description: 'keyIdFor hashes JSON.stringify(key) instead of the canonical encoding',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  return sha256(canonicalBytes(key, limits));',
    replace: '  return sha256(Buffer.from(JSON.stringify(key), \'utf8\'));',
    // Self-consistent drift: corpus and verifier share keyIdFor, so only the
    // independent python keyid recomputation can see it. The whole file is the witness
    // that the tests of the core do NOT notice.
    witness: { file: 'tuf-offline.test.js', test: '.' },
    detectableBy: ['python'],
  },
  // --- stateful rollback (R8 roadmap 2026-11-15): each floor has a corpus case that
  // only this check rejects, so both oracles must see its removal.
  {
    id: 'snapshot-rollback-check-removed',
    description: 'a timestamp that points to an older snapshot than the trusted one is accepted',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  if (snapshotDescriptor.version < trustedVersions.snapshot) {',
    replace: '  if (false) { // MUTANT: snapshot rollback floor removed',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'the snapshot floor is what the trusted timestamp says' },
    detectableBy: ['unit', 'differential', 'python'],
  },
  {
    id: 'targets-rollback-check-removed',
    description: 'a snapshot that points to an older targets version than the trusted one is accepted',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  if (targetsDescriptor.version < trustedTargetsVersion) {',
    replace: '  if (false) { // MUTANT: targets rollback floor removed',
    witness: { file: 'tuf-offline.test.js', test: 'rejects rollback of targets metadata' },
    detectableBy: ['unit', 'differential', 'python'],
  },
  {
    id: 'timestamp-rollback-check-removed',
    description: 'a timestamp older than the trusted one is accepted',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  if (metadata.signed.version < trustedVersions.timestamp) {',
    replace: '  if (false) { // MUTANT: timestamp rollback floor removed',
    witness: { file: 'tuf-offline.test.js', test: 'rejects timestamp rollback' },
    detectableBy: ['unit', 'differential', 'python'],
  },
  // --- a signed root is published for good: refusing it locks the client out of all later ones
  {
    id: 'other-signature-refuses-the-file',
    description: 'an entry that is no Ed25519 signature (empty, other type) refuses a file that is signed',
    file: `${SPIKE}/tuf-offline.js`,
    find: "    if (typeof signature.sig !== 'string' || !ED25519_SIGNATURE.test(signature.sig)) continue;",
    replace: "    if (typeof signature.sig !== 'string' || !ED25519_SIGNATURE.test(signature.sig)) fail('INVALID_SIGNATURE', 'MUTANT');",
    witness: { file: 'tuf-offline.test.js', test: 'a root signed by its threshold is accepted' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'signature-format-not-checked',
    description: 'a signature with something behind it counts (Buffer.from stops at the first character that is no hex)',
    file: `${SPIKE}/tuf-offline.js`,
    find: "    if (typeof signature.sig !== 'string' || !ED25519_SIGNATURE.test(signature.sig)) continue;",
    replace: "    if (typeof signature.sig !== 'string') continue; // MUTANT",
    witness: { file: 'tuf-offline.test.js', test: 'a root signed by its threshold is accepted' },
    detectableBy: ['unit'],
  },
  {
    id: 'signature-in-capitals-not-counted',
    description: 'a signature in capital hex does not count',
    file: `${SPIKE}/tuf-offline.js`,
    find: 'const ED25519_SIGNATURE = /^[0-9a-f]{128}$/i;',
    replace: 'const ED25519_SIGNATURE = /^[0-9a-f]{128}$/; // MUTANT',
    witness: { file: 'tuf-offline.test.js', test: 'a root signed by its threshold is accepted' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'canonical-strings-as-json',
    description: 'a control character is signed as its JSON escape instead of as it is',
    file: `${SPIKE}/tuf-offline.js`,
    find: "const canonicalString = (value) => `\"${value.replace(/[\"\\\\]/g, '\\\\$&')}\"`;",
    replace: 'const canonicalString = (value) => JSON.stringify(value); // MUTANT',
    witness: { file: 'tuf-offline.test.js', test: 'canonical JSON escapes only the quote' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'missing-role-key-refuses-root',
    description: 'a root is refused because one of its roles names a key that it does not have',
    file: `${SPIKE}/tuf-offline.js`,
    find: '    assertPositiveInteger(role.threshold, `${roleName}.threshold`);',
    replace: "    assertPositiveInteger(role.threshold, `${roleName}.threshold`); if (role.keyids.some((id) => !Object.hasOwn(rootSigned.keys, id))) fail('UNKNOWN_ROLE_KEY', 'MUTANT');",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'unreachable-threshold-refuses-root',
    description: 'a root is refused because one of its roles has a threshold above its key count',
    file: `${SPIKE}/tuf-offline.js`,
    find: '    assertPositiveInteger(role.threshold, `${roleName}.threshold`);',
    replace: "    assertPositiveInteger(role.threshold, `${roleName}.threshold`); if (role.threshold > role.keyids.length) fail('INVALID_THRESHOLD', 'MUTANT');",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'invalid-clock-accepted',
    description: 'compared with an invalid clock nothing is ever expired',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  assertValidTime(fixedStartTime);',
    replace: '  // MUTANT: the clock is not checked',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'with an invalid clock a refresh stops' },
    detectableBy: ['unit'],
  },
  {
    id: 'retained-version-binding-removed',
    description: 'verifyRetainedMetadataDescriptor no longer compares the descriptor version',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  if (metadata.signed?.version !== descriptor.version) {',
    replace: '  if (false) { // MUTANT: version binding removed',
    witness: { file: 'tuf-client-cli.test.js', test: 'whose version it does not .one above.' },
    detectableBy: ['unit'],
  },
  // --- stateful client: trusted-state boundary (P2-BR59-01) ----------------
  {
    id: 'client-load-skips-secure-directory',
    description: 'loadTrustedState() uses the requested path unchecked',
    file: CLIENT,
    // The check runs inside each read attempt since BR64-02 (readSettledTrustedState).
    find: '      const metadataDir = await secureMetadataDir(requestedDir, probes.directory);',
    replace: '      const metadataDir = resolve(requestedDir); // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'another account cannot plant or reach trusted state' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-init-skips-secure-directory',
    description: 'initClient() bootstraps into the requested path unchecked',
    file: CLIENT,
    find: 'export async function initClient(requestedDir, trustedRootPath, limits = DEFAULT_LIMITS, probes = {}) {',
    replace: 'export async function initClient(requestedDir, trustedRootPath, limits = DEFAULT_LIMITS, probes = {}) { const secureMetadataDir = async (dir) => resolve(dir); // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'another account cannot plant or reach trusted state' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-entry-group-write-ignored',
    description: 'trusted directory/files: only the world-write bit is refused',
    file: CLIENT,
    find: "  if (posix && (stat.mode & 0o022) !== 0) return 'is writable by group or others';",
    replace: "  if (posix && (stat.mode & 0o002) !== 0) return 'is writable by group or others'; // MUTANT",
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the trusted-state boundary rule' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-entry-owner-ignored',
    description: 'trusted directory/files: a foreign owner is accepted',
    file: CLIENT,
    find: "  if (uid !== null && stat.uid !== uid) return 'is owned by another account';",
    replace: '  // MUTANT: owner check removed',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the trusted-state boundary rule' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-entry-type-ignored',
    description: 'trusted directory/files: links and special files are accepted',
    file: CLIENT,
    find: '  if (directory ? !stat.isDirectory() : !stat.isFile()) {',
    replace: '  if (false) { // MUTANT: type rule removed',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the trusted-state boundary rule' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-ancestor-walk-removed',
    description: 'directories above the trusted state are not checked',
    file: CLIENT,
    find: '      if (problem !== null) insecure(`ancestor directory ${ancestor}`, problem, ancestor, stat);',
    replace: '      // MUTANT: ancestor problems ignored',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'a directory above the trusted state' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-ancestor-sticky-refused',
    description: 'a sticky, world-writable ancestor such as /tmp is refused',
    file: CLIENT,
    find: '  if ((stat.mode & 0o022) !== 0 && (stat.mode & STICKY_BIT) === 0) {',
    replace: '  if ((stat.mode & 0o022) !== 0) { // MUTANT: sticky exception removed',
    // The oracle of the whole refreshes works below the system's temporary directory.
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the ancestor rule' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-ancestor-write-ignored',
    description: 'an ancestor that others can write without the sticky bit is accepted',
    file: CLIENT,
    find: '  if ((stat.mode & 0o022) !== 0 && (stat.mode & STICKY_BIT) === 0) {',
    replace: '  if (false) { // MUTANT: ancestor write bits ignored',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the ancestor rule' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-ancestor-owner-ignored',
    description: 'an ancestor owned by another (non-superuser) account is accepted',
    file: CLIENT,
    find: "  if (uid !== null && stat.uid !== uid && stat.uid !== 0) return 'is owned by another account';",
    replace: '  // MUTANT: ancestor owner check removed',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the ancestor rule' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-io-through-requested-path',
    description: 'IO keeps using the requested path instead of the checked canonical one',
    file: CLIENT,
    find: '    directory = join(canonicalExisting, ...missing);',
    replace: '    directory = absolute; // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'a directory above the trusted state' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-leaf-checked-through-requested-path',
    description: 'the metadata directory is judged through the requested path, IO uses the canonical one',
    file: CLIENT,
    find: '  const leaf = await lstatMaybe(directory);',
    replace: '  const leaf = await lstatMaybe(absolute); // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'the metadata directory is judged on the canonical path' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-init-trusts-mkdir',
    description: 'initClient() writes into whatever mkdir -p found, without checking it again',
    file: CLIENT,
    find: '      const recheck = await secureMetadataDir(requestedDir);',
    replace: '      const recheck = metadataDir; // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'init checks the location again' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-init-recheck-ignores-location',
    description: 'the re-check after mkdir accepts a directory that resolves elsewhere',
    file: CLIENT,
    find: '      if (recheck !== metadataDir) {',
    replace: '      if (false) { // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'init checks the location again' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-mkdir-not-private',
    description: 'missing directories are created with the default (umask) mode',
    file: CLIENT,
    find: '    await mkdir(directory, { recursive: true, mode: 0o700 });',
    replace: '    await mkdir(directory, { recursive: true }); // MUTANT',
    witness: { file: 'tuf-client-trust-boundary.test.js', test: 'init checks the location again' },
    detectableBy: ['unit'],
  },
  // --- stateful client: 5.3.11 reset marker (#57/#59, C5, C6) ---------------
  {
    id: 'client-marker-keeps-targets-floor',
    description: 'under a reset the retained targets.json still sets the targets floor',
    file: CLIENT,
    find: '        targets: retainedTargets?.signed.version ?? 0,',
    replace: '        targets: rollbackStateReset && targets !== null ? targets.signed.version : (retainedTargets?.signed.version ?? 0), // MUTANT',
    witness: { file: 'tuf-client-cli.test.js', test: 'the rollback reset marker resets on load' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-marker-names-new-root',
    description: 'C5 reverted: a pending reset is re-tied to the new root',
    file: CLIENT,
    find: '    if (timestampKeysRotated || snapshotKeysRotated) resetSince ??= nextVersion;',
    replace: '    if (timestampKeysRotated || snapshotKeysRotated || resetSince !== null) resetSince = nextVersion; // MUTANT',
    witness: { file: 'tuf-client-cli.test.js', test: 'a pending rotation reset survives a crash' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-marker-never-written',
    description: 'a root that rotates keys goes down without the reset marker',
    file: CLIENT,
    find: '    } else if (markerNames !== resetSince) {',
    replace: '    } else if (false) { // MUTANT: marker never written',
    witness: { file: 'tuf-client-cli.test.js', test: 'a crash after root.json keeps the TUF 5.3.11 rotation reset' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-marker-never-removed',
    description: 'the reset marker stays after a complete refresh',
    file: CLIENT,
    find: '    if (pendingSince !== null) await removeRollbackResetMarker(metadataDir, writes);',
    replace: '    // MUTANT: marker never removed',
    witness: { file: 'tuf-client-cli.test.js', test: 'a pending rotation reset survives a crash' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-marker-removed-before-targets',
    description: 'the reset marker comes off before targets.json is down',
    file: CLIENT,
    find: "    await store('targets', targets);",
    replace: "    if (pendingSince !== null) await removeRollbackResetMarker(metadataDir, writes); await store('targets', targets); // MUTANT",
    witness: { file: 'tuf-client-cli.test.js', test: 'a crash after the new timestamp.json keeps the reset' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-marker-removed-before-snapshot',
    description: 'the reset marker comes off before snapshot.json is down',
    file: CLIENT,
    find: "    await store('snapshot', snapshot);",
    replace: "    if (pendingSince !== null) await removeRollbackResetMarker(metadataDir, writes); await store('snapshot', snapshot); // MUTANT",
    witness: { file: 'tuf-client-cli.test.js', test: 'a crash after the new timestamp.json keeps the reset' },
    detectableBy: ['unit'],
  },
  // --- stateful client: every verified root is stored at once (5.3.8) --------
  {
    id: 'client-root-waits-for-timestamp',
    description: 'a verified root is stored only if the repository also has a timestamp',
    file: CLIENT,
    find: "    writes.push(await atomicWriteFile(rolePath(metadataDir, 'root'), bytes));",
    replace: "    if (await fetchBytes(childUrl(metadataBase, 'timestamp.json'), { maxBytes: limitValue(limits, 'metadataBytes'), allowNotFound: true }) === null) fail('HTTP_STATUS', 'MUTANT'); writes.push(await atomicWriteFile(rolePath(metadataDir, 'root'), bytes));",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'after a failed refresh the start without a network' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-root-waits-for-next-root',
    description: 'a verified root is stored only if the one after it verifies too',
    file: CLIENT,
    find: "    writes.push(await atomicWriteFile(rolePath(metadataDir, 'root'), bytes));",
    replace: "    const ahead = await fetchBytes(childUrl(metadataBase, `${nextVersion + 1}.root.json`), { maxBytes: limitValue(limits, 'metadataBytes'), allowNotFound: true }); if (ahead !== null) verifyNextRoot(candidate, parseTufMetadataBytes(ahead, limits, 'mutant'), limits); writes.push(await atomicWriteFile(rolePath(metadataDir, 'root'), bytes)); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-root-stored-unverified',
    description: 'the next root is stored before its signatures are checked',
    file: CLIENT,
    find: '    const { timestampKeysRotated, snapshotKeysRotated } = verifyNextRoot(root, candidate, limits);',
    replace: "    await atomicWriteFile(rolePath(metadataDir, 'root'), bytes); const { timestampKeysRotated, snapshotKeysRotated } = verifyNextRoot(root, candidate, limits); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-root-before-marker',
    description: 'a root that rotates keys goes down before the reset marker',
    file: CLIENT,
    find: '    } else if (markerNames !== resetSince) {',
    replace: "    } else if (markerNames !== resetSince) { await atomicWriteFile(rolePath(metadataDir, 'root'), bytes); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a key added to the timestamp role resets the floors' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-later-rotation-renames-reset',
    description: 'a second rotation re-ties a pending reset to its own root',
    file: CLIENT,
    find: '    if (timestampKeysRotated || snapshotKeysRotated) resetSince ??= nextVersion;',
    replace: '    if (timestampKeysRotated || snapshotKeysRotated) resetSince = nextVersion; // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a second rotation does not take over the reset' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-stale-marker-adopted',
    description: 'a marker whose root never went down applies to another root of that version',
    file: CLIENT,
    find: '    if (resetSince === null) {',
    replace: '    if (false) { // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a marker whose root never went down' },
    detectableBy: ['unit'],
  },
  // --- stateful client: verify before the next request, store the chain together --
  {
    id: 'client-snapshot-requested-unverified',
    description: 'the snapshot that an unverified timestamp names is requested',
    file: CLIENT,
    find: "  const timestamp = await fetchRole('timestamp');",
    replace: "  const timestamp = await fetchRole('timestamp'); await fetchRole('snapshot', timestamp.metadata.signed.meta['snapshot.json'].version).catch(() => {}); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'nothing is requested that only an unverified file named' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-targets-requested-unverified',
    description: 'the targets that an unverified snapshot names are requested',
    file: CLIENT,
    find: "    const snapshot = await fetchRole('snapshot', snapshotDescriptor.version);",
    replace: "    const snapshot = await fetchRole('snapshot', snapshotDescriptor.version); await fetchRole('targets', snapshot.metadata.signed.meta['targets.json'].version).catch(() => {}); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'nothing is requested that only an unverified file named' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-timestamp-stored-alone',
    description: 'a verified timestamp is stored before its snapshot is there (TUF 5.4.5, deliberately not done)',
    file: CLIENT,
    find: "    const snapshot = await fetchRole('snapshot', snapshotDescriptor.version);",
    replace: "    if (!resumed) await store('timestamp', timestamp); const snapshot = await fetchRole('snapshot', snapshotDescriptor.version); // MUTANT",
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a mirror that withholds a snapshot' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-snapshot-floor-from-file-only',
    description: 'the snapshot floor ignores what the trusted timestamp already names',
    file: CLIENT,
    find: "          timestamp?.signed.meta?.['snapshot.json']?.version ?? 0,",
    replace: '          0, // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'the snapshot floor is what the trusted timestamp says' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-leftover-marker-kept',
    description: 'a complete refresh without a reset keeps the marker of one that never committed its root',
    file: CLIENT,
    find: '    if (pendingSince === null) {',
    replace: '    if (pendingSince === null) { const removeRollbackResetMarker = async () => {}; // MUTANT',
    witness: { file: 'tuf-client-cli.test.js', test: 'a complete refresh without a reset clears a stale marker' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-reset-without-marker-not-recorded',
    description: 'files that no longer verify are replaced without a marker that says so',
    file: CLIENT,
    find: '    } else if (local.rollbackStateReset.resetPendingSinceRoot === null) {',
    replace: '    } else if (false) { // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a reset without a marker' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-refresh-ignores-stored-root',
    description: 'the refresh goes on with the state from before the new root',
    file: CLIENT,
    find: '  const local = rootUpdate.rootBytes === null ? before : await loadTrustedState(metadataDir, limits);',
    replace: '  const local = before; // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-root-readback-unchecked',
    description: 'the read-back does not compare the root with the one just stored',
    file: CLIENT,
    find: '  const stored = { root: rootUpdate.rootBytes ?? undefined };',
    replace: '  const stored = {}; // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'a root changed after it was stored' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-final-root-expiry-ignored',
    description: 'an expired final root does not end the refresh',
    file: `${SPIKE}/tuf-offline.js`,
    find: "  assertNotExpired(root.signed.expires, now, 'root');",
    replace: '  // MUTANT: expiry of the final root ignored',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-unchanged-timestamp-never-expires',
    description: 'a repository that keeps serving one timestamp is believed after that has expired',
    file: CLIENT,
    find: '    assertRetainedMetadataFinal({ local, now, limits });\n    return true;',
    replace: '    return true; // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'expired-one-second-late',
    description: 'metadata is still accepted at the very time it expires',
    file: `${SPIKE}/tuf-offline.js`,
    find: '  if (expiry <= fixedStartTime.getTime()) {',
    replace: '  if (expiry < fixedStartTime.getTime()) { // MUTANT',
    witness: { file: 'tuf-refresh-scenarios.test.js', test: 'every refresh scenario ends as the specification says' },
    detectableBy: ['unit', 'python'],
  },
  {
    id: 'client-read-identity-ignored',
    description: 'the descriptor is read even if it is another object than the one checked',
    file: CLIENT,
    find: '    if (!sameObject(before, opened)) {',
    replace: '    if (false) { // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'another regular file renamed in after the check' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-identity-dev-only',
    description: 'object identity compares the device but not the inode',
    file: CLIENT,
    find: '  return left.dev === right.dev && left.ino === right.ino;',
    replace: '  return left.dev === right.dev; // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'another regular file renamed in after the check' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-descriptor-unchecked',
    description: 'the account rule is not repeated on the open descriptor',
    file: CLIENT,
    find: "    checkEntry(opened, 'on the open descriptor');",
    replace: '    // MUTANT: no check on the descriptor',
    witness: { file: 'tuf-client-read-once.test.js', test: 'rights opened up after the check' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-change-ignored',
    description: 'a change of the file while it is read goes unnoticed',
    file: CLIENT,
    find: '    if (contentStamp(after) !== contentStamp(opened)) {',
    replace: '    if (false) { // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a file changed in place while it is read' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-stamp-ignores-ctime',
    description: 'a status change or a replacement during the read goes unnoticed',
    file: CLIENT,
    find: '  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;',
    replace: '  return `${stat.size}:${stat.mtimeNs}`; // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a status change alone during the read' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-twice-by-path',
    description: 'the returned bytes come from a second read of the path',
    file: CLIENT,
    find: '    return bytes;',
    replace: '    return await readFile(path); // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'reading past the limit yields' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-read-directory-swap-ignored',
    description: 'role files of two directory instances are accepted as one state',
    file: CLIENT,
    find: '  if (directoryAfter === null || !sameObject(directoryBefore, directoryAfter)) {',
    replace: '  if (false) { // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a metadata directory swapped between two role files' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-readback-digest-ignored',
    description: 'a valid chain on disk counts even if it is not the verified one',
    file: CLIENT,
    find: '    if (bytes !== undefined && readBack.sha256[role] !== sha256(bytes)) {',
    replace: '    if (false) { // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a valid but different chain on disk' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-readback-incomplete-accepted',
    description: 'the read-back does not refuse a state under reset or with unpinned targets',
    file: CLIENT,
    find: '  if (state.rollbackStateReset !== null || state.targetsUnpinned',
    replace: '  if (false // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a chain broken on disk after the run' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-download-from-unverified-state',
    description: 'a download authorises from a state it read but did not verify',
    file: CLIENT,
    find: '  const { state: local } = await loadVerifiedChain(metadataDir, now, limits);',
    replace: '  const local = await loadTrustedState(metadataDir, limits); // MUTANT',
    witness: { file: 'tuf-client-read-once.test.js', test: 'a download authorises only from a chain' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-load-ignores-pending-reset',
    description: 'a pending reset marker no longer clears the floors on load',
    file: CLIENT,
    find: '  const rollbackStateReset = rotatedOut.length > 0 || resetPendingSinceRoot !== null;',
    replace: '  const rollbackStateReset = rotatedOut.length > 0; // MUTANT',
    witness: { file: 'tuf-client-cli.test.js', test: 'the rollback reset marker resets on load' },
    detectableBy: ['unit'],
  },
  // --- process kills (BR64-04): judged by tests/tuf/tuf-client-process-kill.test.js,
  // which runs only for mutants that set BROWSER_TUF_KILL_MATRIX (time budget).
  {
    id: 'client-write-in-place',
    description: 'atomicWriteFile truncates and rewrites the target instead of renaming the temp over it',
    file: CLIENT,
    find: '    await rename(tempPath, path);',
    replace: "    { const target = await open(path, 'w', 0o600); await target.writeFile(data); await target.sync(); await target.close(); await unlink(tempPath); } // MUTANT",
    witness: { file: 'tuf-client-process-kill.test.js', test: 'process kill before every refresh step .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-stale-temps-kept',
    description: 'a refresh no longer sweeps the temp files of a killed refresh',
    file: CLIENT,
    find: '  const staleTempsRemoved = await sweepStaleTempFiles(metadataDir);',
    replace: '  const staleTempsRemoved = []; // MUTANT',
    witness: { file: 'tuf-client-process-kill.test.js', test: 'process kill before every refresh step .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  // --- download and its target cache: tests/tuf/tuf-client-target-cache.test.js pins
  // each rule; tuf-client-download-kill.test.js reaches the sweep through real kills.
  {
    id: 'client-target-temps-kept',
    description: 'a download no longer sweeps the temp files a killed download left beside its target',
    file: CLIENT,
    find: '    const staleTempsRemoved = await sweepStaleTargetTemps(outputPath);',
    replace: '    const staleTempsRemoved = []; // MUTANT',
    witness: { file: 'tuf-client-download-kill.test.js', test: 'process kill before every download step .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-target-sweep-any-target',
    description: 'the target sweep removes the temps of every target in the directory, not only its own',
    file: CLIENT,
    find: '    return await sweepStaleTemps(dirname(outputPath), new RegExp(`^\\\\.${file}\\\\.tmp-(\\\\d+)-\\\\d+$`));',
    replace: '    return await sweepStaleTemps(dirname(outputPath), /^\\..+\\.tmp-(\\d+)-\\d+$/); // MUTANT',
    witness: { file: 'tuf-client-target-cache.test.js', test: 'a download removes the temps a killed download left' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-target-cache-follows-link',
    description: 'a link at the output path is followed and served as the cached target',
    file: CLIENT,
    find: 'const CACHED_TARGET_READ_FLAGS = TRUSTED_READ_FLAGS;',
    replace: 'const CACHED_TARGET_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0); // MUTANT',
    witness: { file: 'tuf-client-target-cache.test.js', test: 'a link at the output path is never a cache hit' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-target-cache-blocking-open',
    description: 'the cached target is opened blocking, so a FIFO at the output path holds the download',
    file: CLIENT,
    find: 'const CACHED_TARGET_READ_FLAGS = TRUSTED_READ_FLAGS;',
    // The FIFO test runs the download in a child with a hard time limit, so this
    // is a failed test and not a hung suite.
    replace: 'const CACHED_TARGET_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0); // MUTANT',
    witness: { file: 'tuf-client-target-cache.test.js', test: 'a FIFO at the output path' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-target-cache-unbounded-read',
    description: 'the cached target is read whole before it is checked against the signed length',
    file: CLIENT,
    find: '    const bytes = await readAtMost(handle, length);',
    replace: '    const bytes = await handle.readFile(); // MUTANT',
    witness: { file: 'tuf-client-target-cache.test.js', test: 'a huge file at the output path' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-sweep-ignores-liveness',
    description: 'the sweep removes temp files of processes that are still running',
    file: CLIENT,
    find: '    if (!Number.isSafeInteger(pid) || pid < 1 || processMayBeAlive(pid)) continue;',
    replace: '    if (!Number.isSafeInteger(pid) || pid < 1) continue; // MUTANT',
    witness: { file: 'tuf-client-stale-temps.test.js', test: 'a temp of a running process is never removed' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-sweep-follows-any-entry',
    description: 'the sweep removes links and directories that carry a temp name',
    file: CLIENT,
    find: '    if (entry === null || !entry.isFile()) continue;',
    replace: '    if (entry === null) continue; // MUTANT',
    witness: { file: 'tuf-client-stale-temps.test.js', test: 'a link or directory with a temp name' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-load-retry-accepts-changed-state',
    description: 'after the last attempt a refused concurrent change is accepted instead of thrown',
    file: CLIENT,
    find: '        error.details = { ...(error.details ?? {}), attempts: attempt };',
    replace: '        return { metadataDir: resolve(requestedDir), ...(await readTrustedRoleFiles(resolve(requestedDir), limits)), attempts: attempt }; // MUTANT',
    witness: { file: 'tuf-client-read-retry.test.js', test: 'a change on every attempt fails closed' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-load-retries-insecure-state',
    description: 'INSECURE_LOCAL_STATE is retried like a concurrent change',
    file: CLIENT,
    find: "      if (error?.code !== 'LOCAL_STATE_CHANGED') throw error;",
    replace: "      if (error?.code !== 'LOCAL_STATE_CHANGED' && error?.code !== 'INSECURE_LOCAL_STATE') throw error; // MUTANT",
    witness: { file: 'tuf-client-read-retry.test.js', test: 'an insecure object is refused on the first attempt' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-load-retry-reuses-directory-check',
    description: 'a retry skips the boundary check of the (possibly replaced) directory',
    file: CLIENT,
    find: '      const metadataDir = await secureMetadataDir(requestedDir, probes.directory);',
    replace: '      const metadataDir = attempt > 1 ? resolve(requestedDir) : await secureMetadataDir(requestedDir, probes.directory); // MUTANT',
    witness: { file: 'tuf-client-read-retry.test.js', test: 'a retry re-checks a directory' },
    detectableBy: ['unit'],
  },
  // --- power loss (BR64-04): a process kill keeps the page cache, so no SIGKILL state
  // breaks K1-K5 for these. tests/tuf/tuf-client-power-loss.test.js catches them by
  // its contract (K1, K6); the kill matrix only by its drift guard (a step is gone).
  {
    id: 'client-write-without-file-fsync',
    description: 'atomicWriteFile renames the temp over the role file without fsync of its data',
    file: CLIENT,
    find: '    await handle.writeFile(data);',
    replace: '    await handle.writeFile(data); handle.sync = async () => {}; // MUTANT',
    witness: { file: 'tuf-client-power-loss.test.js', test: 'every power-loss state of a refresh .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-write-without-directory-fsync',
    description: 'atomicWriteFile does not make the rename durable (no fsync of the directory)',
    file: CLIENT,
    find: '    directorySyncs.push({ path: resolve(parent), synced: await syncDirectory(parent) });',
    replace: '    directorySyncs.push({ path: resolve(parent), synced: true }); // MUTANT',
    witness: { file: 'tuf-client-power-loss.test.js', test: 'every power-loss state of a refresh .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-marker-removal-not-durable',
    description: 'the reset marker removal is not followed by fsync of the directory',
    file: CLIENT,
    find: '    directorySynced: await syncDirectory(metadataDir),',
    replace: '    directorySynced: true, // MUTANT',
    witness: { file: 'tuf-client-power-loss.test.js', test: 'every power-loss state of a refresh .*scenario 2' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  // --- directories, and a killed run followed by a power cut: what the next run found in
  // the page cache and did not write itself has to be durable as well once it returns.
  {
    id: 'client-found-state-not-durable',
    description: 'a refresh does not sync the state that a killed one left',
    file: CLIENT,
    find: '  await syncDirectory(metadataDir);\n  const metadataBase',
    replace: '  // MUTANT\n  const metadataBase',
    witness: { file: 'tuf-client-power-loss.test.js', test: 'a refused refresh after a killed one' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-cache-hit-not-durable',
    description: 'a cache hit does not sync the directory of a target that a killed download renamed',
    file: CLIENT,
    find: '  for (const directory of cachedIn) await syncDirectory(directory);',
    replace: '  // MUTANT',
    witness: { file: 'tuf-client-download-kill.test.js', test: 'process kill before every download step .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-new-directory-not-durable',
    description: 'the entry of a new directory is not synced',
    file: CLIENT,
    find: '    await syncEntryOf(directory);',
    replace: '    // MUTANT',
    witness: { file: 'tuf-client-download-kill.test.js', test: 'every power-loss state of a download .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-leftover-directory-not-durable',
    description: 'an empty directory that a killed run made is taken for a durable one',
    file: CLIENT,
    find: '  if (await mayBeLeftover(nearest)) await syncEntryOf(nearest);',
    replace: '  // MUTANT',
    witness: { file: 'tuf-client-process-kill.test.js', test: 'a kill during the bootstrap' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-directories-created-at-once',
    description: 'all missing directories are created before the first of their entries is synced',
    file: CLIENT,
    find: '    await mkdir(directory, { recursive: true, mode: 0o700 });',
    replace: '    await mkdir(parent, { recursive: true, mode: 0o700 }); // MUTANT',
    witness: { file: 'tuf-client-process-kill.test.js', test: 'a kill during the bootstrap' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  // --- I/O errors: judged by tests/tuf/tuf-client-io-error.test.js, which runs only
  // for mutants that set BROWSER_TUF_IO_MATRIX. No kill and no power cut makes a
  // sync FAIL, so no other matrix can see these.
  {
    id: 'client-fsync-retried-after-failure',
    description: 'a failed file fsync is retried and the temp is published once the retry succeeds (fsyncgate)',
    file: CLIENT,
    find: '    await handle.sync();\n    await handle.close();\n    handle = null;\n',
    replace: '    try { await handle.sync(); } catch { await handle.sync(); } // MUTANT\n    await handle.close();\n    handle = null;\n',
    witness: { file: 'tuf-client-io-error.test.js', test: 'an I/O error at any refresh step .*scenario 1' },
    env: { BROWSER_TUF_IO_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-directory-fsync-error-swallowed',
    description: 'any failed directory fsync is reported as "not synced" instead of failing the write',
    file: CLIENT,
    find: "    if (process.platform === 'win32'\n        && ['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(error?.code)) {",
    replace: '    if (true) { // MUTANT',
    witness: { file: 'tuf-client-io-error.test.js', test: 'an I/O error at any refresh step .*scenario 1' },
    env: { BROWSER_TUF_IO_MATRIX: '1' },
    detectableBy: ['unit'],
  },
  {
    id: 'client-readback-leaks-verifier-code',
    description: 'a mixed state on disk is refused with the verifier code, not PERSISTED_STATE_UNVERIFIED',
    file: CLIENT,
    find: "    if (typeof error?.code !== 'string') throw error;",
    replace: '    throw error; // MUTANT',
    witness: { file: 'tuf-client-process-kill.test.js', test: 'process kill before every refresh step .*scenario 1' },
    env: { BROWSER_TUF_KILL_MATRIX: '1' },
    detectableBy: ['unit'],
  },
]);

// Per program. The slowest witness (a kill matrix) needs about half a minute alone.
const TIME_LIMIT_MS = 300_000;

const COPIED = ['package.json', 'scripts/lib', SPIKE, 'tests/tuf'];

function parseArgs(argv, mutants) {
  const options = {
    report: null,
    python: null,
    detectors: null,
    mutants: null,
    requireAll: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === '--python') options.python = value();
    else if (arg === '--detectors') options.detectors = value().split(',');
    else if (arg === '--mutants') options.mutants = value().split(',');
    else if (arg === '--require-all') options.requireAll = true;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (options.report === null) options.report = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!options.report) throw new Error('usage: node mutation-study.mjs <report.json> [options]');
  options.detectors ??= options.python ? ALL_DETECTORS : ['unit', 'differential'];
  for (const detector of options.detectors) {
    if (!ALL_DETECTORS.includes(detector)) throw new Error(`unknown detector ${detector}`);
  }
  if (options.detectors.includes('python') && !options.python) {
    throw new Error('the python detector needs --python <interpreter>');
  }
  if (options.detectors.length === 0) throw new Error('no detector selected');
  const known = new Set(mutants.map((mutant) => mutant.id));
  for (const id of options.mutants ?? []) {
    if (!known.has(id)) throw new Error(`unknown mutant ${id}`);
  }
  return options;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// BROWSER_TUF_MUTATION_STUDY lets the copied tests skip the tests that run this study
// themselves, and the matrices no mutant of the run asks for.
const STUDY_ENV = Object.freeze({ BROWSER_TUF_MUTATION_STUDY: '1' });

/** Run a program of the differential in the copy; a hang is a crash with its own name. */
async function run(command, args, root) {
  const env = { ...process.env, ...STUDY_ENV };
  delete env.NODE_TEST_CONTEXT;
  const result = await runInGroup(command, args, {
    cwd: root, env, timeLimitMs: TIME_LIMIT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { ...result, stderr: result.timedOut ? `timed out after ${TIME_LIMIT_MS} ms` : result.stderr.slice(-2000) };
}

/** Do `work` in a copy of the sources, with the edit of `mutant` applied if there is one. */
async function inCopy(mutant, work) {
  const root = mkdtempSync(join(tmpdir(), 'browser-tuf-mutation-'));
  try {
    for (const path of COPIED) cpSync(join(REPO, path), join(root, path), { recursive: true });
    if (mutant === null) return await work(root, null);
    const path = join(root, mutant.file);
    const source = readFileSync(path, 'utf8');
    const mutated = applyEdits(source, [{ from: mutant.find, to: mutant.replace }]);
    if (mutated === null) {
      throw new Error(`mutant ${mutant.id}: the anchor does not occur exactly once in ${mutant.file}, or changes nothing`);
    }
    writeFileSync(path, mutated);
    return await work(root, { original_sha256: sha256(source), mutated_sha256: sha256(mutated) });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

const runUnit = (root, { witness, env }) => runWitness({
  root,
  file: `tests/tuf/${witness.file}`,
  pattern: witness.test,
  env: { ...STUDY_ENV, ...env },
  timeLimitMs: TIME_LIMIT_MS,
});

async function runDifferential(root, python) {
  const work = join(root, 'out');
  mkdirSync(work, { recursive: true });
  const corpus = join(work, 'corpus.json');
  const browser = join(work, 'browser-results.json');
  const generated = await run(process.execPath, [`${DIFF}/generate-corpus.mjs`, corpus], root);
  if (generated.exitCode !== 0) return { crashed: 'generate-corpus', stderr: generated.stderr };
  const oracle = await run(process.execPath, [`${DIFF}/browser-oracle.mjs`, corpus, browser], root);
  if (oracle.exitCode !== 0) return { crashed: 'browser-oracle', stderr: oracle.stderr };

  const cases = JSON.parse(readFileSync(corpus, 'utf8')).cases;
  const decisions = new Map(
    JSON.parse(readFileSync(browser, 'utf8')).results.map((item) => [item.name, item.decision]),
  );
  const browserMismatches = cases
    .filter((testCase) => decisions.get(testCase.name) !== testCase.expected_browser)
    .map((testCase) => testCase.name);
  const out = { cases: cases.length, browser_mismatches: browserMismatches };
  if (!python) return out;

  const pythonResults = join(work, 'python-tuf-results.json');
  const comparison = join(work, 'comparison.json');
  const pyRun = await run(python, [`${DIFF}/python_tuf_oracle.py`, corpus, pythonResults], root);
  if (pyRun.exitCode !== 0) return { ...out, crashed: 'python-tuf-oracle', stderr: pyRun.stderr };
  const compared = await run(
    process.execPath,
    [`${DIFF}/compare-results.mjs`, corpus, browser, pythonResults, comparison],
    root,
  );
  let report = null;
  try {
    report = JSON.parse(readFileSync(comparison, 'utf8'));
  } catch {
    return { ...out, crashed: 'compare-results', stderr: compared.stderr };
  }
  const refresh = await compareRefreshes(root, work, python);
  if (refresh.crashed) return { ...out, ...refresh };
  return {
    ...out,
    compare_exit: compared.exitCode,
    compare_failures: report.summary.failures,
    keyid_mismatches: report.keyid_check?.mismatches?.length ?? null,
    refresh_failures: refresh.failures,
  };
}

/** Whole refreshes, client against client (compare-refresh.mjs). */
async function compareRefreshes(root, work, python) {
  const [corpus, browser, reference, comparison] = ['corpus', 'browser', 'python', 'comparison']
    .map((name) => join(work, `refresh-${name}.json`));
  for (const [stage, command, script, ...args] of [
    ['generate-refresh-corpus', process.execPath, 'generate-refresh-corpus.mjs', corpus],
    ['browser-refresh-oracle', process.execPath, 'browser-refresh-oracle.mjs', corpus, browser],
    ['python-tuf-refresh-oracle', python, 'python_tuf_refresh_oracle.py', corpus, reference],
  ]) {
    const result = await run(command, [`${DIFF}/${script}`, ...args], root);
    if (result.exitCode !== 0) return { crashed: stage, stderr: result.stderr };
  }
  const compared = await run(process.execPath, [`${DIFF}/compare-refresh.mjs`, corpus, browser, reference, comparison], root);
  try {
    return { failures: JSON.parse(readFileSync(comparison, 'utf8')).failures };
  } catch {
    return { crashed: 'compare-refresh', stderr: compared.stderr };
  }
}

/** Ask the selected detectors about the copy at `root`: what they said, who noticed, who broke. */
async function detect(root, options, mutant) {
  const detectors = {};
  const kills = [];
  const crashes = [];
  if (mutant !== null && options.detectors.includes('unit')) {
    detectors.unit = await runUnit(root, mutant);
    if (detectors.unit.verdict === VERDICTS.KILLED) kills.push('unit');
    // ERROR-ONLY, TIMEOUT and the like: something went wrong, no test said what it expected.
    else if (detectors.unit.verdict !== VERDICTS.SURVIVED) crashes.push('unit');
  }
  const wantsDifferential = options.detectors.includes('differential');
  const wantsPython = options.detectors.includes('python');
  if (wantsDifferential || wantsPython) {
    const diff = await runDifferential(root, wantsPython ? options.python : null);
    if (diff.crashed) {
      crashes.push(diff.crashed);
      detectors.crash = { stage: diff.crashed, stderr: diff.stderr };
    } else {
      if (wantsDifferential) {
        detectors.differential = { cases: diff.cases, browser_mismatches: diff.browser_mismatches };
        if (diff.browser_mismatches.length > 0) kills.push('differential');
      }
      if (wantsPython) {
        detectors.python = {
          compare_exit: diff.compare_exit,
          compare_failures: diff.compare_failures,
          keyid_mismatches: diff.keyid_mismatches,
          refresh_failures: diff.refresh_failures,
        };
        const decisions = diff.compare_exit !== 0 && diff.compare_failures > 0;
        if (decisions || diff.refresh_failures.length > 0) kills.push('python');
      }
    }
  }
  return { detectors, kills, crashes };
}

/**
 * The status of one mutant. `detectableBy` is a claim about every detector, so it is
 * checked in both directions: a detector that is named and sees nothing, and one that
 * sees the mutant and is not named, are both a wrong claim.
 */
function statusOf({ detectableBy }, selected, { kills, crashes }) {
  if (crashes.length > 0) return 'crashed';
  if (kills.length === 0) return 'survived';
  const claimed = selected.filter((detector) => detectableBy.includes(detector));
  return claimed.length === kills.length && claimed.every((detector) => kills.includes(detector))
    ? 'killed'
    : 'misattributed';
}

const witnessKey = ({ witness, env = {} }) => JSON.stringify([witness.file, witness.test, env]);

/** The unchanged source: every witness that will be asked has to pass, and so has the differential. */
async function judgeBaseline(options, evaluated) {
  const asked = options.detectors.includes('unit')
    ? [...new Map(evaluated.map((mutant) => [witnessKey(mutant), mutant])).values()]
    : [];
  const [differential, ...units] = await inParallel(
    [null, ...asked],
    (mutant) => inCopy(null, (root) => (mutant === null ? detect(root, options, null) : runUnit(root, mutant))),
  );
  const unit = asked.map((mutant, index) => ({ witness: mutant.witness, env: mutant.env ?? {}, ...units[index] }));
  // No corpus case would make the comparison vacuous.
  const compared = differential.detectors.differential === undefined || differential.detectors.differential.cases > 0;
  const clean = compared && differential.crashes.length === 0 && differential.kills.length === 0 && unit.every(isBaseline);
  return { clean, ...differential, unit };
}

export async function main(argv = process.argv.slice(2), mutants = MUTANTS) {
  const options = parseArgs(argv, mutants);
  const selected = mutants.filter((mutant) => !options.mutants || options.mutants.includes(mutant.id));
  const evaluable = (mutant) => mutant.detectableBy.some((detector) => options.detectors.includes(detector));
  const report = {
    schema_version: 2,
    node: process.version,
    detectors: options.detectors,
    sources: Object.fromEntries([...new Set(mutants.map((mutant) => mutant.file))]
      .map((file) => [file, sha256(readFileSync(join(REPO, file)))])),
    baseline: await judgeBaseline(options, selected.filter(evaluable)),
    mutants: [],
    summary: { baseline_clean: false },
  };
  const write = () => writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
  if (!report.baseline.clean) {
    write();
    console.error('baseline is not clean; no mutant evaluated');
    for (const { witness, verdict } of report.baseline.unit.filter((row) => !isBaseline(row))) {
      console.error(`${verdict} ${witness.file}: ${witness.test}`);
    }
    return 1;
  }

  report.mutants = await inParallel(selected, async (mutant) => {
    const entry = {
      id: mutant.id,
      description: mutant.description,
      file: mutant.file,
      witness: mutant.witness,
      detectable_by: mutant.detectableBy,
      ...(mutant.env ? { env: mutant.env } : {}),
    };
    if (!evaluable(mutant)) return { ...entry, status: 'not-evaluated' };
    return inCopy(mutant, async (root, digests) => {
      const result = await detect(root, options, mutant);
      return {
        ...entry,
        ...digests,
        status: statusOf(mutant, options.detectors, result),
        killed_by: result.kills,
        crashes: result.crashes,
        detectors: result.detectors,
      };
    });
  });

  const count = (status) => report.mutants.filter((mutant) => mutant.status === status).length;
  report.summary = {
    baseline_clean: true,
    mutants: report.mutants.length,
    killed: count('killed'),
    survived: count('survived'),
    misattributed: count('misattributed'),
    crashed: count('crashed'),
    not_evaluated: count('not-evaluated'),
  };
  write();
  for (const mutant of report.mutants) {
    const by = mutant.killed_by?.length ? ` by ${mutant.killed_by.join('+')}` : '';
    const claim = mutant.status === 'misattributed' ? `, claimed ${mutant.detectable_by.join('+')}` : '';
    const broken = mutant.crashes?.length ? ` (${mutant.crashes.join(', ')}${mutant.detectors.unit ? `; unit ${mutant.detectors.unit.verdict}` : ''})` : '';
    console.log(`${mutant.status.toUpperCase()} ${mutant.id}${by}${claim}${broken}`);
  }
  console.log(JSON.stringify(report.summary));

  const evaluated = report.summary.mutants - report.summary.not_evaluated;
  if (evaluated === 0) {
    // "0 of 0 killed" is no result: nothing was asked.
    console.error('no mutant was evaluated: none of the selected detectors is named by a selected mutant');
    return 1;
  }
  const failed = report.summary.killed !== evaluated
    || (options.requireAll && report.summary.not_evaluated > 0);
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  stopOnSignals();
  process.exitCode = await main();
}
