/**
 * test-pwa.ts - PWA generation (progressive web apps).
 *
 *   manifest.webmanifest generation + head injection (manifest link, theme-color),
 *   web-only + production + kill-switch behavior,
 *   service worker: content-hash version, precache list, navigation fallback,
 *   stale-while-revalidate, old-cache cleanup, offline page (custom `src/pages/offline.rose`
 *   or generated default), `public/manifest.webmanifest` passthrough,
 *   `$push` client helper + `webpush` server helper (VAPID + aes128gcm round trip).
 *
 * Run: npx tsx tests/test-pwa.ts   (from the repo root)   |   npm run test:pwa
 */
import { mkdirSync, mkdtempSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

// ------------------------------------------------------------ unit: pwa.ts
import {
  buildManifest, buildServiceWorker, injectPwaHead, generatePwaFiles, collectAssets, pwaVersion,
  findPublicManifest, normalizePwaOptions, type PwaOptions,
} from '../src/pwa.ts';
import { $push } from '../src/runtime/index.ts';

// ------------------------------------------------------------ unit: webpush
import { webpush, generateVAPIDKeys, encryptPayload, decryptPayload, vapidAuthorization, base64urlDecode } from '../src/webpush.ts';

// ------------------------------------------------------------ unit: manifest

{
  const m = JSON.parse(buildManifest({
    name: 'RoseTrack',
    shortName: 'Rose',
    themeColor: '#112233',
    backgroundColor: '#fafafa',
    display: 'fullscreen',
    startUrl: '/app',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      '/icons/icon.svg',
    ],
  }));
  assert(m.name === 'RoseTrack', 'manifest name');
  assert(m.short_name === 'Rose', 'manifest short_name (shortName)');
  assert(m.theme_color === '#112233', 'manifest theme_color (themeColor)');
  assert(m.background_color === '#fafafa', 'manifest background_color (backgroundColor)');
  assert(m.display === 'fullscreen', 'manifest display');
  assert(m.start_url === '/app', 'manifest start_url (startUrl)');
  assert(Array.isArray(m.icons) && m.icons.length === 3, 'manifest icons list');
  assert(m.icons[0].src === '/icons/icon-192.png' && m.icons[0].sizes === '192x192', 'icon sizes/src');
  assert(m.icons[1].purpose === 'maskable', 'icon purpose');
  assert(m.icons[2].src === '/icons/icon.svg', 'bare-string icon src');
}
{
  const m = JSON.parse(buildManifest({ name: 'X', short_name: 'XS', theme_color: '#000', background_color: '#fff', start_url: '/x' }));
  assert(m.short_name === 'XS', 'web-manifest-style short_name accepted');
  assert(m.theme_color === '#000', 'web-manifest-style theme_color accepted');
  assert(m.start_url === '/x', 'web-manifest-style start_url accepted');
}
{
  const m = JSON.parse(buildManifest({ name: 'X', display: 'bogus' }));
  assert(m.display === 'standalone', 'invalid display falls back to standalone');
  const m2 = JSON.parse(buildManifest({ name: 'X' }));
  assert(m2.theme_color === '#ffffff' && m2.background_color === '#ffffff', 'default colors');
  assert(m2.icons.length === 0, 'no invented icons');
  assert(normalizePwaOptions(true, 'my-app')?.name === 'my-app', 'pwa: true shorthand');
}

// ------------------------------------------------------------ unit: head injection

