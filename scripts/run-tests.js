#!/usr/bin/env node
// run-tests — `npm test`: run every test file and prove that every one of them ran.
//
//   node scripts/run-tests.js                     # the whole suite
//   node scripts/run-tests.js tests/tuf           # one directory or file
//   node scripts/run-tests.js --json evidence.json
//   node scripts/run-tests.js --no-skips tests/tuf/one.test.js   # listed or not
//
// `node --test` alone exits 0 when a test file is empty, when it leaves with
// process.exit(0) before a failing test, when it has an extension the glob does not
// match, when the glob matches nothing, when a `todo` test fails, and when a test is
// skipped. Each of these looks like a green suite. This runner keeps the exit code of
// node:test and adds the comparison with a plan from an independent source:
//
//   files  the test files git knows (tracked, or new and not ignored)
//   skips  tests/expected-skips.json: exact file and test, when it does run, what
//          covers it until then, and whether CI has to run it (`"ci": "runs"`). That
//          holds for CI on Linux; other platforms cannot run every test, and there
//          the ledger only says which ones
//
// No test uses the network. lib/network-guard.cjs refuses it in every test process and
// tells this runner, so that a test which expects a failure cannot hide the attempt.
// tests/loopback-tests.json lists the files that need a server on this machine.
//
// Exit codes: 0 complete and green, 1 failed or incomplete, 2 wrong usage or no plan.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareExact } from './lib/evidence-set.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORTER = new URL('./lib/test-event-reporter.mjs', import.meta.url).href;
const GUARD = fileURLToPath(new URL('./lib/network-guard.cjs', import.meta.url));
const LEDGER = 'tests/expected-skips.json';
export const LEDGER_SCHEMA = 'browser-tests/expected-skips/v1';
const LOOPBACK = 'tests/loopback-tests.json';
export const LOOPBACK_SCHEMA = 'browser-tests/loopback-tests/v1';
export const EVIDENCE_SCHEMA = 'browser-tests/evidence/v1';

// Everything node:test could be meant to run. Wider than what the suite uses, so that
// a file with an unusual name is reported instead of never being run.
const TEST_FILE = /(?:^|\/)(?:[^/]+[._-](?:test|spec)|test)\.[cm]?[jt]sx?$/;
const RUNNABLE = /\.test\.js$/;

// ------------------------------------------------------------------ the plan

/** Test files below `scopes`, from git, as sorted repository-relative POSIX paths. */
export function plannedFiles(root, scopes = ['tests']) {
  const git = (...args) => {
    const run = spawnSync('git', ['ls-files', '-z', ...args, '--', ...scopes], { cwd: root, encoding: 'utf8' });
    if (run.error || run.status !== 0) {
      throw new Error(`the test plan comes from git, but git ls-files failed: ${run.error?.message ?? run.stderr.trim()}`);
    }
    return run.stdout.split('\0').filter(Boolean);
  };
  const deleted = new Set(git('--deleted'));
  return [...new Set(git('--cached', '--others', '--exclude-standard'))]
    .filter((file) => TEST_FILE.test(file) && !deleted.has(file))
    .sort();
}

const keysAre = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

/** Validate the ledger strictly: an entry nobody can act on is refused. */
export function readLedger(text) {
  const ledger = JSON.parse(text);
  if (!keysAre(ledger, ['schema', 'skips']) || ledger.schema !== LEDGER_SCHEMA || !Array.isArray(ledger.skips)) {
    throw new Error(`${LEDGER}: expected {"schema": "${LEDGER_SCHEMA}", "skips": [...]}`);
  }
  const seen = new Set();
  for (const entry of ledger.skips) {
    if (!keysAre(entry, ['file', 'test', 'runs_when', 'ci', 'covered_by'])
      || Object.values(entry).some((value) => typeof value !== 'string' || value.trim() === '')
      || !['runs', 'skipped'].includes(entry.ci)) {
      throw new Error(`${LEDGER}: every skip needs file, test, runs_when, covered_by and ci ("runs" or "skipped")`);
    }
    const key = skipKey(entry.file, entry.test);
    if (seen.has(key)) throw new Error(`${LEDGER}: listed twice: ${entry.file} › ${entry.test}`);
    seen.add(key);
  }
  return ledger.skips;
}

