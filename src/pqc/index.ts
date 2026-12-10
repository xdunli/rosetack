/**
 * Rosetack post-quantum cryptography.
 *
 * Three migration modes, one envelope format:
 *
 *   classic  X25519 + Ed25519, for data that predates the migration
 *   hybrid   X25519 + ML-KEM-768 and Ed25519 + ML-DSA-65, safe to deploy first
 *   pqc      ML-KEM-768 + ML-DSA-65 only, for data created after the cut-over
 *
 * The sealed envelope is versioned and self-describing, so a reader can open
 * old and new records during a migration without guessing which key or mode
 * produced them. The KEM output is fed through HKDF-SHA256 and AES-256-GCM;
 * the header is authenticated as AAD. Signatures are detached and carry a
 * SHA-256 digest for cheap inspection, not as a replacement for verification.
 *
 * This module deliberately uses well-reviewed primitives from noble rather
 * than home-grown lattice arithmetic. The migration helpers only orchestrate
 * those primitives and never invent a new combiner.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import {
  combineSigners,
  ecSigner,
  expandSeedXof,
  ml_kem768_x25519,
} from '@noble/post-quantum/hybrid.js';
import { shake256 } from '@noble/hashes/sha3.js';

export const PQC_VERSION = 1 as const;

export const PQC_MODES = ['classic', 'hybrid', 'pqc'] as const;
export type PqcMode = (typeof PQC_MODES)[number];

export type PqcKind = 'kem' | 'sign';

export type PqcKemAlgorithm = 'x25519' | 'x25519-ml-kem-768' | 'ml-kem-768';
export type PqcSignAlgorithm = 'ed25519' | 'ed25519-ml-dsa-65' | 'ml-dsa-65';
export type PqcAlgorithm = PqcKemAlgorithm | PqcSignAlgorithm;

/** A serializable key record. `secretKey` is present only on private records. */
export interface PqcKeyPair {
  kty: 'RTPQ';
  kind: PqcKind;
  mode: PqcMode;
  alg: PqcAlgorithm;
  /** Stable fingerprint of the public key, used to select the right key. */
  kid: string;
  publicKey: string;
  secretKey?: string;
  createdAt: string;
}

/** A sealed payload. `kem` is the KEM ciphertext, `ct` the AES-GCM ciphertext. */
export interface PqcSealedEnvelope {
  v: 1;
  type: 'sealed';
  alg: PqcKemAlgorithm;
  mode: PqcMode;
  kid: string;
  kem: string;
  iv: string;
  ct: string;
  tag: string;
}

/** A detached signature. `digest` is SHA-256(payload), for inspection only. */
export interface PqcSignature {
  v: 1;
  type: 'signed';
  alg: PqcSignAlgorithm;
  mode: PqcMode;
  kid: string;
  digest: string;
  sig: string;
}

export type PqcEnvelope = PqcSealedEnvelope | PqcSignature;

export interface PqcInspection {
  type: 'sealed' | 'signed';
  v: 1;
  alg: PqcAlgorithm;
  mode: PqcMode;
  kid: string;
  bytes: number;
  digest?: string;
}

export interface PqcCapabilities {
  version: 1;
  modes: readonly PqcMode[];
  kem: Record<PqcMode, PqcKemAlgorithm>;
  sign: Record<PqcMode, PqcSignAlgorithm>;
  envelope: 'RTPQ sealed v1 (HKDF-SHA256 + AES-256-GCM)';
  signature: 'detached RTPQ signed v1';
}

export interface PqcMigrationPlan {
  from: PqcMode;
  to: PqcMode;
  downgrade: boolean;
  steps: string[];
}

export interface PqcMigrationOptions {
  /** A downgrade is refused unless this is explicitly true. */
  allowDowngrade?: boolean;
}

type KeyLike = string | PqcKeyPair;
type Payload = string | Uint8Array;

