/**
 * rosetack PWA - progressive-web-app output for web builds.
 *
 * With `pwa` in rosetack.config.js (or `pwa: true`, or a project
 * `public/manifest.webmanifest` / `public/manifest.json` which passes through
 * verbatim) a web build emits:
 *
 *   dist/manifest.webmanifest   name/short_name/icons/display/start_url/theme+background color
 *   dist/sw.js                  precached build artifacts (content-hash version),
 *                               navigation fallback to an offline page,
 *                               stale-while-revalidate for static assets,
 *                               old-cache cleanup
 *   dist/offline.html           `src/pages/offline.rose` pre-rendered, or a default
 *
 * Every document's head gains a manifest link + `<meta name="theme-color">`
 * (web target only). Registration (production web builds) injects a small
 * script; `pwa.register: false` leaves registration to you; `pwa.offline: false`
 * drops the offline page + navigation fallback.
 *
 * Configuration (rosetack.config.js, `export const pwa = {...}` or `pwa: true`):
 *   name, shortName, themeColor, backgroundColor, icons, display,
 *   startUrl, offline, register, ...
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fnv1a32 } from './hash.js';

export type PwaDisplay = 'fullscreen' | 'standalone' | 'minimal-ui' | 'browser';

export interface PwaIcon {
  src: string;
  sizes?: string;
  type?: string;
  purpose?: string;
}

export interface PwaOptions {
  /** App name; `shortName` defaults to it. `short_name` accepted. */
  name?: string;
  /** Manifest short_name. `shortName` or `short_name`. */
  shortName?: string;
  short_name?: string;
  /** Manifest description. */
  description?: string;
  /** `<meta name="theme-color">` + manifest theme_color. `themeColor` or `theme_color`. */
  themeColor?: string;
  theme_color?: string;
  /** Manifest background_color. `backgroundColor` or `background_color`. */
  backgroundColor?: string;
  background_color?: string;
  /** Manifest icons: `{src,sizes?,type?,purpose?}`, a bare src string, or a list. */
  icons?: Array<PwaIcon | string>;
  /** `fullscreen` / `standalone` (default) / `minimal-ui` / `browser`. */
  display?: PwaDisplay | string;
  /** Manifest start_url. `startUrl` or `start_url`. */
  startUrl?: string;
  start_url?: string;
  /** `scope`, `id`, `orientation`, `lang`, `dir`, `categories`. */
  scope?: string;
  id?: string;
  orientation?: string;
  lang?: string;
  dir?: string;
  categories?: string[];
  /** `false`: no offline page + no navigation fallback. `{ offlineFallback }` picks a page. */
  offline?: boolean | { offlineFallback?: string; fallback?: string; page?: string };
  /** `false`: do not register the service worker (the worker + manifest still ship). Default true. */
  register?: boolean;
  /** Extra URLs to precache (beyond the scanned build output). */
  precache?: string[];
  /** The offline page URL. Default `/offline.html`. */
  offlineFallback?: string;
  /** Legacy single icon `src`. `icons` wins. */
  icon?: string;
}

export type PwaInput = boolean | PwaOptions;

// ------------------------------------------------------------------ helpers

const CACHE_PREFIX = 'rosetack-sw-';
const SW_FILE = 'sw.js';
const MANIFEST_FILE = 'manifest.webmanifest';
const OFFLINE_FILE = 'offline.html';
const OFFLINE_PATH = '/' + OFFLINE_FILE;

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function str(v: unknown, fallback: string): string { return typeof v === 'string' && v.trim() ? v : fallback; }

function displayOf(opts: PwaOptions): string {
  const d = str(opts.display, 'standalone');
  return ['fullscreen', 'standalone', 'minimal-ui', 'browser'].includes(d) ? d : 'standalone';
}

function offlineEnabled(opts: PwaOptions): boolean { return opts.offline !== false; }