const skipKey = (file, test) => JSON.stringify([file, test]);

/** The files that may use the loopback interface, as strictly as the ledger. */
export function readLoopbackFiles(text) {
  const list = JSON.parse(text);
  if (!keysAre(list, ['schema', 'files']) || list.schema !== LOOPBACK_SCHEMA || !Array.isArray(list.files)
    || list.files.some((entry) => !keysAre(entry, ['file', 'why'])
      || Object.values(entry).some((value) => typeof value !== 'string' || value.trim() === ''))) {
    throw new Error(`${LOOPBACK}: expected {"schema": "${LOOPBACK_SCHEMA}", "files": [{"file", "why"}, ...]}`);
  }
  const files = list.files.map((entry) => entry.file);
  if (new Set(files).size !== files.length) throw new Error(`${LOOPBACK}: a file is listed twice`);
  return files;
}

// ------------------------------------------------------------------ the evaluation

/**
 * Judge one run. Pure: everything it knows is in its arguments.
 *
 * @param {object} input
 * @param {string[]} input.planned repository-relative test files
 * @param {object[]} input.events lines of test-event-reporter.mjs, `file` relative
 * @param {string[]} [input.known] every test file there is, if the run plans only some
 * @param {object[]} input.skips ledger entries
 * @param {string[]} input.loopback files that may use the loopback interface
 * @param {object[]} input.network lines of network-guard.cjs
 * @param {number|null} input.exitCode exit code of node --test, null after a signal
 * @param {boolean} input.ci whether entries with `ci: "runs"` may not be skipped
 * @param {boolean} [input.noSkips] whether no test at all may be skipped
 */
