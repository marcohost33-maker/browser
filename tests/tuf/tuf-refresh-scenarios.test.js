// Whole refreshes one after the other: what the client keeps when one of them fails, and
// how it recovers after a key rotation. The workflow tuf-ed25519-differential runs the same
// scenarios through the Updater of python-tuf; here its answers are the expected ones.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  initClient, loadTrustedState, refreshClient, verifyTrustedStateOffline,
} from '../../spike/tuf-offline-metadata/client/client-core.mjs';
import { compareRefresh } from '../../spike/tuf-offline-metadata/differential/compare-refresh.mjs';
import {
  buildChain, NOW, PAST, rawMetadata, rootMetadata, signedMetadata, KEYS,
} from '../../spike/tuf-offline-metadata/differential/corpus-metadata.mjs';

const directory = fileURLToPath(new URL('../../spike/tuf-offline-metadata/differential/', import.meta.url));
const BASE = 'https://repository.test/metadata/';
const now = new Date(NOW);
let work;
let corpus;
let browser;
before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'browser-tuf-scenarios-'));
  const run = (script, ...args) => execFileSync(process.execPath, [path.join(directory, script), ...args], { stdio: 'ignore' });
  const [corpusPath, resultPath] = [path.join(work, 'corpus.json'), path.join(work, 'browser.json')];
  run('generate-refresh-corpus.mjs', corpusPath);
  run('browser-refresh-oracle.mjs', corpusPath, resultPath);
  corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
  browser = JSON.parse(readFileSync(resultPath, 'utf8'));
});
after(() => rmSync(work, { recursive: true, force: true }));

/** Results as python-tuf is expected to give them. */
const expectedPython = () => ({
  version: 'expected',
  results: corpus.scenarios.map(({ name, steps }) => ({
    name,
    steps: steps.map(({ expect, python_differs: differs }) => {
      const { decision, versions, python_error: reason } = differs ?? expect;
      return { decision, versions, error: decision === 'reject' ? { name: reason, category: 'repository' } : null };
    }),
  })),
});

test('every refresh scenario ends as the specification says', () => {
  const report = compareRefresh(corpus, browser, expectedPython());
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.differences, [
    'a-replayed-timestamp-without-a-valid-snapshot-is-no-floor, step 3',
    'rotated-snapshot-key-clears-a-forwarded-snapshot, step 2',
  ]);
  assert.ok(report.summary.scenarios >= 26);
});

test('the comparison fails for each kind of wrong or missing answer', () => {
  const change = (edit) => {
    const input = structuredClone({ corpus, browser, python: expectedPython() });
    const find = (results, name) => results.find((entry) => entry.name === name);
    edit(input, find);
    return compareRefresh(input.corpus, input.browser, input.python).failures.join('\n');
  };
  const refused = 'a-verified-root-survives-a-failed-refresh';
  const cases = [
    [({ browser: b }, find) => { find(b.results, refused).steps[2] = { decision: 'accept', versions: { root: 1, timestamp: 9, snapshot: 9, targets: 9 } }; }, /step 3: browser accepts \(no error\), expected reject/],
    [({ browser: b }, find) => { find(b.results, refused).steps[1].versions.root = 1; }, /step 2: browser keeps root version 1, expected 2/],
    [({ browser: b }, find) => { find(b.results, refused).steps[3].versions.targets = 2; }, /step 4: browser keeps targets version 2, expected 3/],
    [({ browser: b }, find) => { find(b.results, refused).steps[2].error.name = 'OTHER'; }, /rejects with OTHER, expected SIGNATURE_THRESHOLD/],
    [({ python: p }, find) => { find(p.results, refused).steps[2].error.category = 'oracle-fault'; }, /step 3: python failed by itself/],
    [({ python: p }, find) => { find(p.results, refused).steps.pop(); }, /step 4: python is missing/],
    [({ python: p }, find) => { find(p.results, refused).steps.push({}); }, /python reports more steps/],
    [({ browser: b }) => { b.results.push({ name: 'x', steps: [] }); }, /unknown scenario x/],
    [({ corpus: c }, find) => { delete find(c.scenarios, refused).control; }, /no control that both clients accept/],
    [({ corpus: c }, find) => { delete find(c.scenarios, refused).steps[2].expect.browser_code; }, /has no expected reason/],
    [({ corpus: c }, find) => { delete find(c.scenarios, refused).steps[1].expect.versions.root; }, /has no expected root version/],
    [({ corpus: c }) => { c.scenarios.push(c.scenarios[0]); }, /missing or repeated/],
    [({ python: p }, find) => {
      find(p.results, 'rotated-snapshot-key-clears-a-forwarded-snapshot').steps[1] = { decision: 'accept', versions: { root: 2, timestamp: 3, snapshot: 3, targets: 3 } };
    }, /python accepts \(no error\), expected reject/],
    [({ corpus: c }, find) => {
      const step = find(c.scenarios, 'rotated-snapshot-key-clears-a-forwarded-snapshot').steps[1];
      step.python_differs = step.expect;
    }, /the noted difference is none/],
  ];
  for (const [edit, expected] of cases) assert.match(change(edit), expected);
});