function offlineFallbackPath(opts: PwaOptions): string {
  if (opts.offline && typeof opts.offline === 'object') {
    const o = opts.offline;
    return str(o.offlineFallback ?? o.fallback ?? o.page, OFFLINE_PATH);
  }
  return str(opts.offlineFallback, OFFLINE_PATH);
}

function iconsOf(opts: PwaOptions): Array<{ src: string; sizes?: string; type?: string; purpose?: string }> {
  const raw = opts.icons ?? (opts.icon ? [opts.icon] : []);
  const list = Array.isArray(raw) ? raw : [raw];
  const out: Array<{ src: string; sizes?: string; type?: string; purpose?: string }> = [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') { out.push({ src: item }); continue; }
    if (typeof item === 'object' && typeof item.src === 'string') {
      out.push({ src: item.src, sizes: item.sizes, type: item.type, purpose: item.purpose });
    }
  }
  return out;
}

/** `pwa: true` shorthand; fill `name` from the project directory. */
export function normalizePwaOptions(input: PwaInput | undefined, projectName = 'App'): PwaOptions | null {
  if (!input) return null;
  if (input === true) return { name: projectName };
  if (typeof input !== 'object') return null;
  return { ...input, name: str(input.name, projectName) };
}

// ------------------------------------------------------------------ manifest

export function buildManifest(opts: PwaOptions = {}, projectName = 'App'): string {
  const name = str(opts.name, projectName);
  const shortName = str(opts.shortName ?? opts.short_name, name);
  const startUrl = str(opts.startUrl ?? opts.start_url, '/');
  const themeColor = str(opts.themeColor ?? opts.theme_color, '#ffffff');
  const backgroundColor = str(opts.backgroundColor ?? opts.background_color, '#ffffff');
  const manifest: Record<string, unknown> = {
    name,
    short_name: shortName,
    start_url: startUrl,
    display: displayOf(opts),
    theme_color: themeColor,
    background_color: backgroundColor,
    icons: iconsOf(opts),
  };
  if (opts.description) manifest.description = opts.description;
  if (opts.scope) manifest.scope = opts.scope;
  if (opts.id) manifest.id = opts.id;
  if (opts.orientation) manifest.orientation = opts.orientation;
  if (opts.lang) manifest.lang = opts.lang;
  if (opts.dir) manifest.dir = opts.dir;
  if (opts.categories && opts.categories.length) manifest.categories = opts.categories;
  return JSON.stringify(manifest, null, 2);
}

export function pwaThemeColor(opts: PwaOptions): string {
  return str(opts.themeColor ?? opts.theme_color, '#ffffff');
}

// ------------------------------------------------------------------ head injection

export interface PwaHeadOptions {
  /** `href` of the manifest link. Default `/manifest.webmanifest`. */
  manifestHref?: string;
}

