# TUF Ed25519 Differential Oracle

This harness compares the Browser project's generic top-level TUF verifier with
an independent maintained implementation, `python-tuf`.

## Scope

The corpus is intentionally profile-faithful:

- TUF metadata version: project POUF pin;
- key type/scheme: Ed25519;
- digest: SHA-256;
- roles: root, timestamp, snapshot, top-level targets;
- exact received metadata bytes are used for descriptor length/hash checks;
- Browser app/capability policy is not part of this comparison.

The harness separates **conformance cases** from **profile observations**.
Conformance cases must produce the same accept/reject decision in both
implementations. Profile observations cover project restrictions that may be
stricter than a general TUF client, such as duplicate JSON-name rejection and
integer-token spelling.

## Independent oracle

CI pins:

- `tuf==7.0.1`;
- `securesystemslib==1.5.1`;
- `urllib3==2.8.0`.

Installation uses only binary wheels and `pip --require-hashes`.

The Python oracle uses `TrustedMetadataSet`, the low-level python-tuf component
that implements the detailed client metadata workflow without repository network
I/O. This is intentionally a research oracle: it is not linked into the Browser
runtime.

## Independent keyid check (#56)

python-tuf does not check that a keyid matches its key, and the corpus generator
derives keyids with the Browser's own `keyIdFor()`/`canonicalBytes()`. A drift in
that formula would therefore pass both decision paths. The Python oracle
recomputes every keyid in every corpus root as
`sha256(securesystemslib.formats.encode_canonical(key))` and reports
`keyid_check`; the comparison fails on any mismatch or on a missing check.

The comparison recomputes the expected root and key totals from the corpus and
requires `roots_checked` and `keys_checked` to equal them, so an oracle that
checks fewer roots or keys cannot pass. It also requires exactly one decision per
corpus case from each oracle (no missing, repeated or unknown case), the oracle
identities `browser-tuf-spike` and `python-tuf`, and the `tuf` version pinned in
`requirements-oracle.txt`.

The corpus also holds one conformance case per top-level role signed with another
role's key: `reject-<role>-signed-by-<key>-key` for timestamp, snapshot and
targets, and two root cases, `reject-root-signed-by-timestampA-snapshotA-keys`
(threshold reached only by keys authorized for other roles) and
`reject-root-signed-by-rootA-and-targetsA-keys` (one root key plus a targets-only
key). All signing keys are in `root.keys`, so only the keyid-to-role binding can
reject them. `tests/tuf/tuf-differential-gates.test.js` runs every corpus case
through the Browser verifier under `npm test` as well.

## Stateful rollback cases and the reason of a rejection

Rollback is a decision against trusted state, so these cases bring both oracles
to the same trusted state first (the default chain at version 2 in every role)
and then offer a candidate that is validly signed and consistent in itself:

| Case | Candidate | Spec step | python-tuf must raise |
|---|---|---|---|
| `reject-timestamp-rollback-against-trusted-state` | timestamp v1 | 5.4.3.1 | `BadVersionNumberError` |
| `reject-snapshot-rollback-against-trusted-state` | timestamp v3 pointing to snapshot v1 | 5.4.3.2 | `BadVersionNumberError` |
| `reject-targets-rollback-against-trusted-state` | timestamp v3, snapshot v3 listing targets v1 | 5.5.5 | `BadVersionNumberError` |
| `reject-root-version-replayed`, `reject-root-version-skipped` | next root with version 1 or 3 instead of 2 | 5.3.5 | `BadVersionNumberError` |
| `accept-newer-chain-over-trusted-state` | v3 in every role (control) | - | accept |

The python oracle loads the stored snapshot the way `ngclient.Updater` does: after
the new timestamp and as `trusted`, so that it stays in the set as the intermediate
snapshot python-tuf takes its targets floor from.

**An agreeing "reject" is not enough.** When these cases were first written
(2026-11-16), the oracle script loaded the stored snapshot before the new
timestamp. python-tuf answered every one of them, the control included, with
`RuntimeError: Cannot update timestamp after snapshot`: a misuse of its API, not a
judgement about the metadata. Two of the three decisions still matched the expected
"reject". Since then a case may name the exception class its rejection must carry
(`expected_python_error`), and `compare-results.mjs` fails any case whose python-tuf
error is an API-misuse class (`RuntimeError`, `TypeError`, `KeyError`,
`AttributeError`, `NameError`). The gate tests forge both situations.

**Since 2026-11-18 (cross-family audit A7-R14) this is a rule, not an option.**
Every reject case names:

- `expected_browser_code`: the Browser error code its rejection must carry;
- for conformance cases, `expected_python_error`: the exact python-tuf class;
- for conformance cases, `positive_control`: an accept case with the same oracle
  setup (trusted root, preloaded timestamp and snapshot, trusted versions, number
  of new roots).

