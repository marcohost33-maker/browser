// Does anything leave a browser in the outer box? (WS-5, gate G5-T3)
//
// The page has no policy at all: no CSP, no Connection-Allowlist. Every channel of
// fixtures/egress.js runs in the same box twice, once with the network of the host as the
// control and once without. Only the box differs, so only the box can make the difference.
//
//   BROWSER_BIN=/usr/bin/google-chrome node --test tests/e2e/outer-sandbox-browser.e2e.test.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openActivationStore } from '../../spike/activation-store/activation-store.js';
import { openBox, PACKAGE_FOLDER } from '../../spike/outer-sandbox/box.js';
import { BASIC, noBox, noLimits } from './runner/box-support.mjs';
import { chromiumSwitches, connect } from './runner/chromium-pipe.mjs';
import { closeEndpoints, listenFor } from './runner/foreign-endpoints.mjs';

const BROWSER = process.env.BROWSER_BIN;
const skip = BROWSER ? noBox : 'set BROWSER_BIN to an installed Chromium or Chrome';

const WATCH_MS = 3_000; // as in browser-egress.e2e.test.js
const LIMITS = {
  seconds: 60,
  openFiles: 8192,
  scratchBytes: 256 << 20,
  // Where the machine offers no control groups, the other tests still mean something.
  cgroup: noLimits ? null : { memoryBytes: 2 ** 31, tasks: 1000, cpuPercent: 200 },
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PAGE = Buffer.from('<!doctype html><meta charset="utf-8"><title>package</title><body><script src="egress.js"></script>');
const PACKAGE = [
  { path: 'index.html', bytes: PAGE },
  { path: 'egress.js', bytes: readFileSync(new URL('./fixtures/egress.js', import.meta.url)) },
].map((resource) => ({ ...resource, sha256: sha256(resource.bytes), size: resource.bytes.length }));

async function openBrowser({ resources = PACKAGE, network } = {}) {
  const program = realpathSync(BROWSER);
  const box = await openBox({
    program,
    args: [...chromiumSwitches('/tmp/profile'), 'about:blank'],
    // The browser with everything next to it: /opt/google, for example.
    readOnlyFolders: program.startsWith('/usr/') ? [] : [`/${program.split('/').slice(1, 3).join('/')}`],
    resources,
    network,
    limits: LIMITS,
  });
  const pipe = connect({
    toBrowser: box.toProgram,
    fromBrowser: box.fromProgram,
    gone: box.ended.then(({ code, signal, stderr }) => `the browser ended (${signal ?? code}): ${stderr.slice(-2000)}`),
    log: () => '',
  });
  async function openPage() {
    const tab = await pipe.open(`file://${PACKAGE_FOLDER}/index.html`);
    const deadline = Date.now() + 10_000;
    while (await tab.evaluate('typeof window.egress').catch(() => 'no document') !== 'object') {
      assert.ok(Date.now() < deadline, 'the fixture script did not run');
      await sleep(50);
    }
    return tab;
  }
  return { ...box, ...pipe, openPage };
}

/** Run every channel in a tab of its own: {channel: contacts}. */
async function measure(browser) {
  const names = await (await browser.openPage()).evaluate('egress.names');
  return Object.fromEntries(await Promise.all(names.map(async (channel) => {
    const [endpoint, tab] = await Promise.all([listenFor(channel), browser.openPage()]);
    await tab.evaluate(`egress.start(${JSON.stringify(channel)}, ${JSON.stringify(endpoint.url)})`);
    await sleep(WATCH_MS);
    return [channel, endpoint.contacts];
  })));
}

const boxes = {};
before(async () => {
  if (skip) return;
  [boxes.open, boxes.closed] = await Promise.all([openBrowser({ network: 'host' }), openBrowser()]);
});
after(async () => {
  closeEndpoints();
  await Promise.all(Object.values(boxes).map((box) => box.stop()));
});

test('control: in the same box with the network of the host every channel reaches the foreign endpoint', { skip }, async (t) => {
  t.diagnostic((await boxes.open.send('Browser.getVersion')).product);
  const contacts = await measure(boxes.open);
  assert.deepEqual(Object.keys(contacts).filter((channel) => contacts[channel] === 0), []);
  assert.equal(Object.keys(contacts).length, 20);
});

test('no channel leaves the box, although the browser tries', { skip }, async (t) => {
  const before = boxes.closed.observe().counters;
  const contacts = await measure(boxes.closed);
  const { counters, interfaces, routes } = boxes.closed.observe();
  assert.deepEqual(Object.keys(contacts).filter((channel) => contacts[channel] > 0), []);
  // The kernel counted the attempts in the box: silence outside is not silence inside.
  // All channels but WebRTC, which finds no interface to send from, open a connection.
  const attempts = counters.Tcp.ActiveOpens - before.Tcp.ActiveOpens;
  t.diagnostic(`${attempts} connection attempts in the box, 0 contacts outside`);
  assert.ok(attempts >= Object.keys(contacts).length - 1, `${attempts} attempts`);
  assert.deepEqual({ interfaces, routes }, { interfaces: ['lo'], routes: [] });
});

test('a name is looked up in the box and nowhere else', { skip }, async () => {
  const tab = await boxes.closed.openPage();
  const sent = () => boxes.closed.observe().counters.Udp.NoPorts;
  const before = sent();
  const answer = await tab.evaluate("fetch('http://host.example/', { mode: 'no-cors' }).then(() => 'answer', (error) => error.name)");
  assert.equal(answer, 'TypeError');
  // The resolver of the box is a closed port of the box: the queries came back unread.
  assert.ok(sent() > before);
});

test('the box holds while the browser runs, and the sandbox of the browser is on as well', { skip }, async () => {
  await boxes.closed.openPage();
  assert.deepEqual(boxes.closed.problems(), []);
  const { processes } = boxes.closed.observe();
  const [first] = processes;
  // Renderers sit in further namespaces and carry the browser's filter on top of ours.
  const inner = processes.filter(({ filters, namespaces }) => filters > 1
    && ['user', 'pid', 'net'].every((kind) => namespaces[kind] !== first.namespaces[kind]));
  assert.ok(inner.length > 0, JSON.stringify(processes.map(({ name, filters }) => [name, filters])));
});

test('a package runs from the bytes the activation store verified, and cannot change them', { skip }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'box-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await openActivationStore({ root: path.join(root, 'store'), storeId: 'test:outer-sandbox', create: true });
  const { versionId } = await store.stageVersion({
    appVersion: '1.0.0',
    packageDigest: sha256(Buffer.concat(PACKAGE.map(({ bytes }) => bytes))),
    resources: PACKAGE.map(({ path: name, sha256: digest, size, bytes }) => ({
      path: name, mediaType: name.endsWith('.js') ? 'text/javascript' : 'text/html', digest, size, bytes,
    })),
  });
  await store.activate(versionId, { expectedGeneration: 0 });
  const resources = await Promise.all(PACKAGE.map(async ({ path: name, sha256: digest }) => (
    { path: name, sha256: digest, bytes: (await store.readResource(name)).bytes }
  )));
  const browser = await openBrowser({ resources });
  t.after(() => browser.stop());
  const tab = await browser.openPage();
  assert.equal(await tab.evaluate('document.title'), 'package');
  const mounts = browser.observe().mounts.filter(({ target }) => target.startsWith(PACKAGE_FOLDER));
  assert.deepEqual(mounts.map(({ target, writable }) => [target, writable]).sort(), [
    [`${PACKAGE_FOLDER}/egress.js`, false], [`${PACKAGE_FOLDER}/index.html`, false],
  ]);
});
