// Must run before any request can reach bootstrap(): see shell.ts.
(globalThis as any).__rosetack_SKIP_MINIFY = true;

import http from 'node:http';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { fnv1a32 } from '../hash.js';
import { createEdgeHandler } from './edge.ts';
import { requestOrigin } from './origin.ts';
import { hotVaryValues } from './hot-vary.js';
import { earlyHintLinks as earlyHintLinksOf } from './early-hints.js';
import { ifModifiedSince, ifNoneMatch, lastModified, responseEtag, tokenEqual } from './validator.js';
import { checkLimit, clientIp } from './limit.js';
import { drainServer, onShutdown, runShutdownHooks } from './shutdown.ts';
import { applyServerTimeouts, createHttpServer, readBodyBounded, resolveServerOptions, trackResponseWrites } from './server-options.js';
import { pickContentEncoding, shouldCompressResponse } from './compression.js';
import { ifRangeAllows, parseByteRanges } from './range.js';
import { isEventStream, pipeWebResponse } from './stream.js';
import { CacheIndex, installRevalidateHost } from './cache-index.js';
import { handleJobsEndpoint, openJobQueue } from './jobs.ts';
import { KeyedInflight, coalesceTimeout, isCoalesceTimeout, type CoalesceScope } from './coalesce.js';

// Brotli quality for ON-THE-FLY compression. Baked .br siblings keep quality 11 (see the build) - those are the headline number.
const brotliFast = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } };

/**
 * Where the bytes came from, on the wire: HIT (cache), MISS (just rendered),
 * STALE (served past TTL while a refresh runs), REVALIDATED (first request to
 * see newly revalidated bytes). ROSETACK_CACHE_HEADER=0 removes it.
 */
function cacheState(res: http.ServerResponse, state: 'HIT' | 'MISS' | 'STALE' | 'REVALIDATED'): void {
  if (process.env.ROSETACK_CACHE_HEADER !== '0') res.setHeader('x-rosetack-cache', state);
}


const dist = fileURLToPath(new URL('./', import.meta.url));
const port = Number(process.env.PORT || 8080);
let handle: ((request: Request) => Promise<Response>) | null = null;
let mod: any = null;
let warmList: string[] = [];

// Per-request context isolation.
const requestAls = new AsyncLocalStorage<Record<string, unknown>>();

function runIsolated<T>(fn: () => T): T {
  return requestAls.run({}, fn);
}

/**
 * The same isolation, with the store handed back to the caller: the tags a
 * render collected live on that bag, and the writer of the cached bytes is the
 * only party that sees both the bytes and the bag.
 */
function runIsolatedIn<T>(store: Record<string, unknown>, fn: () => T): T {
  return requestAls.run(store, fn);
}

/** The tags a render collected on its context bag (empty when none). */
function tagsOfStore(store: Record<string, unknown>): string[] {
  const fn = (mod as { takeCacheTags?: (s: Record<string, unknown>) => string[] } | null)?.takeCacheTags;
  if (typeof fn === 'function') {
    try { return fn(store) ?? []; } catch { return []; }
  }
  const raw = store['__rosetackCacheTags'];
  return Array.isArray(raw) ? raw.map(String) : [];
}

// Static roots hold public bytes only. The project root is deliberately NOT one:
// package.json, tsconfig.json, rosetack.config.js and src/ sit beside dist/.
let extraRoots: string[] | null = null;
function resolveStaticRoots(): string[] {
  if (extraRoots) return extraRoots;
  const seen = new Set<string>([dist]);
  const add = (p: string) => {
    if (p && !seen.has(p)) seen.add(p);
  };
  
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    add(path.resolve(dist, '..', '..', 'public'));
  }
  
  add(path.join(dist, 'public'));
  add(path.resolve(dist, '..', 'public'));
  add(path.resolve(process.cwd(), 'public'));
  extraRoots = [...seen];
  return extraRoots;
}

// The project root stays readable for the handful of files a site publishes
// there - and for nothing else: an arbitrary .js/.json beside dist/ is build
// config, not an asset.
const ROOT_FILES = new Set(['/robots.txt', '/sitemap.xml', '/favicon.ico']);
let rootFileRoots: string[] | null = null;
function resolveRootFileRoots(): string[] {
  if (rootFileRoots) return rootFileRoots;
  const seen = new Set<string>([path.join(dist, '..')]);
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) seen.add(path.join(dist, '..', '..'));
  rootFileRoots = [...seen];
  return rootFileRoots;
}

// Never a static asset, whatever root it sits under: VCS and dependency trees,
// the app's own source, dotfiles (.env, .git, .htaccess) and the metadata names
// a build output may carry (dist/package.json is {"type":"module"}, not a page).
const PRIVATE_SEGMENTS = new Set(['.git', 'node_modules', 'src']);
const PRIVATE_NAMES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json',
  'tsconfig.json', 'rosetack.config.js', 'rosetack.config.mjs', 'rosetack.config.ts',
]);
function isPublicStaticPath(pathname: string): boolean {
  for (const segment of pathname.split(/[\\/]+/)) {
    if (!segment) continue;
    const name = segment.toLowerCase();
    if (name.startsWith('.') || PRIVATE_SEGMENTS.has(name) || PRIVATE_NAMES.has(name)) return false;
  }
  return true;
}

// A request path that must never reach the dynamic render.
function isBakedAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith('/public/') ||
    pathname.startsWith('/icons/') ||
    pathname.startsWith('/vendor/') ||
    pathname === '/favicon.ico'
  );
}

