// Crash matrices for `download` and its target cache (todo 2026-11-10, follow-up of
// BR64-04).
//
// The refresh matrices (tuf-client-process-kill.test.js, tuf-client-power-loss.test.js)
// stop at the metadata directory. A download goes on: it writes each verified target
// through its own temp file in the TARGET's directory, which is not trusted state
// and, until this test existed, was never swept. Here one real downloadTargets()
// process is killed with SIGKILL before every mutating or durability step of ALL
// directories and after the last one; a fresh process observes what was left and then
// downloads again.
//
// Contract per crash state, for each target of the call:
//   T1 the output path is absent (only if it was before), or byte-equal to the
//      previously verified target, or to the newly authorised one: never torn;
//   T2 a target is on disk only under the metadata that authorises it: the new
//      bytes never appear before the new chain is completely committed (the metadata
//      keeps K1/K2 of crash-matrix-support.mjs, old or new or refused), and never
//      before those of the targets that were asked for before it;
//   T3 one download by a fresh process converges: new metadata verified offline, every
//      output is exactly the newly authorised bytes, and bytes that are already there
//      and correct are not fetched again;
//   T4 no temp file is left in the metadata directory or beside a target;
//   T5 a second download is a pure cache hit: no target request.
// Power loss (ALICE model, power-loss-model.mjs), over the metadata directory, the target
// directory and the directories the download creates in it, adds
//   T6 once the download returned, every power-loss state holds the new bytes, also if
//      an earlier download was killed.
//
// Limit: process kills keep the page cache (order only).
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';

import {
  downloadTargets,
  initClient,
} from '../../spike/tuf-offline-metadata/client/client-core.mjs';
import { sha256 } from '../../spike/tuf-offline-metadata/tuf-offline.js';
import {
  bundleMirror,
  chainWithTargets,
  corpusFixture,
  METADATA_URL,
} from './client-fixtures.mjs';
import {
  assertProtocolSteps,
  digests,
  encodeBundle,
  materialize,
  MATRIX_SKIP,
  NOW,
  readJsonLines,
  readRecord,
  readTree,
  ROLES,
  runWorker,
  sameFiles,
  writeReport,
} from './crash-matrix-support.mjs';
import { powerLossStates } from './power-loss-model.mjs';

const TARGET_URL = 'https://repo.test/targets/';
const DEMO = 'artifacts/demo.bin';
const SECOND = 'extra/second.bin';
const OLD_DEMO = Buffer.from('oracle-target-v2', 'utf8'); // the corpus descriptor
const NEW_DEMO = Buffer.from('oracle-target-v3-with-more-bytes', 'utf8');
const NEW_SECOND = Buffer.from('a second target, in a directory of its own', 'utf8');

const pointLabel = (steps, killAt) => (killAt <= steps.length
  ? `before ${steps[killAt - 1]}`
  : `after ${steps.at(-1)}`);
const isTargetStep = (label) => /\.bin|<target-dir>|^(?:mkdir|fsync-dir) (?:artifacts|extra)$/.test(label);

/**
 * `first-download`: trusted metadata is current, nothing was ever downloaded, the
 * target directories do not exist. `update-replaces-cached-target`: the old target
 * is cached; one call brings new metadata and the new bytes. `update-with-two-targets`:
 * the same call also brings a second target, in a directory that does not exist yet.
 */
async function scenarios() {
  const fx = await corpusFixture('browser-tuf-download-crash-');
  const oldChain = { roots: [], timestamp: fx.timestamp, snapshot: fx.snapshot, targets: fx.targets };
  const newChain = (files) => ({ roots: [], ...chainWithTargets(fx, 3, files) });
  const scenario = (name, cached, targets, next = newChain(targets)) => ({ name, cached, targets, next, setup: oldChain });
  return {
    fx,
    list: [
      scenario('first-download', {}, { [DEMO]: OLD_DEMO }, oldChain),
      scenario('update-replaces-cached-target', { [DEMO]: OLD_DEMO }, { [DEMO]: NEW_DEMO }),
      scenario('update-with-two-targets', { [DEMO]: OLD_DEMO }, { [DEMO]: NEW_DEMO, [SECOND]: NEW_SECOND }),
    ],
  };
}

