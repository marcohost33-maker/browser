import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';

// Deliberate import cycle: strict-json.js imports this module for its public byte
// ingress, and the core re-parses any raw metadata it is handed (see
// bindRawMetadata). Neither module touches the other's bindings during module
// evaluation, only at call time, so either may be the entry point.
import { parseTufMetadataBytes } from './strict-json.js';

export const POUF = Object.freeze({
  specVersion: '1.0.35',
  signatureScheme: 'ed25519',
  hashAlgorithm: 'sha256',
});

export const DEFAULT_LIMITS = Object.freeze({
  metadataBytes: 64 * 1024,
  targetBytes: 64 * 1024 * 1024,
  signatures: 32,
  rootKeys: 64,
  rootUpdates: 32,
  targetCount: 10_000,
  capabilities: 128,
  jsonDepth: 32,
  jsonNodes: 50_000,
  targetPathLength: 1_024,
  targetPathComponents: 64,
});

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HEX_64 = /^[0-9a-f]{64}$/;
// The specification asks for hex, not for a case; python-tuf reads both.
const ED25519_SIGNATURE = /^[0-9a-f]{128}$/i;
const TUF_UTC_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export class TufSpikeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'TufSpikeError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new TufSpikeError(code, message, details);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function boundedLimit(limits, name) {
  const value = limits?.[name] ?? DEFAULT_LIMITS[name];
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('INVALID_LIMIT', `${name} must be a positive safe integer`);
  }
  return value;
}

function assertStringWellFormed(value, label) {
  if (typeof value !== 'string') fail('INVALID_TYPE', `${label} must be a string`);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail('INVALID_UNICODE', `${label} contains a lone high surrogate`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail('INVALID_UNICODE', `${label} contains a lone low surrogate`);
    }
  }
}

function compareUnicodeCodePoints(left, right) {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();

  while (true) {
    const leftNext = leftIterator.next();
    const rightNext = rightIterator.next();
    if (leftNext.done || rightNext.done) {
      if (leftNext.done && rightNext.done) return 0;
      return leftNext.done ? -1 : 1;
    }

    const leftCodePoint = leftNext.value.codePointAt(0);
    const rightCodePoint = rightNext.value.codePointAt(0);
    if (leftCodePoint !== rightCodePoint) {
      return leftCodePoint < rightCodePoint ? -1 : 1;
    }
  }
}

/**
 * OLPC canonical JSON escapes `"` and `\` and nothing else: a line break stays one byte.
 * JSON.stringify() would write `\n`, and a file signed elsewhere would count as unsigned.
 */
const canonicalString = (value) => `"${value.replace(/["\\]/g, '\\$&')}"`;

function canonicalJsonValue(value, label, state, depth) {
  state.nodes += 1;
  if (state.nodes > state.maxNodes) {
    fail('JSON_NODE_LIMIT', `${label} exceeds the canonical JSON node limit`);
  }
  if (depth > state.maxDepth) {
    fail('JSON_DEPTH_LIMIT', `${label} exceeds the canonical JSON depth limit`);
  }

  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';

  if (typeof value === 'string') {
    assertStringWellFormed(value, label);
    return canonicalString(value);
  }

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      fail('INVALID_NUMBER', `${label} must be a finite safe integer`);
    }
    return String(value);
  }

  if (Array.isArray(value)) {
    if (state.active.has(value)) fail('CYCLIC_JSON', `${label} contains a cycle`);
    state.active.add(value);
    try {
      return `[${value.map((entry, index) => (
        canonicalJsonValue(entry, `${label}[${index}]`, state, depth + 1)
      )).join(',')}]`;
    } finally {
      state.active.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    fail('INVALID_TYPE', `${label} must contain only JSON values`);
  }
  if (state.active.has(value)) fail('CYCLIC_JSON', `${label} contains a cycle`);

  state.active.add(value);
  try {
    const keys = Object.keys(value);
    for (const key of keys) assertStringWellFormed(key, `${label} key`);
    keys.sort(compareUnicodeCodePoints);
    return `{${keys.map((key) => (
      `${canonicalString(key)}:${canonicalJsonValue(value[key], `${label}.${key}`, state, depth + 1)}`
    )).join(',')}}`;
  } finally {
    state.active.delete(value);
  }
}

/**
 * Deterministic JSON for the spike POUF.
 *
 * This is deliberately smaller than a general JSON canonicalization library:
 * finite safe integers only, plain objects only, Unicode code-point key order
 * matching the OLPC canonical JSON used by python-tuf/securesystemslib, and explicit
 * depth/node bounds. Raw JSON parsing and duplicate-key rejection remain
 * outside this spike.
 *
 * The result is made to be signed and hashed. With a control character in a string it is
 * no valid JSON, as OLPC defines it; it is never parsed.
 */
export function canonicalJson(value, label = '$', limits = DEFAULT_LIMITS) {
  return canonicalJsonValue(value, label, {
    active: new WeakSet(),
    maxDepth: boundedLimit(limits, 'jsonDepth'),
    maxNodes: boundedLimit(limits, 'jsonNodes'),
    nodes: 0,
  }, 0);
}