// B8: 103 Early Hints.
const earlyHintLinks: string[] = (() => {
  try { return earlyHintLinksOf(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')); } catch { return []; }
})();

const ready = createEdgeHandler(dist, { rateLimit: false }).then(async (h) => {
  handle = h;
  try {
    // The ESM server half, or the --cjs twin (a desktop package that keeps its
    // code inside Electron's asar: the ESM file loader cannot read it).
    try {
      mod = await import(new URL('./server.js', import.meta.url).href);
    } catch {
      mod = await import(new URL('./server.cjs', import.meta.url).href);
    }
    warmList = ['/', ...((mod.dynamicRoutes as string[]) || []).filter((r: string) => !r.includes(':'))];
    mod.invalidateRenderCache?.();
  } catch { /* warm list stays just the home route */ }
  mod?.installContextStore?.({
    getStore: () => requestAls.getStore(),
    run: (store: Record<string, unknown>, fn: () => unknown) => requestAls.run(store, fn),
  });
  return h;
});

const shouldWarm = !process.env.VERCEL;
if (shouldWarm) ready.then(async (h) => {
  try {
    const reg = (globalThis as unknown as {
      __oboeLoaders?: { warmUrls?: () => Promise<unknown> };
    }).__oboeLoaders;
    const extra = await reg?.warmUrls?.();
    if (Array.isArray(extra)) {
      // the app's own warm list goes first: fixed dynamic routes that answer
      // 302/404 (walled admin trees) would otherwise spend every slot
      warmList.splice(1, 0,
        ...extra.filter((u): u is string => typeof u === 'string' && u.startsWith('/')).slice(0, 8),
      );
    }
  } catch { /* registry absent or the lookup failed - fixed routes still warm */ }
  const bootStatus = new Map<string, number>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, warmList.length) }, async () => {
    while (next < warmList.length) {
      const r = warmList[next++];
      try {
        const res = await runIsolated(() => h(new Request('http://localhost' + r)));
        const buf = await res.arrayBuffer();
        bootStatus.set(r, res.status);
        const suspect = res.status === 200 && res.headers.get('content-type')?.includes('text/html') && buf.byteLength < 2048;
        console.log('[rosetack] warm', r, 'status=' + res.status, 'bytes=' + buf.byteLength, suspect ? 'SUSPECT-EMPTY' : '');
      } catch (e) {
        console.error('[rosetack] warm', r, 'FAILED:', (e as Error)?.stack ?? e);
      }
    }
  }));
  // a route with nothing to cache (a 302 wall, a 404) never gains from a re-warm
  warmList = warmList.filter((r) => bootStatus.get(r) === 200);
}).catch((e) => console.error('[rosetack] warm loop aborted:', (e as Error)?.stack ?? e));

const hotCache = new Map<string, { raw: Buffer; br?: Buffer; gzip?: Buffer; headers: Record<string, string | string[]>; etag: string; fetchedAt: number; status?: number; refreshing?: boolean }>();

/** One edge render, buffered so every coalesced waiter can replay it. A Response
 *  body is single-use, so the shared object can never be the Response itself. */
interface RenderedBuffer {
  kind: 'buffer';
  status: number;
  /** The app's response headers, framing/Date/encoding excluded. */
  head: Record<string, string | string[]>;
  setCookies: string[];
  raw: Buffer | null;
  /** The encoded variants, memoized once for every waiter. */
  memo: { raw: Buffer; br?: Buffer; gzip?: Buffer } | null;
  etag: string;
  /** The render's own cache tags (rule tags are added by fillHot). */
  tags: string[];
  /** Safe to hand to another anonymous request: no Set-Cookie, no nonce. */
  shared: boolean;
}
interface RenderedStream {
  kind: 'stream';
  status: number;
  response: Response;
  shared: false;
}
type Rendered = RenderedBuffer | RenderedStream;

/** A header writer for a buffered render's header snapshot. */
function headToHeaders(head: Record<string, string | string[]>): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(head)) {
    if (Array.isArray(v)) for (const one of v) out.append(k, one);
    else out.set(k, v);
  }
  return out;
}

/**
 * The coalescing key: the full request target (path + query), the cookie and the
 * negotiated dimensions. The hot cache drops the query on purpose (tag
 * invalidation matches on the pathname), but a render may read it through
 * `$query()`, so two different query strings are two different renders.
 */
function coalesceKey(target: string, cookieHeader: string, dims: string[]): string {
  return target + '|' + fnv1a32(cookieHeader + '\u0000' + dims.join('\u0000'));
}

/**
 * One same-request-coalescing registry for this process. The key is the hot
 * cache's representation key (pathname, cookie, negotiated dimensions) plus the
 * query string: the hot key deliberately drops the query for invalidation
 * matching, but a render may read it through $query(), so two different query
 * strings are two different representations here.
 *
 * Visibility is deliberately small: an opt-in dev log (ROSETACK_COALESCE_LOG=1)
 * plus counters on the registry itself for a DevTools-style probe. No header,
 * no new route, no public API.
 *
 * Built on first use, not at module load: a timeout in `dist/.env` is only on
 * process.env after the env loader below has run (it runs near the server
 * construction, well before the first request can reach this).
 */
let inflightRendersCell: KeyedInflight<Rendered> | null = null;
function inflightRenders(): KeyedInflight<Rendered> {
  if (!inflightRendersCell) {
    const log = process.env.ROSETACK_COALESCE_LOG === '1';
    inflightRendersCell = new KeyedInflight<Rendered>({
      timeoutMs: coalesceTimeout(),
      onJoin: (key) => { if (log) console.log('[rosetack] coalesce join', key); },
      onTimeout: (key) => { if (log) console.warn('[rosetack] coalesce timeout', key); },
    });
  }
  return inflightRendersCell;
}
const HOT_CACHE_MAX = 300;
function hotCacheEvict(): void {
  while (hotCache.size >= HOT_CACHE_MAX) {
    const oldest = hotCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    hotCache.delete(oldest);
  }
}
const HOT_TTL = 10_000;

// An invalidation is only sound if it lands AFTER the mutation commits. The clear used to
// sit at the top of the non-GET handler - before the app's write …
let hotGen = 0;
/**
 * Drop cached responses. With paths, only entries whose pathname is one of them (or sits
 * below one) go; without, the whole cache does. Returns how many entries were dropped.
 */
function invalidateHot(paths?: string[] | null): number {
  hotGen++;
  let dropped = 0;
  if (!paths) {
    dropped = hotCache.size;
    hotCache.clear();
    // The static file cache may hold a just-deleted ISR document for its
    // re-stat window; a full invalidation drops it outright.
    fileCache.clear();
  } else {
    const wanted = paths.map((p) => p.replace(/\/+$/, '') || '/');
    const matches = (pathname: string): boolean =>
      wanted.some((p) => pathname === p || pathname.startsWith(p === '/' ? '/' : p + '/'));
    for (const key of [...hotCache.keys()]) {
      const pathname = key.split('|')[0]!;
      if (matches(pathname)) {
        hotCache.delete(key);
        dropped++;
      }
    }
    for (const key of [...fileCache.keys()]) {
      if (matches(key.replace(/\/+$/, '') || '/')) fileCache.delete(key);
    }
  }
  const invalidatePath = (mod as any)?.invalidatePath;
  if (paths && typeof invalidatePath === 'function') {
    for (const p of paths) invalidatePath(p);
  } else {
    const fn = (mod as any).invalidateRenderCache;
    if (typeof fn === 'function') fn();
  }
  return dropped;
}
// An app that mutates state OUTSIDE a request - a queue consumer, a cron, a $store write
// from a websocket handler - has no non-GET request to hang the invalidation on …
(globalThis as unknown as { __rosetackInvalidateHot?: () => void }).__rosetackInvalidateHot = () => { invalidateHot(); };

/**
 * The tag/path index for this deployment: pathname -> tags, persisted under
 * dist/.rosetack/cache-index.json, plus the epoch that guards write-backs.
 */
