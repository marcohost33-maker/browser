// power-loss-lazyfs: the LazyFS lane cannot drift from its pins, its test files or
// its completeness check. The lane itself (build and mount) runs only in
// .github/workflows/power-loss-lazyfs.yml.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { main, PINS } from '../../scripts/build-lazyfs.mjs';
import { readWorkflow } from '../../scripts/lib/workflow-outline.js';

const repositoryRoot = path.resolve(import.meta.dirname, '..', '..');
const WORKFLOW = path.join(repositoryRoot, '.github', 'workflows', 'power-loss-lazyfs.yml');
const ACTION = '.github/actions/build-lazyfs';
const FILES = {
  lazyfs: 'tests/tuf/tuf-client-lazyfs.test.js',
  'activation-store': 'tests/activation/activation-store-lazyfs.test.js',
};

test('every LazyFS build source is pinned to a full commit and says why', () => {
  assert.deepEqual(Object.keys(PINS).sort(), ['lazyfs', 'spdlog', 'toml11']);
  for (const [name, pin] of Object.entries(PINS)) {
    assert.match(pin.commit, /^[0-9a-f]{40}$/, `${name}: not a full commit`);
    assert.match(pin.url, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/, `${name}: url`);
    assert.ok(pin.why.length > 0, `${name}: no reason for the pin`);
  }
});

test('the build script refuses a call without exactly one work directory', () => {
  assert.equal(main([]), 2);
  assert.equal(main(['a', 'b']), 2);
});

/** `file` and what it imports or loads relative to itself, transitively. */
async function sourcesOf(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  if (!/\.m?js$/.test(file)) return seen;
  const source = await readFile(path.join(repositoryRoot, file), 'utf8');
  for (const [, target] of source.matchAll(/(?:\bfrom|\bimport|\bimport\(|\bnew URL\()\s*'(\.[^']*\.[a-z]+)'/g)) {
    await sourcesOf(path.posix.join(path.posix.dirname(file), target), seen);
  }
  return seen;
}

/** The files no path filter names. Knows exact paths and `directory/**`, nothing else. */
function unwatched(filters, files) {
  for (const filter of filters) assert.match(filter, /^[^*?[\]!+]+(?:\/\*\*)?$/, `path filter ${filter}`);
  return files.filter((file) => !filters.some((filter) => (filter.endsWith('/**')
    ? file.startsWith(filter.slice(0, -2))
    : file === filter)));
}

test('a push to main runs the lane whenever something it measures or judges with has changed', async () => {
  const { on } = readWorkflow(await readFile(WORKFLOW, 'utf8'), WORKFLOW);
  const sources = new Set();
  for (const file of [...Object.values(FILES), 'scripts/run-tests.js', 'scripts/build-lazyfs.mjs']) {
    await sourcesOf(file, sources);
  }
  // The reading above found the helpers, not only the files it started from.
  for (const file of ['scripts/lib/evidence-set.js', 'scripts/lib/test-event-reporter.mjs', 'tests/support/lazyfs.mjs',
    'tests/tuf/process-kill-worker.mjs', 'spike/activation-store/activation-store.js']) {
    assert.ok(sources.has(file), `${file} not found among the sources`);
  }
  const judged = [...sources, 'tests/expected-skips.json', '.github/workflows/power-loss-lazyfs.yml', `${ACTION}/action.yml`];
  assert.deepEqual(unwatched(on.push.paths, judged), []);
  assert.deepEqual(unwatched(['a/**', 'b.js'], ['a/x/y.js', 'b.js', 'ab.js', 'c/b.js']), ['ab.js', 'c/b.js']);
});

test('each job builds LazyFS with the script, requires it, and lets no test of its file be skipped or missing', async () => {
  const { jobs } = readWorkflow(await readFile(WORKFLOW, 'utf8'), WORKFLOW);
  const ledger = JSON.parse(await readFile(path.join(repositoryRoot, 'tests', 'expected-skips.json'), 'utf8'));
  assert.match(await readFile(path.join(repositoryRoot, ACTION, 'action.yml'), 'utf8'), /node scripts\/build-lazyfs\.mjs /);
  assert.deepEqual(Object.keys(jobs).sort(), Object.keys(FILES).sort());
  for (const [id, file] of Object.entries(FILES)) {
    const { steps } = jobs[id];
    const build = steps.findIndex((step) => step.uses === `./${ACTION}`);
    const run = steps.findIndex((step) => step.run?.startsWith('node scripts/run-tests.js --no-skips '));
    assert.ok(build >= 0 && run > build, `${id}: builds, then runs`);
    assert.ok(steps[run].run.trimEnd().endsWith(` ${file}`), `${id}: runs another test file`);
    assert.equal(steps[run].env.BROWSER_REQUIRE_LAZYFS, '1', `${id}: a missing LazyFS would skip instead of fail`);
    assert.equal(steps[run].env.BROWSER_LAZYFS_BIN, '${{ steps.build.outputs.bin }}', id);

    // run-tests.js compares by name, but only with the names in the ledger. A test that
    // is not in it could disappear without anybody noticing.
    const env = { ...process.env, BROWSER_LAZYFS_BIN: '', BROWSER_REQUIRE_LAZYFS: '' };
    // Set by the surrounding run; the child would then report to that one.
    delete env.NODE_TEST_CONTEXT;
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
      cwd: repositoryRoot, encoding: 'utf8', env, timeout: 120_000,
    });
    assert.equal(status, 0, stdout + stderr);
    assert.deepEqual(
      [...stdout.matchAll(/^# Subtest: (.*)$/gm)].map(([, name]) => name).sort(),
      ledger.skips.filter((entry) => entry.file === file).map((entry) => entry.test).sort(),
      `${file}: its tests and their entries in tests/expected-skips.json`,
    );
  }
});