export function canonicalBytes(value, limits = DEFAULT_LIMITS) {
  return Buffer.from(canonicalJson(value, '$', limits), 'utf8');
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function keyIdFor(key, limits = DEFAULT_LIMITS) {
  return sha256(canonicalBytes(key, limits));
}

function metadataBytes(metadata, limits) {
  return canonicalBytes(metadata, limits);
}

function signedBytes(metadata, limits) {
  if (!isPlainObject(metadata) || !isPlainObject(metadata.signed)) {
    fail('INVALID_METADATA', 'metadata must contain a signed object');
  }
  return canonicalBytes(metadata.signed, limits);
}

function assertPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('INVALID_VERSION', `${label} must be a positive safe integer`);
  }
}

function assertValidTime(now) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    fail('INVALID_TIME', 'now must be a valid Date');
  }
}

function assertNotExpired(expires, fixedStartTime, roleName) {
  // Compared with an invalid time nothing would ever be expired.
  assertValidTime(fixedStartTime);
  assertStringWellFormed(expires, `${roleName}.expires`);
  if (!TUF_UTC_SECONDS.test(expires)) {
    fail('INVALID_EXPIRY', `${roleName} expiry must use YYYY-MM-DDTHH:MM:SSZ`);
  }

  const expiry = Date.parse(expires);
  if (!Number.isFinite(expiry)) fail('INVALID_EXPIRY', `${roleName} has an invalid expiry timestamp`);

  const canonical = new Date(expiry).toISOString().replace('.000Z', 'Z');
  if (expires !== canonical) {
    fail('INVALID_EXPIRY', `${roleName} expiry is not a canonical UTC timestamp`);
  }

  if (expiry <= fixedStartTime.getTime()) {
    fail('EXPIRED_METADATA', `${roleName} metadata is expired`, { role: roleName, expires });
  }
}

function assertRoleMetadata(metadata, expectedRole, fixedStartTime, { checkExpiry = true } = {}) {
  if (!isPlainObject(metadata) || !Array.isArray(metadata.signatures) || !isPlainObject(metadata.signed)) {
    fail('INVALID_METADATA', `${expectedRole} metadata has an invalid envelope`);
  }
  if (metadata.signed._type !== expectedRole) {
    fail('ROLE_MISMATCH', `expected ${expectedRole} metadata`);
  }
  if (metadata.signed.spec_version !== POUF.specVersion) {
    fail('SPEC_VERSION', `${expectedRole} must use TUF ${POUF.specVersion}`);
  }
  assertPositiveInteger(metadata.signed.version, `${expectedRole}.version`);
  if (checkExpiry) assertNotExpired(metadata.signed.expires, fixedStartTime, expectedRole);
}

function assertMetadataLimit(metadata, limits, roleName, rawBytes = undefined) {
  if (!isPlainObject(metadata) || !Array.isArray(metadata.signatures) || !isPlainObject(metadata.signed)) {
    fail('INVALID_METADATA', `${roleName} metadata has an invalid envelope`);
  }

  let bytes;
  if (rawBytes === undefined) {
    // Object-mode remains for deterministic research fixtures. A real ingress must
    // provide the exact downloaded bytes so descriptor length/hash checks bind the
    // file that was actually received, not a re-serialization.
    bytes = metadataBytes(metadata, limits);
  } else {
    if (!(Buffer.isBuffer(rawBytes) || rawBytes instanceof Uint8Array)) {
      fail('INVALID_RAW_METADATA', `${roleName} raw metadata must be Buffer or Uint8Array`);
    }
    // Check the view length before copying so an oversized input cannot force
    // a full-size allocation that the limit exists to prevent.
    if (rawBytes.byteLength > boundedLimit(limits, 'metadataBytes')) {
      fail('METADATA_TOO_LARGE', `${roleName} metadata exceeds the byte limit`, {
        role: roleName,
        actual: rawBytes.byteLength,
        limit: boundedLimit(limits, 'metadataBytes'),
      });
    }
    bytes = Buffer.from(rawBytes);
  }

  if (bytes.length > boundedLimit(limits, 'metadataBytes')) {
    fail('METADATA_TOO_LARGE', `${roleName} metadata exceeds the byte limit`, {
      role: roleName,
      actual: bytes.length,
      limit: boundedLimit(limits, 'metadataBytes'),
    });
  }
  if (metadata.signatures.length > boundedLimit(limits, 'signatures')) {
    fail('TOO_MANY_SIGNATURES', `${roleName} has too many signatures`);
  }
  return bytes;
}

function keyObjectFromRawEd25519(key) {
  if (!isPlainObject(key)
      || key.keytype !== POUF.signatureScheme
      || key.scheme !== POUF.signatureScheme
      || !isPlainObject(key.keyval)
      || typeof key.keyval.public !== 'string'
      || !HEX_64.test(key.keyval.public)) {
    fail('UNSUPPORTED_KEY', 'only raw Ed25519 public keys are accepted by this spike POUF');
  }

  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(key.keyval.public, 'hex')]),
    format: 'der',
    type: 'spki',
  });
}

