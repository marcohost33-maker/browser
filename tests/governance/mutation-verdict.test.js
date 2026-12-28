// What counts as "a test noticed the missing control" (scripts/lib/mutation-verdict.js),
// and whether the activation-store check and the TUF mutation study apply it to real runs.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { applyEdits, isBaseline, judgeRun, VERDICTS } from '../../scripts/lib/mutation-verdict.js';
import { runWitness } from '../../scripts/lib/witness-run.mjs';
import { checkMutations } from '../../spike/activation-store/harness/mutation-check.mjs';
import { main as mutationStudy } from '../../spike/tuf-offline-metadata/differential/mutation-study.mjs';

const FILE = 'some.test.js';
const event = (type, name, { nesting = 0, skip = null, failure = null } = {}) => (
  { type, file: FILE, name, nesting, skip, todo: null, failure, counts: null, success: null });
const start = (name, nesting = 0) => event('test:start', name, { nesting });
const pass = (name, extra) => event('test:pass', name, extra);
const asserted = (name, nesting = 0) => event('test:fail', name, { nesting, failure: { type: 'testCodeFailure', assertion: true } });
const threw = (name, nesting = 0) => event('test:fail', name, { nesting, failure: { type: 'testCodeFailure', assertion: false } });
const summary = (file = FILE) => ({ type: 'test:summary', file, name: null, nesting: null, skip: null, todo: null, failure: null, counts: {}, success: true });
const judge = (events, extra = {}) => judgeRun({ events, witness: 'guard', exitCode: 1, ...extra }).verdict;
const whole = (...events) => [...events, summary(), summary(null)];

test('only a failed assertion in a named test kills a mutant', () => {
  assert.deepEqual(
    judgeRun({ events: whole(start('the guard holds'), asserted('the guard holds')), witness: 'guard', exitCode: 1 }),
    { verdict: VERDICTS.KILLED, witnesses: ['the guard holds'] },
  );
  // A crash beside a verdict takes nothing away from the verdict.
  assert.equal(judge(whole(threw('guard one'), asserted('guard two'))), VERDICTS.KILLED);
});

test('everything else that ends with "not 0" has its own name', () => {
  assert.equal(judge(whole(threw('the guard holds'))), VERDICTS.ERROR_ONLY);
  assert.equal(judge([threw(FILE), summary(null)]), VERDICTS.NO_VERDICT, 'the file did not load');
  assert.equal(judge([asserted('the guard holds')]), VERDICTS.NO_VERDICT, 'the run ended early');
  assert.equal(judge([]), VERDICTS.NO_VERDICT);
  assert.equal(judge(whole(pass('the guard holds'), asserted('something else'))), VERDICTS.NO_VERDICT, 'red elsewhere');
  assert.equal(judge(whole(asserted('something else'))), VERDICTS.NO_WITNESS);
  assert.equal(judge(whole(pass('the guard holds', { skip: 'not here' }))), VERDICTS.NO_WITNESS);
  assert.equal(judge(whole(asserted('the guard holds')), { timedOut: true }), VERDICTS.TIMEOUT);
});

test('a green run is a surviving mutant, and the only kind of baseline', () => {
  const green = judgeRun({ events: whole(pass('the guard holds')), witness: 'guard', exitCode: 0 });
  assert.equal(green.verdict, VERDICTS.SURVIVED);
  assert.equal(isBaseline(green), true);
  for (const events of [whole(pass('other')), whole(pass('guard', { skip: true })), [], whole(asserted('guard'))]) {
    assert.equal(isBaseline(judgeRun({ events, witness: 'guard', exitCode: 0 })), false);
  }
});

test('a failed subtest counts for the witness it belongs to, and for no other', () => {
  const nested = (outer) => whole(start(outer), start('step 1', 1), asserted('step 1', 1), threw(outer));
  assert.deepEqual(judgeRun({ events: nested('the guard holds'), witness: 'guard', exitCode: 1 }), {
    verdict: VERDICTS.KILLED,
    witnesses: ['the guard holds › step 1'],
  });
  assert.equal(judge(nested('something else')), VERDICTS.NO_WITNESS);
  // The name of a finished subtest must not stick to the test that follows it.
  assert.equal(judge(whole(start('a'), start('guard', 1), pass('guard', { nesting: 1 }), pass('a'), start('b'), asserted('b'))), VERDICTS.NO_VERDICT);
});

