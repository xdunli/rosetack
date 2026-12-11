/**
 * rosetack webpush - a zero-dependency Web Push sender (RFC 8291 payload
 * encryption + RFC 8292 VAPID).
 *
 *   import { webpush } from 'rosetack/webpush';
 *   webpush.sendNotification(
 *     subscription,              // { endpoint, keys: { p256dh, auth } } - what `$push.subscribe()` returned
 *     { title: 'Hello', body: 'From your server' },
 *     {                          // VAPID
 *       subject: 'mailto:you@example.com',   // or an https:// contact URL
 *       publicKey:  process.env.VAPID_PUBLIC_KEY!,   // base64url, uncompressed P-256 point (65 bytes)
 *       privateKey: process.env.VAPID_PRIVATE_KEY!,  // base64url, raw scalar (32 bytes)
 *     },
 *   );
 *
 * Send VAPID keys once:  `webpush.generateVAPIDKeys()`
 *
 * The payload is encrypted (aes128gcm, one record) with keys derived from an
 * ephemeral P-256 exchange + the subscription's `auth` secret, and the request
 * carries an `Authorization: vapid t=..., k=...` header signed with ES256.
 * No third-party dependency; Node's built-in WebCrypto does the AES/HMAC,
 * `@noble/curves` (already a rosetack dependency) does P-256, `@noble/hashes`
 * (already a rosetack dependency) does HMAC-SHA256 - no `web-push` package.
 */

import * as crypto from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

// ------------------------------------------------------------------ helpers

export function base64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export function base64urlEncode(bytes: Uint8Array | ArrayBuffer | string): string {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes as Uint8Array);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function utf8(s: string): Uint8Array { return new TextEncoder().encode(s); }

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array { return hmac(sha256, key, data); }

/** HKDF-SHA256 extract + expand (RFC 5869), one output block chain. */
function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const prk = hmacSha256(salt, ikm);
  const out = new Uint8Array(length);
  let t: Uint8Array = new Uint8Array(0);
  let at = 0;
  let counter = 1;
  while (at < length) {
    t = hmacSha256(prk, concat(t, info, Uint8Array.of(counter++)));
    out.set(t.slice(0, Math.min(t.length, length - at)), at);
    at += t.length;
  }
  return out;
}

async function aes128gcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.webcrypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt']);
  const encrypted = await crypto.webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer>, tagLength: 128 },
    k,
    plaintext as Uint8Array<ArrayBuffer>,
  );
  return new Uint8Array(encrypted);
}

async function aes128gcmDecrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.webcrypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['decrypt']);
  const decrypted = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer>, tagLength: 128 },
    k,
    ciphertext as Uint8Array<ArrayBuffer>,
  );
  return new Uint8Array(decrypted);
}

async function es256Sign(privateKeyRaw: Uint8Array, signingInput: string): Promise<string> {
  const pub = p256.getPublicKey(privateKeyRaw, false); // uncompressed SEC1
  // JWK import of a private scalar + its derived public point, ES256 pinned.
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: base64urlEncode(pub.slice(1, 33)),
    y: base64urlEncode(pub.slice(33, 65)),
    d: base64urlEncode(privateKeyRaw),
    ext: true,
  };
  const key = await crypto.webcrypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // P-1363 (raw r||s) output - JWS wants it as-is (it is already raw).
  const sig = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signingInput) as Uint8Array<ArrayBuffer>);
  return base64urlEncode(new Uint8Array(sig));
}

// ------------------------------------------------------------------ payload encryption (RFC 8291, aes128gcm, one record)

const AUTH_INFO = utf8('WebPush: info\0');
const RS = 4096;

export interface PushKeys { p256dh: string; auth: string }
export interface PushSubscriptionInput {
  endpoint: string;
  keys?: Partial<PushKeys> & Record<string, unknown>;
  expirationTime?: number | null;
}