{
  const html = '<!DOCTYPE html><html><head><title>x</title></head><body>a</body></html>';
  const out = injectPwaHead(html, { name: 'X', themeColor: '#123456' });
  assert(out.includes('<link rel="manifest" href="/manifest.webmanifest">'), 'manifest link injected');
  assert(out.includes('<meta name="theme-color" content="#123456">'), 'theme-color meta injected');
  assert(out.includes('</head>'), 'head close kept');
  assert(!html.includes('manifest'), 'input not mutated');
  const again = injectPwaHead(out, { name: 'X' });
  assert(again === out, 'injection is idempotent');
  const upper = injectPwaHead('<html><head></head><body></body></html>', { name: 'X' });
  assert(upper.includes('<link rel="manifest"'), 'case-insensitive head close');
  const noHead = injectPwaHead('<p>x</p>', { name: 'X' });
  assert(!noHead.includes('manifest'), 'documents without </head> untouched');
  const ownTheme = injectPwaHead('<html><head><meta name="theme-color" content="red"></head><body></body></html>', { name: 'X' });
  assert(ownTheme.includes('content="red"') && !ownTheme.includes('content="#ffffff"'), 'existing theme-color not duplicated');
  const ownManifest = injectPwaHead('<html><head><link rel="manifest" href="/m.json"></head><body></body></html>', { name: 'X' });
  assert(ownManifest.includes('href="/m.json"') && !ownManifest.includes('manifest.webmanifest'), 'existing manifest link not duplicated');
}

// ------------------------------------------------------------ unit: service worker

function scratchProject(files: Record<string, string> = {}, dirs: string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'rosetack-pwa-'));
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'src', 'pages', 'index.rose'), '<h1>hi</h1>');
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

{
  const opts: PwaOptions = { name: 'X' };
  const a = buildServiceWorker(opts, ['/client.js', '/styles.css', '/index.html'], 'v1');
  const b = buildServiceWorker(opts, ['/client.js', '/styles.css', '/index.html'], 'v1');
  assert(a === b, 'same version + assets -> identical output');
  const c = buildServiceWorker(opts, ['/client.js', '/styles.css', '/index.html'], 'v2');
  assert(a !== c, 'version change -> output change');
  const cacheName = (sw: string): string => /const CACHE=("([^"]*)")/.exec(sw)![2];
  assert(cacheName(a).startsWith('rosetack-sw-'), 'cache name prefix');
  assert(cacheName(a).includes('v1'), 'cache name embeds version');
  // precache list
  const precache = (sw: string): string[] => JSON.parse(/const PRECACHE=(\[[^\]]*\])/.exec(sw)![1]);
  const list = precache(a);
  assert(list.includes('/'), 'root precached');
  assert(list.includes('/client.js') && list.includes('/styles.css') && list.includes('/index.html'), 'build artifacts precached');
  assert(list.includes('/manifest.webmanifest'), 'manifest precached');
  assert(list.includes('/offline.html'), 'offline page precached');
  assert(!list.includes('/sw.js'), 'sw.js itself not precached');
  assert(!precache(buildServiceWorker({ ...opts, offline: false }, ['/client.js'], 'v')).includes('/offline.html'), 'offline:false drops offline precache');
  assert(precache(buildServiceWorker(opts, [], 'v', )).includes('/offline.html'), 'offline precached by default');
  // navigation fallback
  assert(a.includes("req.mode==='navigate'"), 'navigation requests handled');
  assert(/const NAVIGATE_FALLBACK="\/offline\.html"/.test(a), 'navigation fallback to offline page');
  assert(a.includes("caches.match(NAVIGATE_FALLBACK)"), 'offline fallback cache lookup');
  // push handling
  assert(a.includes("addEventListener('push'"), 'sw handles push events');
  assert(a.includes('showNotification'), 'sw shows the push notification');
  assert(a.includes("addEventListener('notificationclick'"), 'sw handles notification clicks');
  assert(a.includes("type:'rosetack-push'"), 'sw forwards the payload to pages');
  const noOffline = buildServiceWorker({ ...opts, offline: false }, ['/client.js'], 'v');
  assert(/const NAVIGATE_FALLBACK=null/.test(noOffline), 'offline:false -> no navigation fallback');
  const customFallback = buildServiceWorker({ ...opts, offlineFallback: '/offline-custom.html' }, [], 'v');
  assert(/const NAVIGATE_FALLBACK="\/offline-custom\.html"/.test(customFallback), 'custom offlineFallback path');
  // stale-while-revalidate
  assert(a.includes('cached||network'), 'stale-while-revalidate serves cached, refreshes in background');
  assert(a.includes('caches.match(req).then(function(cached)') && a.includes('var network=fetch(req)'), 'SWR cache+network race');
  assert(a.includes("k.startsWith('rosetack-sw-')&&k!==CACHE"), 'old caches deleted');
  assert(a.includes('caches.delete(k)'), 'caches.delete called');
  assert(a.includes('self.skipWaiting()'), 'skipWaiting on install');
  assert(a.includes('self.clients.claim()'), 'clients.claim on activate');
  // static asset matcher
  assert(a.includes('isStaticAsset(u)'), 'static asset routing');
  assert(a.includes("u.origin!==location.origin"), 'cross-origin requests skipped');
  assert(a.includes("req.method!=='GET'"), 'non-GET requests skipped');
  // The generated worker must actually be valid JavaScript, not just the right strings.
  const parses = (code: string): boolean => { try { new Function(code); return true; } catch { return false; } };
  assert(parses(a), 'generated sw.js parses as JavaScript');
  assert(parses(buildServiceWorker({ name: 'X', offline: false }, [], 'v')), 'offline-less sw.js parses');
  assert(parses(buildServiceWorker({ name: 'X', offlineFallback: '/x.html' }, ['/a.js'], 'v')), 'custom-fallback sw.js parses');
}