/** Inject manifest link + theme-color. Idempotent. Registration ships in the client bundle (CSP-safe). */
export function injectPwaHead(html: string, opts: PwaOptions = {}, head: PwaHeadOptions = {}): string {
  if (!/<\/head>/i.test(html)) return html;
  const additions: string[] = [];
  if (!/<link\b[^>]*rel=["']?manifest\b/i.test(html)) {
    additions.push(`<link rel="manifest" href="${escHtml(head.manifestHref ?? '/' + MANIFEST_FILE)}">`);
  }
  if (!/<meta\b[^>]*name=["']?theme-color\b/i.test(html)) {
    additions.push(`<meta name="theme-color" content="${escHtml(pwaThemeColor(opts))}">`);
  }
  if (additions.length === 0) return html;
  const block = additions.map((a) => '  ' + a).join('\n');
  return html.replace(/<\/head>/i, (m) => `${block}\n${m}`);
}

/** Production + web registration snippet. */
export function pwaRegisterScript(swUrl = '/' + SW_FILE): string {
  return `<script>if('serviceWorker' in navigator){addEventListener('load',function(){navigator.serviceWorker.register(${JSON.stringify(swUrl)}).catch(function(){})});}</script>`;
}

// ------------------------------------------------------------------ service worker

/**
 * Scan `outDir` for build artifacts; return root-URLs. `.br`/`.gz` siblings,
 * maps, build metadata and sw.js itself are excluded. `extra` adds URLs.
 */
export function collectAssets(outDir: string, extra: string[] = []): string[] {
  const out = new Set<string>(extra.map((p) => (p.startsWith('/') ? p : '/' + p)));
  const skipRoot = new Set(['broken.json', 'headers.json', 'package.json', 'shell.html', MANIFEST_FILE, SW_FILE]);
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      const r = rel + e.name;
      if (e.isDirectory()) { walk(p, r + '/'); continue; }
      if (e.name.endsWith('.br') || e.name.endsWith('.gz') || e.name.endsWith('.map')) continue;
      if (rel === '' && skipRoot.has(e.name)) continue;
      out.add('/' + r.split(path.sep).join('/'));
    }
  };
  try { walk(outDir, ''); } catch { /* no assets */ }
  return [...out].sort();
}