interface KemImpl {
  keygen(seed?: Uint8Array): { secretKey: Uint8Array; publicKey: Uint8Array };
  encapsulate(publicKey: Uint8Array, msg?: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array;
  getPublicKey(secretKey: Uint8Array): Uint8Array;
}

interface SignerImpl {
  keygen(seed?: Uint8Array): { secretKey: Uint8Array; publicKey: Uint8Array };
  sign(message: Uint8Array, secretKey: Uint8Array, opts?: any): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, opts?: any): boolean;
  getPublicKey(secretKey: Uint8Array): Uint8Array;
}

const KEM_ALG: Record<PqcMode, PqcKemAlgorithm> = {
  classic: 'x25519',
  hybrid: 'x25519-ml-kem-768',
  pqc: 'ml-kem-768',
};

const SIGN_ALG: Record<PqcMode, PqcSignAlgorithm> = {
  classic: 'ed25519',
  hybrid: 'ed25519-ml-dsa-65',
  pqc: 'ml-dsa-65',
};

const KEM_PUBLIC_BYTES: Record<PqcMode, number> = {
  classic: 32,
  hybrid: 1216,
  pqc: 1184,
};

const KEM_CIPHERTEXT_BYTES: Record<PqcMode, number> = {
  classic: 32,
  hybrid: 1120,
  pqc: 1088,
};

const SIGN_PUBLIC_BYTES: Record<PqcMode, number> = {
  classic: 32,
  hybrid: 1984,
  pqc: 1952,
};

const SIGN_BYTES: Record<PqcMode, number> = {
  classic: 64,
  hybrid: 3373,
  pqc: 3309,
};

