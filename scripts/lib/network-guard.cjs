'use strict';
// Preload of scripts/run-tests.js: no test uses the network, and the files listed in
// tests/loopback-tests.json reach nothing but this machine.
//
// A refusal alone would not be noticed. Tests of a network client expect failures and
// catch them, so the refused call would look like the failure they wait for. Every
// refusal is therefore also written to a log, and the runner fails the run for it.
//
// NODE_OPTIONS carries this file into worker threads and into Node child processes. It
// is a guard against mistakes, not a sandbox: other programs, children started with an
// environment of their own and native bindings do not pass through here. Node has
// --allow-net for that from version 25 on, the pinned Node 22 does not.
//
// It is CommonJS because --require costs a child process less than --import, and the
// crash matrices start hundreds of them. It also runs before the first import, so that
// `import { connect } from 'node:net'` gets the guarded function.

const dgram = require('node:dgram');
const dns = require('node:dns');
const { closeSync, openSync, writeSync } = require('node:fs'); // tests replace these later
const net = require('node:net');
const path = require('node:path');

// Fails here, and with it the test file, if the runner did not say what is allowed.
const { log, loopback } = JSON.parse(process.env.BROWSER_TESTS_NETWORK);

function record(entry) {
  const descriptor = openSync(log, 'a');
  try {
    writeSync(descriptor, `${JSON.stringify(entry)}\n`);
  } finally {
    closeSync(descriptor);
  }
}

// The process of a test file names it for all processes and threads it starts.
if (process.env.BROWSER_TESTS_NETWORK_FILE === undefined && process.env.NODE_TEST_CONTEXT) {
  const file = path.relative(process.cwd(), process.argv[1]).split(path.sep).join('/');
  process.env.BROWSER_TESTS_NETWORK_FILE = file;
  record({ file, event: 'loaded' });
}
const file = process.env.BROWSER_TESTS_NETWORK_FILE ?? null;
const mayUseLoopback = loopback.includes(file);

const isLoopback = (host) => host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));

function check(api, host) {
  const allowed = mayUseLoopback && (host === null || isLoopback(host));
  record({ file, event: allowed ? 'used' : 'refused', api, host });
  if (allowed) return;
  const error = new Error(`${api} ${host ?? '(local)'}: ${mayUseLoopback
    ? 'this test may only reach the loopback interface'
    : 'tests have no network (tests/loopback-tests.json lists the exceptions)'}`);
  error.code = 'ERR_TEST_NETWORK';
  throw error;
}

/** Replace `owner[name]`; `hostOf` reads the host from its arguments, null for a local use. */
function guard(owner, name, api, hostOf) {
  const original = owner[name];
  owner[name] = function guarded(...args) {
    check(api, hostOf(args));
    return original.apply(this, args);
  };
}

/** (options), (port[, host]), (path), or the normalised [options, callback] of node:net. */
function connectHost([first, second]) {
  const target = Array.isArray(first) ? first[0] : first;
  if (target !== null && typeof target === 'object') return target.path ? null : target.host ?? 'localhost';
  if (typeof target === 'string' && Number.isNaN(Number(target))) return null;
  return typeof second === 'string' ? second : 'localhost';
}
const local = () => null;
const firstString = (args) => args.find((value) => typeof value === 'string') ?? 'localhost';

// http, https, http2, tls, fetch and WebSocket all connect through this method.
guard(net.Socket.prototype, 'connect', 'connect', connectHost);
guard(net.Server.prototype, 'listen', 'listen', local);
guard(dgram.Socket.prototype, 'bind', 'udp bind', local);
guard(dgram.Socket.prototype, 'connect', 'udp connect', firstString);
guard(dgram.Socket.prototype, 'send', 'udp send', ([, ...rest]) => firstString(rest));

// A name goes to a server on the network even if nothing connects afterwards. lookup()
// answers localhost and addresses by itself; the others ask a server for those as well.
const lookedUp = ([host]) => (net.isIP(host) ? null : String(host));
const asked = ([host]) => `${host} from a DNS server`;
for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(owner)) {
    if (/^(?:lookup|resolve|reverse)/.test(name)) guard(owner, name, `dns ${name}`, name === 'lookup' ? lookedUp : asked);
  }
}
