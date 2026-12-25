import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createConsentGate, digestOf, LIMITS, snapshotOf } from '../../spike/consent-surface/consent-gate.js';

const CLICK = { isTrusted: true, repeat: false };
const snapshot = (fields) => ({
  app: 'app.example.notes',
  capabilities: ['storage.read', 'network.fetch'],
  label: 'Notes',
  packageDigest: `sha256:${'a'.repeat(64)}`,
  publisher: 'key:ed25519/1',
  version: '1.2.0',
  ...fields,
});

/** A gate on two clocks the test moves, with the surface already usable. */
function setup(options) {
  const clock = { monotonic: 5_000, wall: 1_700_000_000_000 };
  const gate = createConsentGate({ monotonic: () => clock.monotonic, wall: () => clock.wall, ...options });
  const pass = (ms) => { clock.monotonic += ms; clock.wall += ms; };
  gate.surface({ visible: true, focused: true });
  return { gate, clock, pass };
}
const reason = (result) => result.reason ?? 'GRANTED';

test('a click counts from the end of the waiting time on, and the grant works once', () => {
  const { gate, pass } = setup();
  const ticket = gate.open(snapshot());
  pass(500);
  const { granted, grant } = gate.allow(ticket, CLICK);
  assert.equal(granted, true);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'NOT_CURRENT');
  assert.equal(reason(gate.redeem({}, snapshot())), 'UNKNOWN_GRANT');
  assert.equal(reason(gate.redeem(grant, snapshot({ capabilities: ['network.fetch', 'storage.read'] }))), 'GRANTED');
  assert.equal(reason(gate.redeem(grant, snapshot())), 'UNKNOWN_GRANT');
});

test('an early click counts for nothing and starts the waiting time again', () => {
  const { gate, pass } = setup();
  const ticket = gate.open(snapshot());
  pass(499);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'TOO_EARLY');
  pass(499);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'TOO_EARLY');
  pass(500);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'GRANTED');
});

test('only time in which the request could be read counts', () => {
  const { gate, pass } = setup();
  for (const hidden of [{ visible: false, focused: true }, { visible: true, focused: false }, {}, { visible: 1, focused: 1 }]) {
    const ticket = gate.open(snapshot());
    pass(5_000);
    gate.surface(hidden);
    assert.equal(reason(gate.allow(ticket, CLICK)), 'NOT_VISIBLE', JSON.stringify(hidden));
    pass(5_000);
    gate.surface({ visible: true, focused: true });
    assert.equal(reason(gate.allow(ticket, CLICK)), 'TOO_EARLY', JSON.stringify(hidden));
    gate.deny(ticket);
  }
  gate.surface({ visible: false, focused: false });
  const ticket = gate.open(snapshot());
  pass(5_000);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'NOT_VISIBLE');
});

test('a repeated report of the same state does not restart the waiting time', () => {
  const { gate, pass } = setup();
  const ticket = gate.open(snapshot());
  pass(400);
  gate.surface({ visible: true, focused: true });
  pass(100);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'GRANTED');
});

test('a click for A never decides B, not even when A is shown again', () => {
  const { gate, pass } = setup();
  const first = gate.open(snapshot());
  pass(1_000);
  gate.open(snapshot({ app: 'app.example.other' }));
  pass(1_000);
  assert.equal(reason(gate.allow(first, CLICK)), 'NOT_CURRENT');
  const again = gate.open(snapshot());
  pass(1_000);
  assert.equal(reason(gate.allow(first, CLICK)), 'NOT_CURRENT');
  assert.equal(gate.deny(first), false);
  assert.equal(reason(gate.allow(again, CLICK)), 'GRANTED');
});

test('synthetic and held-down input is no consent; a wrong event does not cost the request', () => {
  const { gate, pass } = setup();
  const ticket = gate.open(snapshot());
  pass(1_000);
  for (const event of [undefined, {}, { isTrusted: false, repeat: false }, { isTrusted: true, repeat: true }, { isTrusted: true }, { isTrusted: 1, repeat: false }]) {
    assert.equal(reason(gate.allow(ticket, event)), 'NOT_AN_INPUT', JSON.stringify(event));
  }
  assert.equal(reason(gate.allow(ticket, CLICK)), 'GRANTED');
});

