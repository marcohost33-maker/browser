# Consent-surface spike

- Status: SPIKE. No product path imports it.
- Date: 2026-12-25
- Relates to: ADR-001, ADR-005, ADR-009 (re-consent on capability expansion), issue #25

Two questions every consent surface of the runtime has to answer, whatever the package
format and whoever may grant capabilities:

1. Which text may a package put on that surface? → [`label.js`](label.js),
   [`label.schema.json`](label.schema.json)
2. When does a click on "Allow" count as consent? → [`consent-gate.js`](consent-gate.js)

**Not decided here:** which capabilities exist, who may grant them, how the surface looks,
and whether 500 ms of reading time is right for people. The capability names in the tests
are placeholders.

## Label contract

A label is refused, never repaired. Trimming or replacing would show a text nobody signed,
and a component that trims before it counts accepts other labels than one that does not.

The rule exists twice, derived independently: as Unicode properties in `label.js`, and as
plain character ranges in the schema, so that a manifest check in another language needs no
Unicode tables. The schema avoids lookahead and `\p{…}`, which Rust's `regex` and Python's
`re` respectively do not have.

| Engine | Accepted of 1,112,064 scalar values | SHA-256 of the list |
|---|---|---|
| `label.js` (Node 22) | 970,267 | `1750e5a2…` |
| schema, JavaScript `u` flag | 970,267 | same, checked in the test in three positions |
| schema, Python `re` (`cross_engine.py`) | 970,267 | `1750e5a2…` |
| schema, Rust `regex` 1.x (run once by hand) | 970,267 | `1750e5a2…` |

Limits:

- **A label is not an identity.** `Nоtes` with a Cyrillic `о` passes. The surface has to
  show the verified publisher and app identity next to it.
- **Zero-width joiners are refused.** That costs compound emoji and the correct spelling
  of some Persian and Indic names. Allowing them needs a rule for the context
  (RFC 5892, appendix A), which is a decision of its own.
- Normalization is not checked: `é` can be stored in two ways, and both pass.
- Lone surrogates have to be refused by the JSON reader; the schema cannot express that.

## Consent gate

| Situation | Result |
|---|---|
| Click before the request was visible and focused for 500 ms | refused, waiting time starts again |
| Window hidden or without focus in between | waiting time starts again |
| Click for request A while B is shown, or A was shown again | refused |
| Synthetic event, or a key held down | refused |
| Deny, close | always, at once, final |
| Machine slept, or a clock was set | request ends |
| Grant used twice, after 10 s, or for a changed version, package or capability | refused |

The tests compare the gate with a rule that keeps no state and reads the whole history,
for every sequence of seven events that starts with a request and ends with a click
(236,196 sequences).

What this cannot show: that people read or understand the request. That needs a test with
people (`docs/VALIDATION_AND_OPEN_TOPICS.md`, consent comprehension).

## Run

```bash
npm test -- tests/consent
python3 -I spike/consent-surface/cross_engine.py
```

## Sources

- [RFC 9839](https://datatracker.ietf.org/doc/html/rfc9839), problematic code points
- [UAX #9](https://www.unicode.org/reports/tr9/), directional isolates
- Chromium, `input_event_activation_protector.cc`: input is ignored for the double-click
  interval after a prompt appears or moves
- Firefox, `PopupNotifications.sys.mjs`: a click during the delay starts the delay again;
  CVE-2024-2609: the delay ran out while the window had no focus