async function prepare(fx, scenario, prefix) {
  const base = await mkdtemp(join(tmpdir(), `browser-tuf-${prefix}-${scenario.name}-`));
  const template = join(base, 'template');
  const metadataDir = join(template, 'metadata');
  const sourceRoot = join(base, 'source-root.json');
  await writeFile(sourceRoot, fx.root);
  await initClient(metadataDir, sourceRoot);
  // The old state is produced by the client itself, so modes and layout are real.
  const metadata = bundleMirror(scenario.setup);
  const cached = Object.keys(scenario.cached);
  const setup = await downloadTargets({
    metadataDir, metadataUrl: METADATA_URL, targetBaseUrl: TARGET_URL,
    targetDir: join(cached.length > 0 ? template : base, 'targets'),
    targetNames: [DEMO], now: NOW,
    fetchImpl: async (url) => (String(url).startsWith(TARGET_URL) ? new Response(OLD_DEMO) : metadata(url)),
  });
  assert.equal(setup.downloaded[0].cached, false, `${scenario.name}: setup`);

  const oldFiles = {};
  for (const role of ROLES) oldFiles[role] = await readFile(join(metadataDir, `${role}.json`));
  return {
    base,
    template,
    before: await readTree(template),
    oldDigests: digests(oldFiles),
    newDigests: digests({ ...scenario.next, root: oldFiles.root }),
    targets: Object.entries(scenario.targets).map(([name, bytes]) => ({
      name, bytes, digest: sha256(bytes), oldDigest: name in scenario.cached ? sha256(scenario.cached[name]) : null,
    })),
    spec: {
      now: NOW.toISOString(),
      mirror: encodeBundle(scenario.next),
      targets: Object.fromEntries(Object.entries(scenario.targets).map(([name, bytes]) => [name, bytes.toString('base64')])),
    },
  };
}

/** One download by a process of its own in the tree `<base>/<tag>`. */
async function downloadIn(ctx, tag, { log = `${tag}.log`, ops, ...options } = {}) {
  const root = join(ctx.base, tag);
  const out = join(ctx.base, `${log}.out.json`);
  const run = await runWorker(ctx.base, {
    mode: 'download', ...ctx.spec, metadataDir: join(root, 'metadata'), targetDir: join(root, 'targets'),
    killAt: null, log: join(ctx.base, log), out, ...(ops && { opsLog: join(ctx.base, ops) }), ...options,
  });
  return {
    run,
    lines: await readRecord(join(ctx.base, log)),
    result: () => readFile(out, 'utf8').then(JSON.parse),
  };
}

const copyTemplate = (ctx, tag) => cp(ctx.template, join(ctx.base, tag), { recursive: true });
/** The operations with paths below the tree instead of the metadata directory. */
const readOps = async (ctx, ops) => (await readJsonLines(join(ctx.base, ops))).map((op) => Object.fromEntries(
  Object.entries(op).map(([key, value]) => [key, ['name', 'from', 'to'].includes(key) ? posix.join('metadata', value) : value]),
));

async function traceDownload(ctx) {
  await copyTemplate(ctx, 'trace');
  const { run, lines, result } = await downloadIn(ctx, 'trace', { ops: 'trace.ops' });
  assert.equal(run.status, 0, `uninterrupted download failed\n${run.stderr}`);
  for (const target of (await result()).targets) {
    assert.deepEqual([target.cached, target.requests], [false, 1], `${target.name}: uninterrupted control`);
  }
  return {
    steps: lines.filter((line) => line.step !== undefined).map((line) => line.label),
    failed: new Set(lines.filter((line) => line.failed !== undefined).map((line) => line.failed)),
    ops: await readOps(ctx, 'trace.ops'),
  };
}

