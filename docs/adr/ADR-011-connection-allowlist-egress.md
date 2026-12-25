# ADR-011 — Close the Egress Channels CSP Cannot Reach

- Status: PROPOSED
- Date: 2026-12-25
- Decision owner: Marco
- Decision: serve `Connection-Allowlist: (response-origin)` as part of the M1 response
  profile, and derive its required value from `connect-src`
- Affects: `docs/security/csp-baseline.json` (0.4.0 → 0.5.0), `src/security/csp.js`,
  `src/security/header-values.js`, `docs/security/CSP_AND_SECURITY_HEADERS.md`,
  `docs/security/THREAT_MODEL.md`
- Relates to: ADR-003 (endpoint trust), ADR-005/006 (runtime navigation allowlist and
  engine), ADR-004 (browser matrix — must record the support caveat below), issue #11

## Context

The threat model named one open residual under "script execution achieved": the page can
still send data out by navigating, because CSP has no directive for it. That list came
from reading specifications. It has now been measured in a real browser with
`tests/e2e/browser-egress.e2e.test.js`: twenty channels, each with a listener of its own
that counts connections on the socket.

| Headers served | Channels that reach a foreign endpoint |
|---|---|
| neither policy (control) | all 20 |
| CSP of baseline 0.4.0 | `window.open`, `location`, `<meta refresh>`, `<link rel=preconnect>`, WebRTC (STUN) |
| CSP and `Connection-Allowlist: (response-origin)` | none |

Measured with Chromium 159.0.8154.112. Three corrections to the previous text follow:

- `<a ping>` and `<link rel=prefetch>` do **not** leave: `connect-src` and `default-src`
  refuse them.
- WebRTC and `preconnect` **do** leave and were not mentioned. WebRTC is the serious one:
  it sends UDP packets to any address the script chooses.
- For a frame and a form post CSP refuses the request, but the browser may already have
  opened a TCP connection. No data is sent; the endpoint learns that and when.

CSP Level 3 describes `webrtc 'block'`. Chromium ignores it (measured with the same page:
the packets still arrive), so it is not an option.

## Decision

1. **Serve `Connection-Allowlist: (response-origin)`** on every response. The header
   names every endpoint a document may connect to, whatever feature causes the
   connection. Everything else, including redirects and WebRTC, is blocked by default.
2. **Its value follows from `connect-src`.** The contract requires exactly
   `(response-origin "<origin>" …)` with the approved endpoints of `connect-src` in the
   same order. Two lists maintained by hand would drift: an endpoint only in CSP would be
   approved and still blocked, one only here would suggest a permission that does not
   exist.
3. **No parameters, no patterns.** `webrtc` and `redirects` block by default, so writing
   them down can only loosen them. A pattern such as `https://*.example.com` is what the
   endpoint policy forbids everywhere else.
4. **`Connection-Allowlist-Report-Only` is forbidden** in the served response, like the
   other report-only twins: it lets every connection through and reads as handled.
5. **An empty value is refused by both validators.** Chromium ignores an empty header
   (measured: the foreign endpoint is reached), so it would be present in an audit and
   enforce nothing.

## Consequences

**Where it is in force.** Chrome and Chromium from version 152. Firefox and Safari do not
implement it and ignore the header. It is defence in depth on top of `connect-src`, not a
replacement for it, and the residual risk stays open in every other browser.

**What it means for the engine choice (ADR-006).** The same twenty channels were measured
under a custom scheme in Electron 43.8.7 (Chromium 150) and 45.0.0 (Chromium 156). In the
first the header changes nothing and four channels stay open; in the second none does.
(`preconnect` was silent there even without a policy, so it is not evidence either way.)
`runtime-eval-ci` repeats the second result with Electron 45.8.2.
Electron 44 is the first release on Chromium 152. A runtime that relies on this header
needs that version as its floor. The navigation allowlist of the runtime (ADR-005) stays
required: it also covers navigation the user or the shell starts, which this header does
not govern.

**Cost.** Same-origin redirects are refused as well (measured). Nothing here uses one. An
application that does has to be changed, or this decision has to be revisited; adding
`redirects` would open the redirect target to any origin.

**Rejected: wait for a Baseline feature.** The header is a WICG draft and may still
change. That is a reason to test it against a real browser on every pull request, which
now happens, and no reason to leave WebRTC open until then: a browser that does not know
the header behaves as before.

## Verification

- `tests/e2e/browser-egress.e2e.test.js` runs in `security-ci` with the Chrome of the
  runner image. The control without policies has to reach every endpoint, so a channel
  that is silent for another reason fails the test.
- If CSP or the browser one day closes one of the five channels, the test fails and names
  this ADR and the threat model as the places to update.
- Unit tests cover the exact value, its derivation from `connect-src`, the required name
  and the forbidden twin.

## Open

- ADR-004 must record the browser-support matrix for this header.
- Not measured: `prerender`, DNS prefetch (needs a name server of its own), WebTransport,
  downloads, workers and service workers, and media elements. The header covers them according
  to the draft; that is a claim of the draft, not evidence.

## Sources

- [Connection Allowlists, WICG draft](https://github.com/WICG/connection-allowlists)
- [MDN browser-compat-data](https://github.com/mdn/browser-compat-data), entry
  `Connection-Allowlist` (Chrome 152, no Firefox, no Safari)
- [CSP Level 3](https://github.com/w3c/webappsec-csp), `webrtc` directive
