# PWA

RoseTack turns a web build into an installable Progressive Web App: a manifest,
a service worker with offline support, and Web Push helpers. Everything is
generated from one config block, and nothing is emitted on non-web targets.

## Configuration

In `rosetack.config.js`:

```js
export const pwa = {
  name: 'My App',
  shortName: 'MyApp',
  description: 'Offline-first notes',
  themeColor: '#0f172a',
  backgroundColor: '#ffffff',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
  display: 'standalone',   // fullscreen | standalone | minimal-ui | browser
  startUrl: '/',
  offline: true,           // false: no offline page, no navigation fallback
  register: true,          // false: do not register the service worker
};
```

`pwa: true` uses defaults (the project directory name as the app name). A bare
string icon (`icons: ['/icon.png']`) works too. The web-manifest spellings
`short_name`, `theme_color`, `background_color` and `start_url` are accepted as
aliases.

A project that already ships `public/manifest.webmanifest` (or
`public/manifest.json`) gets it passed through verbatim, and PWA output is
generated for it even without a `pwa` block. A `pwa` block wins over the
hand-written manifest.

## Build output

`rosetack build` writes:

| File | Contents |
|------|----------|
| `dist/manifest.webmanifest` | name, short_name, icons, display, start_url, theme/background color |
| `dist/sw.js` | the service worker (below) |
| `dist/offline.html` | the offline page |

Every document's `<head>` gains `<link rel="manifest">` and
`<meta name="theme-color">` (only when it does not already carry one). The
service-worker registration rides the app's own client bundle, so the strict
CSP hash covers it - an injected inline script would be blocked.

`pwa.register: false` still emits `sw.js` and the manifest but registers
nothing; `pwa.offline: false` drops the offline page and the navigation
fallback.

## Service worker

`sw.js` is generated per build:

- **Precache.** Every build artifact (documents, bundles, slices, styles,
  `public/` assets, the manifest, the offline page) is listed and cached on
  install.
- **Versioned cache.** The cache name is
  `rosetack-pwa-<sha256 of the listed artifacts' bytes>`, so any content change
  writes a new worker, re-precaches, and the old caches are deleted on
  activate. An unchanged build keeps the same version (and the same bytes).
- **Navigation fallback.** A navigation request is network-first, falls back to
  the cached document, and then to the offline page.
- **Stale-while-revalidate.** Precached and static assets answer from cache
  immediately and refresh in the background.
- Other requests are plain network with a cache rescue.

## Offline page

If the project has `src/pages/offline.rose`, it is rendered at build time and its
document becomes `dist/offline.html`. Without one, a small built-in offline page
is written. `pwa.offline: false` writes neither.

## Web Push

### Client

`$push` is part of the runtime (no extra script):

```js
const sub = await $push.subscribe({ vapidKey: VAPID_PUBLIC_KEY });
if (sub) await fetch('/api/subscribe', { method: 'POST', body: JSON.stringify(sub) });
```

| Member | Behaviour |
|--------|-----------|
| `$push.supported()` | whether the browser can receive push |
| `$push.permission()` | `'granted'`, `'denied'`, `'default'`, `'unsupported'` |
| `$push.request()` | ask for notification permission |
| `$push.subscribe({ vapidKey })` | subscribe; resolves `{ endpoint, expirationTime, keys: { p256dh, auth } }` or `null` |
| `$push.subscription()` | the current subscription or `null` |
| `$push.unsubscribe()` | drop the subscription (true when one was removed) |

`vapidKey` is an alias for `applicationServerKey` and also accepts raw bytes.
On the server every call is the honest empty answer. The service worker
receives push events and shows notifications.

### Server

`rosetack/webpush` sends the notifications, with no `web-push` dependency:

```js
import { webpush } from 'rosetack/webpush';

const vapid = {
  subject: 'mailto:you@example.com',
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
};
// once: webpush.generateVAPIDKeys() -> { publicKey, privateKey }

await webpush.sendNotification(subscription, { title: 'Hello', body: 'From the server' }, { vapid });
```

The import is zero-dependency: P-256 comes from `@noble/curves` and HMAC from
`@noble/hashes` (both already RoseTack dependencies), AES-GCM from Node's
WebCrypto. The payload is encrypted with the RFC 8291 `aes128gcm` scheme, the
request carries an RFC 8292 VAPID `Authorization` header signed with ES256, and
`sendNotification` rejects with `statusCode` on failure - a push service
answering `404`/`410` means the subscription is gone and should be deleted.
`ttl`, `urgency`, `topic`, `headers` and `timeout` are options.

If the project prefers the `web-push` package, `sendNotification` is the only
call to swap: it takes the subscription JSON `$push.subscribe()` returned.

## Testing

`npm run test:pwa` covers manifest generation and injection, version changes
with content, offline fallback, cache cleanup, web-only output, the kill
switches, `$push`, and a VAPID/aes128gcm round trip.