export function evaluateRun({
  planned, known = planned, events, skips, loopback, network, exitCode, ci, noSkips = false,
}) {
  const problems = [];
  const report = (code, message) => problems.push({ code, message });
  const files = new Map();
  const stateOf = (file) => {
    if (!files.has(file)) files.set(file, { path: [], tests: [], summaries: [] });
    return files.get(file);
  };
  const totals = [];

  for (const event of events) {
    if (event.type === 'test:summary') {
      if (event.file === null) totals.push(event);
      else stateOf(event.file).summaries.push(event);
      continue;
    }
    if (event.file === null) {
      report('EVENT_WITHOUT_FILE', `${event.type} "${event.name}" names no file`);
      continue;
    }
    const state = stateOf(event.file);
    // node:test starts parents before children and reports children before parents.
    state.path.length = event.nesting;
    if (event.type === 'test:start') {
      state.path[event.nesting] = event.name;
      continue;
    }
    state.tests.push({
      test: [...state.path, event.name].join(' › '),
      failed: event.type === 'test:fail',
      skip: event.skip,
      todo: event.todo,
    });
  }

  if (exitCode !== 0) report('RUN_FAILED', `node --test ended with ${exitCode ?? 'a signal'}`);
  if (totals.length !== 1) report('NO_FINAL_SUMMARY', `expected one final summary, got ${totals.length}`);
  else if (totals[0].success !== true) report('RUN_FAILED', 'the final summary reports no success');

  const coverage = compareExact(planned, [...files.keys()]);
  if (coverage.empty) report('EMPTY_PLAN', 'no test file is planned');
  for (const file of coverage.repeatedInPlan) report('FILE_PLANNED_TWICE', file);
  for (const file of coverage.missing) report('FILE_NOT_RUN', `${file} is a test file but was not run`);
  for (const file of coverage.unexpected) report('FILE_NOT_PLANNED', `${file} ran but is not in the plan`);

  const listed = new Map(skips.map((entry) => [skipKey(entry.file, entry.test), entry]));
  const observed = new Map();
  const skipped = [];
  const perFile = [];
  let counted = 0;
  for (const [file, { tests, summaries }] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // A file that reaches the end of its run reports its own summary. One that left
    // early (process.exit) or defines no test is only known from outside, as one
    // passing pseudo-test with the name of the file.
    if (summaries.length !== 1) {
      report('FILE_INCOMPLETE', `${file} reported ${summaries.length} summaries: it defines no test or ended before its last one`);
      continue;
    }
    const { counts, success } = summaries[0];
    if (success !== true) report('FILE_FAILED', file);
    if (!(counts.tests > 0)) report('FILE_EMPTY', `${file} ran no test`);
    counted += counts.tests;
    for (const test of tests) {
      const key = skipKey(file, test.test);
      observed.set(key, (observed.get(key) ?? 0) + 1);
      if (test.todo !== null) report('TODO_TEST', `${file} › ${test.test}: a todo test may fail without failing the run`);
      if (test.skip === null) continue;
      const entry = listed.get(key);
      if (!entry) report('SKIP_NOT_LISTED', `${file} › ${test.test}${typeof test.skip === 'string' ? ` (${test.skip})` : ''}`);
      else if (noSkips || (ci && entry.ci === 'runs')) {
        report('SKIP_NOT_ALLOWED', `${file} › ${test.test} has to run here: ${entry.runs_when}`);
      }
      skipped.push({ file, test: test.test, reason: test.skip, covered_by: entry?.covered_by ?? null });
    }
    // The ledger knows a test by its name. Of two with the same name it cannot say which.
    for (const name of new Set(tests.filter(({ skip }) => skip !== null).map(({ test }) => test))) {
      const times = observed.get(skipKey(file, name));
      if (times > 1) report('SKIP_AMBIGUOUS', `${file} › ${name}: ${times} tests have this name, and one of them was skipped`);
    }
    perFile.push({ file, tests: counts.tests, passed: counts.passed, skipped: counts.skipped });
  }

  // Of files outside this run (a scoped run) only their existence is judged.
  const inPlan = new Set(planned);
  const exists = new Set(known);
  for (const entry of skips) {
    if (!exists.has(entry.file) || (inPlan.has(entry.file) && !observed.has(skipKey(entry.file, entry.test)))) {
      report('SKIP_LISTED_BUT_UNKNOWN', `${entry.file} › ${entry.test} does not exist any more`);
    }
  }

  const networkEvents = (kind) => network.filter(({ event }) => event === kind);
  for (const line of new Set(networkEvents('refused').map(({ file, api, host }) => (
    `${file ?? 'a process outside any test file'}: ${api} ${host ?? '(local)'}`)))) report('NETWORK_REFUSED', line);
  const guarded = new Set(networkEvents('loaded').map(({ file }) => file));
  const usedLoopback = new Set(networkEvents('used').map(({ file }) => file));
  for (const file of planned) {
    if (files.has(file) && !guarded.has(file)) report('NETWORK_NOT_GUARDED', `${file} ran without the network guard`);
  }
  for (const file of loopback) {
    if (!exists.has(file)) report('LOOPBACK_LISTED_BUT_UNKNOWN', `${file} does not exist any more`);
    // With a skipped test the use may be in that one.
    else if (inPlan.has(file) && !usedLoopback.has(file) && !skipped.some((skip) => skip.file === file)) {
      report('LOOPBACK_LISTED_BUT_UNUSED', `${file} ran completely and opened no socket`);
    }
  }
  if (totals.length === 1 && totals[0].counts.tests !== counted) {
    report('COUNT_MISMATCH', `the final summary counts ${totals[0].counts.tests} tests, the files ${counted}`);
  }

  return {
    schema: EVIDENCE_SCHEMA,
    complete: problems.length === 0,
    problems,
    totals: {
      files: perFile.length,
      tests: counted,
      passed: perFile.reduce((sum, row) => sum + row.passed, 0),
      skipped: skipped.length,
    },
    skipped,
    files: perFile,
  };
}

// ------------------------------------------------------------------ running

const readLines = (file) => (existsSync(file)
  ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : []);

function readEvents(file, root) {
  return readLines(file).map((event) => (
    event.file === null
      ? event
      : { ...event, file: path.relative(root, event.file).split(path.sep).join('/') }));
}

