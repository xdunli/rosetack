/**
 * Post-quantum envelope and migration gate.
 *
 * Run: npx tsx tests/test-pqc.ts
 *
 * The test is intentionally round-trip first: a seal/open that cannot recover
 * the plaintext is worse than no feature. It then proves the properties a
 * migration tool must not lose: a wrong key cannot open, a flipped tag cannot
 * open, a downgrade is refused unless asked for, and every mode can verify a
 * signature made in that mode.
 */
import {
  capabilities,
  fingerprint,
  generateKeyPair,
  inspect,
  migrateSealed,
  migrateSigned,
  migrationPlan,
  open,
  parseKey,
  publicKey,
  seal,
  serializeKey,
  sign,
  verify,
  type PqcMode,
  type PqcSealedEnvelope,
} from '../src/pqc/index.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function throws(fn: () => unknown, what: string): void {
  checks++;
  try {
    fn();
  } catch {
    console.log(`ok - ${what}`);
    return;
  }
  console.error(`FAIL: ${what}`);
  process.exit(1);
}

const modes: PqcMode[] = ['classic', 'hybrid', 'pqc'];
const payload = 'post-quantum migration survives the trip';
const fixed = { createdAt: '2026-12-04T00:00:00.000Z' };

for (const mode of modes) {
  const kem = generateKeyPair('kem', mode, fixed);
  const signer = generateKeyPair('sign', mode, fixed);
  assert(kem.mode === mode && kem.kind === 'kem', `${mode}: KEM key records its mode`);
  assert(signer.mode === mode && signer.kind === 'sign', `${mode}: sign key records its mode`);
  assert(/^[A-Za-z0-9_-]{22}$/.test(kem.kid), `${mode}: key id is a short stable fingerprint`);

  const publicKem = publicKey(kem);
  const publicSigner = publicKey(signer);
  assert(publicKem.secretKey === undefined, `${mode}: publicKey removes the KEM secret`);
  assert(publicSigner.secretKey === undefined, `${mode}: publicKey removes the signing secret`);
  assert(!serializeKey(kem, { includeSecret: false }).includes('secretKey'), `${mode}: public serialization has no secret`);

  const env = seal(payload, publicKem);
  assert(env.mode === mode, `${mode}: envelope records the mode`);
  assert(env.kid === kem.kid, `${mode}: envelope records the key id`);
  assert(open(env, kem).toString() === payload, `${mode}: seal/open round-trips`);
  const info = inspect(env);
  assert(info.type === 'sealed' && info.mode === mode, `${mode}: inspect reports sealed metadata`);
  assert(info.bytes > 0, `${mode}: inspect reports a ciphertext size`);

  const tampered: PqcSealedEnvelope = { ...env, tag: (env.tag[0] === 'A' ? 'B' : 'A') + env.tag.slice(1) };
  throws(() => open(tampered, kem), `${mode}: a flipped auth tag is rejected`);

  const wrongKem = generateKeyPair('kem', mode, fixed);
  throws(() => open(env, wrongKem), `${mode}: a different KEM key cannot open`);

  const sig = sign(Buffer.from(payload), signer);
  assert(sig.mode === mode, `${mode}: signature records the mode`);
  assert(verify(payload, sig, signer) === true, `${mode}: detached signature verifies with the public key`);
  assert(verify(payload + '!', sig, signer) === false, `${mode}: a changed payload fails verification`);
  assert(verify(payload, { ...sig, sig: (sig.sig[0] === 'A' ? 'B' : 'A') + sig.sig.slice(1) }, signer) === false, `${mode}: a flipped signature is rejected`);
  assert(verify(payload, { ...sig, digest: 'AA' }, signer) === false, `${mode}: a malformed digest fails closed`);
  assert(fingerprint(kem).length === 64, `${mode}: fingerprint is a full SHA-256 hex string`);
}

// A serialized public key is a real key record, not just a bag of fields.
const serialized = serializeKey(generateKeyPair('kem', 'hybrid', fixed), { includeSecret: false });
const parsed = parseKey(serialized);
assert(parsed.kind === 'kem' && parsed.mode === 'hybrid', 'a public key survives serialization');
throws(() => parseKey({ ...parsed, kid: 'AAAAAAAAAAAAAAAAAAAAAA' }), 'a tampered key id is rejected');

