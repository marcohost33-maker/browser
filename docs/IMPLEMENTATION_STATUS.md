# `browser` — Implementation Status

- Updated: 2026-12-25
- Repository: `marcohost33-maker/browser`
- Product: standalone native, offline-capable web-application runtime
- Delivery: T1 owner-controlled → T2 curated third-party → T3 arbitrary foreign content
- First release scope: T1
- Overall state: **security/evidence foundation plus manifest/update spikes; no runtime product**

## Executive status

The repository has a strong static security, documentation and supply-chain
foundation, but it does not yet install or execute an application. The main risk is
not low-level CSP implementation; it is crossing from specification into a real
package-verification, update and runtime boundary without collapsing distinct trust
decisions.

The canonical-manifest subset of ADR-007 Track B was promoted on 2026-07-22 as
`CWAP-Strict-JSON v0.1.2`. This proves deterministic manifest representation over
its accepted domain. It does not prove package integrity, publisher admission,
capability approval, secure updates, safe extraction or runtime isolation.

## Effective decisions

| Area | State | Effective position |
|---|---|---|
| Repository boundary | ACCEPTED | `browser` is standalone; `nigin-engine` and `browser-nigin` are not dependencies |
| Trust classes | ACCEPTED | staged T1 → T2 → T3, with T3 as north star and T1 as first release |
| MCP | ACCEPTED | internal, optional and off the T1 critical path |
| Manifest canonicalization | ACCEPTED PART | CWAP-Strict-JSON v0.1.2 Track-B core promoted |
| Package format | OPEN | no `.swbn`, NAR, ZIP or other container selected |
| Secure update | OPEN | TUF-style evaluation specified in ADR-009; no updater implemented |
| Runtime | OPEN | Electron is the pragmatic compatibility/harness baseline; no production runtime selected |
| T3 boundary | OPEN / FAIL-CLOSED | first namespace experiment measured (`spike/outer-sandbox`); independent review and the choice between namespaces and a virtual machine are open |
| Publisher/capability governance | OPEN | issue #25 |
| Product evidence | OPEN | issue #14 |

## Implemented and verified

### Static policy enforcement

- machine-readable CSP/security-header baseline;
- independent exact directive/value contract;
- exact-origin network-source validation;
- HTTPS remote origins and explicit loopback-only HTTP development origins;
- rejection of private, reserved, malformed and noncanonical address/origin forms;
- strict HSTS, referrer, permissions, MIME, opener, embedder, resource and framing policies;
- final-response protected-header readback;
- negative regression tests for injection, casing, duplicates, downgrade and mutation;
- egress measured in a real Chrome on every pull request: 44 channels, each with a
  listener of its own; none leaves under the served headers, and no foreign name is looked
  up (Chrome 152 or later, ADR-011 accepted; other browsers ignore that header);
- source-level prevention of application use of raw security primitives.

### Outer Linux box (spike, no T3 claim)

- an unmodified Chrome runs headless in namespaces of its own, built by an ordinary
  account, with its own sandbox still on;
- 40 channels of a page without any policy reach their endpoint when the same box has the
  network of the host, none without it;
- memory, process, CPU, file, scratch and time limits; nothing outlives the box;
- the supervisor reads the state from the kernel and starts the program only if it matches;
- package bytes come from the activation store and cannot be changed in the box;
- the check from outside compares exact lists: mounts and their flags, sizes, limits,
  accounts, devices, descriptors and package bytes;
- a cold review found eight defects, two of them serious; all are fixed, each with a test;
- Electron 45.8.2 runs in the box without a display and passes the ADR-006 harness with
  every control exercised (`runtime-eval-ci`, first Linux result); the same harness passes
  on Windows Server 2025, without a box.

### Supply-chain and evidence foundation

- exact Node/npm policy and deterministic lockfile checks;
- lifecycle scripts disabled for dependency installation;
- vulnerability snapshot and high/critical gate;
- SPDX SBOM and evidence-manifest workflows;
- SHA-pinned, least-privilege GitHub Actions;
- local CI-parity verification for required offline checks;
- test completeness: `npm test` compares the run with the test files git knows and with
  a list of allowed skips, because `node --test` exits 0 for an empty file, an early
  exit or a file name it does not match; it runs on Linux (required) and on Windows
  (advisory);
- required-check contract (`.github/required-checks.json`): each name `main` requires is
  reported by exactly one job that always runs and can fail; every job has a time limit
  and every pipe `pipefail`;
- `actionlint` next to `zizmor` in the required workflow audit;
- weekly advisory check whether the pinned Electron is behind its engine
  (`engine-patch-latency`);