test('deny and close work at once and are final', () => {
  const { gate, pass } = setup();
  for (const end of [(ticket) => assert.equal(gate.deny(ticket), true), () => gate.close()]) {
    const ticket = gate.open(snapshot());
    end(ticket);
    pass(1_000);
    assert.equal(reason(gate.allow(ticket, CLICK)), 'NOT_CURRENT');
  }
});

test('both clocks have to agree that the waiting time is over; one is enough for a deadline', () => {
  const run = (monotonic, wall, options) => {
    const { gate, clock } = setup(options);
    const ticket = gate.open(snapshot());
    clock.monotonic += monotonic;
    clock.wall += wall;
    return reason(gate.allow(ticket, CLICK));
  };
  assert.equal(run(500, 499), 'TOO_EARLY');
  assert.equal(run(499, 500), 'TOO_EARLY');
  assert.equal(run(119_999, 119_999), 'GRANTED');
  assert.equal(run(120_000, 119_999), 'EXPIRED');
  assert.equal(run(119_999, 120_000), 'EXPIRED');
  assert.equal(run(1_000, 3_000), 'GRANTED');
  assert.equal(run(1_000, 3_001), 'CLOCK', 'the machine slept');
  assert.equal(run(1_000, -1), 'CLOCK', 'the wall clock was set back');
  assert.equal(run(-1, 1_000), 'CLOCK');
  assert.equal(run(Number.NaN, 1_000), 'CLOCK');
  const { gate, clock, pass } = setup();
  const ticket = gate.open(snapshot());
  clock.wall += 60_000;
  assert.equal(reason(gate.allow(ticket, CLICK)), 'CLOCK');
  clock.wall -= 60_000;
  pass(1_000);
  assert.equal(reason(gate.allow(ticket, CLICK)), 'NOT_CURRENT', 'a broken clock ends the request');
});

test('a grant ends with time, with a clock jump and with any change of what was shown', () => {
  const redeem = (change, shift = () => {}) => {
    const { gate, clock, pass } = setup();
    const ticket = gate.open(snapshot());
    pass(500);
    const { grant } = gate.allow(ticket, CLICK);
    shift(clock);
    const result = reason(gate.redeem(grant, snapshot(change)));
    assert.equal(reason(gate.redeem(grant, snapshot())), 'UNKNOWN_GRANT', 'a refused grant is used up as well');
    return result;
  };
  assert.equal(redeem({}, (clock) => { clock.monotonic += 9_999; clock.wall += 9_999; }), 'GRANTED');
  assert.equal(redeem({}, (clock) => { clock.monotonic += 10_000; clock.wall += 9_999; }), 'EXPIRED');
  assert.equal(redeem({}, (clock) => { clock.wall += 5_000; }), 'CLOCK');
  for (const change of [
    { app: 'app.example.other' }, { label: 'Notes 2' }, { version: '1.2.1' }, { publisher: 'key:ed25519/2' },
    { packageDigest: `sha256:${'b'.repeat(64)}` }, { capabilities: ['storage.read'] },
    { capabilities: ['storage.read', 'network.fetch', 'camera'] },
  ]) {
    assert.equal(redeem(change), 'CHANGED', JSON.stringify(change));
  }
});

test('what is shown is fixed when the request opens', () => {
  const { gate, pass } = setup();
  const input = snapshot();
  const ticket = gate.open(input);
  input.capabilities.push('camera');
  input.app = 'app.example.other';
  assert.deepEqual(ticket.snapshot.capabilities, ['network.fetch', 'storage.read']);
  assert.throws(() => { ticket.snapshot.capabilities.push('camera'); }, TypeError);
  pass(500);
  const { grant } = gate.allow(ticket, CLICK);
  assert.equal(reason(gate.redeem(grant, input)), 'CHANGED');
});