/** Whether entries with `ci: "runs"` have to run here. */
export const isReferenceRun = (env, platform) => env.CI === 'true' && platform === 'linux';

/** Run the planned files below `scopes` in `root` and evaluate the run. */
export async function runSuite({ root, scopes, noSkips, ci = isReferenceRun(process.env, process.platform), stdio = 'inherit' }) {
  const planned = plannedFiles(root, scopes);
  const known = [...new Set([...planned, ...plannedFiles(root)])];
  const skips = readLedger(readFileSync(path.join(root, LEDGER), 'utf8'));
  const loopback = readLoopbackFiles(readFileSync(path.join(root, LOOPBACK), 'utf8'));
  const directory = mkdtempSync(path.join(tmpdir(), 'browser-tests-'));
  const eventFile = path.join(directory, 'events.jsonl');
  const networkFile = path.join(directory, 'network.jsonl');
  const env = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${JSON.stringify(GUARD)}`].filter(Boolean).join(' '),
    BROWSER_TESTS_NETWORK: JSON.stringify({ log: networkFile, loopback }),
  };
  // Set by a surrounding run; the child would then report to that one.
  delete env.NODE_TEST_CONTEXT;
  delete env.BROWSER_TESTS_NETWORK_FILE;
  try {
    // Only what the naming convention covers is started. Anything else in the plan
    // is then reported as not run, which is the point.
    const runnable = planned.filter((file) => RUNNABLE.test(file));
    const exitCode = runnable.length === 0 ? 0 : await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--test',
        `--test-reporter=${process.stdout.isTTY ? 'spec' : 'tap'}`, '--test-reporter-destination=stdout',
        `--test-reporter=${REPORTER}`, `--test-reporter-destination=${eventFile}`,
        ...runnable,
      ], { cwd: root, env, stdio });
      child.once('error', reject);
      child.once('close', resolve);
    });
    return evaluateRun({
      planned, known, events: readEvents(eventFile, root), skips, loopback, network: readLines(networkFile), exitCode, ci, noSkips,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function main(argv, { root = repositoryRoot, ci, stdio = 'inherit', out = process.stdout } = {}) {
  const scopes = [];
  let json = null;
  let noSkips = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--json' && argv[index + 1] !== undefined) json = argv[index += 1];
    else if (argv[index] === '--no-skips') noSkips = true;
    else if (argv[index].startsWith('-')) {
      out.write('usage: node scripts/run-tests.js [--json <file>] [--no-skips] [<test directory or file> ...]\n');
      return 2;
    } else scopes.push(argv[index]);
  }
  let result;
  try {
    result = await runSuite({ root, scopes: scopes.length > 0 ? scopes : ['tests'], noSkips, ci, stdio });
  } catch (error) {
    out.write(`run-tests: ${error.message}\n`);
    return 2;
  }
  if (json !== null) {
    const { platform, arch, version } = process;
    writeFileSync(json, `${JSON.stringify({ ...result, environment: { node: version, platform, arch, superuser: process.getuid?.() === 0 } }, null, 2)}\n`);
  }
  const { files, tests, passed, skipped } = result.totals;
  out.write(`\ntest evidence: ${files} files, ${tests} tests, ${passed} passed, ${skipped} skipped\n`);
  for (const skip of result.skipped) {
    out.write(`  – not run: ${skip.file} › ${skip.test}\n      covered by: ${skip.covered_by ?? 'NOT LISTED'}\n`);
  }
  if (result.complete) {
    out.write(`test evidence: complete${skipped > 0 ? ', every skip is listed' : ''}\n`);
    return 0;
  }
  for (const problem of result.problems) out.write(`  ✖ ${problem.code}: ${problem.message}\n`);
  if (result.problems.some((problem) => problem.code === 'SKIP_NOT_LISTED')) {
    out.write(`  A skip is allowed once ${LEDGER} says when the test runs and what covers it until then.\n`);
  }
  out.write('test evidence: NOT complete\n');
  return 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