function assertRootShape(rootSigned, limits) {
  if (!isPlainObject(rootSigned.keys) || !isPlainObject(rootSigned.roles)) {
    fail('INVALID_ROOT', 'root metadata must contain keys and roles objects');
  }

  const keyEntries = Object.entries(rootSigned.keys);
  if (keyEntries.length === 0 || keyEntries.length > boundedLimit(limits, 'rootKeys')) {
    fail('INVALID_ROOT', 'root key count is outside the accepted envelope');
  }

  for (const [keyId, key] of keyEntries) {
    if (!HEX_64.test(keyId)) fail('INVALID_KEYID', `root key id is not SHA-256 hex: ${keyId}`);
    keyObjectFromRawEd25519(key);
    if (keyIdFor(key, limits) !== keyId) {
      fail('KEYID_MISMATCH', `root key id does not match its canonical key object: ${keyId}`);
    }
  }

  for (const roleName of ['root', 'targets', 'snapshot', 'timestamp']) {
    const role = rootSigned.roles[roleName];
    if (!isPlainObject(role) || !Array.isArray(role.keyids)) {
      fail('INVALID_ROOT_ROLE', `root role ${roleName} is missing`);
    }
    assertPositiveInteger(role.threshold, `${roleName}.threshold`);
    const unique = new Set(role.keyids);
    if (unique.size !== role.keyids.length) {
      fail('DUPLICATE_ROLE_KEY', `${roleName} contains duplicate key ids`);
    }
    // Two mistakes are not refused here: a threshold above the key count, and a key id
    // that `keys` does not have. At worst nobody can sign for that role; its metadata is
    // then refused, and the next root can repair it. Refusing the root itself would lock
    // the client out of every later one.
  }
}

function verifyRoleSignatures(metadata, trustedRootSigned, roleName, limits) {
  const role = trustedRootSigned.roles[roleName];
  if (!role) fail('UNKNOWN_ROLE', `trusted root does not define role ${roleName}`);

  if (metadata.signatures.length > boundedLimit(limits, 'signatures')) {
    fail('TOO_MANY_SIGNATURES', `${roleName} has too many signatures`);
  }

  const message = signedBytes(metadata, limits);
  const seen = new Set();
  let valid = 0;

  for (const signature of metadata.signatures) {
    if (!isPlainObject(signature)
        || typeof signature.keyid !== 'string'
        || !Object.hasOwn(signature, 'sig')) {
      fail('INVALID_SIGNATURE', `${roleName} contains an entry that is no signature`);
    }
    if (seen.has(signature.keyid)) {
      fail('DUPLICATE_SIGNATURE', `${roleName} repeats signature key ${signature.keyid}`);
    }
    seen.add(signature.keyid);

    // What is no Ed25519 signature of this role is not counted, and refuses nothing: a
    // key of another type may have signed too, and tuf-on-ci publishes '' for a signer
    // who has not signed yet. If the threshold is met without it, the file is signed.
    if (!role.keyids.includes(signature.keyid)) continue;
    if (typeof signature.sig !== 'string' || !ED25519_SIGNATURE.test(signature.sig)) continue;
    if (!Object.hasOwn(trustedRootSigned.keys, signature.keyid)) continue;
    const key = trustedRootSigned.keys[signature.keyid];

    const ok = verifySignature(
      null,
      message,
      keyObjectFromRawEd25519(key),
      Buffer.from(signature.sig, 'hex'),
    );
    if (ok) valid += 1;
  }

  if (valid < role.threshold) {
    fail('SIGNATURE_THRESHOLD', `${roleName} signature threshold was not met`, {
      role: roleName,
      valid,
      threshold: role.threshold,
    });
  }
}

function sameRoleKeys(leftRoot, rightRoot, roleName) {
  const left = leftRoot.roles[roleName];
  const right = rightRoot.roles[roleName];
  if (!left || !right || left.threshold !== right.threshold) return false;
  const leftKeys = [...left.keyids].sort();
  const rightKeys = [...right.keyids].sort();
  return canonicalJson(leftKeys) === canonicalJson(rightKeys);
}

/**
 * One step of the root update (TUF 5.3.4 and 5.3.5): `candidate` is the next version and
 * signed by a threshold of the keys of `current` and of its own. Expiry is not checked,
 * it matters only for the last root (5.3.6, 5.3.10).
 */
export function verifyNextRoot(current, candidate, limits = DEFAULT_LIMITS) {
  assertMetadataLimit(candidate, limits, 'root');
  assertRoleMetadata(candidate, 'root', undefined, { checkExpiry: false });
  assertRootShape(candidate.signed, limits);

  if (candidate.signed.version !== current.signed.version + 1) {
    fail('ROOT_VERSION', 'root versions must advance exactly by one', {
      trusted: current.signed.version,
      candidate: candidate.signed.version,
    });
  }

  verifyRoleSignatures(candidate, current.signed, 'root', limits);
  verifyRoleSignatures(candidate, candidate.signed, 'root', limits);

  return {
    timestampKeysRotated: !sameRoleKeys(current.signed, candidate.signed, 'timestamp'),
    snapshotKeysRotated: !sameRoleKeys(current.signed, candidate.signed, 'snapshot'),
  };
}