/** Harness-drift guard: each target is written with the full protocol. */
function assertTargetProtocol(steps, ctx) {
  for (const { name } of ctx.targets) {
    const file = posix.basename(name);
    const own = steps.filter((label) => label.includes(file) || label === `fsync-dir ${posix.dirname(name)}`);
    assert.deepEqual(own, [
      `create .${file}.tmp`, `write .${file}.tmp`, `fsync .${file}.tmp`,
      `rename .${file}.tmp -> ${file}`, `fsync-dir ${posix.dirname(name)}`,
    ], `${name}: write protocol`);
  }
}

/** T1-T5 for the tree `tag`, observed by a fresh process. */
async function observeAndCheck(ctx, tag, context) {
  const root = join(ctx.base, tag);
  const out = join(ctx.base, `${tag}.after.json`);
  const after = await runWorker(ctx.base, {
    mode: 'after-download-crash', ...ctx.spec, metadataDir: join(root, 'metadata'), targetDir: join(root, 'targets'), out,
  });
  assert.equal(after.status, 0, `${context}: observer process failed\n${after.stderr}`);
  const observed = JSON.parse(await readFile(out, 'utf8'));
  const { crashed } = observed;

  // Metadata keeps its own contract (K1, K2).
  for (const role of ROLES) {
    assert.ok(
      [ctx.oldDigests[role], ctx.newDigests[role]].includes(crashed.metadata.files[role]),
      `${context}: ${role}.json is neither the old nor the new file`,
    );
  }
  const metadataNew = sameFiles(crashed.metadata.files, ctx.newDigests) && crashed.metadata.marker === null;
  const metadataOld = sameFiles(crashed.metadata.files, ctx.oldDigests);
  if (metadataNew || metadataOld) {
    assert.equal(observed.offline.ok, true, `${context}: complete metadata refused offline: ${observed.offline.message}`);
  } else {
    assert.equal(observed.offline.code, 'PERSISTED_STATE_UNVERIFIED', `${context}: mixed metadata verified offline`);
  }

  // T1: no torn, empty or foreign target.
  const states = ctx.targets.map(({ name, digest, oldDigest }, index) => {
    const { kind, file } = crashed.targets[index];
    assert.notEqual(kind, 'other', `${context}: ${name} is not a regular file`);
    const state = file === digest ? 'new' : file !== oldDigest ? 'torn' : file === null ? 'absent' : 'old';
    assert.notEqual(state, 'torn', `${context}: ${name} is neither the old nor the new bytes (${file})`);
    return state;
  });

  // T2: a new target only under completely committed new metadata, and in order.
  if (states.includes('new')) assert.ok(metadataNew, `${context}: new target on disk before its metadata was committed`);
  const firstMissing = states.findIndex((state) => state !== 'new');
  assert.ok(firstMissing === -1 || !states.slice(firstMissing).includes('new'), `${context}: ${states.join(', ')} is out of order`);

  // T3: one download converges, without re-fetching what is already correct.
  assert.equal(observed.recovery.ok, true, `${context}: recovery failed: ${observed.recovery.code} ${observed.recovery.message}`);
  assert.deepEqual(observed.recovered.metadata.files, ctx.newDigests, `${context}: metadata not recovered`);
  assert.equal(observed.recoveredOffline.ok, true, context);
  const recovery = observed.recovery.value.targets;
  assert.deepEqual(observed.recovered.targets.map(({ file }) => file), ctx.targets.map(({ digest }) => digest), `${context}: targets not recovered`);
  assert.deepEqual(recovery.map(({ cached }) => cached), states.map((state) => state === 'new'), `${context}: cache decision`);
  assert.deepEqual(recovery.map(({ requests }) => requests), states.map((state) => (state === 'new' ? 0 : 1)), `${context}: target requests`);

  // T4: no temp anywhere, and the sweep says what it removed.
  assert.deepEqual(observed.recovered.metadata.temps, [], `${context}: metadata temp left after recovery`);
  assert.deepEqual(observed.recovered.targets.flatMap(({ temps }) => temps), [], `${context}: target temp left after recovery`);
  const temps = crashed.targets.map((target) => target.temps.length);
  assert.deepEqual(recovery.map(({ staleTempsRemoved }) => staleTempsRemoved), temps, `${context}: sweep not reported`);

  // T5: healed.
  assert.equal(observed.second.ok, true, context);
  assert.equal(observed.second.value.status, 'no-update', `${context}: second download refreshed`);
  for (const { name, cached, requests } of observed.second.value.targets) {
    assert.deepEqual([cached, requests], [true, 0], `${context}: ${name} is not a cache hit in the second download`);
  }

  return {
    metadata: metadataNew ? 'new' : metadataOld ? 'old' : 'between',
    targets: states,
    targetTempsAfterCrash: temps.reduce((sum, count) => sum + count, 0),
    metadataTempsAfterCrash: crashed.metadata.temps.length,
  };
}

