// The runner behind `npm test` must refuse every run that only looks complete. Each
// case is a small repository of its own, run for real, and has to fail for the
// expected reason; a rejection with another code would prove nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compareExact } from '../../scripts/lib/evidence-set.js';
import {
  evaluateRun, isReferenceRun, LEDGER_SCHEMA, LOOPBACK_SCHEMA, main, plannedFiles, readLedger, readLoopbackFiles, runSuite,
} from '../../scripts/run-tests.js';

const directories = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const HEAD = "import test from 'node:test';\n";
const GOOD = `${HEAD}test('good', () => {});\n`;
const entry = (fields) => ({ file: 'tests/a.test.js', test: 'x', runs_when: 'w', ci: 'skipped', covered_by: 'c', ...fields });

const loopbackList = (...files) => JSON.stringify({ schema: LOOPBACK_SCHEMA, files: files.map((file) => ({ file, why: 'w' })) });

/** A git repository with these files; a value of null means: tracked, then deleted. */
function repository(files, skips = [], loopback = []) {
  const root = mkdtempSync(path.join(tmpdir(), 'browser-run-tests-'));
  directories.push(root);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0, args.join(' '));
  mkdirSync(path.join(root, 'tests'));
  writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(path.join(root, '.gitignore'), 'tests/ignored.test.js\n');
  writeFileSync(path.join(root, 'tests/expected-skips.json'), JSON.stringify({ schema: LEDGER_SCHEMA, skips }));
  writeFileSync(path.join(root, 'tests/loopback-tests.json'), loopbackList(...loopback));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, 'tests', name), text ?? '');
  git('init', '--quiet');
  git('add', '.');
  for (const [name, text] of Object.entries(files)) if (text === null) rmSync(path.join(root, 'tests', name));
  return root;
}

async function codes(files, { skips, loopback, ci = false } = {}) {
  const result = await runSuite({ root: repository(files, skips, loopback), scopes: ['tests'], ci, stdio: 'ignore' });
  assert.equal(result.complete, result.problems.length === 0);
  return { result, codes: [...new Set(result.problems.map((problem) => problem.code))].sort() };
}

test('a complete run passes: nested tests, a listed skip, ignored and deleted files', async () => {
  const { result, codes: found } = await codes({
    'a.test.js': `${HEAD}test('outer', async (t) => { await t.test('x', { skip: 'why' }, () => {}); await t.test('y', () => {}); });\n`,
    'b.test.js': GOOD,
    'ignored.test.js': `${HEAD}test('bad', () => { throw new Error('ignored by git'); });\n`,
    'deleted.test.js': null,
  }, { skips: [entry({ test: 'outer › x' })] });
  assert.deepEqual(found, []);
  assert.deepEqual(result.totals, { files: 2, tests: 4, passed: 3, skipped: 1 });
});