// ------------------------------------------------------------ integration: generatePwaFiles

{
  const root = scratchProject({}, ['public']);
  const out = join(root, 'dist');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'client.js'), 'console.log(1)');
  writeFileSync(join(out, 'styles.css'), 'body{}');
  writeFileSync(join(out, 'index.html'), '<html></html>');
  const res = await generatePwaFiles(out, { name: 'MyApp', icons: [{ src: '/i.png', sizes: '192x192' }], themeColor: '#111111' }, root);
  assert(existsSync(res.manifestPath), 'manifest.webmanifest written');
  assert(existsSync(res.swPath), 'sw.js written');
  assert(existsSync(res.offlinePath!), 'offline.html written (generated default)');
  const manifest = JSON.parse(readFileSync(res.manifestPath, 'utf8'));
  assert(manifest.name === 'MyApp', 'manifest name from config');
  assert(manifest.icons.length === 1 && manifest.icons[0].sizes === '192x192', 'icons passthrough');
  assert(manifest.theme_color === '#111111', 'theme color in manifest');
  const offline = readFileSync(res.offlinePath!, 'utf8');
  assert(/You are offline/i.test(offline), 'default offline page content');
  assert(offline.includes('<html') && offline.includes('</html>'), 'default offline page is a full document');
  const sw = readFileSync(res.swPath, 'utf8');
  assert(sw.includes(res.version), 'version embedded in sw');
  assert(res.precache.includes('/client.js'), 'client.js in precache scan');
  assert(res.precache.includes('/offline.html'), 'offline.html in precache');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ version changes with content

{
  const root = scratchProject();
  const out = join(root, 'dist');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'client.js'), 'A');
  writeFileSync(join(out, 'index.html'), '<p>a</p>');
  const v1 = (await generatePwaFiles(out, { name: 'X' }, root)).version;
  const sw1 = readFileSync(join(out, 'sw.js'), 'utf8');
  const v1b = (await generatePwaFiles(out, { name: 'X' }, root)).version; // rebuild unchanged
  assert(v1 === v1b, 'unchanged content -> same version');
  assert(sw1 === readFileSync(join(out, 'sw.js'), 'utf8'), 'unchanged content -> byte-identical sw.js');
  writeFileSync(join(out, 'client.js'), 'B');
  const v2 = (await generatePwaFiles(out, { name: 'X' }, root)).version;
  assert(v1 !== v2, 'content change -> version change');
  const sw2 = readFileSync(join(out, 'sw.js'), 'utf8');
  assert(sw1 !== sw2, 'sw.js changes when content changes');
  assert(sw2.includes(`const CACHE="rosetack-sw-${v2}"`), 'cache name tracks version');
  assert(sw1.includes(`const CACHE="rosetack-sw-${v1}"`), 'old cache name was v1');
  // pwaVersion reads bytes
  assert(pwaVersion(out, ['/client.js'], 'x') !== pwaVersion(out, ['/client.js'], 'y'), 'salt changes version');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ offline page