const cacheIndex = new CacheIndex(dist);
const revalidateHost = installRevalidateHost({
  dir: dist,
  index: cacheIndex,
  invalidateHot,
  invalidateRender: () => {
    const fn = (mod as any)?.invalidateRenderCache;
    if (typeof fn === 'function') fn();
  },
});

const gzipFallback: zlib.ZlibOptions = { level: 6 };

function pickEncoding(raw: Buffer, accept: string): 'br' | 'gzip' | null {
  // This server writes brotli and gzip only: a client that ranks deflate
  // first must fall through to what it also accepts, not to identity.
  const enc = pickContentEncoding(accept, raw.length, ['br', 'gzip']);
  return enc === 'br' || enc === 'gzip' ? enc : null;
}

// Vary is a list header, and two independent parties write it: the server negotiates the
// body on Accept-Encoding …
function addVary(res: http.ServerResponse, dim: string): void {
  const have = res.getHeader('vary');
  const raw = have == null ? '' : Array.isArray(have) ? have.join(', ') : String(have);
  const parts = raw.split(',').map((s: string) => s.trim()).filter(Boolean);
  if (!parts.some((p: string) => p.toLowerCase() === dim.toLowerCase())) parts.push(dim);
  res.setHeader('Vary', parts.join(', '));
}

const NO_COMPRESS_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.ico',
  '.woff', '.woff2', '.mp4', '.webm', '.mp3', '.m4a', '.ogg', '.wav', '.pdf', '.zip', '.gz', '.br',
]);

/**
 * asset (writeBrotli). Compressing those bytes again here costs the same
 * multi-hundred-millisecond synchronous pass - measured: ~290 ms blocked for a
 * 194 KB vendor bundle, ~3.3 s for a 2.2 MB one - on the event loop, inside a
 * request. Reuse the sibling instead. Freshness is the whole safety argument:
 * the sibling must be at least as new as the raw file, so a file replaced in
 * place after the build (or an ISR re-render that rewrote it) is newer than its
 * sibling and falls back to compressing in-process. A stale sibling is
 * therefore unservable - the worst case is the old cost, never wrong bytes.
 */
function prebuiltBro(filePath: string, rawMtimeMs: number): Buffer | null {
  try {
    const brPath = filePath + '.br';
    const s = fs.statSync(brPath);
    if (!s.isFile() || s.mtimeMs < rawMtimeMs) return null;
    return fs.readFileSync(brPath);
  } catch {
    return null;
  }
}

function encodedBody(entry: { raw: Buffer; br?: Buffer; gzip?: Buffer }, enc: 'br' | 'gzip'): Buffer {
  if (enc === 'br') return (entry.br ??= zlib.brotliCompressSync(entry.raw, brotliFast));
  return (entry.gzip ??= zlib.gzipSync(entry.raw, gzipFallback));
}

const brotliAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
async function encodedBodyAsync(
  entry: { raw: Buffer; br?: Buffer; gzip?: Buffer },
  enc: 'br' | 'gzip',
): Promise<Buffer> {
  if (enc === 'br') return (entry.br ??= await brotliAsync(entry.raw, brotliFast));
  return (entry.gzip ??= await gzipAsync(entry.raw, gzipFallback));
}

/**
 * One access line per request on stdout - the same greppable shape the CLI's
 *
 * prod-server had NO access log at all: the platform request log showed a
 * status and a duration, and the server itself said nothing, so a blank first
 * visit was reported repeatedly with nothing to read. Every response exit in
 * the http handler calls this, which makes a log export readable line by line
 * against what the render actually produced.
 */
function writeAccessLine(req: any, res: any, bytes: number): void {
  console.log(`${new Date().toISOString().slice(0, 19)}Z ${req.method} ${req.url} ${res.statusCode} ${bytes}B`);
}

// Normalize a request target: absolute-form request lines (proxy style, which
// RFC allows) must not be joined onto an origin twice - strip to path+search.
function relTarget(u: string): string {
  if (u.startsWith('http://') || u.startsWith('https://')) {
    try {
      const p = new URL(u);
      return p.pathname + p.search;
    } catch {
      return '/';
    }
  }
  return u;
}

// The hot cache is a SHARED store, so its key must name the representation exactly: same
// path, same cookie, same negotiated language.
function ruleTags(pathname: string): string[] {
  const fn = (mod as any)?.cacheTagsFor;
  if (typeof fn !== 'function') return [];
  try { return fn(pathname) ?? []; } catch { return []; }
}

/** One key per representation: the pathname is the identity, the cookie and the
 *  negotiated dimensions are the variance. The query is NOT part of it - a
 *  `/posts?page=2` entry must not outlive a `revalidateTag('posts')`, whose
 *  matching (and the epoch guard) is on the pathname alone. */
function hotKey(target: string, cookieHeader: string, dims: string[]): string {
  const pathname = target.split('?')[0] || '/';
  return pathname + '|' + fnv1a32(cookieHeader + '\u0000' + dims.join('\u0000'));
}

// The headers the matched route declared with `export const hotVary`. Matching is on
// pathname (never the query), so one declaration covers every URL a dynamic route serves.
function hotVaryNames(target: string): string[] {
  return mod?.hotVaryFor?.(target.split('?')[0]!) ?? [];
}

/** A read-only header view over a buffered header snapshot (or a live Headers). */
interface HeaderBag {
  get(name: string): string | null;
}
function headerBag(head: Record<string, string | string[]>): HeaderBag {
  return {
    get(name: string): string | null {
      const v = head[name.toLowerCase()];
      if (v === undefined) return null;
      return Array.isArray(v) ? v.join(', ') : v;
    },
  };
}

// A response that declares it must not be STORED by a shared cache - or that varies on a
// dimension the key does not carry …
function refusesStore(response: HeaderBag, carried: string[] = []): boolean {
  const cc = (response.get('cache-control') || '').toLowerCase();
  for (const part of cc.split(',')) {
    const eq = part.indexOf('=');
    const name = (eq < 0 ? part : part.slice(0, eq)).trim();
    const value = eq < 0 ? '' : part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    // A shared store must not replay a response that demands revalidation or forbids
    // reuse before the client checks the origin; max-age=0 is the same instruction.
    if (name === 'no-store' || name === 'private' || name === 'no-cache' || name === 'must-revalidate') return true;
    if (name === 'max-age' && value !== '' && Number(value) === 0) return true;
  }
  const vary = response.get('vary');
  if (vary) {
    for (const dim of vary.split(',')) {
      const d = dim.trim().toLowerCase();
      if (d === '' || d === 'accept-encoding') continue;
      // Carried dimensions are partitioned in the store, so declaring them is a reason to
      // KEEP the response, not to drop it: accept-language is carried unconditionally …
      if (d === 'accept-language' || carried.includes(d)) continue;
      return true;
    }
  }
  return false;
}

