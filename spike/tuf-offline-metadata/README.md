# Spike: TUF v1.0.35 Offline Metadata Verification

- Status: **executable research spike; not a production updater**
- Parent: ADR-009 / issue #24 Track C
- Runtime dependencies: none (Node.js standard library only)
- Network access: none
- Durable writes/activation: none

## Purpose

This spike turns the first ADR-009 invariants into executable evidence for a
self-contained offline update bundle. It verifies a proposed next trusted state in
memory and deliberately stops before persistence or package activation.

It is based on TUF Specification v1.0.35, including:

- four top-level roles: root, targets, snapshot and timestamp;
- unique signature key IDs and threshold counting;
- sequential root rotation signed by old and new root thresholds;
- rollback/freeze checks;
- snapshot and targets version/hash/length binding;
- target path, length and SHA-256 binding;
- recovery from trusted timestamp/snapshot fast-forward state after authorized key
  rotation;
- deletion of fast-forwarded targets versions learned only from the discarded
  snapshot while retaining the version of actually accepted targets metadata.

Primary specification: <https://theupdateframework.github.io/specification/v1.0.35/>

## Implemented POUF subset

The spike pins a deliberately narrow project profile:

- TUF `spec_version`: `1.0.35`;
- metadata and key IDs: deterministic OLPC canonical JSON with safe integers and Unicode code-point key order;
  only `"` and `\` are escaped, a control character is signed as it is;
- canonical JSON depth/node limits and cycle rejection;
- expiry timestamps in exact `YYYY-MM-DDTHH:MM:SSZ` UTC form;
- signature scheme: raw-public-key Ed25519; hex is read in either case, and an entry that
  is no such signature of the role is not counted;
- digest: SHA-256;
- signatures over the project-canonical serialization of each metadata `signed`
  object;
- timestamp/snapshot length and hash descriptors over the exact metadata-file bytes
  received, never over a reconstructed serialization;
- strict raw UTF-8 JSON ingress with duplicate-key rejection before ordinary object
  semantics can overwrite an earlier value;
- parser-time byte, nesting-depth and JSON-node limits;
- metadata limit: 64 KiB per role by default;
- target limit: 64 MiB by default;
- bounded target paths, counts, keys, signatures and root-update chains;
- no networking, mirrors, compressed metadata or implicit capabilities;
- exact `app_id`, monotonic `app_version`, stable target path and package-bound
  capability list;
- an app version cannot be reused for different bytes or capabilities;
- capability expansion requires an explicit approval callback;
- verification returns a proposed next state and `persistenceRequired: true`.

A signed root that this client refuses locks it out of every later one, because roots are
taken in order and a published one does not change. So a root is accepted if a threshold of
the old and of its own keys signed it, whatever else stands in its signatures or roles.
python-tuf 7.0.1 also accepts the following, which the profile refuses **on purpose**; a
repository for this client must not publish such a root:

- a key of another type than Ed25519, also one that no role uses;
- a key ID that is not the SHA-256 of its key object;
- more than 32 signatures, 64 keys or 64 KiB;
- a repeated JSON key, or a number above 2^53 - 1;
- another `spec_version` than 1.0.35.

## Current tests

The original TUF suite contains **20 deterministic tests** covering:

1. valid offline update;
2. normal same-timestamp no-update;
3. duplicate signature key rejection;
4. failed old/new root dual-threshold rotation;
5. valid role-key rotation and rollback-state reset;
6. snapshot-only key rotation resetting timestamp/snapshot fast-forward state;
7. preservation of actually accepted targets rollback state across key rotation;
8. snapshot mix-and-match bytes;
9. timestamp/snapshot version disagreement;
10. timestamp rollback;
11. expired timestamp/freeze signal;
12. noncanonical expiry rejection, including offset and fractional-second encodings;
13. target digest substitution;
14. targets metadata rollback;
15. validation of every signed target path;
16. capability escalation without re-consent;
17. exact approved capability expansion;
18. app-version reuse with changed capabilities;
19. metadata byte-envelope enforcement;
20. canonical JSON depth and cycle rejection.

The raw-ingress candidate adds dedicated tests for duplicate keys, escaped-equivalent
keys, malformed UTF-8, BOM policy, prototype-pollution resistance, unsafe numbers,
parser-time depth/node limits and non-byte inputs. It also adds end-to-end tests that
distinguish canonical signature bytes from exact metadata-file descriptor bytes:
noncanonical envelope whitespace/key order is accepted when the signed descriptor
binds those exact bytes, while a descriptor computed from a reconstructed
serialization is rejected.

Run:

```text
node --test "tests/tuf/*.test.js"
```

The fixtures use deterministic test-only Ed25519 seeds derived from public labels;
no reusable private key material is stored.

Networking, consistent-snapshot names and the stored state are in
[`client/`](client/README.md), the comparison with python-tuf in
[`differential/`](differential/README.md), the official TUF test suite in
[`conformance/`](conformance/README.md).

## Explicitly not implemented

- complete schema validation and a final application-ID grammar;
- delegated targets roles and path traversal through delegation graphs;
- target streaming from an untrusted source;
- locking against a second client on the same metadata directory;
- atomic coupling of metadata persistence and package activation;
- package/container verification from ADR-007a;
- root threshold-loss out-of-band recovery;
- real publisher admission, namespace authority or consent UI;
- production key custody, HSM integration, revocation operations or audit logging.

These omissions are acceptance blockers, not future claims.

## Promotion gate

The spike may advance only after:

- a reviewed POUF and schemas are fixed;
- raw-byte parsing and strict duplicate-key handling are independently reviewed and
  integrated through the untrusted ingress;
- delegated publisher fixtures and revocation are covered;
- state persistence is atomic and power-loss tested with package activation;
- an independent TUF implementation or oracle agrees on the accepted corpus;
- fuzzing, performance, memory and endless-data evidence pass;
- key-loss and out-of-band recovery drills are documented;
- independent security review approves the exact candidate.

## 2026-09-27 raw-ingress correction

The raw-ingress work intentionally does **not** require the complete metadata
envelope to be canonical JSON. That earlier candidate rule was rejected during
review because it would conflate two different TUF byte domains:

1. signature verification serializes the `signed` object according to the selected
   POUF; and
2. timestamp/snapshot metadata descriptors bind the exact bytes of the referenced
   metadata file.

The candidate therefore retains the exact downloaded bytes beside the parsed
objects and threads those bytes into descriptor length/hash verification.

Hash binding and semantic verification must refer to the same file. Whenever
`bundle.rawMetadata` supplies bytes for a role, the generic core makes one private
copy, strictly re-parses it and verifies signatures, versions and expiry on that
parse result; the same copy feeds the descriptor hash. A separately supplied
object is accepted only if it is canonically identical, otherwise the core fails
with `RAW_METADATA_MISMATCH`. The byte-ingress functions pass raw bytes only, after
bounding the root chain by count and each file by size before any copy.

Upstream TUF is at v1.0.37 (2026-10-08). This research POUF stays at v1.0.35: the
reviewed difference concerns delegated targets only, which this spike does not have.
The reasons and the condition for moving are in ADR-009 (amendments 2026-11-03 and
2026-12-26).
