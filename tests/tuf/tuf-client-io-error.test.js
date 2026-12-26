// I/O errors at every step of a refresh: a full disk, a failing device, a failed
// fsync. The process lives on, so this checks the client's own error handling,
// which neither a kill nor a power cut reaches.
//
// For every step k of the traced refresh (three scenarios), step k fails with the
// code a real filesystem would report there: ENOSPC where space is taken (mkdir,
// create, write), EIO where a device fails (fsync, fsync-dir, rename, unlink).
// process-kill-worker.mjs (`failAt`) injects it. Then:
//
//   I1 no false success: the refresh rejects, with the injected code;
//   I2 nothing is published after the failure: no rename and no marker removal
//      follows it, in particular never the rename of a temp whose fsync failed.
//      Linux may drop the dirty pages of a failed fsync and report the next
//      fsync as a success ("fsyncgate", PostgreSQL 2018), so a retried fsync
//      proves nothing;
//   I3 the failed refresh leaves no temp file behind (its own cleanup ran);
//   K1-K5 hold for the state it left (crash-matrix-support.mjs): a fresh process
//      sees old, new or refused, and one refresh recovers.
//
// The mutation study runs this matrix only for the mutants that name it
// (BROWSER_TUF_IO_MATRIX); `client-fsync-retried-after-failure` is one that only
// this matrix can catch.
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertProtocolSteps,
  digests,
  encodeBundle,
  failRefresh,
  observeAndCheck,
  POSIX,
  prepareTemplate,
  scenarios,
  traceRefresh,
  writeReport,
} from './crash-matrix-support.mjs';

const IO_SKIP = (!POSIX && 'directory fsync and the error codes here are POSIX')
  || (process.env.BROWSER_TUF_MUTATION_STUDY === '1'
    && process.env.BROWSER_TUF_IO_MATRIX !== '1'
    && 'the I/O error matrix runs in the mutation study only for its own mutants');

const PUBLISHING = /^(rename \.[^ ]+\.tmp -> |unlink rollback-reset\.json$)/;
const codeFor = (label) => (/^(mkdir|create|write) /.test(label) ? 'ENOSPC' : 'EIO');

async function ioErrorMatrix(fx, scenario) {
  const base = await mkdtemp(join(tmpdir(), `browser-tuf-io-${scenario.name}-`));
  const { template, oldFiles } = await prepareTemplate(fx, base, scenario);
  const ctx = {
    base,
    oldDigests: digests(oldFiles),
    newDigests: digests({ ...scenario.next, root: scenario.next.roots.at(-1) ?? oldFiles.root }),
    oldBundle: encodeBundle(scenario.setup),
    newBundle: encodeBundle(scenario.next),
  };
  const trace = await traceRefresh(base, template, 'trace', ctx.newBundle);
  assert.equal(trace.status, 'metadata-verified', `${scenario.name}: uninterrupted control`);
  assertProtocolSteps(trace.steps, scenario.name, trace.failed);

  const rows = [];
  for (let failAt = 1; failAt <= trace.steps.length; failAt += 1) {
    const label = trace.steps[failAt - 1];
    const code = codeFor(label);
    const context = `${scenario.name} ${code} at ${failAt}/${trace.steps.length} (${label})`;
    const tag = `e${failAt}`;
    const metadataDir = join(base, tag);
    await cp(template, metadataDir, { recursive: true });
    const { outcome, after } = await failRefresh(base, metadataDir, tag, ctx.newBundle, failAt, code, trace.steps);

    // I1: the error is reported, as itself.
    assert.equal(outcome.status, 'rejected', `${context}: I1, the refresh reported ${outcome.status}`);
    assert.equal(outcome.code, code, `${context}: I1, rejected with ${outcome.code}: ${outcome.message}`);
    // I2: nothing published after the failure; only the cleanup of the temp runs.
    const published = after.filter((step) => PUBLISHING.test(step));
    assert.deepEqual(published, [], `${context}: I2, published after the failure`);
    assert.ok(after.every((step) => /^unlink \.[^ ]+\.tmp$/.test(step)), `${context}: I2, ran ${after.join(', ')}`);

    const row = await observeAndCheck({ ...ctx, metadataDir, tag, context });
    // I3: the failed refresh removed its own temp.
    assert.equal(row.tempsAfterCrash, 0, `${context}: I3, a temp file was left`);
    rows.push({ failAt, label, code, cleanup: after, ...row });
  }
  await rm(base, { recursive: true, force: true });
  return { steps: trace.steps, rows };
}

for (const index of [0, 1, 2]) {
  test(`an I/O error at any refresh step is reported, publishes nothing after it and leaves old, new or refused state (scenario ${index + 1})`, {
    skip: IO_SKIP,
    timeout: 300_000,
  }, async (t) => {
    const { fx, list } = await scenarios();
    const scenario = list[index];
    const { steps, rows } = await ioErrorMatrix(fx, scenario);
    const count = (value) => rows.filter((row) => row.state === value).length;
    t.diagnostic(`${scenario.name}: ${rows.length} failing steps, old ${count('old')}, `
      + `between ${count('between')}, new ${count('new')}`);
    assert.equal(rows.length, steps.length);
    // A failure after the last rename leaves the new files in place but unconfirmed.
    assert.ok(count('old') > 0 && count('between') > 0, 'old and mixed states reached');
    await writeReport(`io-error-${scenario.name}`, { scenario: scenario.name, steps, rows });
  });
}