async function refetchHot(pathname: string, cookieHeader: string, dims: string[], names: string[]): Promise<void> {
  const gen = hotGen;
  const epoch = cacheIndex.currentEpoch();
  const headers: Record<string, string> = { 'user-agent': 'rosetack-hot' };
  if (cookieHeader) headers.cookie = cookieHeader;
  // The warm render must negotiate the SAME dimensions the entry it fills is keyed by: a
  // header-less warm render stored under a language (or a declared header) key would serve …
  if (dims[0]) headers['accept-language'] = dims[0];
  for (let i = 0; i < names.length; i++) if (dims[i + 1]) headers[names[i]!] = dims[i + 1]!;
  const store: Record<string, unknown> = {};
  const response = await runIsolatedIn(store, () => handle!(new Request('http://localhost' + pathname, { headers })));
  const csp = response.headers.get('content-security-policy') || '';
  const key = hotKey(pathname, cookieHeader, dims);
  if (!cacheable(response.status) || csp.includes('nonce-') || refusesStore(response.headers, names)) {
    hotCache.delete(key);
    return;
  }
  // set-cookie is a list header: forEach delivers it per value, so a plain object
  // assignment keeps only the last one.
  const head: Record<string, string | string[]> = {};
  const cookies = response.headers.getSetCookie?.() ?? [];
  response.headers.forEach((v, k) => { if (k !== 'content-length' && k !== 'date' && k !== 'content-encoding') { if (cookies.length && k.toLowerCase() === 'set-cookie') return; head[k] = v; } });
  if (cookies.length) head['set-cookie'] = cookies;
  // AC (BUG.md): same cross-visitor Set-Cookie leak on the warm path. The boot/refresh warm
  // render carries no cookie, so its key is the anonymous slot …
  if (!cookieHeader && cookies.length) { hotCache.delete(key); return; }
  const raw = Buffer.from(await response.arrayBuffer());
  // An invalidation landed while this render was in flight: the bytes may predate it, and
  // the cache was already cleared - the tag index epoch is the second witness (a
  // revalidateTag/revalidatePath moved it).
  if (gen !== hotGen || epoch !== cacheIndex.currentEpoch()) return;
  hotCacheEvict();
  hotCache.set(key, {
    raw,
    headers: head,
    // AM (BUG.md): the warm render stores the same validator the request path would have
    // derived from these bytes …
    etag: responseEtag(response, raw),
    fetchedAt: Date.now(),
    status: response.status,
  });
  // The render's own declarations, on the same bag the tags were collected in.
  const tags = [...tagsOfStore(store), ...ruleTags(pathname.split('?')[0]!)];
  if (tags.length) cacheIndex.record(pathname, [...new Set(tags)], epoch);
}

// The warm/ISR rebuild lane shares the same registry contract as the request
// path, but with no waiter bound: a background refresh has no client waiting on
// it, so it must not be abandoned halfway. Keyed by the hot representation key
// (the warm render is synthetic: no query, and its dims are the entry's), with
// the generation/epoch as the join generation: a request that started after an
// invalidation never rides a warm render that started before it, while the old
// render may still finish - its write-back is refused by refetchHot's own check.
const inflightWarms = new KeyedInflight<void>({ timeoutMs: 0 });
function warmHot(pathname: string, cookieHeader: string, dims: string[], names: string[]): void {
  const wkey = hotKey(pathname, cookieHeader, dims);
  void inflightWarms.run(
    `warm:${wkey}`,
    () => refetchHot(pathname, cookieHeader, dims, names),
    { generation: `${hotGen}:${cacheIndex.currentEpoch()}` },
  )
    .catch(() => {
      const e = hotCache.get(wkey);
      if (e) { e.refreshing = false; e.fetchedAt = Date.now() - HOT_TTL + 2000; }
    })
    .finally(() => {
      const e = hotCache.get(wkey);
      if (e) e.refreshing = false;
    });
}

async function tryHot(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (req.method !== 'GET') return false;
  const q = relTarget(req.url || '/');
  const cookieHeader = String(req.headers.cookie || '');
  // Same normalization the request path below applies: a key is per representation, and
  // `en-US` / `en-us` are the same representation.
  const names = hotVaryNames(q);
  const dims = hotVaryValues(q.split('?')[0]!, mod?.hotVaryFor, (n) => req.headers[n] as string | undefined);
  const key = hotKey(q, cookieHeader, dims);
  const entry = hotCache.get(key);
  if (!entry) return false;
  const age = Date.now() - entry.fetchedAt;
  if (age > HOT_TTL && !entry.refreshing) {
    entry.refreshing = true;
    warmHot(q, cookieHeader, dims, names);
  }
  res.statusCode = entry.status ?? 200;
  for (const k in entry.headers) res.setHeader(k, entry.headers[k]);
  cacheState(res, age > HOT_TTL ? 'STALE' : 'HIT');
  // The memoized headers come from the edge response, which carries the app's own
  // dimensions but never the server's negotiation dimension …
  addVary(res, 'Accept-Encoding');
  res.setHeader('ETag', entry.etag);
  // RFC 9111 Age: how old this cached representation already is, so a shared
  // cache downstream does not restart its window from zero on every hop.
  res.setHeader('Age', String(Math.max(0, Math.floor(age / 1000))));
  if (ifNoneMatch(req.headers['if-none-match'], entry.etag)) {
    res.statusCode = 304;
    res.end();
    writeAccessLine(req, res, 0);
    return true;
  }
  const enc = pickEncoding(entry.raw, String(req.headers['accept-encoding'] || ''));
  if (enc) {
    res.setHeader('Content-Encoding', enc);
    const body = await encodedBodyAsync(entry, enc);
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
    writeAccessLine(req, res, body.length);
  } else {
    res.setHeader('Content-Length', String(entry.raw.length));
    res.end(entry.raw);
    writeAccessLine(req, res, entry.raw.length);
  }
  return true;
}

function cacheable(status: number): boolean {
  return status === 200 || status === 404;
}