test('edits apply exactly once each, literally, or not at all', () => {
  assert.equal(applyEdits('a b c', [{ from: 'b', to: '$&$&' }]), 'a $&$& c');
  assert.equal(applyEdits('a b c', [{ from: 'a', to: 'x' }, { from: 'c', to: 'y' }]), 'x b y');
  assert.equal(applyEdits('a b b', [{ from: 'b', to: 'x' }]), null, 'ambiguous');
  assert.equal(applyEdits('a b c', [{ from: 'a', to: 'x' }, { from: 'z', to: 'y' }]), null, 'one of two is stale');
  assert.equal(applyEdits('a b c', [{ from: 'b', to: 'b' }]), null, 'changes nothing');
  assert.equal(applyEdits('a b c', [{ from: '', to: 'x' }]), null);
  assert.equal(applyEdits('a b c', []), null);
});

test('the activation-store check tells a killed mutant from a broken one', async () => {
  const store = { test: 'tests/activation/activation-store.test.js', pattern: 'idempotent no-op' };
  const noop = 'if (isNoop(current)) return';
  const rows = await checkMutations([
    { name: 'killed', from: noop, to: 'if (false) return', ...store },
    { name: 'survived', from: noop, to: 'if (isNoop(current) === true) return', ...store },
    { name: 'does not load', from: noop, to: 'if (isNoop(current) return', ...store },
    { name: 'stale', from: 'text that is not in the store', to: '', ...store },
    { name: 'no such test', from: noop, to: 'if (false) return', ...store, pattern: 'no test has this name' },
  ]);
  assert.deepEqual(rows.map((row) => [row.name, row.verdict]), [
    ['killed', VERDICTS.KILLED],
    ['survived', VERDICTS.SURVIVED],
    ['does not load', VERDICTS.NO_VERDICT],
    ['stale', VERDICTS.NOT_APPLIED],
    ['no such test', VERDICTS.BASELINE_RED],
  ]);
});

const temporary = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mutation-verdict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};

async function study(t, detectors, mutants) {
  const file = path.join(temporary(t), 'report.json');
  const exitCode = await mutationStudy([file, '--detectors', detectors], mutants);
  const report = JSON.parse(readFileSync(file, 'utf8'));
  return { exitCode, report, statuses: report.mutants.map(({ id, status, killed_by: by }) => [id, status, by ?? null]) };
}

const CORE = 'spike/tuf-offline-metadata/tuf-offline.js';
const escapes = {
  file: CORE,
  find: 'const canonicalString = (value) => ',
  witness: { file: 'tuf-offline.test.js', test: 'canonical JSON escapes only the quote' },
  detectableBy: ['unit'],
};
const errorCode = {
  file: CORE,
  find: "'INVALID_TIMESTAMP_META'",
  replace: "'SOMETHING_ELSE'",
  witness: { file: 'tuf-offline.test.js', test: 'rejects timestamp metadata that describes anything beyond' },
};
const roleBinding = {
  file: CORE,
  find: '    if (!role.keyids.includes(signature.keyid)) continue;',
  replace: '',
  witness: { file: 'tuf-offline-hardening.test.js', test: 'timestamp signed by the snapshotA key' },
};

test('the TUF study tells a mutant that its witness noticed from one that only broke it', async (t) => {
  const { exitCode, report, statuses } = await study(t, 'unit', [
    { id: 'noticed', ...escapes, replace: 'const canonicalString = (value) => JSON.stringify(value) || ' },
    { id: 'not noticed', ...escapes, replace: 'const canonicalString = (value) => "" + ' },
    // Only for a control character: the fixtures of the file need the function too.
    { id: 'only throws', ...escapes, replace: "const canonicalString = (value) => (/[\\0-\\x1f]/.test(value) ? null.x : '') + " },
    { id: 'does not load', ...escapes, replace: 'const canonicalString = (value => ' },
  ]);
  assert.equal(exitCode, 1);
  assert.deepEqual(statuses, [
    ['noticed', 'killed', ['unit']],
    ['not noticed', 'survived', []],
    ['only throws', 'crashed', []],
    ['does not load', 'crashed', []],
  ]);
  assert.deepEqual(report.mutants.map((mutant) => mutant.detectors.unit.verdict), [
    VERDICTS.KILLED, VERDICTS.SURVIVED, VERDICTS.ERROR_ONLY, VERDICTS.NO_VERDICT,
  ]);
});