const MODE_RANK: Record<PqcMode, number> = { classic: 0, hybrid: 1, pqc: 2 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertMode(value: unknown): asserts value is PqcMode {
  if (value !== 'classic' && value !== 'hybrid' && value !== 'pqc') {
    throw new Error(`pqc: unknown mode ${String(value)} (expected classic, hybrid or pqc)`);
  }
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function unb64(value: unknown, field: string, allowEmpty = false): Buffer {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error(`pqc: ${field} must be unpadded base64url`);
  }
  return Buffer.from(value, 'base64url');
}

function bytes(value: Payload): Buffer {
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

function sha256(value: Uint8Array | string): Buffer {
  return createHash('sha256').update(value).digest();
}

function rejectZero(value: Uint8Array, what: string): void {
  if (value.length === 0 || value.every((byte) => byte === 0)) throw new Error(`pqc: ${what} is empty or all-zero`);
}

function keyId(alg: PqcAlgorithm, publicKey: Uint8Array): string {
  return createHash('sha256').update(alg).update('\0').update(publicKey).digest('base64url').slice(0, 22);
}

const classicKem: KemImpl = {
  keygen: () => x25519.keygen(),
  encapsulate(publicKey) {
    if (publicKey.length !== 32) throw new Error('pqc: x25519 public key must be 32 bytes');
    const ephemeral = x25519.keygen();
    const shared = x25519.getSharedSecret(ephemeral.secretKey, publicKey);
    rejectZero(shared, 'x25519 shared secret');
    // X25519 returns a coordinate, not a uniform key. Hash it before HKDF.
    return { cipherText: ephemeral.publicKey, sharedSecret: sha256(shared) };
  },
  decapsulate(cipherText, secretKey) {
    if (cipherText.length !== 32) throw new Error('pqc: x25519 ciphertext must be 32 bytes');
    const shared = x25519.getSharedSecret(secretKey, cipherText);
    rejectZero(shared, 'x25519 shared secret');
    return sha256(shared);
  },
  getPublicKey: (secretKey) => x25519.getPublicKey(secretKey),
};

const hybridSigner = combineSigners(32, expandSeedXof(shake256), ecSigner(ed25519), ml_dsa65) as SignerImpl;

const KEM_IMPL: Record<PqcMode, KemImpl> = {
  classic: classicKem,
  hybrid: ml_kem768_x25519 as KemImpl,
  pqc: ml_kem768 as KemImpl,
};

const SIGN_IMPL: Record<PqcMode, SignerImpl> = {
  classic: ed25519 as SignerImpl,
  hybrid: hybridSigner,
  pqc: ml_dsa65 as SignerImpl,
};

/** Algorithms this build can actually run. */
export function capabilities(): PqcCapabilities {
  return {
    version: PQC_VERSION,
    modes: PQC_MODES,
    kem: { ...KEM_ALG },
    sign: { ...SIGN_ALG },
    envelope: 'RTPQ sealed v1 (HKDF-SHA256 + AES-256-GCM)',
    signature: 'detached RTPQ signed v1',
  };
}

function makeKey(
  kind: PqcKind,
  mode: PqcMode,
  material: { secretKey: Uint8Array; publicKey: Uint8Array },
  createdAt = new Date().toISOString(),
): PqcKeyPair {
  const alg = kind === 'kem' ? KEM_ALG[mode] : SIGN_ALG[mode];
  return {
    kty: 'RTPQ',
    kind,
    mode,
    alg,
    kid: keyId(alg, material.publicKey),
    publicKey: b64(material.publicKey),
    secretKey: b64(material.secretKey),
    createdAt,
  };
}

/** Generate a key pair. Defaults to hybrid, the safe first migration step. */
export function generateKeyPair(
  kind: PqcKind,
  mode: PqcMode = 'hybrid',
  options: { createdAt?: string } = {},
): PqcKeyPair {
  if (kind !== 'kem' && kind !== 'sign') throw new Error(`pqc: unknown key kind ${String(kind)}`);
  assertMode(mode);
  const impl = kind === 'kem' ? KEM_IMPL[mode] : SIGN_IMPL[mode];
  return makeKey(kind, mode, impl.keygen(), options.createdAt);
}

/** Remove the private half before publishing a key record. */
export function publicKey(key: PqcKeyPair): PqcKeyPair {
  const { secretKey: _secret, ...rest } = key;
  return rest;
}

function jsonKey(input: KeyLike): Record<string, unknown> {
  if (typeof input === 'string') {
    try {
      return JSON.parse(input) as Record<string, unknown>;
    } catch {
      throw new Error('pqc: key is not valid JSON');
    }
  }
  return input as unknown as Record<string, unknown>;
}

/** Validate and normalize a serialized key. Throws on a malformed or mismatched record. */
export function parseKey(input: KeyLike): PqcKeyPair {
  const raw = jsonKey(input);
  if (raw.kty !== 'RTPQ') throw new Error('pqc: key.kty must be RTPQ');
  if (raw.kind !== 'kem' && raw.kind !== 'sign') throw new Error('pqc: key.kind must be kem or sign');
  assertMode(raw.mode);
  const kind = raw.kind;
  const mode = raw.mode as PqcMode;
  const expected = (kind === 'kem' ? KEM_ALG[mode] : SIGN_ALG[mode]) as PqcAlgorithm;
  if (raw.alg !== expected) throw new Error(`pqc: key.alg must be ${expected} for ${kind}/${mode}`);
  if (typeof raw.kid !== 'string' || raw.kid.length === 0) throw new Error('pqc: key.kid is required');
  const pub = unb64(raw.publicKey, 'publicKey');
  const expectedPub = kind === 'kem' ? KEM_PUBLIC_BYTES[mode] : SIGN_PUBLIC_BYTES[mode];
  if (pub.length !== expectedPub) throw new Error(`pqc: ${kind}/${mode} public key must be ${expectedPub} bytes`);
  if (keyId(expected, pub) !== raw.kid) throw new Error('pqc: key.kid does not match the public key');

  const key: PqcKeyPair = {
    kty: 'RTPQ',
    kind,
    mode,
    alg: expected,
    kid: raw.kid,
    publicKey: raw.publicKey as string,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
  };
  if (raw.secretKey !== undefined) {
    const secret = unb64(raw.secretKey, 'secretKey');
    const derived = kind === 'kem' ? KEM_IMPL[mode].getPublicKey(secret) : SIGN_IMPL[mode].getPublicKey(secret);
    if (!Buffer.from(derived).equals(pub)) throw new Error('pqc: private key does not match the public key');
    key.secretKey = raw.secretKey as string;
  }
  return key;
}

/** Serialize a key record, optionally without its private half. */
export function serializeKey(key: PqcKeyPair, options: { includeSecret?: boolean } = {}): string {
  const normalized = parseKey(key);
  return JSON.stringify(options.includeSecret === false ? publicKey(normalized) : normalized, null, 2) + '\n';
}

function header(env: PqcSealedEnvelope): Buffer {
  return Buffer.from(JSON.stringify({
    v: env.v,
    type: env.type,
    alg: env.alg,
    mode: env.mode,
    kid: env.kid,
    kem: env.kem,
  }));
}

function deriveAesKey(shared: Uint8Array, aad: Buffer): Buffer {
  const salt = sha256(aad);
  return Buffer.from(hkdfSync('sha256', Buffer.from(shared), salt, Buffer.from('rosetack/pqc/v1/seal'), 32));
}

/** Encrypt a payload to a KEM public key. */
export function seal(payload: Payload, recipient: KeyLike): PqcSealedEnvelope {
  const key = parseKey(recipient);
  if (key.kind !== 'kem') throw new Error('pqc: seal needs a kem key');
  const { cipherText, sharedSecret } = KEM_IMPL[key.mode].encapsulate(unb64(key.publicKey, 'publicKey'));
  const base: PqcSealedEnvelope = {
    v: PQC_VERSION,
    type: 'sealed',
    alg: KEM_ALG[key.mode],
    mode: key.mode,
    kid: key.kid,
    kem: b64(cipherText),
    iv: '',
    ct: '',
    tag: '',
  };
  const aad = header(base);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveAesKey(sharedSecret, aad), iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(bytes(payload)), cipher.final()]);
  return {
    ...base,
    iv: b64(iv),
    ct: b64(ct),
    tag: b64(cipher.getAuthTag()),
  };
}

