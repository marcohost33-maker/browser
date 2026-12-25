// Drive an installed Chromium over the DevTools protocol without a dependency.
//
// --remote-debugging-pipe speaks JSON messages, each ended by a NUL byte, on file
// descriptors 3 (to the browser) and 4 (from the browser). Unlike a debugging port
// nothing listens on the network. Chrome 136 and later accept the switch only with a
// profile directory of its own, which is wanted here anyway.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readMessages } from '../../../spike/outer-sandbox/messages.js';

const CALL_TIMEOUT_MS = 20_000;

export const chromiumSwitches = (profile) => [
  '--headless=new',
  '--remote-debugging-pipe',
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--no-proxy-server',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--disable-gpu',
];

export async function launchChromium(binary, switches = []) {
  const profile = await mkdtemp(path.join(tmpdir(), 'browser-e2e-profile-'));
  const child = spawn(binary, [
    ...chromiumSwitches(profile),
    ...switches,
    // The Chromium sandbox refuses to start for the superuser. CSP is enforced
    // independently of it; hosted CI runs unprivileged and keeps the sandbox.
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const gone = new Promise((resolve) => {
    child.once('error', (error) => resolve(`could not be started: ${error.message}`));
    child.once('exit', (code, signal) => resolve(`ended early (${signal ?? code}): ${stderr.trim()}`));
  });
  const { send, open } = connect({
    toBrowser: child.stdio[3],
    fromBrowser: child.stdio[4],
    gone: gone.then((why) => `${binary} ${why}`),
    log: () => stderr,
  });

  return {
    send,
    open,
    async close() {
      await Promise.race([send('Browser.close').catch(() => {}), gone]);
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      await gone;
      clearTimeout(timer);
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * Speak the protocol over two streams. `gone` resolves with the reason once the browser
 * has ended, `log` returns what it wrote to stderr so far.
 */
export function connect({ toBrowser, fromBrowser, gone, log }) {
  const pending = new Map();
  let broken;
  function giveUp(why) {
    broken ??= why;
    for (const { reject } of pending.values()) reject(new Error(why));
    pending.clear();
  }
  gone.then(giveUp);
  // Writing to a browser that has just gone must not crash the test process; the
  // pending call is rejected through `gone`.
  toBrowser.on('error', () => {});

  readMessages(fromBrowser, {
    onViolation: ({ message }) => giveUp(message),
    onMessage(message) {
      const call = pending.get(message.id);
      if (!call) return;
      // The text is the sender's and may be anything. If it cannot be shown, this call is
      // still among those that giveUp() rejects.
      const failure = message.error && new Error(`${call.method}: ${JSON.stringify(message.error.message)}`);
      pending.delete(message.id);
      if (failure) call.reject(failure);
      else call.resolve(message.result);
    },
  });

  let nextId = 0;
  function send(method, params = {}, sessionId = undefined) {
    if (broken) return Promise.reject(new Error(broken));
    const id = nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no answer within ${CALL_TIMEOUT_MS} ms: ${log().trim()}`));
      }, CALL_TIMEOUT_MS);
      const settle = (done) => (value) => { clearTimeout(timer); done(value); };
      pending.set(id, { method, resolve: settle(resolve), reject: settle(reject) });
      toBrowser.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  return {
    send,
    /**
     * Open `url` in a window of its own, because media wait in a tab that nobody sees.
     * DevTools attach with the first evaluate(): Chromium does not prerender before that
     * is over.
     */
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url, newWindow: true });
      let attached;
      return {
        close: () => send('Target.closeTarget', { targetId }),
        async evaluate(expression) {
          attached ??= send('Target.attachToTarget', { targetId, flatten: true });
          const { sessionId } = await attached;
          const { result, exceptionDetails } = await send('Runtime.evaluate', {
            expression, awaitPromise: true, returnByValue: true, userGesture: true,
          }, sessionId);
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        },
      };
    },
  };
}