/** T6: every power-loss state after the download returned holds all new bytes. */
function assertDurable(ctx, finalStates, context) {
  for (const { files } of finalStates) {
    for (const { name, digest } of ctx.targets) {
      const bytes = files.get(`targets/${name}`);
      assert.equal(bytes && sha256(bytes), digest, `${context}: a power cut after the download returned lost ${name}`);
    }
    for (const role of ROLES) assert.equal(sha256(files.get(`metadata/${role}.json`)), ctx.newDigests[role], `${context}: ${role}.json`);
  }
}
const statesAfter = (ctx, ops) => powerLossStates(ctx.before.files, ops, ctx.before.directories);
const tally = (rows) => Object.entries(Object.groupBy(rows, (row) => row.targets.join('+')))
  .map(([state, group]) => `${state} ${group.length}`).join(', ');

for (const index of [0, 1, 2]) {
  test(`process kill before every download step leaves old or new targets under their own metadata (scenario ${index + 1})`, {
    skip: MATRIX_SKIP,
    timeout: 300_000,
  }, async (t) => {
    const { fx, list } = await scenarios();
    const scenario = list[index];
    const ctx = await prepare(fx, scenario, 'dlkill');
    const { steps, failed: failedSteps } = await traceDownload(ctx);
    if (process.env.BROWSER_TUF_TRACE_STEPS) console.error(scenario.name, steps, [...failedSteps]);
    assertTargetProtocol(steps, ctx);
    // The refresh part keeps its own protocol guard; failed steps (the unlink of an
    // absent marker) are renumbered to the positions among the metadata steps.
    const metadataSteps = [];
    const failed = new Set();
    steps.forEach((label, position) => {
      if (isTargetStep(label)) return;
      metadataSteps.push(label);
      if (failedSteps.has(position + 1)) failed.add(metadataSteps.length);
    });
    if (metadataSteps.some((label) => label.startsWith('rename'))) assertProtocolSteps(metadataSteps, scenario.name, failed);

    const rows = [];
    for (let killAt = 1; killAt <= steps.length + 1; killAt += 1) {
      const point = pointLabel(steps, killAt);
      const context = `${scenario.name} kill ${killAt}/${steps.length + 1} (${point})`;
      const tag = `k${killAt}`;
      await copyTemplate(ctx, tag);
      const { run, lines } = await downloadIn(ctx, tag, { killAt, total: steps.length, ops: `${tag}.ops` });
      assert.equal(run.signal, 'SIGKILL', `${context}: not killed (status ${run.status})\n${run.stderr}`);
      assert.deepEqual(
        lines.filter((line) => line.step !== undefined && line.killed === undefined)
          .map((line) => line.label.replace(/^fsync-dir k\d+$/, 'fsync-dir trace')),
        steps.slice(0, Math.min(killAt, steps.length)),
        `${context}: the killed run must follow the traced sequence`,
      );

      // T6 for the run after the kill, in a copy: one record for both processes.
      const copy = `${tag}-again`;
      await cp(join(ctx.base, tag), join(ctx.base, copy), { recursive: true });
      const again = await downloadIn(ctx, copy, { ops: `${tag}.ops` });
      assert.equal(again.run.status, 0, `${context}: ${again.run.stderr}`);
      assertDurable(ctx, statesAfter(ctx, await readOps(ctx, `${tag}.ops`)).finalStates, `${context}, then a second download`);

      rows.push({ killAt, point, ...await observeAndCheck(ctx, tag, context) });
    }
    t.diagnostic(`${scenario.name}: ${steps.length} steps, ${rows.length} kill points; targets ${tally(rows)}; `
      + `kill points that left a target temp: ${rows.filter((row) => row.targetTempsAfterCrash > 0).length}`);
    await writeReport(`kill-download-${scenario.name}`, { scenario: scenario.name, steps, rows });
    // Every prefix of the targets must be reached, and the sweep exercised.
    for (let done = 0; done <= ctx.targets.length; done += 1) {
      assert.ok(rows.some((row) => row.targets.filter((state) => state === 'new').length === done), `no kill point with ${done} new targets`);
    }
    assert.ok(rows.some((row) => row.targetTempsAfterCrash > 0), 'no kill point left a target temp');
    await rm(ctx.base, { recursive: true, force: true });
  });
}