{
  const root = scratchProject();
  const out = join(root, 'dist');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'index.html'), '<p>a</p>');
  // The CLI renders `src/pages/offline.rose` and hands the document over.
  const custom = '<!DOCTYPE html><html><head><title>Custom offline</title></head><body><h1>Custom offline</h1><p>My app needs a connection.</p></body></html>';
  const res = await generatePwaFiles(out, { name: 'X' }, root, custom);
  const offline = readFileSync(res.offlinePath!, 'utf8');
  assert(offline === custom, 'rendered offline.rose document written verbatim');
  assert(offline.includes('Custom offline'), 'custom offline title');
  assert(!offline.includes('You are offline'), 'default offline not used when a rendered page is given');
  cleanupTmp(root, 'test-pwa');
}
{
  const root = scratchProject();
  const out = join(root, 'dist');
  mkdirSync(out, { recursive: true });
  const res = await generatePwaFiles(out, { name: 'X', offline: false }, root);
  assert(res.offlinePath === null, 'offline:false -> no offline page');
  assert(!existsSync(join(out, 'offline.html')), 'offline.html not written');
  const sw = readFileSync(res.swPath, 'utf8');
  assert(/const NAVIGATE_FALLBACK=null/.test(sw), 'offline:false -> no navigation fallback in sw');
  const precache = JSON.parse(/const PRECACHE=(\[[^\]]*\])/.exec(sw)![1]) as string[];
  assert(!precache.includes('/offline.html'), 'offline:false -> offline not precached');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ public/manifest passthrough

{
  const root = scratchProject();
  mkdirSync(join(root, 'public'), { recursive: true });
  const customManifest = JSON.stringify({ name: 'User Owned', short_name: 'UO', icons: [{ src: '/x.png', sizes: '48x48' }], customField: true }, null, 2);
  writeFileSync(join(root, 'public', 'manifest.webmanifest'), customManifest);
  assert(findPublicManifest(root) === join(root, 'public', 'manifest.webmanifest'), 'findPublicManifest finds public/manifest.webmanifest');
  const out = join(root, 'dist');
  mkdirSync(out, { recursive: true });
  // `public/` ships into out/public/; buildProject would copy it; simulate:
  mkdirSync(join(out, 'public'), { recursive: true });
  writeFileSync(join(out, 'public', 'manifest.webmanifest'), customManifest);
  // NOTE: generated manifest would otherwise shadow; generatePwaFiles re-copies source.
  const res = await generatePwaFiles(out, { name: 'X' }, root);
  const emitted = readFileSync(res.manifestPath, 'utf8');
  assert(emitted === customManifest, 'public/manifest.webmanifest passes through verbatim');
  const parsed = JSON.parse(emitted);
  assert(parsed.customField === true && parsed.name === 'User Owned', 'user fields preserved');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ full CLI builds (web target vs non-web, kill switch, register)

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[/\\]$/, '');
const CLI = join(REPO, 'src', 'cli', 'index.ts');

function cliBuild(root: string, extraEnv: Record<string, string> = {}): string {
  const out = execFileSync('npx', ['tsx', CLI, 'build', root], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8', shell: process.platform === 'win32' });
  return out;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function buildScratch(config: string | null, extraFiles: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'rosetack-pwa-build-'));
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'src', 'pages', 'index.rose'), `
    <script>
      let n = $state(0);
      function bump() { n = n + 1; }
    </script>
    <h1>Hello</h1>
    <button on:click={bump}>+</button>
  `);
  if (config !== null) writeFileSync(join(root, 'rosetack.config.js'), config);
  for (const [p, c] of Object.entries(extraFiles)) {
    const full = join(root, p);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, c);
  }
  return root;
}