function fillHot(
  pathname: string,
  cookieHeader: string,
  dims: string[],
  names: string[],
  status: number,
  head: Record<string, string | string[]>,
  setCookies: string[],
  memo: { raw: Buffer; br?: Buffer; gzip?: Buffer },
  etag: string,
  gen: number,
  epoch: number,
  tags: string[],
): void {
  // The render behind these bytes may predate an invalidation that landed while it ran.
  if (gen !== hotGen || epoch !== cacheIndex.currentEpoch()) return;
  if (!cacheable(status)) return;
  const bag = headerBag(head);
  const csp = bag.get('content-security-policy') || '';
  if (csp.includes('nonce-')) return;
  // The declared cacheability contract (BUG.md AB): a response that says it must not be
  // stored, or that varies on a dimension the key does not carry …
  if (refusesStore(bag, names)) return;
  if (status === 404 && hotCache.size >= HOT_CACHE_MAX) return;
  // AC (BUG.md): a Set-Cookie replayed from the anonymous (empty-cookie) key is a
  // cross-visitor leak - session fixation, or a shared, readable CSRF token.
  if (!cookieHeader && setCookies.length) return;
  hotCacheEvict();
  hotCache.set(hotKey(pathname, cookieHeader, dims), {
    ...memo,
    headers: head,
    etag,
    fetchedAt: Date.now(),
    status,
  });
  const allTags = [...tags, ...ruleTags(pathname.split('?')[0]!)];
  if (allTags.length) cacheIndex.record(pathname, [...new Set(allTags)], epoch);
}

const fileCache = new Map<string, { filePath: string; raw: Buffer; br?: Buffer; gzip?: Buffer; compressed: boolean; etag: string; mtimeMs: number; size: number; ino: number; checkedAt: number }>();
// Bounded re-stat window: the per-request statSync is a cache-invalidation probe only
// (bytes always come from the in-memory entry) …
const STATIC_RESTAT_MS = 2_000;

/**
 * Is a cached static entry still the file on disk? The re-stat probe used to compare
 * mtimeMs alone, so an in-place replacement that kept the timestamp (a same-second
 * write, a coarse filesystem clock, a deliberate utimes restore) served the old bytes
 * and the old ETag forever. Size catches almost every real replacement on its own;
 * ino catches a same-size one where the platform reports it (0 means "not available").
 * Exported for the regression test only - the server half is not otherwise reachable.
 */
export function statMatchesEntry(
  entry: { mtimeMs: number; size: number; ino: number },
  st: { isFile(): boolean; mtimeMs: number; size: number; ino: number },
): boolean {
  if (!st.isFile()) return false;
  if (st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) return false;
  if (entry.ino && st.ino && st.ino !== entry.ino) return false;
  return true;
}
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.webmanifest': 'application/manifest+json',
};

try {
  const raw = fs.readFileSync(new URL('../.env', import.meta.url), 'utf-8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
} catch { /* no .env: fine */ }
// A production dist carries no project config: TLS and timeout overrides come
// from the environment (including dist/.env, loaded above), the same names the
// CLI accepts.
const envTls = process.env.ROSETACK_TLS_CERT && process.env.ROSETACK_TLS_KEY
  ? { cert: process.env.ROSETACK_TLS_CERT, key: process.env.ROSETACK_TLS_KEY, passphrase: process.env.ROSETACK_TLS_PASSPHRASE }
  : undefined;
const serverOptions = resolveServerOptions({ https: envTls });
const timeouts = serverOptions.timeouts;
const REVALIDATE_TOKEN = process.env.rosetack_REVALIDATE_TOKEN || '';
/** The same 1 MB byte budget the dev server and `serve` apply to bodies. */
const MAX_BODY = Number(process.env.rosetack_MAX_BODY) || 1024 * 1024;
// The durable job worker for a deployed dist. The project root is dist/.. (the
// queue file is .rosetack/jobs.db there unless ROSETACK_JOBS_DB says otherwise);
// an unwritable deploy falls back to the memory store with a warning.
const jobQueue = openJobQueue({ root: path.resolve(dist, '..') });
jobQueue?.installShutdownHook();
jobQueue?.start();
function handleRevalidate(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (req.method !== 'POST' || !req.url!.startsWith('/__rosetack/revalidate')) return false;
  if (!REVALIDATE_TOKEN) { res.statusCode = 404; res.end(); return true; }
  if (!tokenEqual(req.headers['x-rosetack-token'], REVALIDATE_TOKEN)) {
    res.statusCode = 403; res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid token' })); return true;
  }
  readBodyBounded(req, res, timeouts.readBodyTimeout, MAX_BODY, (raw) => {
    const body = raw.toString('utf-8');
    try {
      const payload = JSON.parse(body || '{}');
      // `{ all }`, `{ tag }` / `{ tags }`, `{ path }` / `{ paths }`; `prefix: true`
      // widens a tag or path to its prefix. The host drops the ISR files, the hot
      // entries and the render memo, and moves the epoch so an in-flight render
      // cannot write its pre-invalidation bytes back.
      const outcome = revalidateHost.run(payload);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ revalidated: true, ...outcome }));
    } catch (e: any) {
      res.statusCode = 400; res.end(JSON.stringify({ error: String(e).slice(0, 120) }));
    }
  }, { destroyOnLimit: true });
  return true;
}

