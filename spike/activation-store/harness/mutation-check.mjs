#!/usr/bin/env node
// Mutation check for the activation store: reverts one control at a time and requires
// that a named test notices it. A control whose removal keeps every test green is not
// tested.
//
//   node spike/activation-store/harness/mutation-check.mjs
//
// "Notices" means that an assertion in the named test failed. A run that only crashed,
// hung or matched no test has its own verdict and fails the check, and so does a test
// that is red without any change (scripts/lib/mutation-verdict.js). Mutations are exact
// source substitutions. One that no longer applies is NOT-APPLIED and fails the check
// too: the list must follow the code instead of silently shrinking.
//
// Every run works on a copy in the temporary directory; the checkout is only read.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyEdits, isBaseline, VERDICTS } from '../../../scripts/lib/mutation-verdict.js';
import { inParallel, runWitness, stopOnSignals } from '../../../scripts/lib/witness-run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(here, '..', '..', '..');
const SOURCE = 'spike/activation-store/activation-store.js';
const source = path.join(repository, SOURCE);
// Per run. The slowest witness needs a few seconds; a mutant that loops needs forever.
const TIME_LIMIT_MS = 120_000;
const storeTests = 'tests/activation/activation-store.test.js';
const matrixTests = 'tests/activation/crash-matrix.test.js';
const boundaryTests = 'tests/activation/trust-boundary.test.js';