test('the TUF study checks the claim which detectors notice a mutant, in both directions', async (t) => {
  const { exitCode, statuses } = await study(t, 'unit,differential', [
    { id: 'right', ...roleBinding, detectableBy: ['unit', 'differential'] },
    { id: 'one too many', ...errorCode, detectableBy: ['unit', 'differential'] },
    { id: 'one too few', ...roleBinding, detectableBy: ['unit'] },
    { id: 'the wrong one', ...errorCode, detectableBy: ['differential'] },
    { id: 'none that ran', ...errorCode, detectableBy: ['python'] },
  ]);
  assert.equal(exitCode, 1);
  assert.deepEqual(statuses, [
    ['right', 'killed', ['unit', 'differential']],
    ['one too many', 'misattributed', ['unit']],
    ['one too few', 'misattributed', ['unit', 'differential']],
    ['the wrong one', 'misattributed', ['unit']],
    ['none that ran', 'not-evaluated', null],
  ]);
});

test('a TUF study that evaluated nothing is not a passed one', async (t) => {
  const kills = { ...escapes, replace: 'const canonicalString = (value) => JSON.stringify(value) || ' };
  const asked = { id: 'asked', ...kills };
  const notAsked = { id: 'not asked', ...kills, detectableBy: ['python'] };
  assert.equal((await study(t, 'unit', [asked, notAsked])).exitCode, 0, 'the one that was asked is noticed');
  const nothing = await study(t, 'unit', [notAsked]);
  assert.deepEqual(nothing.statuses, [['not asked', 'not-evaluated', null]]);
  assert.equal(nothing.exitCode, 1);
  assert.equal((await study(t, 'unit', [])).exitCode, 1, 'no mutant at all');
});

test('the TUF study judges nothing while a witness does not pass on the unchanged source', async (t) => {
  const { exitCode, report } = await study(t, 'unit', [
    { id: 'fine', ...escapes, replace: 'const canonicalString = (value) => JSON.stringify(value) || ' },
    { id: 'no such test', ...errorCode, detectableBy: ['unit'], witness: { ...errorCode.witness, test: 'no test has this name' } },
  ]);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.summary, { baseline_clean: false });
  assert.deepEqual(report.baseline.unit.map((row) => row.verdict), [VERDICTS.SURVIVED, VERDICTS.NO_WITNESS]);
  assert.deepEqual(report.mutants, []);
});

test('a witness that hangs is ended with every process it started', async (t) => {
  const root = temporary(t);
  writeFileSync(path.join(root, 'hangs.test.mjs'), `
    import { appendFileSync } from 'node:fs';
    import test from 'node:test';
    test('hangs', () => new Promise((resolve) => {
      const beat = setInterval(() => appendFileSync('beats', '.'), 50);
      setTimeout(() => { clearInterval(beat); resolve(); }, 20_000);
    }));
  `);
  const started = Date.now();
  const judged = await runWitness({ root, file: 'hangs.test.mjs', pattern: 'hangs', timeLimitMs: 3_000 });
  assert.deepEqual(judged, { verdict: VERDICTS.TIMEOUT, witnesses: [] });
  assert.ok(Date.now() - started < 15_000, 'the run was not ended at its limit');
  // Windows has no process groups: there the file of the test runs on to its own end.
  if (process.platform === 'win32') return;
  const beats = () => readFileSync(path.join(root, 'beats'), 'utf8').length;
  const last = beats();
  await delay(1_000);
  assert.equal(beats(), last, 'the file of the test is still running');
});

test('what judges a mutant also starts the workflow that asks it', () => {
  for (const workflow of ['activation-store-ci.yml', 'tuf-ed25519-differential.yml']) {
    const text = readFileSync(new URL(`../../.github/workflows/${workflow}`, import.meta.url), 'utf8');
    assert.equal(text.split('- "scripts/lib/**"').length - 1, 2, `${workflow}: pull_request and push`);
  }
});