// Scenario 2 is contained in 3.
for (const index of [0, 2]) {
  test(`every power-loss state of a download holds old or new targets, and a returned download is durable (scenario ${index + 1})`, {
    skip: MATRIX_SKIP,
    timeout: 300_000,
  }, async (t) => {
    const { fx, list } = await scenarios();
    const scenario = list[index];
    const ctx = await prepare(fx, scenario, 'dlpower');
    const { ops } = await traceDownload(ctx);
    const { states, finalStates, opCount } = statesAfter(ctx, ops);
    assertDurable(ctx, finalStates, scenario.name);

    // Control: without the sync of any one directory that got a new entry, a target can
    // be lost, a whole new directory included. The model sees each of them.
    const created = new Set(ops.filter((op) => op.op === 'mkdir').map((op) => posix.dirname(op.name)));
    const holding = new Set(ctx.targets.map(({ name }) => posix.join('targets', posix.dirname(name))));
    assert.ok(created.size > 0);
    for (const directory of new Set([...created, ...holding])) {
      const without = ops.filter((op) => op.op !== 'fsync-dir' || op.name !== directory);
      assert.ok(without.length < ops.length, `${directory} is never synced`);
      assert.throws(() => assertDurable(ctx, statesAfter(ctx, without).finalStates, directory), /a power cut after the download returned lost/);
    }

    const rows = [];
    for (const [number, state] of states.entries()) {
      const tag = `p${number}`;
      await materialize(join(ctx.base, tag), state);
      rows.push({
        prefix: state.prefix, files: [...state.files.keys()], directories: state.directories,
        ...await observeAndCheck(ctx, tag, `${scenario.name}, power loss after op ${state.prefix}/${opCount}, `
          + `state: ${[...state.directories.map((name) => `${name}/`), ...state.files.keys()].join(', ')}`),
      });
    }
    t.diagnostic(`${scenario.name}: ${opCount} operations, ${rows.length} distinct power-loss states, targets ${tally(rows)}; `
      + `${finalStates.length} after return`);
    await writeReport(`power-download-${scenario.name}`, { scenario: scenario.name, opCount, rows });
    for (let done = 0; done <= ctx.targets.length; done += 1) {
      assert.ok(rows.some((row) => row.targets.filter((state) => state === 'new').length === done), `no state with ${done} new targets`);
    }
    await rm(ctx.base, { recursive: true, force: true });
  });
}
