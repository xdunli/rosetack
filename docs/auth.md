# $auth - signed sessions

`$auth` is the server-side session helper built on HMAC-SHA256 and the existing
`$sessionCookie`. It signs a payload into `payload.sig`, binds an expiry, and
writes/reads it through an HttpOnly cookie. On the client it degrades to the
SSR-injected read-only snapshot plus `authRefresh()` navigation - no extra
request.

```ts
import { $auth } from 'rosetack/runtime';

// middleware or an api handler
const token = $auth.signSession({ user: 'Ada', role: 'admin' }, { ttlSeconds: 3600 });
$auth.login(res, { user: 'Ada' });
```

## Server API

`$auth` is an object (not a function) with these members:

| Member | Meaning |
|---|---|
| `$auth.signSession(payload, { secret?, ttlSeconds? })` | Sign `payload` into a `payload.sig` token with `exp = now + ttlSeconds` (default 24 h). |
| `$auth.verifySession<T>(token, { secret? })` | Verify the token: constant-time signature compare, then expiry. Returns the payload or `null` (tampered / expired / malformed). |
| `$auth.login(res, payload, opts?)` | Sign the session and `Set-Cookie` it (default name `session`, HttpOnly, SameSite=Lax, Path=/). |
| `$auth.logout(res, opts?)` | Clear the session cookie (`Max-Age=0`). |
| `$auth.user(request, { secret? })` | Read the cookie and verify it; `null` when absent or invalid. |
| `$auth.requireUser(request, { secret? })` | Return the payload, or throw `ActionError('Unauthorized', 401)`. |

## Secret resolution

The signing secret is resolved in this order:

1. explicit `{ secret }` argument;
2. `ROSETACK_AUTH_SECRET`;
3. in dev (`rosetack_DEV=1`) a temporary random key with a warning - all sessions are invalidated on restart;
4. otherwise a clear error: `set ROSETACK_AUTH_SECRET ...`.

Use the environment variable (never commit a secret) in production.

## Example

```rose
<script>
  import { $cookies, $sessionCookie, $auth } from 'rosetack/runtime';

  export async function handle(request: Request) {
    const user = $auth.user(request);
    if (!user) return new Response(null, { status: 302, headers: { location: '/sign' } });
    getContext().user = user;
  }
</script>
```

```ts
// api/login.rose
$auth.login(res, { user: 'Ada', role: 'admin' }, { ttlSeconds: 3600 });
return new Response(JSON.stringify({ ok: true }));
```

```ts
// api/logout.rose
$auth.logout(res);
return new Response(JSON.stringify({ ok: true }));
```

### Client

```ts
import { authUser, authRefresh } from 'rosetack/runtime';

const me = authUser();   // read-only snapshot injected by SSR, zero requests
await authRefresh();     // re-navigate so the SSR gate re-runs
```

## Threat model

- **Tampering**: HMAC-SHA256 over the exact payload bytes; any byte flip fails verification.
- **Replay within TTL**: bounded by `ttlSeconds`; short sessions for high-value actions.
- **Constant-time compare**: signature comparison never short-circuits on the first differing byte.
- **HttpOnly cookie**: the session value is never readable by client script (XSS can't steal it); CSRF still needs its own guard.
- **Not encrypted**: the payload is base64, not secret - don't put PII in it.

See `tests/test-auth.ts` for the tampering / expiry / 401 / missing-secret coverage.