// Migration: decrypt the old envelope, re-encrypt under the new key, and keep
// going through two generations without losing the payload.
const classicKem = generateKeyPair('kem', 'classic', fixed);
const hybridKem = generateKeyPair('kem', 'hybrid', fixed);
const pqcKem = generateKeyPair('kem', 'pqc', fixed);
const classicEnvelope = seal(payload, classicKem);
const toHybrid = migrateSealed(classicEnvelope, classicKem, hybridKem);
assert(toHybrid.mode === 'hybrid' && toHybrid.kid === hybridKem.kid, 'classic envelope migrates to hybrid');
assert(open(toHybrid, hybridKem).toString() === payload, 'the migrated hybrid envelope still opens');
const toPqc = migrateSealed(toHybrid, hybridKem, pqcKem);
assert(toPqc.mode === 'pqc' && open(toPqc, pqcKem).toString() === payload, 'hybrid envelope migrates to pqc');
throws(() => migrateSealed(toPqc, pqcKem, classicKem), 'a downgrade is refused by default');
const downgraded = migrateSealed(toPqc, pqcKem, classicKem, { allowDowngrade: true });
assert(downgraded.mode === 'classic' && open(downgraded, classicKem).toString() === payload, 'an explicit downgrade works when asked for');
assert(migrationPlan('classic', 'pqc').downgrade === false, 'classic -> pqc is an upgrade');
assert(migrationPlan('pqc', 'classic').downgrade === true, 'pqc -> classic is a downgrade');

// Signatures migrate by verifying the old key first, then re-signing the exact bytes.
const classicSigner = generateKeyPair('sign', 'classic', fixed);
const hybridSigner = generateKeyPair('sign', 'hybrid', fixed);
const oldSig = sign(payload, classicSigner);
const newSig = migrateSigned(payload, oldSig, classicSigner, hybridSigner);
assert(newSig.mode === 'hybrid' && verify(payload, newSig, hybridSigner), 'a classic signature migrates to hybrid');
throws(() => migrateSigned(payload, { ...oldSig, sig: (oldSig.sig[0] === 'A' ? 'B' : 'A') + oldSig.sig.slice(1) }, classicSigner, hybridSigner), 'migration refuses an invalid old signature');

// The CLI is the deploy-script surface: prove the file flow, including the
// public-key export that makes an existing private key usable by a sealer.
const cliDir = mkdtempSync(join(tmpdir(), 'rosetack-pqc-'));
try {
  const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const run = (...args: string[]) => spawnSync(process.execPath, [tsx, 'src/cli/index.ts', 'pqc', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  const keyFile = join(cliDir, 'kem.json');
  const pubFile = join(cliDir, 'kem-pub.json');
  const msgFile = join(cliDir, 'msg.txt');
  const envFile = join(cliDir, 'env.json');
  const outFile = join(cliDir, 'out.txt');
  writeFileSync(msgFile, 'cli payload');
  const refused = run('keygen', '--kind', 'kem', '--public');
  assert(refused.status !== 0 && `${refused.stderr}${refused.stdout}`.includes('pqc pub'), 'CLI refuses keygen --public and points at pqc pub');
  assert(run('keygen', '--kind', 'kem', '--mode', 'pqc', '--out', keyFile).status === 0, 'CLI generates a PQ KEM key');
  assert(run('pub', '--key', keyFile, '--out', pubFile).status === 0, 'CLI exports the public key from a private key');
  assert(!readFileSync(pubFile, 'utf8').includes('secretKey'), 'CLI public export has no private half');
  assert(run('seal', '--key', pubFile, '--in', msgFile, '--out', envFile).status === 0, 'CLI seals a file');
  assert(run('open', '--key', keyFile, '--in', envFile, '--out', outFile).status === 0, 'CLI opens the sealed file');
  assert(readFileSync(outFile).toString() === 'cli payload', 'CLI round-trips the payload');
  const inspected = run('inspect', '--in', envFile);
  assert(inspected.status === 0 && JSON.parse(inspected.stdout).mode === 'pqc', 'CLI inspect reports the envelope mode');
} finally {
  cleanupTmp(cliDir, 'rosetack-pqc');
}

const caps = capabilities();
assert(caps.modes.length === 3 && caps.kem.pqc === 'ml-kem-768' && caps.sign.pqc === 'ml-dsa-65', 'capabilities names the FIPS algorithms');

console.log(`\n${checks} checks passed`);
