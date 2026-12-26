# Official TUF conformance suite

[tuf-conformance](https://github.com/theupdateframework/tuf-conformance) is the client test
suite of the TUF project. It starts the client under test as a program, serves repositories
to it and looks at the exit code, the requests and the files in the metadata directory. It
runs here against [`client/tuf-client-cli.mjs`](../client/tuf-client-cli.mjs), in the job
`conformance` of `.github/workflows/tuf-ed25519-differential.yml`.

Of its 128 tests, 82 fit the profile of this project and run: 70 pass, 12 differ for a
documented reason.

| File | Role |
|---|---|
| `expected-results.json` | pinned commit of the suite, the tests outside the profile, the tests that differ and the statement each one has to stop at |
| `browser_profile.py` | pytest plugin: makes the simulated repositories follow the profile and enforces that list |
| `test_browser_profile.py` | the plugin refuses an unexpected pass, a failure at another statement, an unknown test name and a changed number of tests |
| `requirements.txt` | hash-pinned Python dependencies |

The suite is not changed. By default it signs with ECDSA and RSA, which this client does
not accept, so it could not run before. The plugin sets the defaults of its repository
simulator to what the profile asks for: Ed25519, spec version 1.0.35, length and hash in
every metadata descriptor.

## What differs

**A timestamp or snapshot is stored only together with the files it leads to (11 tests).**
TUF 5.4.5 and 5.5.7 store each file as soon as it is verified. This client stores all three
after the last one is verified. In all eleven tests it refuses the refresh as expected; only
the files left behind are older. This is a deliberate departure from a MUST:

- It keeps the last verified chain usable. If the new timestamp were stored at once, a
  mirror that shows it and withholds its snapshot would leave files on disk that no longer
  belong together, and `verifyTrustedStateOffline()`, the start without a network, would
  refuse. Measured with both variants; the test is in
  `tests/tuf/tuf-refresh-scenarios.test.js`.
- It costs nothing against a hostile mirror. Such a mirror would gain only if the client
  forgot a newer timestamp, and it need not show that one in the first place.
- The price is with honest mirrors that disagree: after a timestamp whose snapshot was
  missing, an older chain that has not expired is still accepted.

A production client has to settle this again (ADR-009). A separate record of the newest
timestamp seen would satisfy both sides, at the price of one more file to keep consistent.

**A target with a SHA-512 value only (1 test).** The profile requires SHA-256.

## What it found (2026-12-26)

- A verified root was lost if a later step failed. The comparison with python-tuf had shown
  it the same day (`../differential/README.md`); the suite confirms it independently.
- The client requested the targets before it had judged the snapshot. Nothing wrong was
  accepted, but an unverified file decided what is fetched.
- Two kinds of signed root were refused: one with an empty signature, and one where a role
  has a threshold above its number of keys. A signed root is published for good and every
  client has to pass through it, so such a root would have locked this client out of all
  later ones, with no repair from the repository side. The first kind is common:
  `tuf-on-ci` writes `"sig": ""` for a signer who has not signed yet, and versions 12 and 13
  of the public Sigstore root contain it.

All three are fixed. With the client from before, seven tests of this list fail. More roots
of the second kind, which the suite does not have, are described in `../differential/README.md`.

## Run it

```sh
commit="$(jq -r .suite.commit spike/tuf-offline-metadata/conformance/expected-results.json)"
git clone https://github.com/theupdateframework/tuf-conformance /tmp/tuf-conformance
git -C /tmp/tuf-conformance checkout "$commit"
python -m pip install --require-hashes -r spike/tuf-offline-metadata/conformance/requirements.txt
sudo apt-get install faketime
repo="$PWD"; cd /tmp/tuf-conformance
export PYTHONPATH="$repo/spike/tuf-offline-metadata/conformance:$PWD"
python -m pytest -q -rx -p browser_profile tuf_conformance \
  --entrypoint "$(command -v node) $repo/spike/tuf-offline-metadata/client/tuf-client-cli.mjs"
```

`-k test_keys.py` runs a part. To move to a newer suite, change the commit in
`expected-results.json` and in the workflow, take over the versions of its `pyproject.toml`
with their hashes, and judge every new or changed test: the plugin stops if the number of
tests is not the expected one.
