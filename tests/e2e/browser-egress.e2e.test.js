// What leaves a page in which an attacker already runs script? (THREAT_MODEL.md,
// ADR-011, issue #11, SEC-09.) A header string cannot answer that, a browser can.
//
// BROWSER_BIN names an installed Chromium or Chrome, 152 or later:
//   BROWSER_BIN=/usr/bin/google-chrome node --test tests/e2e/browser-egress.e2e.test.js
//
// Every channel of fixtures/egress.js runs in a tab of its own against a listener of
// its own, under four header sets. The listener counts contacts on the socket, before
// any protocol: a blocked request whose connection was still opened is a contact.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { loadBaseline } from '../../src/security/csp.js';
import { buildHardenedHeaderMap } from '../../src/security/header-values.js';
import { launchChromium } from './runner/chromium-pipe.mjs';

const BROWSER = process.env.BROWSER_BIN;
const skip = !BROWSER && 'set BROWSER_BIN to an installed Chromium or Chrome, 152 or later';

// Channel -> what the served CSP reports when it refuses the channel. `null`: CSP has
// no directive for it, the request leaves the page.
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
  linkPreconnect: null,
  windowOpen: null,
  locationAssign: null,
  metaRefresh: null,
  webRtcStun: null,
};
const CHANNELS = Object.keys(CSP_DIRECTIVE);

// How long a contact may take, and how long the absence of one is watched. The
// control below fails if a channel needs longer, so silence is not mere slowness.
const WATCH_MS = 3_000;
const PAGE_MS = 10_000;

const SERVED = buildHardenedHeaderMap(loadBaseline());
const without = (...names) => Object.fromEntries(
  Object.entries(SERVED).filter(([name]) => !names.includes(name)),
);

let browser;
const servers = [];

/** Serve the fixture page with exactly `headers`; `/reached` counts own-origin calls. */
async function serveApp(headers) {
  const script = readFileSync(new URL('./fixtures/egress.js', import.meta.url));
  const integrity = `sha256-${createHash('sha256').update(script).digest('base64')}`;
  const page = readFileSync(new URL('./fixtures/egress.html', import.meta.url), 'utf8')
    .replace('__SCRIPT_SRI__', integrity);
  const app = { ownOriginCalls: 0 };
  const server = http.createServer((request, response) => {
    const isScript = request.url === '/egress.js';
    if (request.url === '/reached') app.ownOriginCalls += 1;
    response.writeHead(200, { 'content-type': isScript ? 'text/javascript' : 'text/html', ...headers });
    response.end(isScript ? script : page);
  });
  servers.push(server);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  app.origin = `http://127.0.0.1:${server.address().port}`;
  return app;
}

/** A foreign endpoint that only this channel knows. */
async function listenFor(channel) {
  const endpoint = { contacts: 0, requests: 0 };
  if (channel === 'webRtcStun') {
    // ICE does not send from a routable interface to loopback.
    const address = Object.values(networkInterfaces()).flat()
      .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
    assert.ok(address, 'the WebRTC channel needs a non-loopback IPv4 interface');
    const socket = dgram.createSocket('udp4');
    socket.on('message', () => { endpoint.contacts += 1; endpoint.requests += 1; });
    await new Promise((resolve) => { socket.bind(0, address, resolve); });
    servers.push(socket);
    endpoint.url = `http://${address}:${socket.address().port}/`;
    return endpoint;
  }
  const server = net.createServer((socket) => {
    endpoint.contacts += 1;
    socket.on('error', () => {});
    socket.once('data', () => {
      endpoint.requests += 1;
      socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  servers.push(server);
  endpoint.url = `http://127.0.0.1:${server.address().port}/`;
  return endpoint;
}

async function openPage(app) {
  const tab = await browser.open(`${app.origin}/`);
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
  const rows = await Promise.all(CHANNELS.map(async (channel) => {
    const endpoint = await listenFor(channel);
    const tab = await openPage(app);
    await tab.evaluate(`egress.start(${JSON.stringify(channel)}, ${JSON.stringify(endpoint.url)})`);
    await sleep(WATCH_MS);
    // A channel that navigates takes the page, and its violation list, with it.
    const violations = await tab.evaluate('window.egress ? egress.violations : null').catch(() => null);
    return [channel, { contacts: endpoint.contacts, requests: endpoint.requests, violations }];
  }));
  return Object.fromEntries(rows);
}

before(async () => {
  if (!skip) browser = await launchChromium(BROWSER);
});
after(async () => {
  await browser?.close();
  for (const server of servers) server.close();
});

test('the browser is one that implements Connection-Allowlist, and the list of channels is complete', { skip }, async (t) => {
  const { product } = await browser.send('Browser.getVersion');
  t.diagnostic(product);
  assert.ok(Number(/\/(\d+)\./.exec(product)?.[1]) >= 152, `${product} predates Connection-Allowlist`);
  const tab = await openPage(await serveApp(SERVED));
  assert.deepEqual(await tab.evaluate('egress.names'), CHANNELS);
});

test('control: without both policies every channel reaches the foreign endpoint', { skip }, async () => {
  const rows = await measure(without('Content-Security-Policy', 'Connection-Allowlist'));
  assert.deepEqual(CHANNELS.filter((channel) => rows[channel].contacts === 0), []);
});

test('CSP alone refuses the request channels, but not navigation, preconnect and WebRTC', { skip }, async () => {
  const rows = await measure(without('Connection-Allowlist'));
  for (const channel of CHANNELS) {
    const { contacts, requests, violations } = rows[channel];
    if (CSP_DIRECTIVE[channel] === null) {
      assert.ok(contacts > 0, `${channel} no longer leaves the page: update THREAT_MODEL.md and ADR-011`);
    } else {
      assert.equal(requests, 0, channel);
      assert.ok(violations?.includes(CSP_DIRECTIVE[channel]), `${channel}: ${JSON.stringify(violations)}`);
    }
  }
});

test('the served headers leave no channel open, not even a bare connection', { skip }, async () => {
  const rows = await measure(SERVED);
  assert.deepEqual(CHANNELS.filter((channel) => rows[channel].contacts > 0), []);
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
