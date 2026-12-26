// Does an application runtime work in the outer box, and does anything leave it?
// (ADR-006, ADR-011, WS-5)
//
//   ELECTRON_BIN=/opt/electron/electron node --test tests/e2e/outer-sandbox-electron.e2e.test.js
//
// Electron runs unmodified, without a display and with the sandbox of Chromium on.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openBox, PACKAGE_FOLDER } from '../../spike/outer-sandbox/box.js';
import { loadBaseline } from '../../src/security/csp.js';
import { buildHardenedHeaderMap } from '../../src/security/header-values.js';
import { noBox, noLimits, openTogether } from './runner/box-support.mjs';
import { connect } from './runner/chromium-pipe.mjs';
import { countContacts } from './runner/egress-channels.mjs';
import { closeEndpoints, OVER_UDP } from './runner/foreign-endpoints.mjs';

const ELECTRON = process.env.ELECTRON_BIN;
const skip = ELECTRON ? noBox : 'set ELECTRON_BIN to the binary of an unpacked Electron release below /opt';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const SPIKE = fileURLToPath(new URL('../../spike/runtime-eval/', import.meta.url));
const LIMITS = {
  seconds: 90,
  openFiles: 8192,
  scratchBytes: 256 << 20,
  cgroup: noLimits ? null : { memoryBytes: 3 * 2 ** 30, tasks: 1000, cpuPercent: 400 },
};

const sha256 = (bytes, encoding) => createHash('sha256').update(bytes).digest(encoding);
const resource = (name, bytes) => ({ path: name, bytes, sha256: sha256(bytes, 'hex') });

function openElectron({ application = '', switches = [], resources, network }) {
  const program = realpathSync(ELECTRON);
  return openBox({
    program,
    args: ['--ozone-platform=headless', ...switches, path.join(PACKAGE_FOLDER, application)],
    readOnlyFolders: [path.dirname(program)],
    resources,
    network,
    limits: LIMITS,
  });
}

/** The fixture application, its page served with `headers`. */
async function openApplication({ headers = {}, network } = {}) {
  const script = readFileSync(path.join(FIXTURES, 'egress.js'));
  const page = readFileSync(path.join(FIXTURES, 'egress.html'), 'utf8').replace('__SCRIPT_SRI__', `sha256-${sha256(script, 'base64')}`);
  const box = await openElectron({
    network,
    resources: [
      resource('package.json', readFileSync(path.join(FIXTURES, 'electron-egress/package.json'))),
      resource('main.cjs', readFileSync(path.join(FIXTURES, 'electron-egress/main.cjs'))),
      resource('headers.json', Buffer.from(JSON.stringify(headers))),
      resource('egress.html', Buffer.from(page)),
      resource('egress.js', script),
      resource('egress-worker.js', readFileSync(path.join(FIXTURES, 'egress-worker.js'))),
    ],
  });
  const { send } = connect({
    toBrowser: box.toProgram,
    fromBrowser: box.fromProgram,
    gone: box.ended.then(({ code, signal, stderr }) => `Electron ended (${signal ?? code}): ${stderr.slice(-2000)}`),
    log: () => '',
  });
  const call = async (method, params) => (await send(method, params)).value;
  return {
    ...box,
    call,
    async openPage(fragment = '') {
      const page = await call('Page.open', { fragment });
      return {
        evaluate: (expression) => call('Page.evaluate', { page, expression }),
        close: () => call('Page.close', { page }),
      };
    },
  };
}

/** The harness of ADR-006 with its payload, as a package. */
function harnessResources() {
  const files = ['assertions.json', 'asset-manifest.json', 'verify-determinism.mjs',
    ...readdirSync(path.join(SPIKE, 'payload')).map((name) => `payload/${name}`),
    ...['main.js', 'harness-lib.js', 'launcher-recorder.js', 'package.json'].map((name) => `harness/electron/${name}`)];
  return files.map((name) => resource(name, readFileSync(path.join(SPIKE, name))));
}

