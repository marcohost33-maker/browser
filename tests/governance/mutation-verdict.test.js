// What counts as "a test noticed the missing control" (scripts/lib/mutation-verdict.js),
// and whether the activation-store check applies it to real runs.

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyEdits, isBaseline, judgeRun, VERDICTS } from '../../scripts/lib/mutation-verdict.js';
import { checkMutations } from '../../spike/activation-store/harness/mutation-check.mjs';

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