// Every one of these ends with exit code 0 under plain `node --test "tests/**/*.test.js"`.
const FALSE_GREEN = {
  'an empty file': [{ 'a.test.js': '// nothing here\n' }, ['COUNT_MISMATCH', 'FILE_INCOMPLETE']],
  'process.exit(0) before a failing test': [
    { 'a.test.js': `${GOOD}test('leaves', () => { process.exit(0); });\ntest('bad', () => { throw new Error('never seen'); });\n` },
    ['COUNT_MISMATCH', 'FILE_INCOMPLETE'],
  ],
  'a name the runner does not start': [
    { 'a.test.js': GOOD, 'b.test.mjs': `${HEAD}test('bad', () => { throw new Error('never run'); });\n` },
    ['FILE_NOT_RUN'],
  ],
  'a failing todo test': [
    { 'a.test.js': `${HEAD}test('later', { todo: 'some day' }, () => { throw new Error('ignored'); });\n` },
    ['TODO_TEST'],
  ],
  'a skip nobody listed': [
    { 'a.test.js': `${GOOD}test('x', { skip: true }, () => {});\n` },
    ['SKIP_NOT_LISTED'],
  ],
  'no test file at all': [{}, ['EMPTY_PLAN', 'NO_FINAL_SUMMARY']],
};
for (const [name, [files, expected]] of Object.entries(FALSE_GREEN)) {
  test(`plain node --test accepts ${name}; the runner does not`, async () => {
    const plain = spawnSync(process.execPath, ['--test', 'tests/**/*.test.js'], {
      cwd: repository(files), env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.equal(plain.status, 0, 'precondition: this is a false green');
    assert.deepEqual((await codes(files)).codes, expected);
  });
}

test('a failing test, and a listed skip that is stale or has to run in CI, are refused', async () => {
  const bad = `${HEAD}test('bad', () => { throw new Error('x'); });\n`;
  assert.deepEqual((await codes({ 'a.test.js': bad })).codes, ['FILE_FAILED', 'RUN_FAILED']);
  assert.deepEqual((await codes({ 'a.test.js': GOOD }, { skips: [entry()] })).codes, ['SKIP_LISTED_BUT_UNKNOWN']);
  const skipping = { 'a.test.js': `${HEAD}test('x', { skip: 'no browser' }, () => {});\n` };
  const skips = [entry({ ci: 'runs' })];
  assert.deepEqual((await codes(skipping, { skips })).codes, []);
  assert.deepEqual((await codes(skipping, { skips, ci: true })).codes, ['SKIP_NOT_ALLOWED']);
  // Only CI on Linux can run every test; elsewhere the ledger says which ones cannot.
  assert.deepEqual([['true', 'linux'], ['true', 'win32'], ['true', 'darwin'], [undefined, 'linux']]
    .map(([CI, platform]) => isReferenceRun({ CI }, platform)), [true, false, false, false]);
});

test('a skipped test whose name another test has as well is refused, listed or not', async () => {
  const twice = (second) => ({ 'a.test.js': `${HEAD}test('x', { skip: true }, () => {});\ntest('${second}', () => {});\n` });
  const skips = [entry()];
  assert.deepEqual((await codes(twice('y'), { skips })).codes, []);
  assert.deepEqual((await codes(twice('x'), { skips })).codes, ['SKIP_AMBIGUOUS']);
  // Two tests that run may share a name: nothing in the ledger depends on it.
  assert.deepEqual((await codes({ 'a.test.js': `${GOOD}test('good', () => {});\n` })).codes, []);
});

test('a scoped run plans only its scope and leaves other ledger entries alone', async () => {
  const root = repository({ 'a.test.js': GOOD, 'b.test.js': GOOD }, [entry({ file: 'tests/b.test.js' })]);
  assert.deepEqual(plannedFiles(root, ['tests/a.test.js']), ['tests/a.test.js']);
  const result = await runSuite({ root, scopes: ['tests/a.test.js'], stdio: 'ignore' });
  assert.deepEqual(result.problems, []);
  // An entry for a file that is gone would otherwise stay for good.
  const stale = repository({ 'a.test.js': GOOD }, [entry({ file: 'tests/gone.test.js' })], ['tests/gone.test.js']);
  assert.deepEqual((await runSuite({ root: stale, scopes: ['tests/a.test.js'], stdio: 'ignore' })).problems.map(({ code }) => code),
    ['SKIP_LISTED_BUT_UNKNOWN', 'LOOPBACK_LISTED_BUT_UNKNOWN']);
});

// Each file uses the network in one way and passes, because it swallows the failure as
// the test of a network client does. The attempts stay on this machine even without the
// guard: port 4 of the loopback interface, also as the DNS server. Nothing listens there,
// and fetch does not refuse it by itself, as it does with port 9.
const SWALLOW = "const quiet = async (run) => { try { await run(); } catch {} };\n";
const attempt = (code, imports = '') => `${HEAD}${imports}${SWALLOW}test('t', () => quiet(async () => { ${code} }));\n`;
const CALL = "require('node:net').connect(4, '127.0.0.1').on('error', () => {})";
const NETWORK_USES = {
  fetch: [attempt("await fetch('http://127.0.0.1:4/');"), 'connect 127.0.0.1'],
  http: [attempt("http.get('http://localhost:4/').on('error', () => {});", "import http from 'node:http';\n"), 'connect localhost'],
  tls: [attempt("tls.connect(4, '127.0.0.1').on('error', () => {});", "import tls from 'node:tls';\n"), 'connect 127.0.0.1'],
  http2: [attempt("http2.connect('https://127.0.0.1:4').on('error', () => {});", "import http2 from 'node:http2';\n"), 'connect 127.0.0.1'],
  websocket: [attempt("await new Promise((done) => { new WebSocket('ws://127.0.0.1:4').onerror = done; });"), 'connect 127.0.0.1'],
  'default-host': [attempt("connect(4).on('error', () => {});", "import { connect } from 'node:net';\n"), 'connect localhost'],
  path: [attempt("connect('no-such-socket').on('error', () => {});", "import { connect } from 'node:net';\n"), 'connect (local)'],
  'socket-host': [attempt("new Socket().on('error', () => {}).connect(4, '127.0.0.1');", "import { Socket } from 'node:net';\n"), 'connect 127.0.0.1'],
  'socket-path': [attempt("new Socket().on('error', () => {}).connect('no-such-socket');", "import { Socket } from 'node:net';\n"), 'connect (local)'],
  listen: [attempt("createServer().listen(0, '127.0.0.1').unref();", "import { createServer } from 'node:net';\n"), 'listen (local)'],
  'udp-send': [attempt("createSocket('udp4').unref().send('x', 4, '127.0.0.1');", "import { createSocket } from 'node:dgram';\n"), 'udp send 127.0.0.1'],
  'udp-connect': [attempt("createSocket('udp4').unref().connect(4);", "import { createSocket } from 'node:dgram';\n"), 'udp connect localhost'],
  'udp-bind': [attempt("createSocket('udp4').unref().bind(0, '127.0.0.1');", "import { createSocket } from 'node:dgram';\n"), 'udp bind (local)'],
  lookup: [attempt("lookup('localhost', () => {});", "import { lookup } from 'node:dns';\n"), 'dns lookup localhost'],
  'lookup-promise': [attempt("await lookup('localhost');", "import { lookup } from 'node:dns/promises';\n"), 'dns lookup localhost'],
  'resolver-callback': [
    attempt("const own = new Resolver({ timeout: 1, tries: 1 }); own.setServers(['127.0.0.1:4']); own.resolve('localhost', () => {});", "import { Resolver } from 'node:dns';\n"),
    'dns resolve localhost from a DNS server',
  ],
  resolver: [
    attempt("const own = new Resolver({ timeout: 1, tries: 1 }); own.setServers(['127.0.0.1:4']); await own.resolve4('localhost');", "import { Resolver } from 'node:dns/promises';\n"),
    'dns resolve4 localhost from a DNS server',
  ],
  child: [
    attempt(`execFileSync(process.execPath, ['-e', ${JSON.stringify(CALL)}], { stdio: 'ignore' });`, "import { execFileSync } from 'node:child_process';\n"),
    'connect 127.0.0.1',
  ],
  worker: [
    attempt(`await new Promise((done) => { new Worker(${JSON.stringify(CALL)}, { eval: true }).on('error', done).on('exit', done); });`, "import { Worker } from 'node:worker_threads';\n"),
    'connect 127.0.0.1',
  ],
};
test('a test that uses the network fails the run, however it does so and even if it swallows the refusal', async () => {
  const files = Object.fromEntries(Object.entries(NETWORK_USES).map(([name, [text]]) => [`${name}.test.js`, text]));
  const { result } = await codes({ ...files, 'good.test.js': GOOD });
  assert.deepEqual(result.totals, { files: 20, tests: 20, passed: 20, skipped: 0 }, 'precondition: every test passes');
  assert.deepEqual(result.problems.map(({ code, message }) => `${code} ${message}`).sort(),
    Object.entries(NETWORK_USES).map(([name, [, use]]) => `NETWORK_REFUSED tests/${name}.test.js: ${use}`).sort());
});

test('a listed file reaches the loopback interface and nothing else, and must need it', async () => {
  const server = attempt(`
    const own = createServer((request, response) => response.end('ok'));
    await new Promise((done) => { own.listen(0, '127.0.0.1', done); });
    const { port } = own.address();
    for (const host of ['127.0.0.1', 'localhost']) results.push(await (await fetch('http://' + host + ':' + port)).text());
    own.close();`, "import { createServer } from 'node:http';\nconst results = [];\nimport assert from 'node:assert/strict';\ntest.after(() => assert.deepEqual(results, ['ok', 'ok']));\n");
  const loopback = ['tests/a.test.js'];
  assert.deepEqual((await codes({ 'a.test.js': server }, { loopback })).codes, []);
  assert.deepEqual((await codes({ 'a.test.js': GOOD }, { loopback })).codes, ['LOOPBACK_LISTED_BUT_UNUSED']);
  const skipping = { 'a.test.js': `${HEAD}test('x', { skip: true }, () => {});\n` };
  assert.deepEqual((await codes(skipping, { loopback, skips: [entry()] })).codes, []);

  // Without the guard 0.0.0.0 is this machine as well, and nobody can own a name in .invalid.
  const outside = attempt(`await quiet(() => connect(4, '0.0.0.0').on('error', () => {}));
    await quiet(() => fetch('http://guard.invalid/'));
    await quiet(() => lookup('guard.invalid'));
    const own = new Resolver({ timeout: 1, tries: 1 });
    own.setServers(['127.0.0.1:4']);
    await quiet(() => own.reverse('127.0.0.1'));
    await lookup('192.0.2.2');`, "import { connect } from 'node:net';\nimport { lookup, Resolver } from 'node:dns/promises';\n");
  const { result } = await codes({ 'a.test.js': `${outside}${server.replace(HEAD, '').replace(SWALLOW, '')}` }, { loopback });
  assert.deepEqual(result.problems.map(({ message }) => message), [
    'connect 0.0.0.0', 'connect guard.invalid', 'dns lookup guard.invalid', 'dns reverse 127.0.0.1 from a DNS server',
  ].map((use) => `tests/a.test.js: ${use}`));
});

test('the evaluation refuses missing, foreign and repeated evidence', () => {
  const counts = { tests: 1, passed: 1, skipped: 0 };
  const run = (file) => [
    { type: 'test:start', file, name: 't', nesting: 0 },
    { type: 'test:pass', file, name: 't', nesting: 0, skip: null, todo: null },
    { type: 'test:summary', file, counts, success: true },
  ];
  const total = (tests, success = true) => ({ type: 'test:summary', file: null, counts: { tests }, success });
  const loaded = ['a', 'b'].map((file) => ({ file, event: 'loaded' }));
  const judge = (planned, events, exitCode = 0, network = loaded) => [...new Set(
    evaluateRun({ planned, events, skips: [], loopback: [], network, exitCode, ci: true }).problems.map((problem) => problem.code),
  )].sort();
  assert.deepEqual(judge(['a'], [...run('a'), total(1)]), []);
  assert.deepEqual(judge(['a', 'b'], [...run('a'), total(1)]), ['FILE_NOT_RUN']);
  assert.deepEqual(judge(['a'], [...run('a'), ...run('b'), total(2)]), ['FILE_NOT_PLANNED']);
  assert.deepEqual(judge(['a', 'a'], [...run('a'), total(1)]), ['FILE_PLANNED_TWICE']);
  assert.deepEqual(judge(['a'], [...run('a'), ...run('a'), total(1)]), ['COUNT_MISMATCH', 'FILE_INCOMPLETE']);
  assert.deepEqual(judge(['a'], run('a')), ['NO_FINAL_SUMMARY']);
  assert.deepEqual(judge(['a'], [...run('a'), total(1, false)]), ['RUN_FAILED']);
  assert.deepEqual(judge(['a'], [...run('a'), total(1)], null), ['RUN_FAILED']);
  assert.deepEqual(judge(['a'], [...run('a'), total(2)]), ['COUNT_MISMATCH']);
  assert.deepEqual(judge(['a'], [...run('a'), { ...run('a')[1], file: null }, total(1)]), ['EVENT_WITHOUT_FILE']);
  const empty = { type: 'test:summary', file: 'a', counts: { tests: 0, passed: 0, skipped: 0 }, success: true };
  assert.deepEqual(judge(['a'], [empty, total(0)]), ['FILE_EMPTY']);
  assert.deepEqual(judge(['a'], [...run('a'), total(1)], 0, [loaded[1]]), ['NETWORK_NOT_GUARDED']);
  assert.deepEqual(judge(['a'], [...run('a'), total(1)], 0, [...loaded, { file: null, event: 'refused', api: 'connect', host: 'x' }]), ['NETWORK_REFUSED']);
});

test('compareExact accepts exactly the plan and nothing that merely has its length', () => {
  assert.equal(compareExact(['a', 'b'], ['b', 'a']).ok, true);
  for (const [planned, received] of [
    [[], []], [['a', 'b'], ['a']], [['a', 'b'], ['a', 'a']], [['a'], ['a', 'b']], [['a'], ['a', 'a']], [['a', 'a'], ['a', 'a']],
  ]) {
    assert.equal(compareExact(planned, received).ok, false, JSON.stringify([planned, received]));
  }
  assert.deepEqual(compareExact(['a', 'b'], ['a', 'a', 'c']), {
    ok: false, empty: false, repeatedInPlan: [], missing: ['b'], unexpected: ['c'], repeated: ['a'],
  });
  for (const label of ['', ' ', 7, null]) assert.throws(() => compareExact(['a'], [label]), TypeError);
});

test('the ledger is strict, and the committed one is valid', () => {
  const ledger = (...skips) => JSON.stringify({ schema: LEDGER_SCHEMA, skips });
  assert.equal(readLedger(ledger(entry())).length, 1);
  for (const text of [
    '{}', '[]', JSON.stringify({ schema: 'other', skips: [] }),
    ledger(entry({ covered_by: ' ' })), ledger(entry({ ci: 'maybe' })), ledger(entry({ extra: 'x' })),
    ledger(entry(), entry()),
  ]) {
    assert.throws(() => readLedger(text), undefined, text);
  }
  const committed = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');
  assert.ok(readLedger(committed('expected-skips.json')).length > 0);

  assert.deepEqual(readLoopbackFiles(loopbackList('a', 'b')), ['a', 'b']);
  for (const text of [
    '{}', '[]', JSON.stringify({ schema: 'other', files: [] }), loopbackList('a', 'a'), loopbackList(' '),
    JSON.stringify({ schema: LOOPBACK_SCHEMA, files: ['a'] }), JSON.stringify({ schema: LOOPBACK_SCHEMA, files: [{ file: 'a' }] }),
  ]) {
    assert.throws(() => readLoopbackFiles(text), undefined, text);
  }
  assert.ok(readLoopbackFiles(committed('loopback-tests.json')).length > 0);
});

test('the command writes its evidence, and separates incomplete from wrong usage', async () => {
  const root = repository({ 'a.test.js': `${HEAD}test('x', { skip: true }, () => {});\n` });
  const json = path.join(root, 'evidence.json');
  let output = '';
  const out = { write: (text) => { output += text; } };
  assert.equal(await main(['--json', json], { root, stdio: 'ignore', out }), 1);
  assert.match(output, /SKIP_NOT_LISTED[\s\S]*NOT complete/);
  const evidence = JSON.parse(readFileSync(json, 'utf8'));
  assert.equal(evidence.complete, false);
  assert.equal(evidence.environment.node, process.version);
  const listed = repository({ 'a.test.js': `${HEAD}test('x', { skip: true }, () => {});\n` }, [entry()]);
  assert.equal(await main([], { root: listed, stdio: 'ignore', out }), 0);
  assert.equal(await main(['--no-skips'], { root: listed, stdio: 'ignore', out }), 1);
  assert.equal(await main(['--json'], { root, stdio: 'ignore', out }), 2);
  assert.equal(await main(['--unknown'], { root, stdio: 'ignore', out }), 2);
  const noGit = mkdtempSync(path.join(tmpdir(), 'browser-run-tests-'));
  directories.push(noGit);
  assert.equal(await main([], { root: noGit, stdio: 'ignore', out }), 2);
});
