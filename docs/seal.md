# `$seal` - authenticated encryption for tokens

`$auth.signSession` proves a token was not tampered with, but anyone holding
it can read the payload. Some values that leave the server must also stay
secret: a magic-link payload, an invitation, a signed download grant, an
encrypted cookie. `$seal` wraps AES-256-GCM for exactly that.

```ts
import { $seal } from 'rosetack/runtime';

const token = $seal.seal('download:42', { secret, aad: 'user:7' });
// ... later, on another request
const plain = $seal.unseal(token, { secret, aad: 'user:7' }); // 'download:42' or null
```

## Properties

| property | how |
|---|---|
| Confidentiality | AES-256-GCM with a 256-bit key derived from the secret (SHA-256). |
| Freshness of tokens | A random 96-bit nonce per seal, so the same plaintext never yields the same token twice. |
| Tamper-evidence | The GCM authentication tag; a modified ciphertext, tag or nonce fails to open. |
| Context binding | Optional `aad`: a token sealed for one purpose does not open under another. |
| Fail-closed | `unseal` returns `null` on a wrong secret, a tampered token or malformed input - never a partial plaintext. |

## The secret

Resolved like the session secret: `opts.secret` first, then the environment
(`$auth`'s resolution). Keep it in the deployment environment, never in the
repository.

## Runtime

`$seal` needs `node:crypto`. On an edge worker without it, `seal`/`unseal`
throw rather than silently falling back to an unauthenticated scheme - a
security primitive must never degrade quietly.

## Difference from `$auth`

| | `$auth.signSession` | `$seal` |
|---|---|---|
| proves integrity | yes | yes |
| hides the payload | **no** | yes |
| expires | yes (`exp`) | no - add your own timestamp in the payload |
| use | session cookies you want readable server-side | values a client must not read |

A session cookie is often fine signed: the server wants to read it. Seal a
value when it travels to a client that must not see inside.

## Tests

`tests/test-seal.ts` covers the round trip, nonce uniqueness, ciphertext and
tag tampering, the wrong secret, AAD binding, and malformed tokens.

## Sealed cookies

The common composition - a small server-readable-but-client-hidden value with
no session store - is a one-liner:

```ts
$sealCookie('prefs', { theme: 'dark' }, { secret, maxAge: 3600 });
// on a later request
const prefs = $unsealCookie<{ theme: string }>('prefs', request, { secret }); // or null
```

The value is JSON, sealed, and written `HttpOnly` with the same safe cookie
defaults as `$setCookie`. `$unsealCookie` returns `null` for a missing,
tampered or wrong-secret cookie.