/**
 * Encrypt `payload` for `subscription`. Returns the request body and headers.
 * (Exposed for testing; `sendNotification` uses it.)
 */
export async function encryptPayload(
  subscription: PushSubscriptionInput,
  payload: string | Uint8Array,
): Promise<{ body: Uint8Array; headers: Record<string, string> }> {
  const keys = subscription.keys ?? {};
  const p256dh = base64urlDecode(String(keys.p256dh ?? ''));
  const auth = base64urlDecode(String(keys.auth ?? ''));
  if (p256dh.length !== 65) throw new Error('webpush: subscription keys.p256dh must be an uncompressed P-256 point (65 bytes, base64url)');
  if (auth.length !== 16) throw new Error('webpush: subscription keys.auth must be 16 bytes (base64url)');
  if (!p256.utils.isValidPublicKey(p256dh)) throw new Error('webpush: subscription keys.p256dh is not a valid P-256 point');

  const ephemeralSecret = p256.utils.randomSecretKey();
  const ephemeralPublic = p256.getPublicKey(ephemeralSecret, false); // 65-byte uncompressed
  // RFC 8291 §3.3: ecdh_secret -> hkdf(auth, ua_public + as_public, "WebPush: info\0") -> ikm(32)
  const ecdhSecret = p256.getSharedSecret(ephemeralSecret, p256dh, false).slice(1); // drop the 0x04 prefix
  const info = concat(AUTH_INFO, p256dh, ephemeralPublic);
  const ikm = hkdf(auth, ecdhSecret, info, 32);

  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const cek = hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);

  const plaintext = concat(typeof payload === 'string' ? utf8(payload) : payload, Uint8Array.of(2)); // pad delimiter 0x02
  if (plaintext.length + 17 > RS) throw new Error(`webpush: payload too large (${plaintext.length - 1} bytes; max ~${RS - 18})`);
  const record = await aes128gcmEncrypt(cek, nonce, plaintext);

  // aes128gcm header: salt(16) || rs(4, big-endian) || idlen(1) || keyid(65) || record
  const header = new Uint8Array(16 + 4 + 1 + ephemeralPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RS, false);
  header[20] = ephemeralPublic.length;
  header.set(ephemeralPublic, 21);

  return { body: concat(header, record), headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' } };
}

/** Decrypt an aes128gcm Web Push body with the subscription's private key + auth secret. (Round-trip check; testing.) */
export async function decryptPayload(
  subscriptionPrivateKey: Uint8Array,
  subscription: PushSubscriptionInput,
  body: Uint8Array,
): Promise<Uint8Array> {
  const keys = subscription.keys ?? {};
  const auth = base64urlDecode(String(keys.auth ?? ''));
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const ephemeralPublic = body.slice(21, 21 + idlen);
  const uaPublic = base64urlDecode(String(keys.p256dh ?? ''));
  const ecdhSecret = p256.getSharedSecret(subscriptionPrivateKey, ephemeralPublic, false).slice(1);
  const info = concat(AUTH_INFO, uaPublic, ephemeralPublic);
  const ikm = hkdf(auth, ecdhSecret, info, 32);
  const cek = hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const record = body.slice(21 + idlen);
  const plaintext = await aes128gcmDecrypt(cek, nonce, record);
  // strip padding + the 0x02 delimiter
  let end = plaintext.length - 1;
  while (end >= 0 && plaintext[end] === 0) end--;
  return plaintext.slice(0, end); // the byte at `end` is the 0x02 pad delimiter
}

// ------------------------------------------------------------------ VAPID (RFC 8292)

export interface VapidConfig {
  /** Contact: `mailto:you@example.com` or an `https://` URL. */
  subject: string;
  /** base64url uncompressed P-256 public key (65 bytes). */
  publicKey: string;
  /** base64url raw P-256 private scalar (32 bytes). */
  privateKey: string;
}

