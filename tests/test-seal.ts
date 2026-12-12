/**
 * $seal - authenticated encryption for values that leave the server.
 *
 * A signed cookie proves integrity but not confidentiality: anyone holding it
 * reads the payload. $seal wraps AES-256-GCM, so a token is both opaque and
 * tamper-evident. This suite proves:
 *   1. seal/unseal round-trips a string (and unicode);
 *   2. the same plaintext seals to two different tokens (random nonce);
 *   3. a tampered token fails to open (returns null, never partial plaintext);
 *   4. the wrong secret fails, the right one succeeds;
 *   5. the AAD binds a token to its context (a token for one purpose does not
 *      open under another);
 *   6. a malformed token returns null instead of throwing.
 *
 * Run: npx tsx tests/test-seal.ts  (from the repo root)
 */
import { $seal } from '../src/runtime/index.ts';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

const secret = 'test-secret-0123456789abcdef';

// 1. round trip
{
  const token = $seal.seal('hello world', { secret });
  assert($seal.unseal(token, { secret }) === 'hello world', 'seal/unseal round-trips a string');
  const unicode = '你好，世界 🌹';
  assert($seal.unseal($seal.seal(unicode, { secret }), { secret }) === unicode, 'unicode survives the round trip');
}

// 2. random nonce: same plaintext, different tokens
{
  const a = $seal.seal('same', { secret });
  const b = $seal.seal('same', { secret });
  assert(a !== b, 'the same plaintext seals to two different tokens');
  assert($seal.unseal(a, { secret }) === 'same' && $seal.unseal(b, { secret }) === 'same', 'both tokens still open');
}

// 3. tampering
{
  const token = $seal.seal('secret payload', { secret });
  const parts = token.split('.');
  // flip a character in the ciphertext
  const ct = parts[2]!;
  const flipped = ct.slice(0, -1) + (ct.endsWith('A') ? 'B' : 'A');
  const tampered = parts[0] + '.' + parts[1] + '.' + flipped;
  assert($seal.unseal(tampered, { secret }) === null, 'a tampered ciphertext fails to open');
  // flip the tag
  const tag = parts[1]!;
  const badTag = parts[0] + '.' + (tag.slice(0, -1) + (tag.endsWith('A') ? 'B' : 'A')) + '.' + parts[2];
  assert($seal.unseal(badTag, { secret }) === null, 'a tampered tag fails to open');
}

// 4. wrong secret
{
  const token = $seal.seal('guarded', { secret });
  assert($seal.unseal(token, { secret: 'a-different-secret' }) === null, 'the wrong secret fails to open');
  assert($seal.unseal(token, { secret }) === 'guarded', 'the right secret opens it');
}

// 5. AAD binding
{
  const token = $seal.seal('download:42', { secret, aad: 'user:7' });
  assert($seal.unseal(token, { secret, aad: 'user:7' }) === 'download:42', 'the same AAD opens the token');
  assert($seal.unseal(token, { secret, aad: 'user:8' }) === null, 'a different AAD cannot open it');
  assert($seal.unseal(token, { secret }) === null, 'omitting the AAD cannot open it');
}

// 6. malformed input
{
  assert($seal.unseal('not-a-token', { secret }) === null, 'a malformed token returns null');
  assert($seal.unseal('a.b', { secret }) === null, 'a two-part token returns null');
  assert($seal.unseal('', { secret }) === null, 'an empty token returns null');
}

console.log(`\nAll $seal checks passed - ${checks} assertions.`);