function parseSealed(input: string | PqcSealedEnvelope): PqcSealedEnvelope {
  let raw: unknown;
  try {
    raw = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    throw new Error('pqc: envelope is not valid JSON');
  }
  if (!isRecord(raw)) throw new Error('pqc: envelope must be an object');
  if (raw.v !== PQC_VERSION || raw.type !== 'sealed') throw new Error('pqc: not a RTPQ sealed v1 envelope');
  assertMode(raw.mode);
  const mode = raw.mode as PqcMode;
  const alg = KEM_ALG[mode];
  if (raw.alg !== alg) throw new Error(`pqc: envelope.alg must be ${alg} for ${mode}`);
  if (typeof raw.kid !== 'string' || raw.kid.length === 0) throw new Error('pqc: envelope.kid is required');
  const kem = unb64(raw.kem, 'kem');
  if (kem.length !== KEM_CIPHERTEXT_BYTES[mode]) {
    throw new Error(`pqc: ${mode} KEM ciphertext must be ${KEM_CIPHERTEXT_BYTES[mode]} bytes`);
  }
  const iv = unb64(raw.iv, 'iv');
  if (iv.length !== 12) throw new Error('pqc: envelope.iv must be 12 bytes');
  const tag = unb64(raw.tag, 'tag');
  if (tag.length !== 16) throw new Error('pqc: envelope.tag must be 16 bytes');
  return {
    v: 1,
    type: 'sealed',
    alg,
    mode,
    kid: raw.kid,
    kem: raw.kem as string,
    iv: raw.iv as string,
    ct: raw.ct as string,
    tag: raw.tag as string,
  };
}