/** Fresh VAPID keypair, base64url. `publicKey` goes to browsers (`$push.subscribe`); `privateKey` stays server-side. */
export function generateVAPIDKeys(): { publicKey: string; privateKey: string } {
  const secret = p256.utils.randomSecretKey();
  return { publicKey: base64urlEncode(p256.getPublicKey(secret, false)), privateKey: base64urlEncode(secret) };
}

/** `Authorization: vapid t=<jwt>, k=<publicKey>` for `endpoint`, 12h validity. */
export async function vapidAuthorization(endpoint: string, vapid: VapidConfig, expiresInSeconds = 12 * 60 * 60): Promise<string> {
  const audience = new URL(endpoint).origin;
  const header = base64urlEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = base64urlEncode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
    sub: vapid.subject,
  }));
  const signingInput = `${header}.${payload}`;
  const privateKey = base64urlDecode(vapid.privateKey);
  if (privateKey.length !== 32) throw new Error('webpush: VAPID privateKey must be a base64url raw P-256 scalar (32 bytes) - run webpush.generateVAPIDKeys()');
  const signature = await es256Sign(privateKey, signingInput);
  return `vapid t=${signingInput}.${signature}, k=${vapid.publicKey}`;
}

// ------------------------------------------------------------------ send

export interface SendNotificationOptions {
  /** VAPID keys + contact. Required for most push services. */
  vapid?: VapidConfig;
  /** Seconds the push service may hold the message (TTL header; default 2419200 = 4 weeks). */
  ttl?: number;
  /** `high` / `normal` / `low`. */
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  /** Opaque collapse key: a newer message replaces an undelivered one with the same topic. */
  topic?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Request timeout in ms (default 15000). */
  timeout?: number;
}

/**
 * Deliver `payload` (a JSON-serializable object, or raw string/bytes) to one
 * subscription. Resolves `{ statusCode }`; rejects on network error. A push
 * service answering 404/410 means the subscription is GONE - delete it.
 */
export async function sendNotification(
  subscription: PushSubscriptionInput,
  payload: string | Uint8Array | Record<string, unknown> | null,
  opts: SendNotificationOptions = {},
): Promise<{ statusCode: number; body: string }> {
  const body = payload === null || payload === undefined
    ? new Uint8Array(0)
    : typeof payload === 'string' || payload instanceof Uint8Array
      ? payload
      : JSON.stringify(payload);
  let contentHeaders: Record<string, string> = {};
  let requestBody: Uint8Array = new Uint8Array(0);
  if (body.length > 0) {
    const encrypted = await encryptPayload(subscription, body as Uint8Array);
    requestBody = encrypted.body;
    contentHeaders = encrypted.headers;
  }
  const headers: Record<string, string> = {
    TTL: String(opts.ttl ?? 2419200),
    Urgency: opts.urgency ?? 'normal',
    ...contentHeaders,
    ...(opts.topic ? { Topic: opts.topic } : {}),
    ...(opts.headers ?? {}),
  };
  if (opts.vapid) headers['Authorization'] = await vapidAuthorization(subscription.endpoint, opts.vapid);
  if (requestBody.length > 0) headers['Content-Length'] = String(requestBody.length);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout ?? 15000);
  try {
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers,
      body: requestBody.length ? requestBody as Uint8Array<ArrayBuffer> : undefined,
      signal: controller.signal,
    });
    const responseBody = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`webpush: push service answered ${res.status}${responseBody ? ` - ${responseBody.slice(0, 200)}` : ''}`) as Error & { statusCode?: number; body?: string };
      err.statusCode = res.status;
      err.body = responseBody;
      // A gone subscription (404/410) should be pruned; a non-fatal failure is just thrown.
      throw err;
    }
    return { statusCode: res.status, body: responseBody };
  } finally {
    clearTimeout(timer);
  }
}

export const webpush = { sendNotification, encryptPayload, generateVAPIDKeys, vapidAuthorization, base64urlEncode, base64urlDecode };
export default webpush;
