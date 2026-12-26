// mutation-verdict — did a test notice the change, or did something merely go wrong?
//
// "Exit code not 0" is not evidence that a control is tested. A file that does not load,
// a test pattern that matches nothing, a run that hangs and a suite that was already red
// all end the same way as a test that found the missing control. Each gets its own name
// here, and only KILLED counts.

export const VERDICTS = Object.freeze({
  /** A witness test ran and an assertion in it failed. */
  KILLED: 'KILLED',
  /** Every witness test passed: nothing notices the missing control. */
  SURVIVED: 'SURVIVED',
  /** Witness tests failed, but only because something threw: no test said what it expected. */
  ERROR_ONLY: 'ERROR-ONLY',
  /** No witness test gave a verdict: the file did not load, or the run ended early. */
  NO_VERDICT: 'NO-VERDICT',
  /** No test has the name the mutation gives, or it was skipped. */
  NO_WITNESS: 'NO-WITNESS',
  /** The run did not end in time. A hang may be the effect of the change, or not. */
  TIMEOUT: 'TIMEOUT',
  /** The unchanged source is not green: every other verdict would mean nothing. */
  BASELINE_RED: 'BASELINE-RED',
  /** The text to replace is not there exactly once. */
  NOT_APPLIED: 'NOT-APPLIED',
});

/**
 * Judge one run of one test file. Pure: everything it knows is in its arguments.
 *
 * @param {object} input
 * @param {object[]} input.events lines of test-event-reporter.mjs
 * @param {string} input.witness pattern of the names of the tests that have to notice
 * @param {number|null} input.exitCode exit code of node --test, null after a signal
 * @param {boolean} [input.timedOut] whether the run was ended from outside
 */
export function judgeRun({ events, witness, exitCode, timedOut = false }) {
  if (timedOut) return { verdict: VERDICTS.TIMEOUT, witnesses: [] };
  const named = new RegExp(witness);
  // A file that reaches the end of its run reports its own summary (run-tests.js uses
  // the same sign). Without one, whatever failed is the file and not a test.
  const complete = events.filter((event) => event.type === 'test:summary' && event.file !== null).length === 1;
  if (!complete) return { verdict: VERDICTS.NO_VERDICT, witnesses: [] };

  const path = [];
  const tests = [];
  for (const event of events) {
    if (event.type === 'test:summary') continue;
    path.length = event.nesting;
    path[event.nesting] = event.name;
    if (event.type === 'test:start') continue;
    // A subtest belongs to the witness it is part of.
    if (!path.some((name) => named.test(name))) continue;
    tests.push({ name: path.join(' › '), failed: event.type === 'test:fail', skipped: event.skip !== null, failure: event.failure });
  }
  const judged = tests.filter((test) => !test.skipped);
  if (judged.length === 0) return { verdict: VERDICTS.NO_WITNESS, witnesses: [] };
  const failed = judged.filter((test) => test.failed);
  if (failed.length === 0) {
    // Red without a red witness: some other test or a hook failed.
    return exitCode === 0
      ? { verdict: VERDICTS.SURVIVED, witnesses: judged.map((test) => test.name) }
      : { verdict: VERDICTS.NO_VERDICT, witnesses: [] };
  }
  const asserted = failed.filter((test) => test.failure?.assertion === true);
  return asserted.length > 0
    ? { verdict: VERDICTS.KILLED, witnesses: asserted.map((test) => test.name) }
    : { verdict: VERDICTS.ERROR_ONLY, witnesses: failed.map((test) => test.name) };
}

/** Whether a run of the unchanged source is a baseline: its witnesses ran and passed. */
export function isBaseline(judgement) {
  return judgement.verdict === VERDICTS.SURVIVED;
}

/** Apply `{ from, to }` edits in order; null unless every `from` occurs exactly once. */
export function applyEdits(source, edits) {
  let text = source;
  for (const { from, to } of edits) {
    if (from === '' || text.split(from).length !== 2) return null;
    // A function, because `$&` and `$1` in a replacement string are commands.
    text = text.replace(from, () => to);
  }
  return edits.length > 0 && text !== source ? text : null;
}