/** Decrypt a sealed payload. Throws on a wrong key, wrong kid, or tampering. */
export function open(envelope: string | PqcSealedEnvelope, recipient: KeyLike): Buffer {
  const env = parseSealed(envelope);
  const key = parseKey(recipient);
  if (key.kind !== 'kem') throw new Error('pqc: open needs a kem key');
  if (key.secretKey === undefined) throw new Error('pqc: open needs a private key');
  if (key.mode !== env.mode || key.alg !== env.alg || key.kid !== env.kid) {
    throw new Error('pqc: envelope was sealed to a different key');
  }
  const shared = KEM_IMPL[env.mode].decapsulate(unb64(env.kem, 'kem'), unb64(key.secretKey, 'secretKey'));
  const aad = header(env);
  const decipher = createDecipheriv('aes-256-gcm', deriveAesKey(shared, aad), unb64(env.iv, 'iv'));
  decipher.setAAD(aad);
  decipher.setAuthTag(unb64(env.tag, 'tag'));
  try {
    return Buffer.concat([decipher.update(unb64(env.ct, 'ct', true)), decipher.final()]);
  } catch {
    throw new Error('pqc: envelope authentication failed');
  }
}

/** Sign a payload with a signing key. */
export function sign(payload: Payload, signer: KeyLike): PqcSignature {
  const key = parseKey(signer);
  if (key.kind !== 'sign') throw new Error('pqc: sign needs a sign key');
  if (key.secretKey === undefined) throw new Error('pqc: sign needs a private key');
  const message = bytes(payload);
  const signature = SIGN_IMPL[key.mode].sign(message, unb64(key.secretKey, 'secretKey'));
  if (signature.length !== SIGN_BYTES[key.mode]) throw new Error('pqc: signer returned an unexpected signature length');
  return {
    v: PQC_VERSION,
    type: 'signed',
    alg: SIGN_ALG[key.mode],
    mode: key.mode,
    kid: key.kid,
    digest: b64(sha256(message)),
    sig: b64(signature),
  };
}

function parseSignature(input: string | PqcSignature): PqcSignature {
  let raw: unknown;
  try {
    raw = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    throw new Error('pqc: signature is not valid JSON');
  }
  if (!isRecord(raw)) throw new Error('pqc: signature must be an object');
  if (raw.v !== PQC_VERSION || raw.type !== 'signed') throw new Error('pqc: not a RTPQ signed v1 signature');
  assertMode(raw.mode);
  const mode = raw.mode as PqcMode;
  const alg = SIGN_ALG[mode];
  if (raw.alg !== alg) throw new Error(`pqc: signature.alg must be ${alg} for ${mode}`);
  if (typeof raw.kid !== 'string' || raw.kid.length === 0) throw new Error('pqc: signature.kid is required');
  if (typeof raw.digest !== 'string' || raw.digest.length === 0) throw new Error('pqc: signature.digest is required');
  if (unb64(raw.digest, 'digest').length !== 32) throw new Error('pqc: signature.digest must be 32 bytes');
  const sig = unb64(raw.sig, 'sig');
  if (sig.length !== SIGN_BYTES[mode]) {
    throw new Error(`pqc: ${mode} signature must be ${SIGN_BYTES[mode]} bytes`);
  }
  return {
    v: 1,
    type: 'signed',
    alg,
    mode,
    kid: raw.kid,
    digest: raw.digest,
    sig: raw.sig as string,
  };
}

/** Verify a detached signature. Returns false for a bad or malformed signature; throws for an unusable key. */
export function verify(payload: Payload, signature: string | PqcSignature, signer: KeyLike): boolean {
  let sig: PqcSignature;
  try {
    sig = parseSignature(signature);
  } catch {
    return false;
  }
  const key = parseKey(signer);
  if (key.kind !== 'sign') throw new Error('pqc: verify needs a sign key');
  if (sig.mode !== key.mode || sig.alg !== key.alg || sig.kid !== key.kid) return false;
  const message = bytes(payload);
  if (!timingSafeEqual(sha256(message), unb64(sig.digest, 'digest'))) return false;
  try {
    return SIGN_IMPL[sig.mode].verify(unb64(sig.sig, 'sig'), message, unb64(key.publicKey, 'publicKey'));
  } catch {
    return false;
  }
}

