#!/usr/bin/env node
// What does the box cost? Prints p50 and p95 in milliseconds.
//
//   BROWSER_BIN=/usr/bin/google-chrome node spike/outer-sandbox/bench.mjs
//
// Without BROWSER_BIN the browser rows are left out. Takes about half a minute.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';

import { chromiumSwitches, connect, launchChromium } from '../../tests/e2e/runner/chromium-pipe.mjs';
import { openBox } from './box.js';

const LIMITS = { seconds: 60, openFiles: 8192, scratchBytes: 256 << 20, cgroup: null };
const BROWSER = process.env.BROWSER_BIN && realpathSync(process.env.BROWSER_BIN);
// Two million system calls that do nothing else.
const CALLS = ['/bin/dd', 'if=/dev/zero', 'of=/dev/null', 'bs=1', 'count=1000000', 'status=none'];

const packageOf = (count) => Array.from({ length: count }, (_, index) => {
  const bytes = Buffer.from(`file ${index}`);
  return { path: `files/${index}`, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
});

async function emptyBox(resources) {
  const box = await openBox({ program: '/bin/true', resources, limits: LIMITS });
  return box.ended;
}

async function boxedBrowser() {
  const box = await openBox({
    program: BROWSER,
    args: [...chromiumSwitches('/tmp/profile'), 'about:blank'],
    readOnlyFolders: BROWSER.startsWith('/usr/') ? [] : [`/${BROWSER.split('/').slice(1, 3).join('/')}`],
    limits: LIMITS,
  });
  const { open } = connect({
    toBrowser: box.toProgram, fromBrowser: box.fromProgram, gone: box.ended.then(() => 'the browser ended'), log: () => '',
  });
  await (await open('about:blank')).evaluate('1');
  return () => box.stop();
}

async function plainBrowser() {
  const { open, close } = await launchChromium(BROWSER);
  await (await open('about:blank')).evaluate('1');
  return close;
}

const rows = [
  ['open and end an empty box', 20, () => emptyBox([])],
  ['the same with 100 files', 20, () => emptyBox(packageOf(100))],
  ['the same with 1000 files', 5, () => emptyBox(packageOf(1000))],
  ['two million system calls, outside', 5, () => once(spawn(CALLS[0], CALLS.slice(1)), 'exit')],
  ['two million system calls, in the box', 5, async () => (await openBox({ program: CALLS[0], args: CALLS.slice(1), limits: LIMITS })).ended],
  ...(BROWSER ? [
    ['browser until its first page, outside', 10, plainBrowser],
    ['browser until its first page, in the box', 10, boxedBrowser],
  ] : []),
];

for (const [name, runs, measure] of rows) {
  const times = [];
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    const close = await measure();
    times.push(performance.now() - started);
    if (typeof close === 'function') await close();
  }
  times.sort((a, b) => a - b);
  const at = (share) => Math.round(times[Math.min(runs - 1, Math.ceil(share * runs) - 1)]);
  console.log(`${name.padEnd(42)} p50 ${String(at(0.5)).padStart(5)}  p95 ${String(at(0.95)).padStart(5)}  n ${runs}`);
}
