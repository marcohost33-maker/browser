// What leaves a page in which an attacker already runs script? (THREAT_MODEL.md,
// ADR-011, issue #11, SEC-09.) A header string cannot answer that, a browser can.
//
// BROWSER_BIN names an installed Chromium or Chrome, 152 or later:
//   BROWSER_BIN=/usr/bin/google-chrome node --test tests/e2e/browser-egress.e2e.test.js
//
// Every channel of fixtures/egress.js runs in a window of its own against a listener of
// its own, under four header sets. The listener counts contacts on the socket, before
// any protocol: a blocked request whose connection was still opened is a contact. What is
// asked of a name server is read from the browser's own network log.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadBaseline } from '../../src/security/csp.js';
import { buildHardenedHeaderMap } from '../../src/security/header-values.js';
import { launchChromium } from './runner/chromium-pipe.mjs';
import { runChannels, WATCH_MS } from './runner/egress-channels.mjs';
import { closeEndpoints, listenFor } from './runner/foreign-endpoints.mjs';

const BROWSER = process.env.BROWSER_BIN;
const skip = !BROWSER && 'set BROWSER_BIN to an installed Chromium or Chrome, 152 or later';

// Channel -> what the served CSP reports to the page when it refuses the channel.
// OPEN: CSP has no directive for it, the request leaves the page. ELSEWHERE: refused, and
// reported in another document than the page.
const OPEN = null;
const ELSEWHERE = '';
const CSP_DIRECTIVE = {
  fetch: 'connect-src',
  xhr: 'connect-src',
  sendBeacon: 'connect-src',
  eventSource: 'connect-src',
  webSocket: 'connect-src',
  anchorPing: 'connect-src',
  image: 'img-src',
  stylesheet: 'style-src-elem',
  font: 'font-src',
  script: 'require-trusted-types-for',
  frame: 'frame-src',
  object: 'require-trusted-types-for',
  formPost: 'form-action',
  linkPrefetch: 'default-src',
  linkPreload: 'connect-src',
  linkPreconnect: OPEN,
  windowOpen: OPEN,
  locationAssign: OPEN,
  metaRefresh: OPEN,
  webRtcStun: OPEN,
  webTransport: 'connect-src',
  fetchLater: 'connect-src',
  cssImage: 'img-src',
  svgImage: 'require-trusted-types-for',
  embed: 'require-trusted-types-for',
  video: 'media-src',
  textTrack: 'media-src',
  icon: 'img-src',
  manifest: 'manifest-src',
  modulePreload: 'script-src-elem',
  dynamicImport: 'script-src-elem',
  anchorDownload: OPEN,
  rulesPrefetch: 'require-trusted-types-for',
  rulesPrerender: 'require-trusted-types-for',
  worker: 'require-trusted-types-for',
  blobWorker: 'require-trusted-types-for',
  sharedWorker: 'require-trusted-types-for',
  serviceWorker: 'require-trusted-types-for',
  blankFrameFetch: ELSEWHERE,
  blankFrameNavigate: OPEN,
  blankFrameWebRtc: OPEN,
  blankWindowNavigate: OPEN,
  blankWindowWebRtc: OPEN,
  blobWindowWebRtc: OPEN,
};
const CHANNELS = Object.keys(CSP_DIRECTIVE);
const LOOKUPS = ['linkDnsPrefetch'];
const PAGE_MS = 10_000;

const SERVED = buildHardenedHeaderMap(loadBaseline());
const ALLOWLIST = 'Connection-Allowlist';
const HEADERS = {
  none: {},
  csp: Object.fromEntries(Object.entries(SERVED).filter(([name]) => name !== ALLOWLIST)),
  allowlist: { [ALLOWLIST]: SERVED[ALLOWLIST] },
  served: SERVED,
};

let browser;
const servers = [];

/** Serve the fixture page with exactly `headers`; `/reached` counts own-origin calls. */
async function serveApp(headers) {
  const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  const scripts = { '/egress.js': fixture('egress.js'), '/egress-worker.js': fixture('egress-worker.js') };
  const integrity = `sha256-${createHash('sha256').update(scripts['/egress.js']).digest('base64')}`;
  const page = fixture('egress.html').toString().replace('__SCRIPT_SRI__', integrity);
  const app = { ownOriginCalls: 0 };
  const server = http.createServer((request, response) => {
    const script = scripts[request.url];
    if (request.url === '/reached') app.ownOriginCalls += 1;
    response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html', ...headers });
    response.end(script ?? page);
  });
  servers.push(server);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  app.origin = `http://127.0.0.1:${server.address().port}`;
  return app;
}

async function openPage(app, { fragment = '', from = browser } = {}) {
  const tab = await from.open(`${app.origin}/${fragment}`);
  if (fragment) return tab; // it starts by itself and must not be touched yet
  const deadline = Date.now() + PAGE_MS;
  for (;;) {
    // A new tab has no document of the page yet, and evaluating there may throw.
    const ready = await tab.evaluate('typeof window.egress').catch(() => 'no document');
    if (ready === 'object') return tab;
    assert.ok(Date.now() < deadline, `the fixture script did not run (${ready})`);
    await sleep(50);
  }
}

/** Run every channel under `headers`: {channel: {contacts, requests, violations}}. */
async function measure(headers) {
  const app = await serveApp(headers);
  return runChannels((fragment) => openPage(app, { fragment }), CHANNELS, listenFor, async (tab, endpoint) => ({
    contacts: endpoint.contacts,
    requests: endpoint.requests,
    // A channel that navigates takes the page, and its violation list, with it.
    violations: await tab.evaluate('window.egress ? egress.violations : null').catch(() => null),
  }));
}
const reached = (rows) => CHANNELS.filter((channel) => rows[channel].contacts > 0);

