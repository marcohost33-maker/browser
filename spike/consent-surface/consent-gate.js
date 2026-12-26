// consent-gate — when does a click on "Allow" count as consent?
//
// The gate belongs to the trusted shell, never to a page. It decides about one request
// at a time and hands out a grant that works once, for exactly what was shown.
//
//   open(snapshot)          show a request; whatever was open before is over
//   surface({visible, focused})   tell the gate what the user can see and reach
//   allow(ticket, event)    counts only if the request is the current one, has been
//                           visible and focused for `armMs` without interruption, and
//                           the event is a real, non-repeated input
//   deny(ticket) / close()  always possible, immediately
//   redeem(grant, snapshot) once; refused if the snapshot is no longer the one shown
//
// Time comes from two clocks, because each one alone can be wrong: a monotonic clock may
// stand still while the machine sleeps, and the wall clock can be set. Waiting periods
// need both clocks to agree they are over, deadlines need only one, and clocks that
// drift apart end the request.

import { createHash } from 'node:crypto';

import { checkLabel } from './label.js';

export const LIMITS = Object.freeze({
  // Chromium uses the double-click interval of the system (500 ms by default) and
  // Firefox 500 ms: a click meant for what was there before must not count.
  minArmMs: 500,
  maxCapabilities: 32,
});

const KEYS = ['app', 'capabilities', 'label', 'packageDigest', 'publisher', 'version'];
const IDENTIFIER = /^[a-z0-9][a-z0-9._:/@+-]{0,199}$/;

/** Validate and freeze what is to be shown. Order of capabilities carries no meaning. */
export function snapshotOf(input) {
  if (input === null || typeof input !== 'object'
    || Object.keys(input).sort().join() !== KEYS.join()) {
    throw new TypeError(`a snapshot has exactly the keys ${KEYS.join(', ')}`);
  }
  const label = checkLabel(input.label);
  if (!label.ok) throw new TypeError(`label refused: ${label.code}`);
  for (const key of ['app', 'publisher', 'version']) {
    if (typeof input[key] !== 'string' || !IDENTIFIER.test(input[key])) throw new TypeError(`${key} is not an identifier`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(input.packageDigest)) throw new TypeError('packageDigest is not a SHA-256 digest');
  const { capabilities } = input;
  if (!Array.isArray(capabilities) || capabilities.length > LIMITS.maxCapabilities
    || capabilities.some((name) => typeof name !== 'string' || !IDENTIFIER.test(name))
    || new Set(capabilities).size !== capabilities.length) {
    throw new TypeError('capabilities must be distinct identifiers');
  }
  return Object.freeze({
    app: input.app,
    capabilities: Object.freeze([...capabilities].sort()),
    label: input.label,
    packageDigest: input.packageDigest,
    publisher: input.publisher,
    version: input.version,
  });
}

export function digestOf(snapshot) {
  const valid = snapshotOf(snapshot);
  return createHash('sha256').update(JSON.stringify(KEYS.map((key) => valid[key]))).digest('hex');
}

/**
 * @param {object} options
 * @param {() => number} options.monotonic milliseconds, for example performance.now
 * @param {() => number} options.wall milliseconds, for example Date.now
 */
export function createConsentGate({
  monotonic, wall, armMs = LIMITS.minArmMs, requestMs = 120_000, grantMs = 10_000, clockToleranceMs = 2_000,
}) {
  if (!(armMs >= LIMITS.minArmMs && requestMs > armMs && grantMs > 0 && clockToleranceMs >= 0)) {
    throw new RangeError(`armMs must be at least ${LIMITS.minArmMs} and shorter than requestMs`);
  }
  const grants = new WeakMap();
  let current = null; // {ticket, digest, opened, armedFrom}
  let usable = false;

  const read = () => ({ monotonic: monotonic(), wall: wall() });
  /** Time since `from`: at least `min`, at most `max`; NaN and jumps are not `sound`. */
  function since(from, now) {
    const spans = [now.monotonic - from.monotonic, now.wall - from.wall];
    const min = Math.min(...spans);
    const max = Math.max(...spans);
    return { min, max, sound: min >= 0 && max - min <= clockToleranceMs };
  }
  const refuse = (reason) => ({ granted: false, reason });

  return Object.freeze({
    open(input) {
      const snapshot = snapshotOf(input);
      const now = read();
      const ticket = Object.freeze({ snapshot });
      current = { ticket, digest: digestOf(snapshot), opened: now, armedFrom: usable ? now : null };
      return ticket;
    },

    surface({ visible, focused }) {
      const next = visible === true && focused === true;
      if (current && next !== usable) current.armedFrom = next ? read() : null;
      usable = next;
    },

    allow(ticket, { isTrusted, repeat } = {}) {
      if (current === null || current.ticket !== ticket) return refuse('NOT_CURRENT');
      const now = read();
      const age = since(current.opened, now);
      if (!age.sound) {
        current = null;
        return refuse('CLOCK');
      }
      if (age.max >= requestMs) {
        current = null;
        return refuse('EXPIRED');
      }
      if (isTrusted !== true || repeat !== false) return refuse('NOT_AN_INPUT');
      if (current.armedFrom === null) return refuse('NOT_VISIBLE');
      if (!(since(current.armedFrom, now).min >= armMs)) {
        // Someone who clicks this early was not reading: start waiting again.
        current.armedFrom = now;
        return refuse('TOO_EARLY');
      }
      const grant = Object.freeze({});
      grants.set(grant, { digest: current.digest, issued: now });
      current = null;
      return { granted: true, grant };
    },

    deny(ticket) {
      if (current === null || current.ticket !== ticket) return false;
      current = null;
      return true;
    },

    /** The surface is gone: closed, frozen, locked, or the shell is shutting down. */
    close() {
      current = null;
    },

    redeem(grant, snapshot) {
      const issued = grants.get(grant);
      if (!issued) return refuse('UNKNOWN_GRANT');
      grants.delete(grant); // whatever comes next, this grant is used up
      const age = since(issued.issued, read());
      if (!age.sound) return refuse('CLOCK');
      if (age.max >= grantMs) return refuse('EXPIRED');
      return digestOf(snapshot) === issued.digest ? { granted: true } : refuse('CHANGED');
    },
  });
}
