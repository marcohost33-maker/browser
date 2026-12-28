// The TUF client's kill-and-cut matrix on LazyFS (tests/support/lazyfs.mjs), for
// tuf-client-lazyfs.test.js. Not a test file.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canarySize, durableCopy, writeCanary } from '../support/lazyfs.mjs';
import { lieProblem } from '../support/power-loss-evidence.mjs';
import {
  assertProtocolSteps,
  digests,
  encodeBundle,
  killRefresh,
  observeAndCheck,
  prepareTemplate,
  traceRefresh,
} from './crash-matrix-support.mjs';

// What a refresh publishes: the role files and the reset marker (temps are not state).
const PUBLISHED = Object.freeze(['root.json', 'timestamp.json', 'snapshot.json', 'targets.json', 'rollback-reset.json']);

/** SHA-256 of every published file in `dir`, null where absent. Reading syncs nothing. */
export async function publishedFiles(dir) {
  const out = {};
  for (const name of PUBLISHED) {
    try {
      out[name] = createHash('sha256').update(await readFile(join(dir, name))).digest('hex');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      out[name] = null;
    }
  }
  return out;
}

const pointLabel = (steps, killAt) => (killAt <= steps.length
  ? `before ${steps[killAt - 1]}`
  : `after ${steps.at(-1)}`);

/** First kill point at which a role file or the marker has been renamed into place. */
export const firstPublished = (steps) => steps.findIndex((label) => /^rename \.[^ ]+\.tmp -> /.test(label)) + 2;

/**
 * One kill-and-cut per kill point (`lastOnly`: only after the last step, the
 * returned refresh). `lie` runs the refresh with syncs acknowledged but not
 * performed; then a failed contract assertion is a detection and is returned,
 * every other error still fails the test.
 */
export async function lazyfsMatrix(backend, fx, scenario, { lie = null, lastOnly = false } = {}) {
  const base = await mkdtemp(join(tmpdir(), `browser-tuf-lazyfs-${scenario.name}-`));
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

  const variant = lie ? Object.keys(lie).join('+') : 'honest';
  const caseRoot = join(backend.root, `${scenario.name}-${variant}`);
  await mkdir(caseRoot, { mode: 0o700 });
  const last = trace.steps.length + 1;
  const points = lastOnly ? [last] : Array.from({ length: last }, (_, index) => index + 1);
  const rows = [];
  for (const killAt of points) {
    const point = pointLabel(trace.steps, killAt);
    const context = `${scenario.name} [${variant}] power loss ${killAt}/${last} (${point})`;
    const tag = `k${killAt}`;
    const metadataDir = join(caseRoot, tag);
    await durableCopy(template, metadataDir);
    const log = await killRefresh(base, metadataDir, tag, ctx.newBundle, killAt, trace.steps, lie ? { lie } : {});
    if (lie) assert.equal(lieProblem(log, trace.steps, killAt, lie), null, context);

    const canary = join(caseRoot, `${tag}.canary`);
    await writeCanary(canary);
    const beforeCut = await publishedFiles(metadataDir);
    await backend.clearCache();
    const canaryLost = (await canarySize(canary)) === 0;
    if (backend.kind === 'lazyfs') assert.ok(canaryLost, `${context}: the cut lost no unsynced data`);
    // With every barrier performed, the cut takes nothing that was published: the
    // published files are byte-equal before and after it, at every kill point.
    const cutChangedPublished = JSON.stringify(await publishedFiles(metadataDir)) !== JSON.stringify(beforeCut);
    if (lie === null) assert.equal(cutChangedPublished, false, `${context}: the power cut changed a published file`);

    let row = null;
    let violation = null;
    try {
      row = await observeAndCheck({ ...ctx, metadataDir, tag, context });
    } catch (error) {
      if (lie === null || !(error instanceof assert.AssertionError)) throw error;
      violation = error.message.split('\n')[0];
    }
    // K6, measured: once the refresh returned, the cut keeps the new state.
    if (lie === null && killAt === last) {
      assert.equal(row.state, 'new', `${context}: K6, the returned refresh did not survive the power loss`);
    }
    rows.push({ killAt, point, canaryLost, cutChangedPublished, ...(row ?? {}), violation });
  }
  await rm(base, { recursive: true, force: true });
  return { steps: trace.steps, rows };
}