before(async () => {
  if (!skip) browser = await launchChromium(BROWSER);
});
after(async () => {
  await browser?.close();
  closeEndpoints();
  for (const server of servers) server.close();
});

test('the browser is one that implements Connection-Allowlist, and the list of channels is complete', { skip }, async (t) => {
  const { product } = await browser.send('Browser.getVersion');
  t.diagnostic(product);
  assert.ok(Number(/\/(\d+)\./.exec(product)?.[1]) >= 152, `${product} predates Connection-Allowlist`);
  const tab = await openPage(await serveApp(SERVED));
  assert.deepEqual(await tab.evaluate('[egress.names, egress.lookups]'), [CHANNELS, LOOKUPS]);
});

test('control: without a policy every channel reaches the foreign endpoint', { skip }, async () => {
  assert.deepEqual(reached(await measure(HEADERS.none)), CHANNELS);
});

test('CSP alone refuses the request channels, but not navigation, download, preconnect and WebRTC', { skip }, async () => {
  const rows = await measure(HEADERS.csp);
  for (const channel of CHANNELS) {
    const { contacts, requests, violations } = rows[channel];
    if (CSP_DIRECTIVE[channel] === OPEN) {
      assert.ok(contacts > 0, `${channel} no longer leaves the page: update THREAT_MODEL.md and ADR-011`);
    } else {
      assert.equal(requests, 0, channel);
      if (CSP_DIRECTIVE[channel] !== ELSEWHERE) {
        assert.ok(violations?.includes(CSP_DIRECTIVE[channel]), `${channel}: ${JSON.stringify(violations)}`);
      }
    }
  }
});

test('Connection-Allowlist alone leaves no channel open, in workers and in documents without headers of their own as well', { skip }, async () => {
  assert.deepEqual(reached(await measure(HEADERS.allowlist)), []);
});

test('the served headers leave no channel open, not even a bare connection', { skip }, async () => {
  assert.deepEqual(reached(await measure(SERVED)), []);
});

test('the served headers keep the browser from asking for a foreign name, which CSP alone does not', { skip }, async (t) => {
  const SETS = ['none', 'csp', 'served'];
  const folder = await mkdtemp(path.join(tmpdir(), 'browser-e2e-names-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const log = path.join(folder, 'network.json');
  const observed = await launchChromium(BROWSER, [`--log-net-log=${log}`]);
  try {
    for (const set of SETS) {
      const app = await serveApp(HEADERS[set]);
      // Reserved by RFC 6761: nobody can own such a name.
      const endpointFor = (channel) => ({ url: `https://${channel.toLowerCase()}.${set}.egress.invalid:4443/` });
      await runChannels((fragment) => openPage(app, { fragment, from: observed }), [...CHANNELS, ...LOOKUPS], endpointFor, () => {});
    }
  } finally {
    await observed.close(); // completes the log
  }
  const { constants, events } = JSON.parse(await readFile(log, 'utf8'));
  const asked = Object.fromEntries(SETS.map((set) => [set, new Set()]));
  // WebRTC has a way of its own to the resolver and shows up in the second only.
  const kinds = [constants.logEventTypes.HOST_RESOLVER_MANAGER_JOB, constants.logEventTypes.DNS_TRANSACTION];
  for (const { type, params } of events) {
    if (!kinds.includes(type)) continue;
    const [, channel, set] = /([a-z]+)\.([a-z]+)\.egress\.invalid/.exec(JSON.stringify(params)) ?? [];
    if (channel) asked[set].add([...CHANNELS, ...LOOKUPS].find((name) => name.toLowerCase() === channel));
  }
  const inOrder = (set) => [...CHANNELS, ...LOOKUPS].filter((channel) => asked[set].has(channel));
  t.diagnostic(`names asked for without a policy: ${inOrder('none').length}, with CSP: ${inOrder('csp').join(' ')}`);
  // Chromium prerenders within one site only, so for that channel this test shows nothing.
  const silent = [...CHANNELS, ...LOOKUPS].filter((channel) => !asked.none.has(channel));
  assert.deepEqual(silent.filter((channel) => channel !== 'rulesPrerender'), []);
  assert.deepEqual(inOrder('served'), []);
  // The name is the message: data.attacker.example needs no connection.
  for (const channel of ['frame', 'formPost', 'linkPreconnect', 'locationAssign', 'webRtcStun', 'linkDnsPrefetch']) {
    assert.ok(asked.csp.has(channel), `${channel} no longer asks: update THREAT_MODEL.md and ADR-011`);
  }
});

test('the served headers still let the page reach its own origin and an approved endpoint, and no other', { skip }, async () => {
  const approved = await listenFor('fetch');
  const foreign = await listenFor('fetch');
  const origin = new URL(approved.url).origin;
  const baseline = loadBaseline();
  baseline.directives['connect-src'].push(origin);
  baseline.additional_headers['Connection-Allowlist'] = `(response-origin "${origin}")`;
  const app = await serveApp(buildHardenedHeaderMap(baseline, { approvedEndpoints: [origin] }));
  const tab = await openPage(app);
  for (const url of ['/reached', `${origin}/deep/path?q=1`, foreign.url]) {
    await tab.evaluate(`egress.start('fetch', ${JSON.stringify(url)})`);
  }
  await sleep(WATCH_MS);
  assert.equal(app.ownOriginCalls, 1);
  assert.equal(approved.requests, 1);
  assert.equal(foreign.contacts, 0);
});