/** Return metadata without decrypting or exposing payload bytes. */
export function inspect(input: string | PqcEnvelope): PqcInspection {
  let raw: unknown;
  try {
    raw = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    throw new Error('pqc: envelope is not valid JSON');
  }
  if (!isRecord(raw)) throw new Error('pqc: envelope must be an object');
  if (raw.v !== PQC_VERSION) throw new Error('pqc: unsupported envelope version');
  if (raw.type === 'sealed') {
    const env = parseSealed(raw as unknown as PqcSealedEnvelope);
    return {
      type: 'sealed',
      v: 1,
      alg: env.alg,
      mode: env.mode,
      kid: env.kid,
      bytes: unb64(env.kem, 'kem').length + unb64(env.iv, 'iv').length + unb64(env.ct, 'ct', true).length + unb64(env.tag, 'tag').length,
    };
  }
  if (raw.type === 'signed') {
    const sig = parseSignature(raw as unknown as PqcSignature);
    return {
      type: 'signed',
      v: 1,
      alg: sig.alg,
      mode: sig.mode,
      kid: sig.kid,
      bytes: unb64(sig.sig, 'sig').length,
      digest: sig.digest,
    };
  }
  throw new Error('pqc: unknown envelope type');
}

/** Describe a migration before running it. A downgrade is never silent. */
export function migrationPlan(from: PqcMode, to: PqcMode): PqcMigrationPlan {
  assertMode(from);
  assertMode(to);
  return {
    from,
    to,
    downgrade: MODE_RANK[to] < MODE_RANK[from],
    steps: from === to
      ? [`open ${from}`, `seal ${to}`]
      : [`open ${from}`, `seal ${to}`],
  };
}

/** Re-encrypt an existing envelope under a new KEM key. */
export function migrateSealed(
  envelope: string | PqcSealedEnvelope,
  fromPrivateKey: KeyLike,
  toPublicKey: KeyLike,
  options: PqcMigrationOptions = {},
): PqcSealedEnvelope {
  const env = parseSealed(envelope);
  const to = parseKey(toPublicKey);
  if (to.kind !== 'kem') throw new Error('pqc: migrate target must be a kem key');
  const plan = migrationPlan(env.mode, to.mode);
  if (plan.downgrade && options.allowDowngrade !== true) {
    throw new Error(`pqc: refusing ${env.mode} -> ${to.mode} downgrade (pass allowDowngrade to override)`);
  }
  return seal(open(env, fromPrivateKey), to);
}

/** Verify an old signature, then re-sign the same payload under a new key. */
export function migrateSigned(
  payload: Payload,
  signature: string | PqcSignature,
  fromPublicKey: KeyLike,
  toPrivateKey: KeyLike,
  options: PqcMigrationOptions = {},
): PqcSignature {
  if (!verify(payload, signature, fromPublicKey)) throw new Error('pqc: old signature is not valid');
  const to = parseKey(toPrivateKey);
  if (to.kind !== 'sign') throw new Error('pqc: migrate target must be a sign key');
  const plan = migrationPlan(parseSignature(signature).mode, to.mode);
  if (plan.downgrade && options.allowDowngrade !== true) {
    throw new Error(`pqc: refusing ${parseSignature(signature).mode} -> ${to.mode} downgrade (pass allowDowngrade to override)`);
  }
  return sign(payload, to);
}

/** Hex SHA-256 fingerprint of a public key, useful in logs and key inventories. */
export function fingerprint(key: KeyLike): string {
  const parsed = parseKey(key);
  return createHash('sha256').update(unb64(parsed.publicKey, 'publicKey')).digest('hex');
}