`compare-results.mjs` fails a reject case when a field is missing, when an oracle
gives another reason, or when its control is absent, has another setup, or was not
accepted by both oracles. The python oracle also classifies every exception it
records: only python-tuf's own `RepositoryError` hierarchy (its serialization
errors included) is `category: "repository"`; anything else is `oracle-fault` and
never counts as a rejection, also for profile observations. The timestamp rollback
case got its own control (`accept-newer-timestamp-over-trusted-timestamp`), so the
corpus then held 24 cases (22 conformance); `valid-control-characters-in-strings` came
later. `generate-corpus.mjs` refuses to write
a reject case without these fields. Seven forgery tests in
`tests/tuf/tuf-differential-gates.test.js` show each rule failing for its own
reason.

## Whole refreshes against the `Updater`

A single decision cannot show what a client *keeps* when a refresh fails, nor how it
recovers after a key rotation (5.3.11). The second comparison therefore runs two full
clients, `refreshClient()` and `tuf.ngclient.Updater`, each with its own metadata
directory, against the same sequence of repository states:

| File | Role |
|---|---|
| `generate-refresh-corpus.mjs` | 26 scenarios, 65 refreshes, with the expected answer of each step |
| `browser-refresh-oracle.mjs`, `python_tuf_refresh_oracle.py` | run the scenarios, no network |
| `compare-refresh.mjs` | compares decision, reason and stored versions after every step |

After an accepted step all four stored versions must be as expected, after a refused one
the root version only. python-tuf stores a verified timestamp or snapshot at once, as 5.4.5
and 5.5.7 ask, this client only together with the files it leads to. That is a deliberate
departure, explained in [`../conformance/README.md`](../conformance/README.md). A
scenario with a refusal names a control that both clients accept at the same step.

A step can have its own time. Eight scenarios use it (2026-12-28). A timestamp that a mirror
serves again is accepted until the second before it expires and refused from that second on:
5.4.4 asks for an expiry **higher** than the start of the update. A new timestamp does not
extend an expired snapshot, nor a new snapshot expired targets. An expired timestamp still
counts as a rollback floor. A root that expired ends the refresh until its successor is
there. Both clients agree in all of this, and also in what the last scenario shows, a limit:
a clock that is set back makes expired metadata good again. Neither client checks the clock
of the machine against anything.

**What it found (2026-12-26).** The client verified a new root but stored it only
together with the rest of the chain. If anything after it failed (no timestamp, a forged
next root, an expired root), the root was lost, although 5.3.8 requires storing it at
once. The keys which that root had revoked then still counted: the next mirror could
serve a chain signed with them, and the client accepted it. Four scenarios
showed it (`a-verified-root-survives-a-failed-refresh`,
`a-verified-root-survives-a-forged-one-after-it`,
`an-expired-root-is-kept-and-ends-the-refresh`,
`another-root-key-alone-clears-no-floor`); python-tuf answered all of them as
the specification says. Fixed in `updateStoredRoot()`.

Two more scenarios came from the official conformance suite and python-tuf agrees with it:
a root with an empty signature, and a root with a role that nobody can sign for until the
next root repairs it. This client had refused both roots, and with them all later ones.

A review of the pull request then named another root of that kind: signed by its threshold,
with one more signature of an unknown key in another format. That was the reason to ask
both clients about 34 variants of a correctly signed root instead of one. Four more
differences came out, all fixed: a signature of a root key in another format, one in
capital hex, a role that names a key the root does not have, and **a control character in
any string**. The last one concerned every file, not only roots: OLPC canonical JSON signs a
line break as it is, this client had signed and checked it as `\n`. The corpus could not
show it, because it is signed with the function under test and no string in it had one.
What still differs is listed in `../README.md`.

**Two known differences**, both after a rotation of the snapshot key alone. In both this
client recovers and python-tuf does not.

- `a-replayed-timestamp-without-a-valid-snapshot-is-no-floor`: a mirror replays a
  fast-forwarded timestamp whose snapshot no longer verifies. python-tuf stores the
  timestamp at once, as 5.4.5 says, and then refuses every honest one. This client is
  protected twice: it does not store it, and the reset of 5.3.11 stays pending until a
  whole new chain is stored.
- `rotated-snapshot-key-clears-a-forwarded-snapshot`: the client itself had accepted the
  fast-forwarded files before the rotation.

For the second case: 5.3.11 deletes
timestamp *and* snapshot when either key changed. python-tuf keeps a timestamp that still
verifies, and with it the snapshot version recorded there. The comparison expects exactly
these answers; if a later python-tuf release changes one, the comparison fails and this
note has to change.

## Mutation evidence