const mirror = (files) => async (url) => {
  const bytes = files[String(url).slice(BASE.length)];
  return bytes ? new Response(bytes) : new Response('', { status: 404 });
};
const chainFiles = ({ raw, objects }) => ({
  'timestamp.json': raw.timestampRaw,
  [`${objects.snapshot.signed.version}.snapshot.json`]: raw.snapshotRaw,
  [`${objects.targets.signed.version}.targets.json`]: raw.targetsRaw,
});
async function client(name, chain) {
  const source = path.join(work, 'root-1.json');
  writeFileSync(source, rawMetadata(rootMetadata()));
  const metadataDir = path.join(work, name);
  await initClient(metadataDir, source);
  const refresh = (files) => refreshClient({ metadataDir, metadataUrl: BASE, now, fetchImpl: mirror(files) });
  await refresh(chainFiles(chain));
  return { metadataDir, refresh };
}

test('after a failed refresh the start without a network depends on what the new root revoked', async () => {
  const other = await client('other-root-key', buildChain());
  const sameRoles = rawMetadata(rootMetadata({ version: 2, rootNames: ['rootB', 'rootC'], signerNames: ['rootA', 'rootB', 'rootC'] }));
  await assert.rejects(other.refresh({ '2.root.json': sameRoles }), { code: 'HTTP_STATUS' });
  await assert.doesNotReject(verifyTrustedStateOffline(other.metadataDir, { now }));

  const revoked = await client('timestamp-key', buildChain());
  const rotated = rawMetadata(rootMetadata({ version: 2, timestampName: 'timestampB' }));
  await assert.rejects(revoked.refresh({ '2.root.json': rotated }), { code: 'HTTP_STATUS' });
  // 5.3.11 deletes the files that the revoked key signed. Nothing is left to start from.
  await assert.rejects(verifyTrustedStateOffline(revoked.metadataDir, { now }), { code: 'PERSISTED_STATE_UNVERIFIED' });
});

/** Lets the client die right before the nth rename onto `name`. */
async function dieBeforeRename(name, count, run) {
  const { rename } = fsPromises;
  let seen = 0;
  fsPromises.rename = async (from, to) => {
    if (path.basename(to) === name) seen += 1;
    if (seen === count) throw new Error('simulated crash');
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(run(), /simulated crash/);
  } finally {
    fsPromises.rename = rename;
    syncBuiltinESMExports();
  }
}

test('a key added to the timestamp role resets the floors, also if the client dies around the new root', async () => {
  // The old timestamp still meets the new threshold, so only the marker can carry the reset.
  const signed = structuredClone(rootMetadata({ version: 2 }).signed);
  signed.keys[KEYS.timestampB.keyId] = KEYS.timestampB.key;
  signed.roles.timestamp.keyids.push(KEYS.timestampB.keyId);
  const files = { '2.root.json': rawMetadata(signedMetadata(signed, ['rootA', 'rootB'])), ...chainFiles(buildChain({ timestampVersion: 3 })) };
  const forwarded = buildChain({ timestampVersion: 1000 });

  for (const [name, dies] of [['rollback-reset.json', 1], ['root.json', 1], ['timestamp.json', 1]]) {
    const { metadataDir, refresh } = await client(`added-${name}`, forwarded);
    await dieBeforeRename(name, dies, () => refresh(files));
    const { trustedState } = await loadTrustedState(metadataDir);
    assert.equal(trustedState.versions.timestamp, trustedState.root.signed.version === 1 ? 1000 : 0, name);
    const result = await refresh(files);
    assert.deepEqual([result.status, result.trustedState.versions.timestamp], ['metadata-verified', 3], name);
  }
});