/** The last root of an update must not have expired (5.3.10); it stays stored if it has. */
export function verifyFinalRoot(root, now) {
  assertNotExpired(root.signed.expires, now, 'root');
}

export function updateRootChain(trustedRoot, candidates, fixedStartTime, limits = DEFAULT_LIMITS) {
  if (!Array.isArray(candidates)) fail('INVALID_ROOT_CHAIN', 'root candidates must be an array');
  if (candidates.length > boundedLimit(limits, 'rootUpdates')) {
    fail('TOO_MANY_ROOT_UPDATES', 'root update chain exceeds the limit');
  }

  assertMetadataLimit(trustedRoot, limits, 'root');
  assertRoleMetadata(trustedRoot, 'root', fixedStartTime, { checkExpiry: false });
  assertRootShape(trustedRoot.signed, limits);

  let current = trustedRoot;
  let timestampKeysRotated = false;
  let snapshotKeysRotated = false;

  for (const candidate of candidates) {
    const step = verifyNextRoot(current, candidate, limits);
    timestampKeysRotated ||= step.timestampKeysRotated;
    snapshotKeysRotated ||= step.snapshotKeysRotated;
    current = candidate;
  }

  verifyFinalRoot(current, fixedStartTime);
  return { root: current, timestampKeysRotated, snapshotKeysRotated };
}

/**
 * Bootstrap check for a trusted root (TUF 1.0.35 section 5.2): a well-formed
 * root of this POUF, signed by a threshold of its OWN root keys. Expiry is not
 * checked: per 5.2 "the expiration of the trusted root metadata file does not
 * matter, because we will attempt to update it in the next step".
 */
export function verifyBootstrapRoot(root, limits = DEFAULT_LIMITS) {
  assertMetadataLimit(root, limits, 'root');
  assertRoleMetadata(root, 'root', undefined, { checkExpiry: false });
  assertRootShape(root.signed, limits);
  verifyRoleSignatures(root, root.signed, 'root', limits);
  return root;
}

/**
 * Check a RETAINED (already persisted) timestamp/snapshot against the trusted
 * root: envelope, role type, spec version and a signature threshold of that
 * role's keys in `trustedRoot`. Used to decide whether the file may still act as
 * a rollback floor (TUF 5.3.11). Expiry is not checked unless `now` is given: an
 * expired trusted file remains a valid rollback floor.
 */
export function verifyRetainedRoleMetadata(
  metadata,
  trustedRoot,
  roleName,
  limits = DEFAULT_LIMITS,
  { now } = {},
) {
  assertRoleMetadata(metadata, roleName, now, { checkExpiry: now !== undefined });
  verifyRoleSignatures(metadata, trustedRoot.signed, roleName, limits);
  return metadata;
}

/**
 * Check a RETAINED role file against the descriptor its trusted parent recorded:
 * exact bytes (length, SHA-256) and version, the same binding a fresh download
 * must meet (5.6.2/5.6.4). Signatures and expiry are checked where the file is
 * used, not here.
 */
export function verifyRetainedMetadataDescriptor(
  metadata,
  rawBytes,
  descriptor,
  label,
  limits = DEFAULT_LIMITS,
) {
  verifyMetadataDescriptor(metadata, descriptor, label, limits, rawBytes);
  if (metadata.signed?.version !== descriptor.version) {
    fail('METADATA_VERSION', `${label} version does not match its descriptor`);
  }
  return metadata;
}

function assertDigest(actual, expected, code, label) {
  if (typeof expected !== 'string' || !HEX_64.test(expected)) {
    fail('INVALID_HASH', `${label} has an invalid SHA-256 digest`);
  }
  const actualBytes = Buffer.from(actual, 'hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  if (!timingSafeEqual(actualBytes, expectedBytes)) {
    fail(code, `${label} SHA-256 mismatch`, { actual, expected });
  }
}

function assertMetadataDescriptor(descriptor, label) {
  if (!isPlainObject(descriptor)
      || !Number.isSafeInteger(descriptor.length)
      || descriptor.length < 0
      || !isPlainObject(descriptor.hashes)
      || typeof descriptor.hashes.sha256 !== 'string'
      || !Number.isSafeInteger(descriptor.version)
      || descriptor.version < 1) {
    fail('INVALID_META_DESCRIPTOR', `${label} descriptor is invalid`);
  }
}

function verifyMetadataDescriptor(metadata, descriptor, label, limits, rawBytes = undefined) {
  assertMetadataDescriptor(descriptor, label);

  // TUF metadata-file descriptors bind the file bytes, not a canonicalized
  // reconstruction of the envelope. Signature verification remains over the
  // canonical form of metadata.signed.
  const bytes = assertMetadataLimit(metadata, limits, label, rawBytes);
  if (bytes.length !== descriptor.length) {
    fail('METADATA_LENGTH', `${label} length mismatch`, {
      actual: bytes.length,
      expected: descriptor.length,
    });
  }
  assertDigest(sha256(bytes), descriptor.hashes.sha256, 'METADATA_HASH', label);
}