/** Content version: SHA-256 over listed artifacts' bytes + names (+ salt). Content change -> new version. */
export function pwaVersion(outDir: string, assets: string[], salt = ''): string {
  const h = createHash('sha256');
  for (const url of [...assets].sort()) {
    h.update(url + '\0');
    try { h.update(fs.readFileSync(path.join(outDir, url.replace(/^\//, '')))); } catch { h.update('missing'); }
  }
  if (salt) h.update(salt);
  return h.digest('hex').slice(0, 16);
}

/** The generated service worker. `version` pins CACHE; otherwise a listing hash. */
export function buildServiceWorker(opts: PwaOptions = {}, precache: string[] = [], version?: string): string {
  const offline = offlineEnabled(opts);
  const fallback = offlineFallbackPath(opts);
  const list = [...new Set([
    '/',
    '/' + MANIFEST_FILE,
    ...precache,
    ...(opts.precache ?? []),
    ...(offline ? [fallback] : []),
  ].map((p) => String(p)).filter(Boolean))];
  const cache = CACHE_PREFIX + (version ?? fnv1a32(list.join('\n')));
  const s = JSON.stringify;

  return `/* rosetack PWA service worker - generated; version ${cache} */
const CACHE=${s(cache)};
const SCOPE=${s(CACHE_PREFIX)};
const OWN_PREFIX=${s('rosetack-sw-')};
const PRECACHE=${s(list)};
const NAVIGATE_FALLBACK=${s(offline ? fallback : null)};
const OFFLINE_PATH=${s(OFFLINE_PATH)};

self.addEventListener('install',function(e){
  e.waitUntil(
    caches.open(CACHE).then(function(c){return c.addAll(PRECACHE);}).then(function(){return self.skipWaiting();}).catch(function(){
      // One missing precache entry must not kill the worker: cache what we can.
      return caches.open(CACHE).then(function(c){
        return Promise.all(PRECACHE.map(function(u){return c.add(u).catch(function(){});}));
      });
    })
  );
});

self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.filter(function(k){return k.startsWith('rosetack-sw-')&&k!==CACHE;}).map(function(k){return caches.delete(k);}));
  }).then(function(){return self.clients.claim();}));
});

function isStaticAsset(u){
  return /\\.(js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|json|webmanifest|txt|xml|pdf|mp3|mp4|wav|ogg)(\\?|$)/i.test(u.pathname)
    || u.pathname.indexOf('/client')===0 || u.pathname.indexOf('/chunks/')===0 || u.pathname.indexOf('/public/')===0 || u.pathname.indexOf('/slices/')===0 || u.pathname==='/mount.js';
}

function mayCache(resp){
  if(!resp||!resp.ok||resp.type==='opaque')return false;
  var cc=resp.headers.get('cache-control')||'';
  return !/no-store|private|text\\/html/i.test(cc) && !/text\\/html/i.test(resp.headers.get('content-type')||'');
}
function cachePut(req,resp,wait){
  if(!mayCache(resp))return;
  var copy=resp.clone();
  if(mayCache(resp)){
    var p=caches.open(CACHE).then(function(c){return c.put(req,copy);}).catch(function(){});
    if(wait)wait(p);else p.catch(function(){});
  }
}

self.addEventListener('fetch',function(e){
  var req=e.request;
  if(req.method!=='GET')return;
  var u=new URL(req.url);
  if(u.origin!==location.origin)return;
  var wait=function(p){e.waitUntil(p);};

  // Navigations: network first, cache rescue, then the offline page.
  if(req.mode==='navigate'){
    e.respondWith(
      fetch(req).then(function(resp){
        cachePut(req,resp,wait);
        return resp;
      }).catch(function(){
        return caches.match(req).then(function(hit){
          if(hit)return hit;
          if(NAVIGATE_FALLBACK)return caches.match(NAVIGATE_FALLBACK).then(function(o){return o||caches.match(OFFLINE_PATH);});
          return caches.match('/');
        });
      }).then(function(resp){return resp||new Response('Offline',{status:503,headers:{'Content-Type':'text/plain'}});})
    );
    return;
  }

  // Precached + static assets: stale-while-revalidate.
  if(PRECACHE.indexOf(u.pathname)>=0||isStaticAsset(u)){
    e.respondWith(
      caches.match(req).then(function(cached){
        var network=fetch(req).then(function(resp){
          cachePut(req,resp,wait);
          return resp;
        }).catch(function(){return cached;});
        return cached||network;
      })
    );
    return;
  }

  // Everything else: plain network with a cache rescue.
  e.respondWith(fetch(req).catch(function(){return caches.match(req);}));
});

// === Web Push === The push service posts here; the payload is shown as a
// notification (a userVisibleOnly subscription requires one) and forwarded
// to the open pages, which re-raise it as the rosetack:push event.
self.addEventListener('push',function(e){
  var payload={};
  try{payload=e.data?e.data.json():{};}catch(err){payload={body:e.data?e.data.text():''};}
  e.waitUntil(self.clients.matchAll({includeUncontrolled:true,type:'window'}).then(function(clients){
    for(var i=0;i<clients.length;i++)clients[i].postMessage({type:'rosetack-push',payload:payload});
  }));
  var title=payload.title||'Notification';
  var options={body:payload.body||'',data:payload.data||payload};
  if(payload.icon)options.icon=payload.icon;
  e.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener('notificationclick',function(e){
  e.notification.close();
  e.waitUntil(self.clients.matchAll({includeUncontrolled:true,type:'window'}).then(function(clients){
    if(clients.length)return clients[0].focus();
    return self.clients.openWindow('/');
  }));
});
`;
}

// ------------------------------------------------------------------ offline page

export function defaultOfflinePage(title = 'Offline'): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escHtml(title)}</title>
  <style>
    body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0;padding:2rem}
    main{max-width:32rem;text-align:center}
    h1{font-size:1.5rem;margin:0 0 .75rem}
    p{margin:0 0 1.25rem;color:#94a3b8;line-height:1.5}
    button{font:inherit;padding:.5rem 1rem;border:1px solid #334155;background:transparent;color:inherit;border-radius:.5rem;cursor:pointer}
  </style>
</head>
<body>
  <main>
    <h1>You are offline</h1>
    <p>This page needs a connection. Check your network and try again.</p>
    <button onclick="location.reload()">Retry</button>
  </main>
</body>
</html>
`;
}

/**
 * Emit `offline.html`. `renderedHtml` is `src/pages/offline.rose` rendered by
 * the caller (the CLI build has the server module); without it a project
 * offline page cannot be pre-rendered and the built-in default is written.
 * Returns the written path.
 */
export async function emitOfflinePage(outDir: string, title = 'Offline', renderedHtml?: string | null): Promise<string> {
  const outPath = path.join(outDir, OFFLINE_FILE);
  await fs.promises.writeFile(outPath, renderedHtml && renderedHtml.trim() ? renderedHtml : defaultOfflinePage(title));
  return outPath;
}

// ------------------------------------------------------------------ generate

export interface GeneratePwaResult {
  manifestPath: string;
  swPath: string;
  offlinePath: string | null;
  version: string;
  precache: string[];
}

/** `true` when the project ships its own manifest (`public/manifest.webmanifest` or `public/manifest.json`). */
export function findPublicManifest(rootDir: string): string | null {
  for (const rel of [path.join('public', 'manifest.webmanifest'), path.join('public', 'manifest.json')]) {
    const p = path.join(rootDir, rel);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function readSafe(p: string | null): string {
  if (!p) return '';
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

/**
 * Build-time entry. `outDir` = built site root. `opts` = resolved pwa config.
 * `rootDir` = project root. `offlineRendered` = `src/pages/offline.rose`
 * output already written to `offline.html` (e.g. by prerender).
 */
export async function generatePwaFiles(outDir: string, opts: PwaOptions, rootDir = process.cwd(), renderedOfflineHtml?: string | null): Promise<GeneratePwaResult> {
  await fs.promises.mkdir(outDir, { recursive: true });
  const projectName = path.basename(path.resolve(rootDir)) || 'App';
  const name = str(opts.name, projectName);
  const fullOpts: PwaOptions = { ...opts, name };

  const manifestPath = path.join(outDir, MANIFEST_FILE);
  const userPublicManifest = findPublicManifest(rootDir);
  const ownDistManifest = path.join(outDir, MANIFEST_FILE);
  // A `public/manifest.webmanifest` (or manifest.json) already shipped to
  // outDir/manifest.webmanifest: pass it through verbatim; otherwise generate.
  const publicCopied = userPublicManifest && fs.existsSync(ownDistManifest);
  const publicSourceContent = readSafe(userPublicManifest);
  if (userPublicManifest) {
    // Verbatim passthrough: copy source bytes to outDir/manifest.webmanifest,
    // replacing anything `public/` shipped (identical source anyway).
    await fs.promises.copyFile(userPublicManifest, ownDistManifest);
  } else if (!publicCopied) {
    await fs.promises.writeFile(manifestPath, buildManifest(fullOpts, projectName));
  }

  const offline = offlineEnabled(opts);
  let offlinePath: string | null = null;
  if (offline) offlinePath = await emitOfflinePage(outDir, name, renderedOfflineHtml);

  const assets = collectAssets(outDir, opts.precache ?? []);
  const salt = fnv1a32([readSafe(offlinePath), publicSourceContent, buildManifest(fullOpts, projectName)].join('\n'));
  const version = pwaVersion(outDir, assets, salt);
  const swPath = path.join(outDir, SW_FILE);
  await fs.promises.writeFile(swPath, buildServiceWorker({ ...fullOpts, offline }, assets, version));

  return { manifestPath, swPath, offlinePath, version, precache: assets };
}

/** Back-compat wrapper returning written file paths. */
export async function generatePWA(outDir: string, opts: PwaOptions, rootDir = process.cwd()): Promise<string[]> {
  const res = await generatePwaFiles(outDir, opts, rootDir);
  return [res.manifestPath, res.swPath, ...(res.offlinePath ? [res.offlinePath] : [])];
}

export const PWA_FILES = { sw: SW_FILE, manifest: MANIFEST_FILE, offline: OFFLINE_FILE };
export { SW_FILE, MANIFEST_FILE, OFFLINE_FILE, OFFLINE_PATH, CACHE_PREFIX };