// The Go binary and the edge adapter both apply the build's baked headers to
// documents. The Node production server used to serve the same bytes with only
// Content-Type/ETag/Cache-Control, so a route's CSP silently disappeared here.
const bakedHeaders: {
  default?: Record<string, string>;
  routes?: Array<{ pattern: string; headers: Record<string, string> }>;
} = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(dist, 'headers.json'), 'utf8')); }
  catch { return {}; }
})();
const bakedHeaderCache = new Map<string, Record<string, string>>();
const bakedPatternMatches = (pattern: string, pathname: string): boolean => {
  const p = pattern.split('/');
  const q = pathname.split('/');
  return p.length === q.length && p.every((part, i) => part.startsWith(':') || part === q[i]);
};
function bakedHeadersFor(pathname: string): Record<string, string> {
  const hit = bakedHeaderCache.get(pathname);
  if (hit) return hit;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(bakedHeaders.default ?? {})) out[k.toLowerCase()] = String(v);
  for (const r of bakedHeaders.routes ?? []) {
    if (!bakedPatternMatches(r.pattern, pathname)) continue;
    for (const [k, v] of Object.entries(r.headers ?? {})) out[k.toLowerCase()] = String(v);
  }
  bakedHeaderCache.set(pathname, out);
  return out;
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string | null, rawUrl: string): boolean {
  if (pathname === null) return false;
  if (pathname.includes('\0') || pathname.includes('..')) return false;
  if (!isPublicStaticPath(pathname)) return false;
  const ext = path.extname(pathname).toLowerCase();
  if (!TYPES[ext]) return false;
  // A root-level robots.txt/sitemap.xml/favicon.ico may live beside dist/; every
  // other file is answered from the public roots only.
  const roots = ROOT_FILES.has(pathname) ? [...resolveStaticRoots(), ...resolveRootFileRoots()] : resolveStaticRoots();
  let entry = fileCache.get(pathname);
  const hadEntry = entry;
  const hadEtag = entry?.etag;
  let st: fs.Stats | null = null;
  let valid = false;
  if (entry) {
    if (Date.now() - entry.checkedAt < STATIC_RESTAT_MS) {
      valid = true;
    } else {
      entry.checkedAt = Date.now();
      try {
        const s = fs.statSync(entry.filePath);
        if (statMatchesEntry(entry, s)) { st = s; valid = true; }
      } catch {
        // moved or deleted since it was cached: re-resolve below
      }
    }
  }
  if (!valid) {
    let filePath = '';
    for (const root of roots) {
      const candidate = path.join(root, pathname);
      if (!candidate.startsWith(root)) continue;
      try {
        const s = fs.statSync(candidate);
        if (!s.isFile()) continue;
        filePath = candidate;
        st = s;
        break;
      } catch {
        // a file in public/ is mountable at the root as well
        try {
          const pubCandidate = path.join(root, 'public', pathname);
          const ps = fs.statSync(pubCandidate);
          if (ps.isFile()) { filePath = pubCandidate; st = ps; break; }
        } catch { /* try the next root */ }
      }
    }
    // A --br-only tree carries each document once, as .br: decompress it into
    // the cache entry so every later step (etag, negotiate, 304) is unchanged.
    if (!st && pathname.endsWith('.html')) {
      for (const root of roots) {
        const candidate = path.join(root, pathname + '.br');
        if (!candidate.startsWith(root)) continue;
        try {
          const s = fs.statSync(candidate);
          if (!s.isFile()) continue;
          const brBytes = fs.readFileSync(candidate);
          st = s;
          entry = {
            filePath: candidate,
            raw: zlib.brotliDecompressSync(brBytes),
            br: brBytes,
            gzip: undefined,
            compressed: true,
            etag: `W/"${brBytes.length}-${s.mtimeMs}"`,
            mtimeMs: s.mtimeMs,
            size: s.size,
            ino: s.ino,
            checkedAt: Date.now(),
          };
          break;
        } catch {
          // try the next root
        }
      }
      if (entry) {
        fileCache.set(pathname, entry);
        if (fileCache.size > 500) fileCache.delete(fileCache.keys().next().value as string);
      }
    }
    if (!st) return false;
    if (!entry || entry.raw === undefined || entry.filePath !== filePath) {
      const raw = fs.readFileSync(filePath);
      const compressed = raw.length > 1024 && !NO_COMPRESS_EXT.has(ext);
      entry = {
        filePath,
        raw,
        br: compressed ? (prebuiltBro(filePath, st.mtimeMs) ?? undefined) : undefined,
        gzip: undefined,
        compressed,
        etag: `W/"${st.size}-${st.mtimeMs}"`,
        mtimeMs: st.mtimeMs,
        size: st.size,
        ino: st.ino,
        checkedAt: Date.now(),
      };
      fileCache.set(pathname, entry);
      if (fileCache.size > 500) fileCache.delete(fileCache.keys().next().value as string);
    }
  }
  // Unreachable - the miss path above just built one - but it pins the type
  // for the whole serve half below without a second cache lookup.
  if (!entry) return false;
  // Same vocabulary as the render/ISR lanes: a file that was already cached is
  // a HIT, a replaced one is the first REVALIDATED answer, a cold read a MISS.
  cacheState(res, !hadEntry ? 'MISS' : hadEtag !== entry.etag ? 'REVALIDATED' : 'HIT');
  res.statusCode = 200;
  res.setHeader('Content-Type', TYPES[ext]);
  res.setHeader('ETag', entry.etag);
  res.setHeader('Last-Modified', lastModified(entry.mtimeMs));
  addVary(res, 'Accept-Encoding');
  const isEntryDoc = pathname === '/' || pathname.endsWith('/') || TYPES[ext].startsWith('text/html');
  if (isEntryDoc) {
    for (const [k, v] of Object.entries(bakedHeadersFor(pathname))) res.setHeader(k, v);
  }
  const immutableAsset =
    pathname.startsWith('/chunks/') ||
    (pathname.startsWith('/public/') && rawUrl.includes('?v='));
  res.setHeader(
    'Cache-Control',
    isEntryDoc
      ? 'public, max-age=0, must-revalidate'
      : immutableAsset
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600',
  );
  // RFC 9111 Age: how long this representation has existed. A CDN that just
  // fetched a baked document must not count its own cache window from zero.
  if (isEntryDoc) res.setHeader('Age', String(Math.max(0, Math.floor((Date.now() - entry.mtimeMs) / 1000))));
  if (ifNoneMatch(req.headers['if-none-match'], entry.etag) || (!req.headers['if-none-match'] && ifModifiedSince(req.headers['if-modified-since'], entry.mtimeMs))) {
    res.statusCode = 304;
    res.end();
    writeAccessLine(req, res, 0);
    return true;
  }
  // Media elements ask for a byte range to seek: without 206 a <video> cannot
  // scrub, and Safari may refuse to play a file it cannot range at all. Only
  // the identity representation is ranged - a compressed variant has its own
  // length, and a client that asked for gzip did not ask for offsets.
  if (req.headers.range && ifRangeAllows(req.headers['if-range'], entry.etag, entry.mtimeMs)) {
    const parsed = parseByteRanges(String(req.headers.range), entry.raw.length);
    if (parsed.kind === 'invalid') {
      res.statusCode = 416;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Range', `bytes */${entry.raw.length}`);
      res.setHeader('Content-Length', '0');
      res.end();
      writeAccessLine(req, res, 0);
      return true;
    }
    if (parsed.kind === 'ranges' && parsed.ranges.length === 1) {
      const single = parsed.ranges[0]!;
      res.statusCode = 206;
      // A 206 is the identity slice: an encoding set earlier must not leak in.
      res.removeHeader('Content-Encoding');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Range', `bytes ${single.start}-${single.end}/${entry.raw.length}`);
      res.setHeader('Content-Length', String(single.end - single.start + 1));
      const slice = entry.raw.subarray(single.start, single.end + 1);
      res.end(slice);
      writeAccessLine(req, res, slice.length);
      return true;
    }
  }
  const accept = String(req.headers['accept-encoding'] || '');
  const enc = entry.compressed ? pickEncoding(entry.raw, accept) : null;
  if (enc) {
    // The encoded representation has other offsets: advertising bytes on it
    // would promise ranges this response cannot answer.
    res.setHeader('Content-Encoding', enc);
    const body = encodedBody(entry, enc);
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
    writeAccessLine(req, res, body.length);
  } else {
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(entry.raw.length));
    res.end(entry.raw);
    writeAccessLine(req, res, entry.raw.length);
  }
  return true;
}