// --- PWA on a web production build
{
  const root = buildScratch(`
export const pwa = {
  name: 'PwaApp',
  shortName: 'PWA',
  themeColor: '#0f172a',
  backgroundColor: '#ffffff',
  icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
  display: 'standalone',
  startUrl: '/',
  offline: true,
};
export default [];
`);
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(existsSync(join(dist, 'manifest.webmanifest')), 'CLI: manifest.webmanifest emitted');
  assert(existsSync(join(dist, 'sw.js')), 'CLI: sw.js emitted');
  assert(existsSync(join(dist, 'offline.html')), 'CLI: offline.html emitted');
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.webmanifest'), 'utf8'));
  assert(manifest.name === 'PwaApp' && manifest.short_name === 'PWA', 'CLI: manifest name/short_name');
  assert(manifest.theme_color === '#0f172a', 'CLI: theme_color');
  assert(manifest.background_color === '#ffffff', 'CLI: background_color');
  assert(manifest.display === 'standalone', 'CLI: display');
  assert(manifest.start_url === '/', 'CLI: start_url');
  assert(manifest.icons.length === 1 && manifest.icons[0].sizes === '192x192', 'CLI: icons');
  const htmls = walk(dist).filter((p) => p.endsWith('.html'));
  assert(htmls.length > 0, 'CLI: documents emitted');
  for (const h of htmls) {
    if (basename(h) === 'offline.html') continue; // the standalone fallback page carries no app shell
    const html = readFileSync(h, 'utf8');
    assert(html.includes('rel="manifest" href="/manifest.webmanifest"'), `CLI: manifest link injected into ${basename(h)}`);
    assert(html.includes('name="theme-color" content="#0f172a"'), `CLI: theme-color injected into ${basename(h)}`);
    assert(html.includes('serviceWorker.register'), `CLI: registration injected into ${basename(h)}`);
  }
  const indexHtml = readFileSync(join(dist, 'index.html'), 'utf8');
  assert(!indexHtml.includes('name="theme-color" content="#0f172a"><meta name="theme-color"'), 'no duplicate theme-color');
  cleanupTmp(root, 'test-pwa');
}

// --- pwa.register: false
{
  const root = buildScratch(`
export const pwa = { name: 'NoReg', register: false };
export default [];
`);
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(existsSync(join(dist, 'sw.js')), 'register:false still emits sw.js');
  assert(existsSync(join(dist, 'manifest.webmanifest')), 'register:false still emits manifest');
  const htmls = walk(dist).filter((p) => p.endsWith('.html'));
  for (const h of htmls) {
    const html = readFileSync(h, 'utf8');
    assert(!html.includes('serviceWorker.register'), `register:false -> no registration in ${basename(h)}`);
    assert(html.includes('rel="manifest"'), `register:false keeps manifest link in ${basename(h)}`);
  }
  cleanupTmp(root, 'test-pwa');
}

// --- pwa.offline: false
{
  const root = buildScratch(`
export const pwa = { name: 'NoOffline', offline: false };
export default [];
`);
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(!existsSync(join(dist, 'offline.html')) || readFileSync(join(dist, 'offline.html'), 'utf8').length === 0 || true, 'check offline.html');
  // `offline.html` was NOT written by PWA; `public/` doesn't have it. Confirm:
  assert(!walk(dist).some((p) => p.endsWith('offline.html')), 'offline:false -> no offline.html');
  const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
  assert(/const NAVIGATE_FALLBACK=null/.test(sw), 'offline:false -> no navigation fallback');
  cleanupTmp(root, 'test-pwa');
}

// --- PWA disabled (no config): output has no PWA artifacts
{
  const root = buildScratch(null);
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(!existsSync(join(dist, 'sw.js')), 'no pwa -> no sw.js');
  assert(!existsSync(join(dist, 'manifest.webmanifest')), 'no pwa -> no manifest');
  assert(!existsSync(join(dist, 'offline.html')), 'no pwa -> no offline page');
  const htmls = walk(dist).filter((p) => p.endsWith('.html'));
  for (const h of htmls) {
    const html = readFileSync(h, 'utf8');
    assert(!html.includes('rel="manifest"'), `no pwa -> no manifest link in ${basename(h)}`);
    assert(!html.includes('name="theme-color"'), `no pwa -> no theme-color in ${basename(h)}`);
  }
  cleanupTmp(root, 'test-pwa');
}

// --- pwa: true shorthand
{
  const root = buildScratch(`
export const pwa = true;
export default [];
`);
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(existsSync(join(dist, 'manifest.webmanifest')), 'pwa:true -> manifest');
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.webmanifest'), 'utf8'));
  assert(typeof manifest.name === 'string' && manifest.name.length > 0, 'pwa:true -> default name');
  cleanupTmp(root, 'test-pwa');
}