export const MUTATIONS = Object.freeze([
  {
    name: 'collection forgets the last-good root',
    from: 'for (const versionId of [commit.active, commit.previous]) {\n        if (versionId === null) continue;\n        let record;',
    to: 'for (const versionId of [commit.active]) {\n        if (versionId === null) continue;\n        let record;',
    test: storeTests,
    pattern: 'P1-RECOVERY-1',
  },
  {
    name: 'object directories are not synced',
    from: 'for (const directory of [...directories].sort()) await this.io.syncDir(directory);',
    to: 'void directories;',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'file contents are not synced',
    from: '      await handle.sync();\n    } finally {\n      await handle.close();',
    to: '    } finally {\n      await handle.close();',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'no compare-and-swap on the generation',
    from: "if (generation !== expectedGeneration) {\n        fail('GENERATION_CONFLICT'",
    to: "if (false) {\n        fail('GENERATION_CONFLICT'",
    test: storeTests,
    pattern: 'compare-and-swap',
  },
  {
    name: 'no idempotent re-activation',
    from: 'if (isNoop(current)) return',
    to: 'if (false) return',
    test: storeTests,
    pattern: 'idempotent no-op',
  },
  {
    name: 'forbidden key characters accepted',
    from: 'if (PATH_FORBIDDEN.test(value)) fail(',
    to: 'if (false) fail(',
    test: storeTests,
    pattern: 'unsafe or ambiguous',
  },
  {
    name: 'directory-name collisions accepted',
    from: 'if (spelling !== undefined && spelling !== prefix) {',
    to: 'if (false) {',
    test: storeTests,
    pattern: 'case-folded',
  },
  {
    name: 'every lock looks stale',
    from: 'return !this.processProbe.isAlive(holder.pid);',
    to: 'return true;',
    test: storeTests,
    pattern: 'live writer lock',
  },
  {
    name: 'collection despite an invalid root',
    from: 'const rootsValid = activeCheck?.ok !== false && previousCheck?.ok !== false && report.bindingsValid;',
    to: 'const rootsValid = true;',
    test: storeTests,
    pattern: 'never switches or deletes',
  },
  {
    name: 'commit directory is not synced',
    from: '    const directorySynced = await this.io.syncDir(directory);',
    to: '    const directorySynced = true;',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'published file is not synced after its rename',
    from: '    const fileSynced = await this.io.syncFile(file);',
    to: '    const fileSynced = true;',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'commit trusts the staging history for object-directory barriers',
    from: '      for (const directory of await this._barrierDirectoriesFor(next)) stats.dirtyDirectories.add(directory);',
    to: '',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'recovery skips the layout barriers',
    from: "      await this._syncParentOfRoot();\n      await this._publishBarrier(this.path('STORE'), this.root);\n      report.commitBarrier",
    to: '      report.commitBarrier',
    test: matrixTests,
    pattern: 'makes the recovered state durable',
  },
  {
    name: 'verification skips the content hash',
    from: "    if (observed.size !== size || observed.digest !== digest) return 'OBJECT_CORRUPT';",
    to: "    if (observed.size !== size) return 'OBJECT_CORRUPT';",
    test: storeTests,
    pattern: 'never switches or deletes',
  },
  {
    name: 'streamed reads skip the digest check',
    from: '    if (observed.digest !== entry.digest || observed.size !== entry.size) {',
    to: '    if (false) {',
    test: storeTests,
    pattern: 'streams a resource',
  },
  {
    name: 'root ownership is not checked',
    from: "if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) return 'is owned by another account';",
    to: "if (false) return 'is owned by another account';",
    test: storeTests,
    pattern: 'owned by another account',
  },
  {
    name: 'root rule falls back to world-writable only (group write accepted)',
    from: "(stat.mode & GROUP_OR_OTHER_WRITE) !== 0) {\n    return 'is writable by group or others';",
    to: "(stat.mode & 0o002) !== 0) {\n    return 'is writable by group or others';",
    test: boundaryTests,
    pattern: 'writable by group or others is refused',
  },
  {
    name: 'directories above the root are not checked',
    from: 'for (const directory of chain) {',
    to: 'for (const directory of []) {',
    test: boundaryTests,
    pattern: 'above the store root',
  },
  {
    name: 'group/other-writable ancestors are accepted without the sticky bit',
    from: '(stat.mode & GROUP_OR_OTHER_WRITE) !== 0 && (stat.mode & STICKY_BIT) === 0) {',
    to: 'false) {',
    test: boundaryTests,
    pattern: 'above the store root',
  },
  {
    name: 'the sticky bit no longer excuses a shared ancestor',
    from: '(stat.mode & GROUP_OR_OTHER_WRITE) !== 0 && (stat.mode & STICKY_BIT) === 0) {',
    to: '(stat.mode & GROUP_OR_OTHER_WRITE) !== 0) {',
    test: boundaryTests,
    pattern: 'above the store root',
  },
  {
    name: 'ancestor ownership is not checked',
    from: 'stat.uid !== uid && stat.uid !== 0) {',
    to: 'false) {',
    test: boundaryTests,
    pattern: 'ancestor owned by another account',
  },
  {
    name: 'a superuser-owned ancestor is refused',
    from: 'stat.uid !== uid && stat.uid !== 0) {',
    to: 'stat.uid !== uid) {',
    test: boundaryTests,
    pattern: 'ancestor owned by another account',
  },
  {
    name: 'ancestors are checked leaf to root',
    from: 'chain.unshift(directory);',
    to: 'chain.push(directory);',
    test: boundaryTests,
    pattern: 'from the file-system root down',
  },
  {
    name: 'a vanished ancestor is skipped',
    from: "const problem = stat === null ? 'disappeared during the check' : storeAncestorProblem(stat, boundary);",
    to: 'const problem = stat === null ? null : storeAncestorProblem(stat, boundary);',
    test: boundaryTests,
    pattern: 'from the file-system root down',
  },
  {
    name: 'the canonical root path is not adopted',
    from: 'this.root = this.io.join(parent, this.io.basename(this.root));',
    to: '',
    test: boundaryTests,
    pattern: 'link among the ancestors',
  },
  {
    name: 'the root rule is judged on the requested path',
    from: 'let rootStat = await this.io.lstat(this.root);',
    to: 'let rootStat = requestedStat;',
    test: boundaryTests,
    pattern: 'canonical path, not on the requested one',
  },
  {
    name: 'mkdir is trusted to have created the root',
    from: '      // Only a fresh look says what is there now.\n      rootStat = await this.io.lstat(this.root);',
    to: "      rootStat = { type: 'dir', uid: this._boundary().uid, mode: DIRECTORY_MODE };",
    test: boundaryTests,
    pattern: 'between the check and mkdir',
  },
  {
    name: 'an adapter without realpath skips the ancestors (fail open)',
    from: "      fail('INVALID_ARGUMENT', 'a POSIX filesystem adapter must provide realpath');",
    to: '      return;',
    test: boundaryTests,
    pattern: 'without realpath',
  },
  {
    name: 'entries inside the store are not checked',
    from: 'const problem = storeEntryProblem(stat, { ...this._boundary(), directory });',
    to: 'const problem = null;',
    test: boundaryTests,
    pattern: 'entries inside the store',
  },
  {
    name: 'the commit record is not checked',
    from: "    await this._checkLayoutEntry(this.path('state', 'CURRENT'), false, 'commit record');",
    to: '',
    test: boundaryTests,
    pattern: 'entries inside the store',
  },
  {
    name: 'the store marker is not checked',
    from: "    await this._checkLayoutEntry(markerPath, false, 'store marker');",
    to: '',
    test: boundaryTests,
    pattern: 'entries inside the store',
  },
  {
    name: 'a file entry may be of any type',
    from: "if (directory ? stat.type !== 'dir' : stat.type !== 'file') {",
    to: "if (directory ? stat.type !== 'dir' : false) {",
    test: boundaryTests,
    pattern: 'entries inside the store',
  },
  {
    name: 'adopted layout directories are not checked at initialisation',
    from: '        await this._checkLayoutEntry(path, true, `store directory ${name}`);',
    to: '',
    test: boundaryTests,
    pattern: 'adopted layout directory',
  },
  {
    name: 'missing store directories are recreated',
    from: "if (stat === null) fail('STORE_LAYOUT_INVALID', `store directory ${name} is missing`);",
    to: 'if (stat === null) await this._ensureDirectory(this.path(name));',
    test: storeTests,
    pattern: 'layout damage',
  },
  {
    name: 'reads skip the content hash',
    from: "if (sha256Hex(bytes) !== digest) fail('OBJECT_CORRUPT', 'object bytes do not match their address', { digest });",
    to: '',
    test: storeTests,
    pattern: 're-verifying bytes',
  },
  {
    name: 'initialisation adopts foreign content',
    from: "if (!(await this._ensureDirectory(path)) && (await this.io.readdir(path)).length > 0) {",
    to: 'if (!(await this._ensureDirectory(path)) && false) {',
    test: storeTests,
    pattern: 'foreign content',
  },
  // A barrier can also be there and come too late. These move one instead of removing it.
  {
    name: 'the commit record is synced only after its rename',
    from: 'await this._writeTempDurably(temp, bytes, PRIVATE_FILE_MODE, this.limits.recordBytes);',
    to: 'const late = await this.io.createExclusive(temp, PRIVATE_FILE_MODE); await late.write(bytes); await late.close();',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'the commit is published before the object directories are synced',
    edits: [
      {
        from: 'await this._syncDirectories(stats.dirtyDirectories);\n      const commit = {',
        to: 'const commit = {',
      },
      {
        from: 'const commitBarrier = await this._writeCommit(commit);',
        to: 'const commitBarrier = await this._writeCommit(commit); await this._syncDirectories(stats.dirtyDirectories);',
      },
    ],
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'objects are collected before the commit that displaces them',
    from: 'const commitBarrier = await this._writeCommit(commit);\n      const gc = await this._collectGarbageAfterCommit(commit);',
    to: 'const gc = await this._collectGarbageAfterCommit(commit);\n      const commitBarrier = await this._writeCommit(commit);',
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'an explicit collection deletes before the visible commit is durable',
    from: "await this._publishBarrier(this.path('state', 'CURRENT'), this.path('state'));\n      return this._collectGarbage(commit);",
    to: "const report = await this._collectGarbage(commit);\n      await this._publishBarrier(this.path('state', 'CURRENT'), this.path('state'));\n      return report;",
    test: matrixTests,
    pattern: 'every crash point',
  },
  {
    name: 'recovery collects before the visible commit is durable',
    edits: [
      {
        from: "report.commitBarrier = await this._publishBarrier(this.path('state', 'CURRENT'), this.path('state'));\n      if (commit === null) {",
        to: 'if (commit === null) {',
      },
      {
        from: "removedTemporary: 0, anomalies: [] };\n      return report;",
        to: "removedTemporary: 0, anomalies: [] };\n      report.commitBarrier = await this._publishBarrier(this.path('state', 'CURRENT'), this.path('state'));\n      return report;",
      },
    ],
    test: matrixTests,
    pattern: 'every crash point',
  },
]);