export function validateTargetPath(targetPath, limits = DEFAULT_LIMITS) {
  assertStringWellFormed(targetPath, 'target path');
  const components = targetPath.split('/');
  if (targetPath.length === 0
      || targetPath.length > boundedLimit(limits, 'targetPathLength')
      || components.length > boundedLimit(limits, 'targetPathComponents')
      || targetPath.startsWith('/')
      || targetPath.includes('\\')
      || targetPath.includes('\0')
      || components.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('INVALID_TARGET_PATH', `unsafe target path: ${targetPath}`);
  }
}

function normalizeCapabilities(value, limits) {
  if (!Array.isArray(value) || value.length > boundedLimit(limits, 'capabilities')) {
    fail('INVALID_CAPABILITIES', 'capabilities must be a bounded array');
  }
  const result = [];
  const seen = new Set();
  for (const capability of value) {
    assertStringWellFormed(capability, 'capability');
    if (!/^[a-z][a-z0-9_.:-]{0,127}$/.test(capability)) {
      fail('INVALID_CAPABILITIES', `invalid capability identifier: ${capability}`);
    }
    if (seen.has(capability)) fail('INVALID_CAPABILITIES', `duplicate capability: ${capability}`);
    seen.add(capability);
    result.push(capability);
  }
  return result.sort();
}

// Intrinsic TypedArray byteLength: an own `length`/`byteLength` property on the
// caller's view cannot misreport the size that the gate checks.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength',
).get;

/**
 * Verify target bytes against a signed descriptor and return a PRIVATE copy.
 *
 * The size gate runs before the copy, on the intrinsic length of the view;
 * length, hash and the return value then use only the copy. Callers must use
 * the returned buffer: it is exactly the bytes that were hashed, even if the
 * caller's buffer is shared or mutated afterwards.
 */
export function verifyTargetBytes(bytes, descriptor, limits = DEFAULT_LIMITS) {
  if (!(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)) {
    fail('INVALID_TARGET', 'target bytes must be Buffer or Uint8Array');
  }
  const byteLength = Reflect.apply(typedArrayByteLength, bytes, []);
  if (byteLength > boundedLimit(limits, 'targetBytes')) {
    fail('TARGET_TOO_LARGE', 'target exceeds the configured byte limit');
  }
  const targetBytes = Buffer.alloc(byteLength);
  targetBytes.set(bytes);
  if (!isPlainObject(descriptor)
      || !Number.isSafeInteger(descriptor.length)
      || descriptor.length < 0
      || !isPlainObject(descriptor.hashes)
      || typeof descriptor.hashes.sha256 !== 'string') {
    fail('INVALID_TARGET_DESCRIPTOR', 'target descriptor is invalid');
  }
  if (targetBytes.length !== descriptor.length) {
    fail('TARGET_LENGTH', 'target length mismatch', {
      actual: targetBytes.length,
      expected: descriptor.length,
    });
  }
  assertDigest(sha256(targetBytes), descriptor.hashes.sha256, 'TARGET_HASH', 'target');
  return targetBytes;
}

/**
 * Browser policy wrapper: reads `target.bytes` EXACTLY ONCE (an accessor cannot
 * serve different bytes to the hash and to the caller) and returns the private,
 * verified copy.
 */
function verifyTargetDescriptor(target, descriptor, limits) {
  if (!isPlainObject(descriptor?.custom)) {
    fail('INVALID_TARGET_DESCRIPTOR', 'Browser target descriptor requires custom policy');
  }
  return verifyTargetBytes(target.bytes, descriptor, limits);
}

function assertTimestampMetaMap(timestamp) {
  if (!isPlainObject(timestamp.signed.meta)) {
    fail('INVALID_TIMESTAMP', 'timestamp meta must be an object');
  }
  const metaPaths = Object.keys(timestamp.signed.meta);
  if (metaPaths.length !== 1 || metaPaths[0] !== 'snapshot.json') {
    fail('INVALID_TIMESTAMP_META', 'timestamp meta must describe exactly snapshot.json');
  }
  return timestamp.signed.meta;
}

function assertMetaMap(snapshot, limits) {
  if (!isPlainObject(snapshot.signed.meta)) fail('INVALID_SNAPSHOT', 'snapshot meta must be an object');
  const entries = Object.entries(snapshot.signed.meta);
  if (entries.length === 0 || entries.length > boundedLimit(limits, 'targetCount')) {
    fail('INVALID_SNAPSHOT', 'snapshot metadata count is outside the accepted envelope');
  }

  // Delegated targets are deliberately unsupported by the current POUF. Reject
  // extra metadata names instead of silently ignoring state that would acquire
  // security meaning once delegation traversal is implemented.
  if (entries.length !== 1 || entries[0][0] !== 'targets.json') {
    fail('UNSUPPORTED_SNAPSHOT_META', 'top-level-only POUF accepts exactly targets.json');
  }
  return snapshot.signed.meta;
}

const RAW_BOUND_ROLES = Object.freeze(['timestamp', 'snapshot', 'targets']);