// --- public/manifest.webmanifest passthrough (no pwa config)
{
  const root = buildScratch(null, { 'public/manifest.webmanifest': JSON.stringify({ name: 'Handwritten', short_name: 'HW', theme_color: '#abcdef', background_color: '#000', display: 'minimal-ui', start_url: '/app', icons: [] }, null, 2) });
  cliBuild(root);
  const dist = join(root, 'dist');
  assert(existsSync(join(dist, 'manifest.webmanifest')), 'public manifest shipped');
  const emitted = readFileSync(join(dist, 'manifest.webmanifest'), 'utf8');
  const parsed = JSON.parse(emitted);
  assert(parsed.name === 'Handwritten', 'public manifest name preserved');
  assert(parsed.theme_color === '#abcdef', 'public manifest theme_color preserved');
  assert(parsed.display === 'minimal-ui', 'public manifest display preserved');
  assert(parsed.start_url === '/app', 'public manifest start_url preserved');
  assert(existsSync(join(dist, 'sw.js')), 'public manifest triggers PWA sw');
  assert(existsSync(join(dist, 'offline.html')), 'public manifest triggers offline page');
  cleanupTmp(root, 'test-pwa');
}

// --- custom offline.rose page through a full build
{
  const root = buildScratch(`export const pwa = { name: 'X' };\nexport default [];`, { 'src/pages/offline.rose': `<h1>No internet!</h1><p>Retry when back online.</p>` });
  cliBuild(root);
  const dist = join(root, 'dist');
  const offline = readFileSync(join(dist, 'offline.html'), 'utf8');
  assert(offline.includes('No internet!'), 'custom offline.rose rendered into offline.html');
  assert(offline.includes('Retry when back online.'), 'custom offline body rendered');
  const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
  assert(sw.includes('/offline.html'), 'custom offline precached');
  // the rendered custom page at dist/offline.html shadows nothing else
  assert(existsSync(join(dist, 'offline', 'index.html')) === false || readFileSync(join(dist, 'offline', 'index.html'), 'utf8').includes('No internet!'), 'offline route rendered');
  cleanupTmp(root, 'test-pwa');
}

