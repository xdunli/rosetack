/**
 * Public types for `rosetack/pqc`.
 *
 * The envelope is deliberately serializable JSON: store the whole object and
 * keep the private key separate. `mode` records what produced the record, so
 * classic and post-quantum rows can coexist during a migration.
 */
export type PqcMode = 'classic' | 'hybrid' | 'pqc';
export type PqcKind = 'kem' | 'sign';
export type PqcKemAlgorithm = 'x25519' | 'x25519-ml-kem-768' | 'ml-kem-768';
export type PqcSignAlgorithm = 'ed25519' | 'ed25519-ml-dsa-65' | 'ml-dsa-65';
export type PqcAlgorithm = PqcKemAlgorithm | PqcSignAlgorithm;

export interface PqcKeyPair {
  kty: 'RTPQ';
  kind: PqcKind;
  mode: PqcMode;
  alg: PqcAlgorithm;
  kid: string;
  publicKey: string;
  secretKey?: string;
  createdAt: string;
}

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
  envelope: string;
  signature: string;
}

export interface PqcMigrationPlan {
  from: PqcMode;
  to: PqcMode;
  downgrade: boolean;
  steps: string[];
}

export interface PqcMigrationOptions {
  allowDowngrade?: boolean;
}

export declare const PQC_VERSION: 1;
export declare const PQC_MODES: readonly PqcMode[];

export declare function capabilities(): PqcCapabilities;
export declare function generateKeyPair(
  kind: PqcKind,
  mode?: PqcMode,
  options?: { createdAt?: string },
): PqcKeyPair;
export declare function publicKey(key: PqcKeyPair): PqcKeyPair;
export declare function parseKey(input: string | PqcKeyPair): PqcKeyPair;
export declare function serializeKey(key: PqcKeyPair, options?: { includeSecret?: boolean }): string;
export declare function seal(payload: string | Uint8Array, recipient: string | PqcKeyPair): PqcSealedEnvelope;
export declare function open(envelope: string | PqcSealedEnvelope, recipient: string | PqcKeyPair): Uint8Array;
export declare function sign(payload: string | Uint8Array, signer: string | PqcKeyPair): PqcSignature;
export declare function verify(
  payload: string | Uint8Array,
  signature: string | PqcSignature,
  signer: string | PqcKeyPair,
): boolean;
export declare function inspect(input: string | PqcEnvelope): PqcInspection;
export declare function migrationPlan(from: PqcMode, to: PqcMode): PqcMigrationPlan;
export declare function migrateSealed(
  envelope: string | PqcSealedEnvelope,
  fromPrivateKey: string | PqcKeyPair,
  toPublicKey: string | PqcKeyPair,
  options?: PqcMigrationOptions,
): PqcSealedEnvelope;
export declare function migrateSigned(
  payload: string | Uint8Array,
  signature: string | PqcSignature,
  fromPublicKey: string | PqcKeyPair,
  toPrivateKey: string | PqcKeyPair,
  options?: PqcMigrationOptions,
): PqcSignature;
export declare function fingerprint(key: string | PqcKeyPair): string;