function bindRawRole(supplied, rawBytes, label, limits) {
  if (!(Buffer.isBuffer(rawBytes) || rawBytes instanceof Uint8Array)) {
    fail('INVALID_RAW_METADATA', `${label} raw metadata must be Buffer or Uint8Array`);
  }
  const limit = boundedLimit(limits, 'metadataBytes');
  if (rawBytes.byteLength > limit) {
    fail('METADATA_TOO_LARGE', `${label} metadata exceeds the byte limit`, {
      role: label,
      actual: rawBytes.byteLength,
      limit,
    });
  }
  // One private copy is both parsed and later hashed, so the descriptor check
  // and every semantic check see the same bytes even if the caller's buffer is
  // shared or mutated afterwards.
  const bytes = Buffer.from(rawBytes);
  const parsed = parseTufMetadataBytes(bytes, limits, label);
  if (supplied !== undefined
      && canonicalJson(supplied, label, limits) !== canonicalJson(parsed, label, limits)) {
    fail('RAW_METADATA_MISMATCH', `${label} object does not match its raw metadata bytes`);
  }
  return { parsed, bytes };
}

/**
 * Couple every raw metadata file to the object that is actually verified.
 *
 * TUF 5.5.2/5.6.2 bind the snapshot/targets FILE via its hashes, and 5.5.3ff then
 * verify signatures, versions and expiry on "the new ... metadata file". Those
 * must be the same file: when raw bytes are supplied, the verified object is the
 * strict parse of exactly those bytes. A separately supplied object is accepted
 * only if it is canonically identical, otherwise it could satisfy the signature
 * checks while different bytes satisfy the hash (mix-and-match).
 */
function bindRawMetadata(bundle, limits) {
  const raw = bundle.rawMetadata;
  if (raw === undefined) return bundle;
  if (!isPlainObject(raw)) {
    fail('INVALID_RAW_METADATA', 'bundle.rawMetadata must be an object when provided');
  }

  const bound = { ...bundle, rawMetadata: {} };
  if (raw.roots !== undefined) {
    if (!Array.isArray(raw.roots)) {
      fail('INVALID_RAW_METADATA', 'raw root metadata must be an array');
    }
    if (raw.roots.length > boundedLimit(limits, 'rootUpdates')) {
      fail('TOO_MANY_ROOT_UPDATES', 'root update chain exceeds the limit');
    }
    if (bundle.roots !== undefined
        && (!Array.isArray(bundle.roots) || bundle.roots.length !== raw.roots.length)) {
      fail('INVALID_RAW_METADATA', 'raw root metadata must align one-to-one with root candidates');
    }
    const roots = [];
    const rootBytes = [];
    for (let index = 0; index < raw.roots.length; index += 1) {
      const { parsed, bytes } = bindRawRole(
        bundle.roots?.[index],
        raw.roots[index],
        `root[${index}]`,
        limits,
      );
      roots.push(parsed);
      rootBytes.push(bytes);
    }
    bound.roots = roots;
    bound.rawMetadata.roots = rootBytes;
  }

  for (const role of RAW_BOUND_ROLES) {
    if (raw[role] === undefined) continue;
    const { parsed, bytes } = bindRawRole(bundle[role], raw[role], role, limits);
    bound[role] = parsed;
    bound.rawMetadata[role] = bytes;
  }
  return bound;
}

function currentTrustedVersion(trustedState, roleName) {
  const value = trustedState.versions?.[roleName] ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail('INVALID_TRUSTED_STATE', `trusted ${roleName} version is invalid`);
  }
  return value;
}

function trustedSnapshotTargetVersion(trustedState) {
  const value = trustedState.snapshotMeta?.['targets.json']?.version ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    fail('INVALID_TRUSTED_STATE', 'trusted snapshot targets version is invalid');
  }
  return value;
}

/**
 * The three steps after the root: TUF 5.4, 5.5 and 5.6. Each makes every check the
 * specification asks for before the file is stored, and before anything it names is
 * requested. verifyTopLevelMetadata() runs them over a whole bundle, the stateful client
 * (client/client-core.mjs) one by one, so both apply the same rules.
 *
 * `root` is the trusted root, `metadata` the parsed file and `rawBytes` its bytes as
 * received. `trustedVersions` are the rollback floors; 0 is none.
 */
export function verifyNewTimestamp({ root, metadata, rawBytes, trustedVersions, now, limits = DEFAULT_LIMITS }) {
  assertMetadataLimit(metadata, limits, 'timestamp', rawBytes);
  assertRoleMetadata(metadata, 'timestamp', now, { checkExpiry: false });
  verifyRoleSignatures(metadata, root.signed, 'timestamp', limits);

  if (metadata.signed.version < trustedVersions.timestamp) {
    fail('TIMESTAMP_ROLLBACK', 'timestamp version rolled back');
  }
  if (metadata.signed.version === trustedVersions.timestamp && trustedVersions.timestamp !== 0) {
    return { status: 'no-update' };
  }

  assertNotExpired(metadata.signed.expires, now, 'timestamp');

  const snapshotDescriptor = assertTimestampMetaMap(metadata)['snapshot.json'];
  assertMetadataDescriptor(snapshotDescriptor, 'snapshot');
  if (snapshotDescriptor.version < trustedVersions.snapshot) {
    fail('SNAPSHOT_ROLLBACK', 'timestamp points to an older snapshot version');
  }
  return { status: 'metadata-verified', snapshotDescriptor };
}

