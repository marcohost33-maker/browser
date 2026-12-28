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