`mutation-study.mjs` applies each mutant as one anchored edit to a temporary copy of the
spike, `tests/tuf` and `scripts/lib`, then asks up to three detectors about that copy: the
**witness** (the one test that has to notice this mutant), the Browser differential and
(with `--python`) the python-tuf comparison. The workflow runs it with every detector and
`--require-all` and uploads `mutations.json`, which records the source SHA-256 before and
after each edit, what each detector said and the status. Counts are therefore read from
that artifact; this README states none.

A mutant is `killed` only if exactly the detectors it names noticed it:

- The witness counts only when an **assertion** in it failed
  (`scripts/lib/mutation-verdict.js`, shared with the activation-store check). A test that
  threw, hung, was skipped or did not load has not said what it expected; the mutant is
  `crashed`, and the study fails.
- `detectableBy` is checked in both directions. A detector that is named and sees nothing,
  or that sees the mutant and is not named, makes it `misattributed`, and the study fails.
- Every witness first has to pass on the unchanged source, in the environment its mutant
  gets. Otherwise nothing is judged.
- A run in which no mutant was evaluated fails: "0 of 0 killed" is no result.

Before 2026-12-26 any failing test of the whole suite counted, and nobody compared
`detectableBy` with the result. Three of 78 mutants were then found by an exception alone
(their tests now assert what they mean), and the detectors named for three others were
wrong (`pr_nr/NR/exit-code-is-not-a-kill.md`).

| Mutant | Expected detector |
|---|---|
| `role-binding-removed` (`role.keyids` check removed) | unit suite, differential, python-tuf |
| `role-binding-skipped-for-root` | unit suite, differential, python-tuf |
| `keyid-non-canonical` (`keyIdFor` hashes `JSON.stringify(key)`) | python-tuf keyid check only |
| `snapshot-`, `targets-`, `timestamp-rollback-check-removed` (version floor comparison removed) | unit suite, differential, python-tuf |
| `retained-version-binding-removed` (#55 version comparison removed) | unit suite only |
| `client-*` (the mutants of the stateful client, counted in `mutations.json`: trusted-state boundary, ancestor rule, canonical IO path, directory judged on the canonical path, init re-check after `mkdir -p` and its location comparison, private `mkdir`, 5.3.11 reset marker write/order/removal, C5, read-once and read-back, bounded re-read, stale-temp sweep, in-place write, file/directory fsync, durable marker removal, fsync retried after a failure, directory-fsync error swallowed, the state, cached target or directory that a killed run left without a sync) | unit suite only, except for the next row |
| `client-ancestor-sticky-refused`, `client-marker-keeps-targets-floor`, `client-marker-never-removed`, `client-final-root-expiry-ignored`, `client-unchanged-timestamp-never-expires`, `expired-one-second-late` | unit suite, whole refreshes against python-tuf |
| `client-root-waits-for-*`, `client-root-stored-unverified`, `client-refresh-ignores-stored-root` (when a new root is stored, 5.3.8) | unit suite, whole refreshes against python-tuf |
| `other-signature-refuses-the-file`, `signature-in-capitals-not-counted`, `missing-role-key-refuses-root`, `unreachable-threshold-refuses-root` (a signed root that locks the client out) | unit suite, whole refreshes against python-tuf |
| `canonical-strings-as-json` (a control character is signed as its JSON escape) | unit suite, python-tuf |
| `signature-format-not-checked` | unit suite only |
| `client-*-requested-unverified`, `client-timestamp-stored-alone`, `client-snapshot-floor-from-file-only` (order of request, check and storage) | unit suite only |

`keyid-non-canonical` shows why the keyid check sits in the oracle: a
self-consistent drift cannot be seen from inside the code under test. The study checks that
too: all of `tests/tuf/tuf-offline.test.js` is its witness and has to stay green.

Mutants of the crash and I/O error handling have a matrix as their witness and set the
variable that switches it on (`BROWSER_TUF_KILL_MATRIX`, `BROWSER_TUF_IO_MATRIX`): in-place
write, stale temps kept, verifier code leaked by the read-back, file and directory fsync,
durable marker removal, what a killed run left without a sync; fsync retried after a
failure, directory-fsync error swallowed.
They show that the matrix itself sees what it is there for. The LazyFS matrix never runs in
the study: it needs FUSE and its own workflow (`power-loss-lazyfs.yml`), and every mutant it
could see is already killed by the model.

The witness of the two owner mutants (`client-entry-owner-ignored`,
`client-ancestor-owner-ignored`) is the boundary-rule test on the decision function, which
runs under every account. End to end they are caught only where the suite runs as the
superuser, which can create files owned by another account.

## Outputs

The workflow emits:

- generated corpus;
- Browser decisions;
- python-tuf decisions;
- machine-readable comparison report;
- the same four files for the whole refreshes (`refresh-*.json`);
- mutation report (`mutations.json`).

Any disagreement in a conformance case fails the workflow. Profile observations
are recorded without changing the Browser POUF merely to improve agreement.
