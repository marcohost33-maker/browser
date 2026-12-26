// power-loss-lazyfs: the LazyFS lane cannot drift from its pins, its test file or
// its completeness check. The lane itself (build and mount) runs only in
// .github/workflows/power-loss-lazyfs.yml.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { main, PINS } from '../../scripts/build-lazyfs.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '..', '..');
const WORKFLOW = path.join(repositoryRoot, '.github', 'workflows', 'power-loss-lazyfs.yml');
const TEST_FILE = 'tests/tuf/tuf-client-lazyfs.test.js';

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

test('the workflow builds with the script, requires LazyFS and pins the test count of the test file', async () => {
  const workflow = await readFile(WORKFLOW, 'utf8');
  assert.match(workflow, /node scripts\/build-lazyfs\.mjs /);
  assert.match(workflow, /BROWSER_REQUIRE_LAZYFS: "1"/, 'a missing LazyFS would skip instead of fail');
  assert.ok(workflow.includes(TEST_FILE), 'the workflow runs another test file');
  const expected = /EXPECTED_TESTS: "(\d+)"/.exec(workflow);
  assert.ok(expected, 'EXPECTED_TESTS missing');

  // The file's own count, from node:test (without LazyFS its tests skip, and are
  // still counted): adding or removing a test must update the pinned number.
  // NODE_TEST_CONTEXT removed: with it, the child reports into this run instead of
  // printing its own summary.
  const env = { ...process.env, BROWSER_LAZYFS_BIN: '', BROWSER_REQUIRE_LAZYFS: '' };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TEST_FILE], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env,
    timeout: 120_000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const counted = /^# tests (\d+)$/m.exec(run.stdout);
  assert.ok(counted, 'no TAP summary');
  assert.equal(counted[1], expected[1], `${TEST_FILE} has ${counted[1]} tests, the workflow expects ${expected[1]}`);
});