const server = createHttpServer(async (req, res) => {
  trackResponseWrites(res, timeouts.writeTimeout);
  // One request id per request, echoed in the response and the access line: an
  // upstream id is reused only when it is a sane token.
  {
    const incoming = String(req.headers['x-request-id'] ?? '').trim();
    const rid = /^[A-Za-z0-9._-]{1,200}$/.test(incoming) ? incoming : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    (req as any).__rosetackRequestId = rid;
    res.setHeader('X-Request-Id', rid);
    // Server-Timing: the render time, opt-in so the default response is
    // unchanged. It must be set BEFORE the body is written, so res.end is
    // wrapped rather than listening for 'finish' (by then headers are sent).
    if (process.env.ROSETACK_SERVER_TIMING === '1') {
      const started = Date.now();
      const end = res.end.bind(res);
      (res as any).end = (...args: any[]) => {
        const existing = res.getHeader('Server-Timing');
        const metric = `total;dur=${Date.now() - started}`;
        try { res.setHeader('Server-Timing', existing ? `${existing}, ${metric}` : metric); } catch { /* already sent */ }
        return end(...args);
      };
    }
  }
  // The generation this request's renders belong to: captured before handle() runs …
  const reqGen = hotGen;
  const reqEpoch = cacheIndex.currentEpoch();
  const renderStore: Record<string, unknown> = {};
  try {
    await ready;
    if (handleRevalidate(req, res)) return;
    if (handleJobsEndpoint(req, res, jobQueue, REVALIDATE_TOKEN)) return;
    const target = (req.url || '/').split('?')[0]!;
    const ruleRedirect = (mod as any)?.redirectFor?.(target);
    if (ruleRedirect && req.method !== 'POST') {
      const location = String(ruleRedirect.to ?? '');
      res.statusCode = Number(ruleRedirect.status) || 308;
      res.setHeader('location', location);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!DOCTYPE html><title>Redirecting</title><p>Redirecting to <a href="${location}">${location}</a>.</p>`);
      writeAccessLine(req, res, 0);
      return;
    }
    // An app-declared limit is spent before the action or api handler runs.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const overLimit = checkLimit(mod?.routeLimits, mod?.matchRoute, (req.url || '/').split('?')[0]!, clientIp(req.headers, (req.socket as any)?.remoteAddress));
      if (overLimit) {
        res.statusCode = 429;
        res.setHeader('Retry-After', String(overLimit.retryAfter));
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Too many requests');
        writeAccessLine(req, res, 17);
        return;
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // The invalidation moves to the response's finish (or the client's disconnect): the
      // app's mutation commits INSIDE handle() below …
      let invalidated = false;
      const invalidateOnce = () => {
        if (invalidated) return;
        invalidated = true;
        invalidateHot();
      };
      res.on('finish', invalidateOnce);
      res.on('close', invalidateOnce);
    }
    if (hotCache.size > 0 && (await tryHot(req, res))) return;
    if (req.method === 'GET' && !req.headers.cookie && hotCache.size === 0) {
      for (const r of warmList) warmHot(r, '', [''], hotVaryNames(r));
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const rawUrl = relTarget(req.url || '/');
      let pathname: string | null = null;
      try {
        pathname = decodeURIComponent(new URL('http://localhost' + rawUrl).pathname);
      } catch {
        pathname = null;
      }
      if (serveStatic(req, res, pathname, rawUrl)) return;
      const p = pathname ?? rawUrl.split('?')[0]!;
      if (isBakedAssetPath(p)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=60');
        res.end('not found');
        writeAccessLine(req, res, 0);
        return;
      }
    }
    const url = requestOrigin(req, port) + relTarget(req.url || '/');
    const init: RequestInit = { method: req.method, headers: req.headers as any };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      (init as any).body = Readable.toWeb(req) as any;
      (init as any).duplex = 'half';
    }
    const cookieHeader = String(req.headers.cookie || '');
    // The negotiated dimensions are part of the representation's identity: they name the
    // hot-cache key below and the warm render that fills it.
    const hotTarget = relTarget(req.url || '/');
    const names = hotVaryNames(hotTarget);
    const dims = hotVaryValues(hotTarget.split('?')[0]!, mod?.hotVaryFor, (n) => req.headers[n] as string | undefined);
    if (earlyHintLinks.length && req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')) {
      try { res.writeEarlyHints({ link: earlyHintLinks }); } catch { /* client gone: the render still finishes */ }
    }
    const replayable = req.method === 'GET' || req.method === 'HEAD';
    // The socket peer rides the request object, not a header: a header is what the client
    // writes (x-forwarded-for) …
    const peer = (req.socket as any)?.remoteAddress ?? (req.connection as any)?.remoteAddress;
    const withPeer = (r: Request): Request => (peer ? Object.assign(r, { __rosetackPeer: peer }) : r);
    // Same-request coalescing. Only the anonymous, replayable GET is shared: a
    // render with a Cookie carries a session, and its store belongs to that one
    // visitor. A burst of crawlers or a launch storm is exactly the anonymous
    // case, and that is where N renders for one key hurt.
    //
    // The shared value is a BUFFERED render (a Response body is single-use), and
    // every render runs in its own store: a joiner never sees the owner's render
    // context. The real cache is filled by the OWNER of the in-flight entry,
    // inside its own render, BEFORE the promise resolves: a joiner can never
    // fill, and a timed-out (abandoned) task never writes back.
    const coalesceGen = `${reqGen}:${reqEpoch}`;
    /** Buffered form of one Response: everything a waiter needs to replay it. */
    const bufferOf = async (response: Response, tags: string[], shared: boolean): Promise<Rendered> => {
      const setCookies = response.headers.getSetCookie?.() ?? [];
      const head: Record<string, string | string[]> = {};
      response.headers.forEach((v, k) => {
        const name = k.toLowerCase();
        if (name === 'content-length' || name === 'date' || name === 'content-encoding') return;
        if (setCookies.length && name === 'set-cookie') return;
        head[name] = v;
      });
      const raw = response.body ? Buffer.from(await response.arrayBuffer()) : null;
      return {
        kind: 'buffer',
        status: response.status,
        head,
        setCookies,
        raw,
        memo: raw ? { raw } : null,
        etag: raw ? responseEtag(response, raw) : '',
        tags,
        shared,
      };
    };
    /** A render that belongs to this request alone (cookie/HEAD/POST, or a join
     *  whose owner's result turned out private). Never fills the cache here. */
    const plainRender = async (): Promise<Rendered> => {
      const response = await runIsolatedIn(renderStore, () => handle!(withPeer(new Request(url, init))));
      if (isEventStream(response)) return { kind: 'stream', status: response.status, response, shared: false };
      return bufferOf(response, tagsOfStore(renderStore), false);
    };
    /** The shared task: no Set-Cookie, no CSP nonce, no event stream may cross
     *  requests. The fill happens only for the entry's owner, before it settles.
     *  A failure rejects every waiter - no retry inside the shared task, because
     *  a retry storm is exactly what coalescing exists to absorb; the next
     *  request after the slot is cleared starts a fresh render. */
    const sharedRender = async (scope: CoalesceScope): Promise<Rendered> => {
      const store: Record<string, unknown> = {};
      const response = await runIsolatedIn(store, () => handle!(withPeer(new Request(url, init))));
      if (isEventStream(response)) return { kind: 'stream', status: response.status, response, shared: false };
      const setCookies = response.headers.getSetCookie?.() ?? [];
      const csp = response.headers.get('content-security-policy') || '';
      // A CSP nonce is minted per response, and an anonymous Set-Cookie is a
      // per-visitor artefact: neither may be replayed to another request.
      const shared = setCookies.length === 0 && !csp.includes('nonce-');
      const result = await bufferOf(response, tagsOfStore(store), shared);
      if (scope.isCurrent() && !scope.wasAbandoned() && shared && result.kind === 'buffer' && result.raw && req.method === 'GET') {
        // The generation/epoch captured by the owner's request: an invalidation
        // that landed while the render ran refuses this write, exactly as before.
        fillHot(hotTarget, cookieHeader, dims, names, result.status, result.head, result.setCookies, result.memo!, result.etag, reqGen, reqEpoch, result.tags);
      }
      return result;
    };
    let rendered: Rendered;
      if (replayable && req.method === 'GET' && !cookieHeader) {
      try {
        const owned = inflightRenders().runWithOwner(coalesceKey(hotTarget, cookieHeader, dims), sharedRender, { generation: coalesceGen });
        if (owned.owner) {
          rendered = await owned.promise;
      } else {
          const candidate = await owned.promise;
          // A joiner may only replay a shareable result. The owner's private
          // result (a Set-Cookie, a nonce, a stream) is consumed by its owner;
          // this request renders its own copy.
          rendered = candidate.kind === 'buffer' && candidate.shared ? candidate : await plainRender();
      }
      } catch (err) {
        // A shared render that rejects reaches every waiter. A timeout is not
        // retried: the task already had its whole budget - the request takes the
        // ordinary 500 error path.
        if (!isCoalesceTimeout(err)) console.warn('[rosetack] coalesced render failed:', (err as Error)?.message ?? err);
        throw err;
      }
    } else {
      try {
        rendered = await plainRender();
    } catch (err) {
      if (!replayable) throw err;
      console.warn('[rosetack] render failed, retrying once:', (err as Error)?.message ?? err);
      await new Promise((r) => setTimeout(r, 200));
        rendered = await plainRender();
    }
    }
    if (rendered.kind === 'stream') {
      const response = rendered.response;
    res.statusCode = response.status;
      // set-cookie is a list header: forEach delivers it per value and setHeader replaces.
    const setCookies = response.headers.getSetCookie?.() ?? [];
    response.headers.forEach((v, k) => { if (setCookies.length && k.toLowerCase() === 'set-cookie') return; res.setHeader(k, v); });
    if (setCookies.length) res.setHeader('set-cookie', setCookies);
    cacheState(res, 'MISS');
    addVary(res, 'Accept-Encoding');
      const bytes = await pipeWebResponse(req, res, response, timeouts.writeTimeout);
      writeAccessLine(req, res, bytes);
      return;
    }
    res.statusCode = rendered.status;
    for (const [k, v] of Object.entries(rendered.head)) res.setHeader(k, v);
    if (rendered.setCookies.length) res.setHeader('set-cookie', rendered.setCookies);
    // The bytes below were just rendered by handle(), not read from hotCache.
    cacheState(res, 'MISS');
    // The bytes below are content-negotiated on Accept-Encoding, so a cache must know the
    // response varies by it.
    addVary(res, 'Accept-Encoding');
    const accept = String(req.headers['accept-encoding'] ?? '');
    if (rendered.raw) {
      // AM (BUG.md): the validator is no longer HTML-only. A feed, a sitemap, a manifest
      // and a JSON API are documents a client revalidates too …
      // RFC 9110: a 304 must carry the validators a 200 would have carried.
      res.setHeader('ETag', rendered.etag);
      if (req.method === 'GET' && ifNoneMatch(req.headers['if-none-match'], rendered.etag)) {
        res.statusCode = 304;
        res.end();
        writeAccessLine(req, res, 0);
        return;
      }
      // Any compressible type is negotiated here, not only HTML; the size
      // threshold, q-values, event streams, ranges, and no-transform decide.
      const memo = rendered.memo ?? { raw: rendered.raw };
      const enc = shouldCompressResponse({ method: req.method, status: rendered.status, headers: headToHeaders(rendered.head), acceptEncoding: accept, bodyLength: rendered.raw.length })
        ? pickEncoding(rendered.raw, accept)
        : null;
      const body = enc ? await encodedBodyAsync(memo, enc) : rendered.raw;
      // The bytes are fully buffered, so the length is known: without it Node frames
      // the response as chunked, which reads as a stream on the wire.
      if (enc) {
        res.setHeader('Content-Encoding', enc);
      }
      res.setHeader('Content-Length', String(body.length));
      // A coalesced owner already filled the hot cache inside its shared render;
      // a private render (cookie/HEAD/POST/retry) fills from its own bytes here.
      if (!rendered.shared && req.method === 'GET') {
        fillHot(hotTarget, cookieHeader, dims, names, rendered.status, rendered.head, rendered.setCookies, memo, rendered.etag, reqGen, reqEpoch, rendered.tags);
      }
      res.end(body);
      writeAccessLine(req, res, body.length);
    } else {
      res.end();
      writeAccessLine(req, res, 0);
    }
  } catch (err) {
    console.error('[rosetack] request failed:', (err as Error)?.stack ?? err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    }
    res.end('server error');
    writeAccessLine(req, res, 13);
  }
}, serverOptions.https);

if (!process.env.VERCEL) {
  applyServerTimeouts(server, timeouts);
  // A bare listen(port) binds EVERY interface: the app (write endpoints included) answers
  // the whole LAN, not just the machine that started it.
  const host = process.env.ROSETACK_HOST || '127.0.0.1';
  const scheme = serverOptions.https ? 'https' : 'http';
  server.listen(port, host, () => {
    console.log(`🌹 RoseTack prod server on ${scheme}://${host}:${port}`);
  });

  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.log(`rosetack: ${signal} - draining in-flight requests`);
    void drainServer(server, {
      reason: signal,
      timeoutMs: timeouts.shutdownTimeout,
      hooks: () => runShutdownHooks(signal),
      log: (message) => console.log('rosetack:', message),
    }).then((result) => {
      console.log(`rosetack: prod server ${result.drained ? 'drained' : 'forced'} in ${result.durationMs}ms`);
      process.exit(result.timedOut ? 1 : 0);
    });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

export default server;

export { onShutdown, runShutdownHooks };

void mod?.invalidateRenderCache;