- protected-main and independent-review foundation gates completed for the prior
  static-security promotion.

### Package-manifest spike

- Python, Rust and JavaScript CWAP implementations;
- differential and external-oracle evidence;
- fixed canonical subset profile with floats forbidden and safe-integer limits;
- deterministic reject precedence and owner-promoted Track-B manifest specification.

### Initial secure-update spike

- dependency-free Node.js verifier for a self-contained TUF v1.0.35 offline bundle;
- top-level root, timestamp, snapshot and targets threshold verification;
- old/new root dual-threshold rotation and correct timestamp/snapshot fast-forward reset;
- every verified root is stored at once (TUF 5.3.8), so a refresh that fails later cannot
  give revoked keys back their trust (2026-12-26; before that it could);
- targets rollback floor kept across root changes, but reset together with
  timestamp/snapshot on their key rotation (TUF 5.3.11, fast-forward recovery;
  #57 supersedes the earlier #33 preservation invariant); the reset also survives a
  crash after `root.json`, because a retained `targets.json` counts only while the
  trusted snapshot pins its exact bytes (#55), and a crash after the new
  `timestamp.json`, because a durable `rollback-reset.json` marker goes down before
  `root.json` and comes off only after `targets.json` (#59 review: with only the
  timestamp keys rotated, the old snapshot still verifies); a reset that is already
  pending keeps its root when a later root lands, so a crash before that root's
  `root.json` cannot bring the fast-forwarded floor back (C5);
- trusted-state account boundary (P2-BR59-01): a metadata directory or trusted file
  that is a link, belongs to another account or is group/world-writable is refused
  (`INSECURE_LOCAL_STATE`) before it is read, and so is any ancestor directory that
  another account owns or can rename entries in (SEI CERT FIO15-C; sticky bit
  accepted); the directory and its files are judged on the canonical path that all
  IO then uses, and init checks the location again after `mkdir -p`, before the
  first byte is written (2026-12-02); crash simulations cover
  every crash point of timestamp-only and snapshot-only key rotations, including
  the reset marker's removal (C4, C6); for the running account a forged reset
  marker is proven equivalent to deleting the role files over the whole differential
  corpus; same-account tampering stays out of scope, as in TUF itself
  (specification issue #107), and needs an externally anchored monotonic backstop;
- rollback, freeze, mix-and-match, target-integrity and capability-expansion checks;
- canonical JSON depth/node bounds, cycle rejection, canonical UTC expiry and full
  signed-target path validation;
- immutable bytes/capability identity for a reused application version;
- real process kills (BR64-04): a refresh process is killed with SIGKILL before
  every mutating or durability step and after the last one, in three scenarios
  (76 kill points; 86 before 2026-12-28, when a refresh still called `mkdir` for
  directories that exist); a fresh process verifies old-or-new-or-refused, no torn file,
  no floor regression through a crash, convergent recovery and no leftover temp
  (`tests/tuf/tuf-client-process-kill.test.js`, Linux; K1-K5 in
  `client/THREAT-MODEL.md`). It found and closed two defects: temp files of a
  killed refresh were never removed, and the read-back leaked a verifier code for a
  mixed state; a second kill inside the recovery and kills during the bootstrap
  hold the same contract;
- power-loss states from an ALICE-style persistence model of the recorded
  operations (43 distinct states): old-or-new-or-refused, and a returned refresh
  survives a power cut (K6). Fsync mutants that only this model can expose
  are killed. Modelled; it stays the evidence for the directory half;
- a killed run followed by a power cut (2026-12-28, model): found that a refresh or
  download could return on a state which only the page cache held, among it a new root
  with the revocations it carries. Closed: each run first syncs what it builds on, also
  if it is refused afterwards (`tests/tuf/tuf-client-power-loss.test.js`,
  `tests/tuf/tuf-client-download-kill.test.js`, the bootstrap in
  `tests/tuf/tuf-client-process-kill.test.js`; six mutants);
- power loss MEASURED for its data half on LazyFS (2026-12-26, CI only,
  `power-loss-lazyfs`, pinned build 3edad01, ext4, unprivileged):
  - every one of the 86 kill points (76 since 2026-12-28) is followed by a cut that drops all unsynced
    data, and K1-K6 hold;
  - every cut lost its unsynced canary and changed no published file;
  - a negative control (file fsync acknowledged, not performed) is caught at all
    14 points after the first rename and at none of the 6 before;
  - a null backend shows the detection comes from lost data;
  - an unperformed directory fsync is measured as invisible to LazyFS
    (`tests/tuf/tuf-client-lazyfs.test.js`). Not real hardware;
- I/O errors at every refresh step (2026-12-26):
  - coverage: ENOSPC at mkdir, create and write; EIO at fsync, directory fsync,
    rename and unlink; 73 points;
  - the refresh rejects with that code, publishes nothing after the failure (never
    a temp whose fsync failed: fsyncgate), and leaves no temp; K1-K5 hold for what
    it leaves;
  - two mutants only this matrix can see, a retried fsync and a swallowed
    directory-fsync error, are killed (`tests/tuf/tuf-client-io-error.test.js`);
- the same crash evidence for `download` and its target cache (2026-11-16; several
  targets per call and new directories since 2026-12-28): a real download process is
  killed before every step in every directory (64 kill points in three scenarios), plus
  the modelled power-loss states of all directories together; old-or-new target, never before its metadata is
  committed, convergent recovery, no leftover temp, durable after return (T1-T6 in
  `client/THREAT-MODEL.md`). It confirmed one suspected defect and found three gaps, all
  closed: temps of a killed download were never removed; a link at the output path
  was served as the cached target; a file over 2 GiB failed the download; a FIFO
  blocked it;
- stateful rollback differentially against python-tuf 7.0.1 (2026-11-16): snapshot
  rollback (5.4.3.2), targets rollback (5.5.5) and a replayed or skipped root
  version (5.3.5) join the timestamp case, each against a common trusted state and
  with an accept control; 24 corpus cases, 22 conformance, 0 disagreements. A
  rejection must now carry the exception class the case is about, after the first
  run agreed on "reject" for an API-misuse error of the oracle script;
- whole refreshes in a row against the `Updater` of python-tuf 7.0.1 (2026-12-26): 26
  scenarios, 65 refreshes, among them fast-forward recovery (5.3.11), what a client
  keeps when a refresh fails and, since 2026-12-28, metadata that expires between two
  refreshes; two documented differences;
- the official TUF conformance suite in the project profile (2026-12-26): 82 of 128 tests
  apply, 70 pass, 12 differ for a documented reason;
- bounded fresh re-read after a concurrent change (BR64-02, at most three full
  attempts, boundary rules re-run each time, insecure state never retried) and an
  offline start check `verifyTrustedStateOffline()`;
- 201 deterministic TUF tests, six of them only on LazyFS in CI (whole refreshes, verifier, strict JSON, client, differential gates,
  trust boundary, read-once, re-read, stale temps, process kills, power loss,
  download kills, target cache; one end-to-end foreign-owner case needs the
  superuser and is skipped unprivileged) plus four ADR-governance tests, all
  locally green (2026-12-28, Linux, as superuser); 85 source-bound mutants in
  `differential/mutation-study.mjs`, each killed by exactly the detectors it names (a
  failed assertion of its witness, Browser differential, python-tuf 7.0.1), 2026-12-28.

### Activation-store spike (ADR-007a section 6)

- format-neutral content-addressed object store; package paths are keys only and never
  touch the filesystem;
- one atomic commit point (`state/CURRENT`), compare-and-swap generations, verified
  last-good retention bound to the commit record, deterministic rollback;
- commit-level bindings that move update metadata atomically with the active version;
- commits that re-establish their own object-directory barriers and complete the
  `durable_rename` sequence (file sync under the new name, then directory sync), so
  a platform without directory flush still gets a barrier and reports which one held;
- fail-closed recovery that re-establishes durability barriers and never switches
  versions on its own; streamed verification;
- store trust boundary on every open (2026-12-02): the SEI CERT FIO15-C "secure
  directory" recommendation for the store root and every directory above it (owner,
  no group/other write, sticky-bit exception for ancestors only, checked from the
  file-system root down, canonical path adopted). The root is judged on the
  canonical path and looked at again after `mkdir`; the layout directories, the
  marker and the commit record `state/CURRENT` follow the same entry rule (a
  replaceable commit record would allow replaying an older one); a POSIX adapter
  without `realpath` is refused instead of skipping the ancestors. Before, only a
  world-writable root and a foreign owner were refused, so a group-writable root or a
  parent directory in which another account can rename entries was accepted.
  Implemented independently of the TUF client's rules and compared with them over
  every type/owner/mode combination for the directory, file and ancestor rules
  (983,040 comparisons, 0 disagreements); Windows ACLs and POSIX ACLs are not
  inspected;
- two serving primitives: `readResource` (small resources, bytes re-hashed) and
  `openResource` (large resources: whole-object verification through one handle,
  then a chunked stream from that same handle); validated version records are cached
  for serving only;
- ADR-007a section 9 benchmark (`bench.mjs`): p50/p95 latency of stage, activate,
  verify, read, open/stream and recover plus peak memory across six package shapes
  along the resource envelope, run per platform in CI with the report kept as an
  artifact;
- crash matrix over process-crash, posix-strict and ordered-prefix persistence models
  in three platform variants (POSIX, NTFS journal hypothesis, no barrier):
  67,188/67,188 crash cases consistent, 0 durability violations, 4/4 negative
  controls detected, 347/347 real-filesystem process crashes on Linux;
- power loss measured for file contents on LazyFS (2026-12-28, CI only,
  `power-loss-lazyfs`): 347/347 crash points survive a cut before and after recovery;
  three controls with an unperformed sync (lock, object, commit) are caught exactly at
  the points that follow from the trace. Directory entries stay modelled;
- 41/41 control mutations killed on an assertion of the test they name, five of them
  barriers that are moved instead of removed; evidence report bound to exact source
  digests;
- `activation-store-ci` workflow: tests, platform probe and the real-filesystem
  process-crash matrix on Linux, Windows and macOS, and the control mutations on
  Linux (advisory, path-filtered).

Not wired to any verifier, installer or runtime. See `spike/activation-store/README.md`.

### Consent-surface spike

- contract for the name a package gives itself: refused, never repaired; the same set as
  Unicode properties and as a JSON Schema of plain ranges, equal over every code point
  and in three regular-expression engines;
- decision gate for "Allow": one request at a time, reading time before a click counts,
  two clocks, single-use grant bound to exactly what was shown; checked against an
  independent rule over every seven-event sequence from a request to a click.

It does not decide which capabilities exist or who may grant them (issue #25), and no
user has tried it. See `spike/consent-surface/README.md`.

## Not implemented

- native application shell or Chromium host;
- package parser/verifier and signature validation wired to a product path;
- installer wiring of the activation-store spike, power-loss evidence on Windows and
  macOS (the NTFS journal-barrier hypothesis is modelled, not measured) and a real
  power-loss drill;
- production TUF client/repository, delegations, an externally anchored monotonic
  backstop for the trusted state, revocation operations or atomic offline update
  activation; power-loss evidence for directory entries, for both spikes (modelled only;
  file contents are measured on LazyFS; a device that lies about flushes is outside every
  model);
- publisher admission, namespace ownership and capability approval engine;
- per-application process, profile, storage and permission isolation;
- OS-enforced null-egress and independent process-tree/network observation;
- hostile-content browser E2E, renderer-compromise or sandbox-escape exercises;
- production privacy notice, accessibility statement, support, rollback and incident drills;
- reproducible signed release artifacts.

## Current P0/P1 gaps

1. **Product falsifiability (#14):** primary user, anti-persona, top task and go/pivot/stop criteria.
2. **Acquisition semantics (#30):** distinguish signed package, installed PWA, captured archive and remote browsing.
3. **Package completion (#24):** container, signed-byte scope, strict crypto, resource limits, extraction and activation evidence.
4. **Update security (#24 / ADR-009):** delegated publishers, an externally
   anchored monotonic backstop for the trusted state, revocation, conformance
   beyond the top-level differential (#47) and atomic metadata/package recovery
   (#61). Raw-byte ingress (#43), the python-tuf differential (#48), crash-safe
   client persistence (#50) and the #55/#56/#57 recovery fixes are in place.
5. **Runtime evidence (#23):** exact Electron/CEF versions, sandbox configuration, compatibility and patch-SLA measurements.
6. **T3 isolation:** independent review of the namespace experiment, a virtual-machine
   variant, a display path, and sockets opened by a taken-over browser. Options, criteria
   and the brief for the reviewer: `docs/research/2026-12-25_t3-boundary-options.md`.
7. **T2 governance (#25):** publisher admission, capability approval, emergency removal and support lifecycle.
8. **Release operations (#6):** incident, revocation, rollback, privacy and vulnerability handling.

## Next execution slice

The next implementation should be small and evidence-producing:

1. keep the repository/document consistency gate required;
2. freeze the T1 package/update interface without selecting a container prematurely;
3. extend the initial TUF harness with raw parsing, delegated publishers,
   differential evidence and atomic persistence/activation;
4. implement the package verifier only after the exact container/signed-byte decision;
5. record the CEF exit criteria and an Electron patch policy (#23); the harness of ADR-006
   passes on Windows and Linux with every control exercised;
6. admit no third-party package and make no T3 claim before independent security evidence.

## Production-readiness statement

`browser` is not production-ready and is not a functioning browser runtime. The
current evidence supports claims about static policy enforcement, the accepted CWAP
manifest subset and the bounded in-memory TUF spike only. It does not support
claims that foreign content is safely executed, updates are secure or user data is
protected in a deployed product.
