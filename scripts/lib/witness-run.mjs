// witness-run — run one named test of one test file in a copy of the sources, and judge
// it (mutation-verdict.js). Shared by the mutation checks of the spikes.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';

import { judgeRun } from './mutation-verdict.js';

const reporter = new URL('./test-event-reporter.mjs', import.meta.url).href;
const running = new Set();

/**
 * Run a program in a process group of its own and end the whole group after
 * `timeLimitMs`: `node --test` starts another process per file, and one that hangs would
 * stay behind. Output is collected only where `stdio` pipes it.
 */
export function runInGroup(command, args, { cwd, env, timeLimitMs, stdio = 'ignore' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio, detached: process.platform !== 'win32' });
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) {
      child[name]?.setEncoding('utf8').on('data', (chunk) => { output[name] += chunk; });
    }
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    running.add(stop);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeLimitMs);
    const ended = () => {
      clearTimeout(timer);
      running.delete(stop);
    };
    child.once('error', (error) => { ended(); reject(error); });
    child.once('close', (exitCode) => { ended(); resolve({ exitCode, timedOut, ...output }); });
  });
}

/** End every program that is still running, and this process with it, on Ctrl-C and SIGTERM. */
export function stopOnSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      for (const stop of running) stop();
      process.exit(code);
    });
  }
}

/**
 * Judge the tests of `file` whose name matches `pattern`, in the copy at `root`.
 * @returns {Promise<{ verdict: string, witnesses: string[] }>}
 */
export async function runWitness({ root, file, pattern, env = {}, timeLimitMs }) {
  // Not in the copy: nothing the tests do there can reach it.
  const work = mkdtempSync(path.join(tmpdir(), 'witness-events-'));
  try {
    const eventFile = path.join(work, 'events.jsonl');
    const childEnv = { ...process.env, ...env };
    // Set by a surrounding `node --test`; the child would then report to that one.
    delete childEnv.NODE_TEST_CONTEXT;
    const { exitCode, timedOut } = await runInGroup(process.execPath, [
      '--test', '--test-name-pattern', pattern,
      `--test-reporter=${reporter}`, `--test-reporter-destination=${eventFile}`,
      file,
    ], { cwd: root, env: childEnv, timeLimitMs });
    const events = existsSync(eventFile)
      ? readFileSync(eventFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : [];
    return judgeRun({ events, witness: pattern, exitCode, timedOut });
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** `Promise.all(items.map(work))` with at most `limit` at a time; results keep the order. */
export async function inParallel(items, work, limit = availableParallelism()) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  return results;
}
