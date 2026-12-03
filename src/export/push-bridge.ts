/**
 * rosetack - the push skeleton.
 *
 *  A push
 * token is a CREDENTIAL: the framework cannot mint one (that needs the
 * push service's keys and the app's own registration), but it can ship the
 * whole SKELETON around it:
 *
 *   1. `www/rosetack-push.js` - the Web Push flow the WebView ships:
 *      - `subscribe(vapidKey)` asks the browser's PushManager for a
 *        subscription and returns its ENDPOINT (the token the push
 *        service will post to) - the app reports it to its own server;
 *      - `permission()` reads the notification permission the browser
 *        already asked for;
 *      - a `message` event carries the payload the service worker
 *        received, and `rosetack:push` re-raises it for the page.
 *   2. The service worker registration the shell does: the push events
 *      land in `sw.js`, which forwards them to the open pages.
 *
 * The token is REPORTED, never stored here: the app owns the credential
 * and the server that sends it. A browser without PushManager (or a page
 * not served over https) answers null - the honest empty answer.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { injectBridgeHtml, insertBeforeHeadClose } from './html-walk.js';

export const PUSH_BRIDGE_FILE = 'rosetack-push.js';
export const PUSH_SW_FILE = 'rosetack-sw-push.js';
const PUSH_BRIDGE_TAG = `<script src="/${PUSH_BRIDGE_FILE}" defer></script>`;

function pushBridgeScript(): string {
  return `(function () {
  'use strict';
  var SW_URL = '/${PUSH_SW_FILE}';

  function urlB64ToUint8Array(base64) {
    var padding = '='.repeat((4 - base64.length % 4) % 4);
    var raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  // The service worker registration: the push events need one. When an offline
  // worker already owns the root scope, reuse (and update) that registration -
  // registering rosetack-sw-push.js at the same scope would replace it and
  // silently remove the offline navigation cache.
  function registerWorker() {
    if (!('serviceWorker' in navigator)) return Promise.resolve(null);
    var fallback = function () { return navigator.serviceWorker.register(SW_URL).then(function (reg) { return reg; }).catch(function () { return null; }); };
    return navigator.serviceWorker.getRegistration('/').then(function (reg) {
      var active = reg && reg.active;
      if (!active || !active.scriptURL || !/\/rosetack-sw(?:-push)?\.js$/.test(active.scriptURL)) return fallback();
      return navigator.serviceWorker.register(active.scriptURL, { scope: '/' }).catch(function () { return reg; });
    }).catch(fallback);
  }

  window.__rosetackPush = {
    // The permission the browser already holds: 'granted' / 'denied' /
    // 'default' (never asked).
    permission: function () {
      try {
        if (typeof Notification === 'undefined') return 'denied';
        return Notification.permission;
      } catch (e) { return 'denied'; }
    },
    // The subscription: { endpoint, keys } - the endpoint IS the token
    // the push service posts to, and the app reports it to its server.
    subscribe: function (vapidKey) {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return Promise.resolve(null);
      if (typeof Notification === 'undefined') return Promise.resolve(null);
      if (Notification.permission === 'denied') return Promise.resolve(null);
      return registerWorker().then(function (reg) {
        if (!reg) return null;
        return reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: vapidKey ? urlB64ToUint8Array(String(vapidKey)) : undefined
        });
      }).then(function (sub) {
        if (!sub) return null;
        return { endpoint: sub.endpoint, expirationTime: sub.expirationTime, keys: sub.toJSON ? sub.toJSON().keys : null };
      }).catch(function () { return null; });
    },
    // The CURRENT subscription (a page may ask after the shell already
    // subscribed) - null when there is none.
    subscription: function () {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return Promise.resolve(null);
      return registerWorker().then(function (reg) {
        if (!reg) return null;
        return reg.pushManager.getSubscription();
      }).then(function (sub) {
        if (!sub) return null;
        return { endpoint: sub.endpoint, expirationTime: sub.expirationTime, keys: sub.toJSON ? sub.toJSON().keys : null };
      }).catch(function () { return null; });
    },
    // The token alone - the shortest form the reporting call wants.
    token: function () {
      return window.__rosetackPush.subscription().then(function (sub) { return sub ? sub.endpoint : null; });
    },
    // Ask the browser for the permission (the prompt the user sees).
    request: function () {
      if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return Promise.resolve('denied');
      return Notification.requestPermission();
    }
  };

  // The service worker forwards the payload it received to the pages.
  navigator.serviceWorker?.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type !== 'rosetack-push') return;
    document.dispatchEvent(new CustomEvent('rosetack:push', { detail: data.payload }));
  });
})();
`;
}

/** The push-specific handlers, shared with the offline worker when both are enabled. */
export function pushWorkerHandlers(): string {
  return `self.addEventListener('push', function (event) {
  var payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) { payload = { text: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (clients) {
    for (var i = 0; i < clients.length; i++) clients[i].postMessage({ type: 'rosetack-push', payload: payload });
  }));
});
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (clients) {
    for (var i = 0; i < clients.length; i++) clients[i].focus();
  }));
});`;
}

/** The service worker half: the push events land here, and the payload is
 *  posted to the open pages (which re-raise it as rosetack:push). */
function pushWorkerScript(): string {
  return `/* rosetack push worker - the push service posts here, the pages listen. */
self.addEventListener('install', function (e) { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
${pushWorkerHandlers()}
`;
}

/** Write the push bridge, the service worker, and tag every document.
 *  Idempotent. Returns the number of documents tagged. */
export async function injectPushBridge(site: string): Promise<number> {
  await fs.promises.mkdir(site, { recursive: true });
  await fs.promises.writeFile(path.join(site, PUSH_BRIDGE_FILE), pushBridgeScript(), 'utf8');
  await fs.promises.writeFile(path.join(site, PUSH_SW_FILE), pushWorkerScript(), 'utf8');
  return injectBridgeHtml(site, PUSH_BRIDGE_FILE, (html) => insertBeforeHeadClose(html, PUSH_BRIDGE_TAG));
}