/** `descriptor` is what the trusted timestamp says about the snapshot. */
export function verifyNewSnapshot({
  root, metadata, rawBytes, descriptor, trustedTargetsVersion, now, limits = DEFAULT_LIMITS,
}) {
  verifyMetadataDescriptor(metadata, descriptor, 'snapshot', limits, rawBytes);
  assertRoleMetadata(metadata, 'snapshot', now, { checkExpiry: false });
  verifyRoleSignatures(metadata, root.signed, 'snapshot', limits);
  if (metadata.signed.version !== descriptor.version) {
    fail('SNAPSHOT_VERSION', 'snapshot version does not match timestamp metadata');
  }

  assertNotExpired(metadata.signed.expires, now, 'snapshot');

  const snapshotMeta = assertMetaMap(metadata, limits);
  const targetsDescriptor = snapshotMeta['targets.json'];
  assertMetadataDescriptor(targetsDescriptor, 'targets');
  if (targetsDescriptor.version < trustedTargetsVersion) {
    fail('TARGETS_ROLLBACK', 'snapshot points to an older targets version');
  }
  return { snapshotMeta, targetsDescriptor };
}

/** `descriptor` is what the trusted snapshot says about the targets. */
export function verifyNewTargets({ root, metadata, rawBytes, descriptor, now, limits = DEFAULT_LIMITS }) {
  verifyMetadataDescriptor(metadata, descriptor, 'targets', limits, rawBytes);
  assertRoleMetadata(metadata, 'targets', now, { checkExpiry: false });
  verifyRoleSignatures(metadata, root.signed, 'targets', limits);
  if (metadata.signed.version !== descriptor.version) {
    fail('TARGETS_VERSION', 'targets version does not match snapshot metadata');
  }

  assertNotExpired(metadata.signed.expires, now, 'targets');

  if (!isPlainObject(metadata.signed.targets)) {
    fail('INVALID_TARGETS', 'targets metadata must contain a targets object');
  }
  const targetEntries = Object.keys(metadata.signed.targets);
  if (targetEntries.length > boundedLimit(limits, 'targetCount')) {
    fail('TOO_MANY_TARGETS', 'targets metadata exceeds the entry limit');
  }
  for (const entryPath of targetEntries) validateTargetPath(entryPath, limits);
}

/**
 * The rollback floors of a trusted state. For targets this is the version the trusted
 * snapshot recorded (5.5.5), or that of the file itself if it is higher.
 */
export function trustedRoleVersions(trustedState) {
  return {
    timestamp: currentTrustedVersion(trustedState, 'timestamp'),
    snapshot: currentTrustedVersion(trustedState, 'snapshot'),
    targets: Math.max(
      currentTrustedVersion(trustedState, 'targets'),
      trustedSnapshotTargetVersion(trustedState),
    ),
  };
}

/**
 * Verify a self-contained offline update bundle.
 *
 * This performs cryptographic and monotonicity checks in memory. Atomic durable
 * persistence is deliberately returned as a proposed next state and is not claimed
 * by this spike.
 */
export function verifyTopLevelMetadata({
  trustedState,
  bundle: inputBundle,
  now = new Date(),
  limits = DEFAULT_LIMITS,
}) {
  assertValidTime(now);
  if (!isPlainObject(trustedState) || !isPlainObject(inputBundle)) {
    fail('INVALID_INPUT', 'trusted state and bundle must be objects');
  }

  const bundle = bindRawMetadata(inputBundle, limits);
  const rawMetadata = bundle.rawMetadata;
  if (rawMetadata?.roots !== undefined) {
    if (!Array.isArray(rawMetadata.roots) || rawMetadata.roots.length !== (bundle.roots ?? []).length) {
      fail('INVALID_RAW_METADATA', 'raw root metadata must align one-to-one with root candidates');
    }
    for (let index = 0; index < rawMetadata.roots.length; index += 1) {
      assertMetadataLimit(bundle.roots[index], limits, 'root', rawMetadata.roots[index]);
    }
  }

  const rootUpdate = updateRootChain(trustedState.root, bundle.roots ?? [], now, limits);
  const trustedRoot = rootUpdate.root;

  // TUF 5.3.11: a timestamp/snapshot key rotation discards the trusted timestamp AND
  // snapshot; the targets rollback floor is the version that trusted snapshot recorded
  // (5.5.5), so it goes with it. Keeping the old targets version here would let a
  // compromised, fast-forwarded targets version block the recovery chain forever (#57,
  // python-tuf test_updater_key_rotations).
  const metadataRollbackStateReset = rootUpdate.timestampKeysRotated || rootUpdate.snapshotKeysRotated;
  const trustedVersions = trustedRoleVersions(trustedState);
  if (metadataRollbackStateReset) Object.assign(trustedVersions, { timestamp: 0, snapshot: 0, targets: 0 });

  const step = { root: trustedRoot, now, limits };
  const { status, snapshotDescriptor } = verifyNewTimestamp({
    ...step, metadata: bundle.timestamp, rawBytes: rawMetadata?.timestamp, trustedVersions,
  });
  if (status === 'no-update') {
    return {
      status,
      trustedState: {
        ...trustedState,
        root: trustedRoot,
      },
      rootUpdated: trustedRoot.signed.version !== trustedState.root.signed.version,
    };
  }
  const { snapshotMeta, targetsDescriptor } = verifyNewSnapshot({
    ...step,
    metadata: bundle.snapshot,
    rawBytes: rawMetadata?.snapshot,
    descriptor: snapshotDescriptor,
    trustedTargetsVersion: trustedVersions.targets,
  });
  verifyNewTargets({
    ...step, metadata: bundle.targets, rawBytes: rawMetadata?.targets, descriptor: targetsDescriptor,
  });

  return {
    status: 'metadata-verified',
    trustedRoot,
    timestampVersion: bundle.timestamp.signed.version,
    snapshotVersion: bundle.snapshot.signed.version,
    targetsVersion: bundle.targets.signed.version,
    snapshotMeta,
    targets: bundle.targets,
    metadataRollbackStateReset,
  };
}

