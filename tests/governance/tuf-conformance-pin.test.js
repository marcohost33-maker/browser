// The official TUF conformance suite is third-party code that runs in CI. The workflow has
// to name its commit literally, and it has to be the one the expected results belong to.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('the workflow checks out exactly the commit of the suite that the expected results name', () => {
  const { suite } = JSON.parse(read('spike/tuf-offline-metadata/conformance/expected-results.json'));
  assert.match(suite.commit, /^[0-9a-f]{40}$/);
  const workflow = read('.github/workflows/tuf-ed25519-differential.yml');
  const refs = [...workflow.matchAll(/^\s+repository: (\S+)\r?\n\s+ref: (.+?)\r?$/gm)].map(([, repository, ref]) => [repository, ref]);
  assert.deepEqual(refs, [[new URL(suite.repository).pathname.slice(1), suite.commit]]);
});

test('the job that runs the suite uses no cache another job could read', () => {
  const workflow = read('.github/workflows/tuf-ed25519-differential.yml');
  const job = workflow.slice(workflow.indexOf('\n  conformance:'));
  // setup-node turns the npm cache on by itself, because package.json names a packageManager.
  assert.match(job, /^\s+package-manager-cache: false\r?$/m);
  assert.doesNotMatch(job, /^\s+cache: |actions\/cache@/m);
});