const copied = [
  'package.json',
  'scripts/lib',
  'spike/activation-store',
  'spike/tuf-offline-metadata/client',
  'spike/tuf-offline-metadata/strict-json.js',
  'spike/tuf-offline-metadata/tuf-offline.js',
  'tests/activation',
];

const editsOf = (mutation) => mutation.edits ?? [{ from: mutation.from, to: mutation.to }];

/** Judge the witness of one mutation against `text` as the store, in a copy of its own. */
async function run(text, { test, pattern }) {
  const root = mkdtempSync(path.join(tmpdir(), 'activation-mutation-'));
  try {
    for (const name of copied) cpSync(path.join(repository, name), path.join(root, name), { recursive: true });
    writeFileSync(path.join(root, SOURCE), text);
    return await runWitness({ root, file: test, pattern, timeLimitMs: TIME_LIMIT_MS });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Judge every mutation. The unchanged source comes first: a red test proves nothing. */
export async function checkMutations(mutations = MUTATIONS, text = readFileSync(source, 'utf8')) {
  const keyOf = ({ test, pattern }) => JSON.stringify([test, pattern]);
  const witnesses = [...new Map(mutations.map((mutation) => [keyOf(mutation), mutation])).values()];
  const baselines = await inParallel(witnesses, (witness) => run(text, witness));
  const baseline = new Map(witnesses.map((witness, index) => [keyOf(witness), baselines[index]]));
  return inParallel(mutations, async (mutation) => {
    const row = { name: mutation.name, test: mutation.test, pattern: mutation.pattern };
    const before = baseline.get(keyOf(mutation));
    if (!isBaseline(before)) return { ...row, verdict: VERDICTS.BASELINE_RED, witnesses: [], baseline: before.verdict };
    const mutated = applyEdits(text, editsOf(mutation));
    if (mutated === null) return { ...row, verdict: VERDICTS.NOT_APPLIED, witnesses: [] };
    return { ...row, ...await run(mutated, mutation) };
  });
}

async function main() {
  stopOnSignals();
  const rows = await checkMutations();
  for (const row of rows) {
    process.stdout.write(`${row.verdict.padEnd(13)} ${row.name}${row.baseline ? ` (unchanged source: ${row.baseline})` : ''}\n`);
  }
  const killed = rows.filter((row) => row.verdict === VERDICTS.KILLED).length;
  process.stdout.write(`\n${killed}/${rows.length} mutations killed\n`);
  return killed === rows.length ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) process.exitCode = await main();