const rotatedTimestamp = (version, timestampName) => rawMetadata(rootMetadata({ version, timestampName }));

test('a second rotation does not take over the reset that a first one left pending', async () => {
  const { metadataDir, refresh } = await client('rotated-twice', buildChain({ timestampVersion: 1000 }));
  const first = { '2.root.json': rotatedTimestamp(2, 'timestampB') };
  await assert.rejects(refresh(first), { code: 'HTTP_STATUS' });
  // Back to the first key: the forwarded timestamp verifies again. If the client dies
  // before this root is down, only the marker of root 2 keeps the floor away.
  const second = { ...first, '3.root.json': rotatedTimestamp(3, 'timestampA'), ...chainFiles(buildChain({ timestampVersion: 3 })) };
  await dieBeforeRename('root.json', 1, () => refresh(second));
  assert.deepEqual(JSON.parse(readFileSync(path.join(metadataDir, 'rollback-reset.json'), 'utf8')), { root_version: 2 });
  const result = await refresh(second);
  assert.deepEqual([result.status, result.trustedState.versions.timestamp], ['metadata-verified', 3]);
});

test('a marker whose root never went down does not count for another root of that version', async () => {
  const { metadataDir, refresh } = await client('stale-marker', buildChain({ timestampVersion: 1000 }));
  await dieBeforeRename('root.json', 1, () => refresh({ '2.root.json': rotatedTimestamp(2, 'timestampB') }));
  assert.equal((await loadTrustedState(metadataDir)).trustedState.versions.timestamp, 1000);
  const withoutRotation = { '2.root.json': rawMetadata(rootMetadata({ version: 2 })), ...chainFiles(buildChain({ timestampVersion: 3 })) };
  await assert.rejects(refresh(withoutRotation), { code: 'TIMESTAMP_ROLLBACK' });
});

test('a root changed after it was stored does not pass as the one that was verified', async () => {
  const { metadataDir, refresh } = await client('changed-root', buildChain());
  // Valid too, but not the bytes of this refresh.
  const other = rawMetadata(rootMetadata({ version: 2, expires: '2031-01-01T00:00:00Z' }));
  const { rename } = fsPromises;
  fsPromises.rename = async (from, to) => {
    await rename(from, to);
    if (path.basename(to) === 'targets.json') writeFileSync(path.join(metadataDir, 'root.json'), other, { mode: 0o600 });
  };
  syncBuiltinESMExports();
  try {
    const files = { '2.root.json': rawMetadata(rootMetadata({ version: 2 })), ...chainFiles(buildChain({ timestampVersion: 3 })) };
    await assert.rejects(refresh(files), { code: 'PERSISTED_STATE_UNVERIFIED', message: /root\.json/ });
  } finally {
    fsPromises.rename = rename;
    syncBuiltinESMExports();
  }
});

test('nothing is requested that only an unverified file named', async () => {
  const metadataDir = path.join(work, 'requests');
  writeFileSync(path.join(work, 'root-1.json'), rawMetadata(rootMetadata()));
  await initClient(metadataDir, path.join(work, 'root-1.json'));
  const requests = async (files, code) => {
    const seen = [];
    const serve = mirror(files);
    await assert.rejects(refreshClient({
      metadataDir,
      metadataUrl: BASE,
      now,
      fetchImpl: (url) => { seen.push(String(url).slice(BASE.length)); return serve(url); },
    }), { code });
    return seen;
  };
  assert.deepEqual(
    await requests(chainFiles(buildChain({ timestampSigner: 'timestampB' })), 'SIGNATURE_THRESHOLD'),
    ['2.root.json', 'timestamp.json'],
  );
  assert.deepEqual(
    await requests(chainFiles(buildChain({ snapshotSigner: 'snapshotB' })), 'SIGNATURE_THRESHOLD'),
    ['2.root.json', 'timestamp.json', '2.snapshot.json'],
  );
  assert.deepEqual(
    await requests({ '2.root.json': rawMetadata(rootMetadata({ version: 2, expires: PAST })), ...chainFiles(buildChain()) }, 'EXPIRED_METADATA'),
    ['2.root.json', '3.root.json'],
  );
});

