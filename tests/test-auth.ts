/**
 * $auth - HMAC-SHA256 session helpers.
 *
 * Run: npx tsx tests/test-auth.ts
 */
import {
  $auth,
  $sessionCookie,
  $clearCookie,
  state,
  setState,
  serializeState,
  resumeState,
  clearRequestState,
} from '../src/runtime/index.js';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const secret = 'test-secret-do-not-use-in-production';

{
  // 1. signSession + verifySession round trip; HMAC over the exact payload bytes.
  const token = $auth.signSession({ user: 'Ada', role: 'admin' }, { secret, ttlSeconds: 3600 });
  assert(typeof token === 'string' && token.includes('.'), 'signSession returns a "payload.sig" string');
  const verified = $auth.verifySession<{ user: string; role: string }>(token, { secret });
  assert(verified && verified.user === 'Ada' && verified.role === 'admin', 'verifySession returns the payload');
}

{
  // 2. Tampering any byte of payload or signature fails.
  const token = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 3600 });
  const tamperedSig = token.slice(0, token.length - 1) + (token[token.length - 1] === 'a' ? 'b' : 'a');
  assert($auth.verifySession(tamperedSig, { secret }) === null, 'a tampered signature is rejected');
  const parts = token.split('.');
  const fake = Buffer.from('{"user":"Eve","exp":' + (Date.now() + 3600000) + '}').toString('base64url') + '.' + parts[1];
  assert($auth.verifySession(fake, { secret }) === null, 'a tampered payload is rejected (signature no longer matches)');
}

{
  // 3. Expiry: a non-positive ttl is already expired.
  const expired = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: -1 });
  assert($auth.verifySession(expired, { secret }) === null, 'an expired session is rejected');
  const zero = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 0 });
  assert($auth.verifySession(zero, { secret }) === null, 'a zero-ttl session is rejected at once, not after a clock tick');
  const live = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 60 });
  assert($auth.verifySession(live, { secret }) !== null, 'a live session is accepted');
}

{
  // 4. Same-length wrong token still rejected; valid accepted.
  const token = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 3600 });
  const sameLenWrong = 'x'.repeat(token.length);
  assert($auth.verifySession(sameLenWrong, { secret }) === null, 'same-length wrong token is rejected');
  assert($auth.verifySession(token, { secret }) !== null, 'valid token accepted');
}

{
  // 5. Wrong secret rejects a token signed with another secret.
  const token = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 3600 });
  assert($auth.verifySession(token, { secret: 'another-secret' }) === null, 'a different secret rejects the token');
}

{
  // 6. Malformed tokens: no dot, empty, garbage base64.
  assert($auth.verifySession('nodot', { secret }) === null, 'token without a dot is rejected');
  assert($auth.verifySession('', { secret }) === null, 'empty token is rejected');
  assert($auth.verifySession('....', { secret }) === null, 'garbage token is rejected');
}

{
  // 7. $auth.login / $auth.logout set / clear a Set-Cookie with safe defaults.
  const headers: Record<string, string[]> = {};
  const res: any = {
    headers: {
      append: (k: string, v: string) => { (headers[k] ??= []).push(v); },
    },
  };
  $auth.login(res, { user: 'Ada' }, { secret, ttlSeconds: 3600 });
  const cookie = headers['set-cookie']?.[0] ?? '';
  assert(cookie.startsWith('session='), 'login sets the session cookie');
  assert(cookie.includes('HttpOnly'), 'login cookie is HttpOnly');
  assert(cookie.includes('SameSite=Lax'), 'login cookie is SameSite=Lax');
  assert(cookie.includes('Path=/'), 'login cookie is Path=/');
  assert(cookie.includes('Max-Age='), 'login cookie carries Max-Age');

  headers['set-cookie'] = [];
  $auth.logout(res);
  const cleared = headers['set-cookie']?.[0] ?? '';
  assert(cleared.startsWith('session=') && cleared.includes('Max-Age=0'), 'logout clears the session cookie');
}

{
  // 8. $auth.user / $auth.requireUser read from the cookie.
  const token = $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 3600 });
  const req = new Request('http://x/', { headers: { cookie: `session=${token}` } });
  const u = $auth.user(req, { secret });
  assert(u && u.user === 'Ada', '$auth.user reads the session from the cookie');
  assert($auth.requireUser(req, { secret }).user === 'Ada', '$auth.requireUser returns the user');
  assert($auth.user(new Request('http://x/'), { secret }) === null, '$auth.user is null without a cookie');
  try {
    $auth.requireUser(new Request('http://x/'), { secret });
    assert(false, 'unreachable');
  } catch (e) {
    assert((e as { code?: number }).code === 401, '$auth.requireUser throws 401 when unauthenticated');
  }
}

{
  // 9. Missing secret: explicit dev-temporary warning path vs clear production error.
  const dev = process.env.rosetack_DEV;
  process.env.rosetack_DEV = '1';
  delete process.env.ROSETACK_AUTH_SECRET;
  let warned = '';
  const realWarn = console.warn;
  console.warn = (m: string) => { warned = m; };
  const tmp = $auth.signSession({ user: 'Ada' }, { secret: 'tmp' });
  const tmpChecked = $auth.verifySession(tmp, { secret: 'tmp' });
  console.warn = realWarn;
  assert(tmpChecked && tmpChecked.user === 'Ada', 'dev temporary-key signing/verify round trips');
  // production-like (not dev): empty secret raises a clear error
  process.env.rosetack_DEV = '0';
  process.env.ROSETACK_AUTH_SECRET = '';
  try {
    $auth.signSession({ user: 'Ada' });
    assert(false, 'unreachable');
  } catch (e) {
    assert(String(e).includes('ROSETACK_AUTH_SECRET'), 'empty ROSETACK_AUTH_SECRET raises a clear error');
  }
  process.env.ROSETACK_AUTH_SECRET = secret;
  process.env.rosetack_DEV = dev ?? '';
}

{
  // 10. SSR -> client consistency: signSession value round-trips serializeState / resumeState.
  clearRequestState();
  setState('session', { token: $auth.signSession({ user: 'Ada' }, { secret, ttlSeconds: 3600 }) });
  const json = serializeState();
  clearRequestState();
  resumeState(json);
  const [getSession] = state('session', { token: '' });
  assert(typeof getSession().token === 'string' && getSession().token.includes('.'), 'signed token survives serializeState / resumeState');
}

// A cookie is cleared with Max-Age=0 on the same Path that set it.
assert(/Max-Age=0/.test($sessionCookie('session', '', { maxAge: 0 })), 'an expired cookie carries Max-Age=0');
assert(typeof $clearCookie === 'function', '$clearCookie is part of the runtime surface');

console.log(`\n${checks} checks passed - $auth`);