/**
 * Verify a self-contained offline Browser update bundle.
 *
 * Generic top-level TUF verification is performed by verifyTopLevelMetadata().
 * Browser-specific application identity, target and capability policy is layered
 * on only after the generic metadata chain is accepted.
 */
export function verifyOfflineBundle({
  trustedState,
  bundle,
  targetPath,
  now = new Date(),
  approveCapabilityExpansion = () => false,
  limits = DEFAULT_LIMITS,
}) {
  validateTargetPath(targetPath, limits);

  const metadataResult = verifyTopLevelMetadata({
    trustedState,
    bundle,
    now,
    limits,
  });
  if (metadataResult.status === 'no-update') return metadataResult;

  // Use the metadata the core actually verified (raw-bound when raw bytes were
  // supplied), never the caller's independently supplied objects.
  const {
    trustedRoot,
    timestampVersion,
    snapshotVersion,
    targetsVersion,
    snapshotMeta,
    targets: verifiedTargets,
  } = metadataResult;

  const descriptor = verifiedTargets.signed.targets[targetPath];
  if (!descriptor) fail('TARGET_NOT_FOUND', `target is not authorized: ${targetPath}`);
  const suppliedTarget = bundle.target;
  if (!isPlainObject(suppliedTarget) || suppliedTarget.path !== targetPath) {
    fail('WRONG_TARGET', 'offline bundle target path does not match the requested target');
  }
  if (trustedState.app?.targetPath && trustedState.app.targetPath !== targetPath) {
    fail('TARGET_PATH_MISMATCH', 'target path does not match trusted application state');
  }
  // Single read + private copy: the bytes checked here are the bytes returned.
  const targetBytes = verifyTargetDescriptor(suppliedTarget, descriptor, limits);

  const appId = descriptor.custom.app_id;
  const appVersion = descriptor.custom.app_version;
  const capabilities = normalizeCapabilities(descriptor.custom.capabilities, limits);
  assertStringWellFormed(appId, 'app_id');
  assertPositiveInteger(appVersion, 'app_version');

  if (trustedState.app?.appId && appId !== trustedState.app.appId) {
    fail('APP_ID_MISMATCH', 'target app identity does not match trusted state');
  }

  const previousAppVersion = trustedState.app?.version ?? 0;
  if (!Number.isSafeInteger(previousAppVersion) || previousAppVersion < 0) {
    fail('INVALID_TRUSTED_STATE', 'trusted app version is invalid');
  }
  if (appVersion < previousAppVersion) {
    fail('APP_ROLLBACK', 'target app version rolled back');
  }

  const previousCapabilities = normalizeCapabilities(trustedState.app?.capabilities ?? [], limits);
  const previousDigest = trustedState.app?.digest;
  const digest = descriptor.hashes.sha256;
  if (appVersion === previousAppVersion) {
    const sameCapabilities = canonicalJson(capabilities) === canonicalJson(previousCapabilities);
    if ((previousDigest && digest !== previousDigest) || !sameCapabilities) {
      fail('APP_VERSION_REUSE', 'an app version was reused for different identity or capabilities');
    }
  }

  const expansion = capabilities.filter((capability) => !previousCapabilities.includes(capability));
  if (expansion.length > 0) {
    const approved = approveCapabilityExpansion({
      appId,
      fromVersion: previousAppVersion,
      toVersion: appVersion,
      previousCapabilities,
      capabilities,
      expansion,
    });
    if (approved !== true) {
      fail('CAPABILITY_ESCALATION', 'update expands capabilities without explicit approval', { expansion });
    }
  }

  const nextState = {
    root: trustedRoot,
    versions: {
      timestamp: timestampVersion,
      snapshot: snapshotVersion,
      targets: targetsVersion,
    },
    snapshotMeta,
    app: {
      appId,
      version: appVersion,
      capabilities,
      targetPath,
      digest,
    },
    decision: {
      verifiedAt: now.toISOString(),
      rootVersion: trustedRoot.signed.version,
      timestampVersion,
      snapshotVersion,
      targetsVersion,
      targetPath,
      targetDigest: digest,
    },
  };

  return {
    status: appVersion === previousAppVersion ? 'metadata-updated' : 'update-verified',
    target: targetBytes,
    nextState,
    persistenceRequired: true,
  };
}