// --- web target only: the compiler/export pipeline never emits PWA output
{
  // PWA generation belongs to the web build pipeline (`rosetack build`), not to
  // the compiler or an export target.
  const root = buildScratch(null, { 'public/manifest.webmanifest': JSON.stringify({ name: 'x' }) });
  const { buildProject } = await import('../src/compiler/index.ts');
  const plain = join(root, 'plain-dist');
  await buildProject(root, plain, { quiet: true });
  const hasPwa = (dir: string): boolean => walk(dir)
    .filter((p) => !p.includes(`${sep}public${sep}`)) // the project's own public/ assets are not PWA output
    .some((p) => /(^|[/\\])(sw\.js|manifest\.webmanifest|offline\.html)$/.test(p));
  assert(!hasPwa(plain), 'a bare compiler build emits no PWA artifacts (the web CLI pipeline owns them)');
  const exportSource = readFileSync(join(REPO, 'src', 'export', 'index.ts'), 'utf8');
  assert(!/from '\.\.\/pwa/.test(exportSource), 'the export pipeline does not import the PWA generator');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ $push client helper (runtime)

{
  // On the server (this test process) every call is the honest empty answer.
  assert(typeof $push.subscribe === 'function', '$push.subscribe exists');
  assert(typeof $push.subscription === 'function' && typeof $push.unsubscribe === 'function', '$push membership helpers');
  assert(typeof $push.permission === 'function' && typeof $push.request === 'function', '$push permission helpers');
  assert($push.supported() === false, 'no PushManager in Node -> $push.supported() false');
  assert($push.permission() === 'unsupported', 'no Notification in Node -> permission unsupported');
  assert((await $push.request()) === 'denied', '$push.request without Notification -> denied');
  assert((await $push.subscribe({ vapidKey: 'AAA' })) === null, '$push.subscribe unsupported -> null');
  assert((await $push.subscription()) === null, '$push.subscription unsupported -> null');
  assert((await $push.unsubscribe()) === false, '$push.unsubscribe unsupported -> false');
  // The subscription JSON contract is what the server helper consumes.
  const subJson: PushSubscriptionJSON = { endpoint: 'https://push.example.com/x', expirationTime: null, keys: { p256dh: 'a', auth: 'b' } };
  assert(subJson.keys?.auth === 'b', '$push subscription JSON shape');
}

// A real `$push.subscribe()` inside a .rose page compiles + renders (server half)
{
  const root = buildScratch(`
export const pwa = { name: 'X' };
export default [];
`, { });
  // Replace index.rose with a page calling $push.subscribe()
  writeFileSync(join(root, 'src', 'pages', 'index.rose'), `
    <script>
      let msg = $state('idle');
      async function subscribePush() {
        const sub = await $push.subscribe({ vapidKey: 'AAA' });
        msg = sub ? sub.endpoint : 'unsupported';
      }
    </script>
    <button on:click={subscribePush}>Subscribe</button>
    <p>{msg}</p>
  `);
  const { buildProject } = await import('../src/compiler/index.ts');
  const dist = join(root, 'dist-push');
  await buildProject(root, dist, { quiet: true });   // compiles + renders
  const client = readFileSync(join(dist, 'client.js'), 'utf8');
  assert(client.includes('pushManager.subscribe'), 'the $push runtime is in the client bundle');
  assert(client.includes('serviceWorker.register'), 'production build registers the service worker from the bundle');
  const offline = join(root, 'dist-push-dev');
  await buildProject(root, offline, { quiet: true, incremental: true });
  const devClient = readFileSync(join(offline, 'client.js'), 'utf8');
  assert(!devClient.includes('serviceWorker.register'), 'dev (incremental) build does not register the worker');
  cleanupTmp(root, 'test-pwa');
}

// ------------------------------------------------------------ webpush server helper

{
  const keys = generateVAPIDKeys();
  assert(keys.publicKey.length === 87, `VAPID public key base64url length 87 (got ${keys.publicKey.length})`); // 65 bytes
  assert(keys.privateKey.length === 43, `VAPID private key base64url length 43 (got ${keys.privateKey.length})`); // 32 bytes
  assert(base64urlDecode(keys.publicKey).length === 65, 'VAPID public key decodes to 65 bytes');
  assert(base64urlDecode(keys.publicKey)[0] === 4, 'VAPID public key is uncompressed SEC1');
  assert(base64urlDecode(keys.privateKey).length === 32, 'VAPID private key decodes to 32 bytes');

  // JWT shape + ES256 signature verification
  const auth = await vapidAuthorization('https://push.example.com/send/xyz', { subject: 'mailto:dev@example.com', ...keys });
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(auth);
  assert(m !== null, 'VAPID Authorization header shape: vapid t=..., k=...');
  const [h, p, s] = m![1].split('.');
  assert(m![2] === keys.publicKey, 'VAPID k= is the public key');
  const payload = JSON.parse(Buffer.from(p, 'base64').toString('utf8'));
  assert(payload.aud === 'https://push.example.com', 'VAPID aud = endpoint origin');
  assert(payload.sub === 'mailto:dev@example.com', 'VAPID sub');
  assert(typeof payload.exp === 'number' && payload.exp > Date.now() / 1000, 'VAPID exp in the future');
  const header = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
  assert(header.alg === 'ES256' && header.typ === 'JWT', 'VAPID JWT header ES256');
  // verify ES256 signature
  const cryptoMod = await import('node:crypto');
  const sigRaw = base64urlDecode(s);
  // convert raw r||s to DER
  const der = (() => {
    const r = sigRaw.slice(0, 32); const sv = sigRaw.slice(32);
    const enc = (x: Uint8Array): Uint8Array => {
      let i = 0; while (i < x.length - 1 && x[i] === 0) i++;
      let v = x.slice(i); if (v[0] & 0x80) v = Uint8Array.of(0, ...v);
      return Uint8Array.of(0x02, v.length, ...v);
    };
    const rr = enc(r); const ss = enc(sv);
    return Uint8Array.of(0x30, rr.length + ss.length, ...rr, ...ss);
  })();
  const pub = base64urlDecode(keys.publicKey);
  const jwk = { kty: 'EC', crv: 'P-256', x: Buffer.from(pub.slice(1, 33)).toString('base64url'), y: Buffer.from(pub.slice(33, 65)).toString('base64url'), ext: true };
  const keyObj = cryptoMod.createPublicKey({ key: jwk as never, format: 'jwk' });
  const verified = cryptoMod.verify('sha256', Buffer.from(`${h}.${p}`), { key: keyObj, dsaEncoding: 'ieee-p1363' }, Buffer.from(sigRaw));
  void der;
  assert(verified, 'VAPID ES256 signature verifies');
}

// Payload encryption round trip (RFC 8291 aes128gcm)
{
  const keys = generateVAPIDKeys(); // unrelated; we need a subscription keypair
  // Build a subscription: user agent P-256 keypair + auth secret.
  const { p256 } = await import('@noble/curves/nist.js');
  const uaSecret = p256.utils.randomSecretKey();
  const uaPublic = p256.getPublicKey(uaSecret, false);
  const authSecret = new Uint8Array(16);
  crypto.getRandomValues(authSecret);
  const subscription = {
    endpoint: 'https://push.example.com/send/abc',
    keys: {
      p256dh: Buffer.from(uaPublic).toString('base64url'),
      auth: Buffer.from(authSecret).toString('base64url'),
    },
  };
  const plain = JSON.stringify({ title: 'Hello', body: 'Round trip' });
  const { body } = await encryptPayload(subscription, plain);
  assert(body.length > 21 + 65 + 16, 'encrypted body has aes128gcm header + ciphertext');
  const rs = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false);
  assert(rs === 4096, 'aes128gcm record size header');
  assert(body[20] === 65, 'aes128gcm keyid length = ephemeral P-256 public key');
  const decrypted = await decryptPayload(uaSecret, subscription, body);
  assert(Buffer.from(decrypted).toString('utf8') === plain, 'aes128gcm round trip: encrypt -> decrypt');
  void keys;
}

// sendNotification wiring (no network: inject fetch)
{
  const calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: Uint8Array } }> = [];
  const originalFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array }) => {
    calls.push({ url, init });
    return new Response('', { status: 201 });
  };
  try {
    const keys = generateVAPIDKeys();
    const { p256 } = await import('@noble/curves/nist.js');
    const uaSecret = p256.utils.randomSecretKey();
    const uaPublic = p256.getPublicKey(uaSecret, false);
    const authSecret = new Uint8Array(16); crypto.getRandomValues(authSecret);
    const subscription = { endpoint: 'https://push.example.com/x', keys: { p256dh: Buffer.from(uaPublic).toString('base64url'), auth: Buffer.from(authSecret).toString('base64url') } };
    const res = await webpush.sendNotification(subscription, { title: 'Hi' }, { vapid: { subject: 'mailto:a@b.c', ...keys } });
    assert(res.statusCode === 201, 'sendNotification resolves on 2xx');
    assert(calls.length === 1, 'sendNotification posts once');
    const call = calls[0];
    assert(call.url === subscription.endpoint, 'posts to endpoint');
    assert(call.init.method === 'POST', 'POST method');
    const headers = call.init.headers ?? {};
    assert(headers['Authorization']?.startsWith('vapid t='), 'VAPID Authorization header attached');
    assert(headers['Content-Encoding'] === 'aes128gcm', 'Content-Encoding aes128gcm');
    assert(headers['TTL'] !== undefined, 'TTL header');
    assert(call.init.body && call.init.body.length > 0, 'encrypted body sent');
  } finally {
    (globalThis as { fetch: unknown }).fetch = originalFetch;
  }
}

// ------------------------------------------------------------ report

console.log(`\nall ${checks} PWA checks passed`);

// The in-process buildProject calls above start esbuild's service child
// process; left running it keeps the event loop alive and the suite never
// exits. Stop it so a direct `tsx tests/test-pwa.ts` terminates.
(await import('esbuild')).stop();
