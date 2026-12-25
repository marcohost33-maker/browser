// What the Electron harness relies on and what can be tested without Electron.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import recorder from '../../spike/runtime-eval/harness/electron/launcher-recorder.js';

const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');

test('CI and a local run use the same Electron release', () => {
  const { version, sha256 } = JSON.parse(read('spike/runtime-eval/harness/electron/release.json'));
  assert.equal(JSON.parse(read('spike/runtime-eval/harness/electron/package.json')).devDependencies.electron, version);
  assert.deepEqual(Object.keys(sha256), ['linux-x64', 'win32-x64']);
  for (const digest of Object.values(sha256)) assert.match(digest, /^[0-9a-f]{64}$/);
  // Connection-Allowlist needs Chromium 152, which Electron 44 is the first to have (ADR-011).
  assert.ok(Number(version.split('.')[0]) >= 44, version);
  const workflow = read('.github/workflows/runtime-eval-ci.yml');
  for (const platform of Object.keys(sha256)) assert.ok(workflow.includes(`download-electron.sh ${platform} `), platform);
  const download = read('spike/runtime-eval/harness/electron/download-electron.sh');
  assert.match(download, /release\.json/);
  assert.match(download, /sha256sum --check --strict/);
});

test('every start of a launcher is counted, nothing else is changed', (t) => {
  // A space in the path, as in many home directories.
  const parent = mkdtempSync(path.join(tmpdir(), 'launcher test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const env = { PATH: '/usr/bin:/bin' };
  const { read: counts, close } = recorder.createLauncherRecorder({ env, parent });
  assert.deepEqual(counts(), new Map());
  const start = (name) => assert.equal(spawnSync(name, ['mailto:x; touch pwned'], { env, cwd: parent }).status, 0);
  start('xdg-open');
  start('xdg-email');
  start('xdg-open');
  assert.deepEqual(counts(), new Map([['xdg-open', 2], ['xdg-email', 1]]));
  assert.equal(existsSync(path.join(parent, 'pwned')), false);
  close();
  assert.deepEqual(env, { PATH: '/usr/bin:/bin' });
  assert.deepEqual(readdirSync(parent), []);

  const without = {};
  recorder.createLauncherRecorder({ env: without, parent }).close();
  assert.deepEqual(without, {});
});
