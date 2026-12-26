// Deterministic TUF metadata for the comparisons with python-tuf: keys derived from their
// name, roots, and complete timestamp/snapshot/targets chains. Used by generate-corpus.mjs
// (one decision per case) and generate-refresh-corpus.mjs (whole refreshes, one after
// the other).
import {
  createPrivateKey,
  createPublicKey,
  sign as signBytes,
} from 'node:crypto';

import {
  canonicalBytes,
  keyIdFor,
  POUF,
  sha256,
} from '../tuf-offline.js';

export const NOW = '2026-09-27T19:45:00.000Z';
export const FUTURE = '2027-09-27T19:45:00Z';
export const PAST = '2025-09-27T19:45:00Z';
export const TARGET_PATH = 'artifacts/demo.bin';
const ED25519_PKCS8_SEED_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex',
);
const KEY_NAMES = Object.freeze([
  'rootA',
  'rootB',
  'rootC',
  'timestampA',
  'timestampB',
  'snapshotA',
  'snapshotB',
  'targetsA',
]);

function deterministicKeyMaterial(name) {
  const seed = Buffer.from(
    sha256(`browser-tuf-differential-key:${name}`),
    'hex',
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_SEED_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({
    format: 'der',
    type: 'spki',
  });
  return {
    privateKey,
    public: publicDer.subarray(-32).toString('hex'),
  };
}

const MATERIAL = Object.freeze(Object.fromEntries(
  KEY_NAMES.map((name) => [name, deterministicKeyMaterial(name)]),
));

function tufKey(name) {
  return {
    keytype: 'ed25519',
    scheme: 'ed25519',
    keyval: { public: MATERIAL[name].public },
  };
}

export const KEYS = Object.freeze(Object.fromEntries(
  KEY_NAMES.map((name) => {
    const key = tufKey(name);
    return [name, {
      key,
      keyId: keyIdFor(key),
      privateKey: MATERIAL[name].privateKey,
    }];
  }),
));

export function signatureFor(signed, signerName) {
  return {
    keyid: KEYS[signerName].keyId,
    sig: signBytes(
      null,
      canonicalBytes(signed),
      KEYS[signerName].privateKey,
    ).toString('hex'),
  };
}

export function signedMetadata(signed, signerNames) {
  return {
    signatures: signerNames.map((name) => signatureFor(signed, name)),
    signed,
  };
}

export function resign(metadata, signerNames) {
  metadata.signatures = signerNames.map(
    (name) => signatureFor(metadata.signed, name),
  );
}

export function rawMetadata(metadata) {
  return Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
}

export function descriptor(rawBytes, version) {
  return {
    version,
    length: rawBytes.length,
    hashes: { sha256: sha256(rawBytes) },
  };
}

export function rootMetadata({
  version = 1,
  rootNames = ['rootA', 'rootB'],
  timestampName = 'timestampA',
  snapshotName = 'snapshotA',
  signerNames = rootNames,
  expires = FUTURE,
} = {}) {
  const names = [...new Set([
    ...rootNames,
    timestampName,
    snapshotName,
    'targetsA',
  ])];
  const keys = Object.fromEntries(
    names.map((name) => [KEYS[name].keyId, KEYS[name].key]),
  );
  return signedMetadata({
    _type: 'root',
    spec_version: POUF.specVersion,
    version,
    expires,
    consistent_snapshot: true,
    keys,
    roles: {
      root: {
        keyids: rootNames.map((name) => KEYS[name].keyId),
        threshold: 2,
      },
      timestamp: {
        keyids: [KEYS[timestampName].keyId],
        threshold: 1,
      },
      snapshot: {
        keyids: [KEYS[snapshotName].keyId],
        threshold: 1,
      },
      targets: {
        keyids: [KEYS.targetsA.keyId],
        threshold: 1,
      },
    },
  }, signerNames);
}

export function buildChain({
  timestampSigner = 'timestampA',
  snapshotSigner = 'snapshotA',
  targetsSigner = 'targetsA',
  timestampVersion = 2,
  snapshotVersion = 2,
  targetsVersion = 2,
  timestampExpires = FUTURE,
  snapshotExpires = FUTURE,
  targetsExpires = FUTURE,
  mutateTargets = () => {},
  mutateSnapshot = () => {},
  mutateTimestamp = () => {},
} = {}) {
  const targetBytes = Buffer.from('oracle-target-v2', 'utf8');
  const targets = signedMetadata({
    _type: 'targets',
    spec_version: POUF.specVersion,
    version: targetsVersion,
    expires: targetsExpires,
    targets: {
      [TARGET_PATH]: {
        length: targetBytes.length,
        hashes: { sha256: sha256(targetBytes) },
      },
    },
  }, [targetsSigner]);
  mutateTargets(targets);
  resign(targets, [targetsSigner]);
  const targetsRaw = rawMetadata(targets);

  const snapshot = signedMetadata({
    _type: 'snapshot',
    spec_version: POUF.specVersion,
    version: snapshotVersion,
    expires: snapshotExpires,
    meta: {
      'targets.json': descriptor(targetsRaw, targets.signed.version),
    },
  }, [snapshotSigner]);
  mutateSnapshot(snapshot);
  resign(snapshot, [snapshotSigner]);
  const snapshotRaw = rawMetadata(snapshot);

  const timestamp = signedMetadata({
    _type: 'timestamp',
    spec_version: POUF.specVersion,
    version: timestampVersion,
    expires: timestampExpires,
    meta: {
      'snapshot.json': descriptor(snapshotRaw, snapshot.signed.version),
    },
  }, [timestampSigner]);
  mutateTimestamp(timestamp);
  resign(timestamp, [timestampSigner]);
  const timestampRaw = rawMetadata(timestamp);

  return {
    objects: { timestamp, snapshot, targets },
    raw: { timestampRaw, snapshotRaw, targetsRaw },
  };
}

export function encode(bytes) {
  return Buffer.from(bytes).toString('base64');
}