const reached = (contacts) => Object.keys(contacts).filter((channel) => contacts[channel] > 0);
let boxes = {};
before(async () => {
  if (skip) return;
  boxes = await openTogether({
    open: () => openApplication({ network: 'host' }),
    closed: () => openApplication(),
    served: () => openApplication({ network: 'host', headers: buildHardenedHeaderMap(loadBaseline()) }),
  });
});
after(async () => {
  closeEndpoints();
  await Promise.all(Object.values(boxes).map((box) => box.stop()));
});

// Silent without any policy, so for these channels the tests below show nothing.
const SILENT = ['linkPreconnect', 'icon', 'manifest'];

test('control: in the box with the network of the host the channels get out', { skip }, async (t) => {
  const { electron, chrome } = await boxes.open.call('App.versions');
  t.diagnostic(`Electron ${electron}, Chromium ${chrome}`);
  const contacts = await countContacts(boxes.open.openPage);
  assert.equal(Object.keys(contacts).length, 44);
  assert.deepEqual(Object.keys(contacts).filter((channel) => contacts[channel] === 0), SILENT);
});

test('without the network of the host nothing gets out, although Electron tries', { skip }, async (t) => {
  const { counters: before } = boxes.closed.observe();
  const contacts = await countContacts(boxes.closed.openPage);
  const { counters } = boxes.closed.observe();
  assert.deepEqual(reached(contacts), []);
  const attempts = counters.Tcp.ActiveOpens - before.Tcp.ActiveOpens;
  t.diagnostic(`${attempts} connection attempts in the box, 0 contacts outside`);
  assert.ok(attempts >= Object.keys(contacts).length - OVER_UDP - SILENT.length, `${attempts} attempts`);
});

test('the served headers alone close every channel under the scheme of an application', { skip }, async () => {
  assert.deepEqual(reached(await countContacts(boxes.served.openPage)), []);
});

test('the box holds while Electron runs, and the sandbox of Chromium is on as well', { skip }, async () => {
  const page = await boxes.closed.openPage();
  assert.equal(await page.evaluate("typeof require + typeof process + location.origin"), 'undefinedundefinedapp://local');
  assert.deepEqual(boxes.closed.problems(), []);
  const { processes } = boxes.closed.observe();
  const inner = processes.filter(({ filters, namespaces }) => filters > 1
    && ['user', 'pid', 'net'].every((kind) => namespaces[kind] !== processes[0].namespaces[kind]));
  assert.ok(inner.length > 0, JSON.stringify(processes.map(({ name, filters }) => [name, filters])));
});

test('the runtime harness of ADR-006 passes in the box, with every control exercised', { skip }, async (t) => {
  const box = await openElectron({
    application: 'harness/electron',
    switches: ['--report-fd=4', '--run-environment=outer box of spike/outer-sandbox, no network, headless display'],
    resources: harnessResources(),
  });
  let text = '';
  box.fromProgram.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
  const { code, stdout, stderr } = await box.ended;
  assert.ok(text.endsWith('\n'), `no report: ${stdout}${stderr}`);
  const { summary, markdown } = JSON.parse(text);
  // Where dumps go matters for the crash: the kernel reports it only after the dump.
  t.diagnostic(`core dumps of this machine: ${readFileSync('/proc/sys/kernel/core_pattern', 'utf8').trim()}`);
  assert.deepEqual([summary.verdict.failed, summary.verdict.notMeasured, code], [[], [], 0], stdout);
  assert.equal(summary.asExpected, 12);
  assert.match(markdown, /^- Run environment: outer box/m);
  t.diagnostic(`crash: ${summary.fixtures.crash.detail}`);
  t.diagnostic(`cold ${summary.coldStartMs} ms, warm ${summary.warmStartMs} ms, ${Math.round(summary.idleResidentKB / 1024)} MiB idle`);
});