test('malformed snapshots and options are refused', () => {
  for (const bad of [
    null, {}, snapshot({ extra: 1 }), snapshot({ label: 'a\u202Eb' }), snapshot({ app: 'Ünï' }), snapshot({ version: '' }),
    snapshot({ packageDigest: 'sha256:abc' }), snapshot({ capabilities: ['x', 'x'] }), snapshot({ capabilities: 'x' }),
    snapshot({ capabilities: [7] }), snapshot({ capabilities: Array.from({ length: LIMITS.maxCapabilities + 1 }, (_, n) => `c${n}`) }),
  ]) {
    assert.throws(() => snapshotOf(bad), TypeError, JSON.stringify(bad));
  }
  assert.notEqual(digestOf(snapshot({ app: 'a', version: 'bc' })), digestOf(snapshot({ app: 'ab', version: 'c' })));
  for (const options of [{ armMs: 499 }, { armMs: Number.NaN }, { requestMs: 500 }, { grantMs: 0 }, { clockToleranceMs: -1 }]) {
    assert.throws(() => setup(options), RangeError, JSON.stringify(options));
  }
});

// The gate keeps a state and updates it. This oracle keeps none: for one click it reads
// the whole history and applies the sentence from the head of consent-gate.js.
const STEP_MS = 300;
const REQUEST_MS = 1_200;
function expected(history, index) {
  const click = history[index];
  const time = (position) => history.slice(0, position).filter((event) => event === 'wait').length * STEP_MS;
  const last = (match) => history.slice(0, index).findLastIndex(match);
  const opened = last((event) => event.startsWith('open'));
  const wants = click.at(-1);
  if (opened === -1 || history[opened].at(-1) !== wants) return false;
  // Over since it opened: denied, closed, granted, or seen as expired.
  if (history.slice(opened, index).some((event, offset) => event === 'close' || event === `deny${wants}`
    || (event === `allow${wants}` && (expected(history, opened + offset) || time(opened + offset) - time(opened) >= REQUEST_MS)))) return false;
  if (time(index) - time(opened) >= REQUEST_MS) return false;
  const usableAt = (position) => (history.slice(0, position).findLast((event) => event === 'show' || event === 'hide') ?? 'show') === 'show';
  if (!usableAt(index)) return false;
  // Nothing interrupted the reading for the length of the waiting time.
  const interrupted = Math.max(opened, last((event, position) => (
    (event === 'show' && !usableAt(position)) || (event === `allow${wants}` && position > opened))));
  return time(index) - time(interrupted) >= LIMITS.minArmMs;
}

test('for every sequence of seven events from a request to a click, the gate grants exactly what the rule allows', () => {
  const events = ['openA', 'openB', 'allowA', 'allowB', 'denyA', 'wait', 'hide', 'show', 'close'];
  const depth = 7;
  const history = [];
  let clicks = 0;
  let grants = 0;
  const counter = new Array(depth).fill(0);
  for (let run = 0; run < events.length ** depth; run += 1) {
    for (let index = 0; index < depth; index += 1) history[index] = events[counter[index]];
    for (let index = depth - 1; index >= 0 && (counter[index] = (counter[index] + 1) % events.length) === 0; index -= 1);
    // A sequence is of interest if a click ends it and something opened before.
    if (!history[depth - 1].startsWith('allow') || !history[0].startsWith('open')) continue;
    let now = 0;
    const gate = createConsentGate({ monotonic: () => now, wall: () => now, requestMs: REQUEST_MS });
    gate.surface({ visible: true, focused: true });
    const tickets = {};
    let granted;
    for (const event of history) {
      const name = event.at(-1);
      granted = undefined;
      if (event.startsWith('open')) tickets[name] = gate.open(SHOWN[name]);
      else if (event.startsWith('allow')) granted = gate.allow(tickets[name] ?? null, CLICK).granted;
      else if (event.startsWith('deny')) gate.deny(tickets[name] ?? null);
      else if (event === 'wait') now += STEP_MS;
      else if (event === 'close') gate.close();
      else gate.surface({ visible: event === 'show', focused: true });
    }
    clicks += 1;
    if (granted) grants += 1;
    if (granted !== expected(history, depth - 1)) assert.fail(`${history.join(' ')}: gate says ${granted}`);
  }
  assert.ok(clicks > 200_000 && grants > 1_000, `${clicks} clicks, ${grants} grants`);
});
const SHOWN = { A: snapshot(), B: snapshot({ app: 'app.example.other' }) };