test('the snapshot floor is what the trusted timestamp says, also while its snapshot is missing', async () => {
  const { metadataDir, refresh } = await client('snapshot-floor', buildChain());
  await dieBeforeRename('snapshot.json', 1, () => refresh(chainFiles(buildChain({ timestampVersion: 5, snapshotVersion: 5 }))));
  assert.equal((await loadTrustedState(metadataDir)).trustedState.versions.snapshot, 5);
  await assert.rejects(refresh(chainFiles(buildChain({ timestampVersion: 6, snapshotVersion: 4 }))), { code: 'SNAPSHOT_ROLLBACK' });
  assert.equal((await refresh(chainFiles(buildChain({ timestampVersion: 6, snapshotVersion: 5 })))).status, 'metadata-verified');
});

test('a mirror that withholds a snapshot does not take away the chain the client has', async () => {
  // The reason for not storing a timestamp at once (TUF 5.4.5), see refreshClient().
  const { metadataDir, refresh } = await client('withheld-snapshot', buildChain());
  const next = chainFiles(buildChain({ timestampVersion: 3, snapshotVersion: 3, targetsVersion: 3 }));
  await assert.rejects(refresh({ 'timestamp.json': next['timestamp.json'] }), { code: 'HTTP_STATUS' });
  await assert.doesNotReject(verifyTrustedStateOffline(metadataDir, { now }));
  await assert.rejects(refresh({ ...next, '3.targets.json': undefined }), { code: 'HTTP_STATUS' });
  await assert.doesNotReject(verifyTrustedStateOffline(metadataDir, { now }));
  assert.equal((await refresh(next)).trustedState.versions.timestamp, 3);
});

test('a reset without a marker, as an earlier version left it, also survives a crash', async () => {
  const { metadataDir, refresh } = await client('reset-without-marker', buildChain({ snapshotVersion: 1000 }));
  const rotated = { '2.root.json': rawMetadata(rootMetadata({ version: 2, timestampName: 'timestampB' })) };
  await assert.rejects(refresh(rotated), { code: 'HTTP_STATUS' });
  rmSync(path.join(metadataDir, 'rollback-reset.json'));
  const honest = { ...rotated, ...chainFiles(buildChain({ timestampVersion: 3, snapshotVersion: 3, timestampSigner: 'timestampB' })) };
  // Now the timestamp is the new one and the fast-forwarded snapshot is still there.
  await dieBeforeRename('snapshot.json', 1, () => refresh(honest));
  let next;
  await assert.doesNotReject(async () => { next = await refresh(honest); }, 'the fast-forwarded snapshot is a floor again');
  assert.equal(next.trustedState.versions.snapshot, 3);
});

test('with an invalid clock a refresh stops before it asks for a timestamp', async () => {
  const { metadataDir } = await client('clock', buildChain());
  const seen = [];
  const serve = mirror(chainFiles(buildChain({ timestampVersion: 3 })));
  await assert.rejects(refreshClient({
    metadataDir,
    metadataUrl: BASE,
    now: new Date(Number.NaN),
    fetchImpl: (url) => { seen.push(String(url).slice(BASE.length)); return serve(url); },
  }), { code: 'INVALID_TIME' });
  assert.deepEqual(seen, ['2.root.json']);
});

test('a refresh says whether it stored a new root and reset the floors', async () => {
  const { refresh } = await client('report', buildChain());
  const outcome = ({ rootUpdated, metadataRollbackStateReset, writes }) => [rootUpdated, metadataRollbackStateReset, writes.length > 0];
  const rotated = { '2.root.json': rawMetadata(rootMetadata({ version: 2, timestampName: 'timestampB' })), ...chainFiles(buildChain({ timestampVersion: 3, timestampSigner: 'timestampB' })) };
  assert.deepEqual(outcome(await refresh(rotated)), [true, true, true]);
  assert.deepEqual(outcome(await refresh(rotated)), [false, false, false]);
});
