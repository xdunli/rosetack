// rosetack CLI - simplest possible SSR + static server
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as zlib from 'zlib';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { spawn, spawnSync } from 'child_process';
import * as esbuild from 'esbuild';
import { pathToFileURL, fileURLToPath } from 'url';
import { promisify } from 'util';
import { AsyncLocalStorage } from 'async_hooks';
import { Worker } from 'worker_threads';
import { assertEmittedJsParseable, buildProject, resolveProjectLayers, scanRoseFiles, scanComponentFiles, loadConfig, RoseError, errorInfo, codeFrame, styleOnlyChange, __compileCacheStats, type RouteInfo } from '../compiler/index.js';
import { runCheck, printCheckIssues, checkErrors, projectTsconfig } from './check.js';
import { prunePrerendered } from '../compiler/rm-fast.js';
import { CacheIndex, installRevalidateHost, isrFileFor } from './cache-index.js';
import { getHtmlShell, getClientSource, getStyles, shellOpen, clientScriptTag, securityHeaders, mintNonce, setBundleMode, setExtraCsp, setExtraSecurityHeaders, streamErrorDocument } from './shell.js';
import { streamPprShell, isPprPath, readPprShell } from './ppr.js';
import { generatePwaFiles, injectPwaHead, type PwaOptions } from '../pwa.js';
import { beginStageBatch, endStageBatch } from '../export/desktop-shell.js';
import { AI_PROMPT } from './prompt.js';
import { createEdgeHandler } from './edge.js';
import { drainServer, runShutdownHooks } from './shutdown.js';
import { requestOrigin } from './origin.js';
import { hotVaryValues } from './hot-vary.js';
import { earlyHintLinks as earlyHintLinksOf } from './early-hints.js';
import { KeyedInflight, type CoalesceScope } from './coalesce.js';
import { watchTree } from './watch.js';
import { ifModifiedSince, ifNoneMatch, lastModified, responseEtag, tokenEqual } from './validator.js';
import { checkLimit, clientIp } from './limit.js';
import { applyServerTimeouts, createHttpServer, readBodyBounded, resolveServerOptions, trackResponseWrites, SERVER_TIMEOUT_DEFAULTS, type TlsOptions } from './server-options.js';
import { pickContentEncoding, shouldCompressResponse } from './compression.js';
import { ifRangeAllows, parseByteRanges } from './range.js';
import { isEventStream, pipeWebResponse } from './stream.js';
import { createPluginContext } from './plugin-caps.js';
import { Devtools, extractSerializedState, isLoopbackHost, redactUrl } from './devtools.js';
import { handleJobsEndpoint, openJobQueue, type JobQueue } from './jobs.ts';
import {
  RUNTIME_CAPABILITIES,
  denoServerSource,
  effectiveCapabilities,
  highResNow,
  resolveRuntimePreset,
  runtimeEnv,
  runtimeLabel,
  runtimeNotice,
  type ResolvedRuntimePreset,
  type RuntimeCapabilities,
  type RuntimeEnv,
} from '../runtime-env.js';

import type * as ts from 'typescript';

// --- wire performance: compression + conditional caching (stdlib only) --- The Go binary already compresses; the Node server must match.
type Encoding = 'br' | 'gzip' | 'deflate';

function pickEncoding(req: any, size = Number.POSITIVE_INFINITY): Encoding | null {
  return pickContentEncoding(String(req.headers?.['accept-encoding'] || ''), size) as Encoding | null;
}

// Vary is a list header, and two independent parties write it: the framework negotiates the
// body on Accept-Encoding …
let serverTimingOn: boolean | undefined;
function serverTimingEnabled(): boolean {
  if (serverTimingOn === undefined) serverTimingOn = process.env.ROSETACK_SERVER_TIMING === '1';
  return serverTimingOn;
}
/** Add the render-to-response duration as a Server-Timing metric when enabled.
 *  Merged, never overwritten, so a route's own metrics survive. */
/** Echo the request id the render assigned, so a log line and a client error
 *  report can be joined. Absent when the request never reached the context. */
function applyRequestId(req: any, res: any): void {
  const id = req && req.__rosetackRequestId;
  if (typeof id === 'string' && id) res.setHeader('X-Request-Id', id);
}
function applyServerTiming(res: any): void {
  if (!serverTimingEnabled() || !res.__rosetackStartedAt) return;
  const total = Date.now() - (res.__rosetackStartedAt as number);
  const existing = res.getHeader('Server-Timing');
  const metric = `total;dur=${total}`;
  res.setHeader('Server-Timing', existing ? `${existing}, ${metric}` : metric);
}
/** Cache-Control for an ISR route. The browser must revalidate every time
 *  (max-age=0) so a stale document is never shown past its window, but a shared
 *  CDN cache can hold the document for the whole window (s-maxage) and keep
 *  serving it while revalidating (stale-while-revalidate) or when the origin is
 *  down (stale-if-error) - without those, a CDN saw max-age=0 and cached nothing. */
function isrCacheControl(seconds: number): string {
  const w = Math.max(1, Math.floor(seconds));
  return `public, max-age=0, s-maxage=${w}, stale-while-revalidate=${w}, stale-if-error=${w}`;
}
/** Answer /healthz and /readyz before the handler, in every server mode.
 *  A rendering server is "ready" once it can answer at all; serve adds the
 *  bundle-loaded check on top. */
function withProbes(handler: (req: any, res: any) => void): (req: any, res: any) => void {
  return (req, res) => {
    if (req.method === 'GET') {
      const pathName = pathnameOf(req.url || '/');
      if (pathName === '/healthz' || pathName === '/readyz') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.statusCode = 200;
        res.end(pathName === '/readyz' ? 'ready' : 'ok');
        return;
      }
    }
    handler(req, res);
  };
}
function addVary(res: any, dim: string): void {
  const have = res.getHeader('vary');
  const raw = have == null ? '' : Array.isArray(have) ? have.join(', ') : String(have);
  const parts = raw.split(',').map((s: string) => s.trim()).filter(Boolean);
  if (!parts.some((p: string) => p.toLowerCase() === dim.toLowerCase())) parts.push(dim);
  res.setHeader('Vary', parts.join(', '));
}


const brotliFast = { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 };

function compress(enc: Encoding, data: string | Buffer): Buffer {
  if (enc === 'br') return zlib.brotliCompressSync(data, { params: brotliFast });
  if (enc === 'gzip') return zlib.gzipSync(data);
  return zlib.deflateSync(data);
  
}

function createCompressor(enc: Encoding): zlib.Gzip | zlib.Deflate | zlib.BrotliCompress {
  if (enc === 'br') return zlib.createBrotliCompress({ params: brotliFast });
  if (enc === 'gzip') return zlib.createGzip();
  return zlib.createDeflate();
        /* a warm-up failure just means that route renders cold */
}

// Formats that are already compressed.
const NO_COMPRESS_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.ico',
  '.woff', '.woff2', '.mp4', '.webm', '.mp3', '.m4a', '.ogg', '.wav', '.pdf', '.zip', '.gz', '.br',
]);

// Extensions a vanished watch target must carry to count as a deleted source
// (the dev watcher's catch-up heuristic; scratch files have none).
const SOURCE_EXT = new Set(['.rose', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.json', '.html', '.svg']);

// The static layer's brotli form, built on demand and memoised on the cache entry: a client that only speaks gzip never pays a brotli pass.
function encodedFile(entry: { raw: Buffer; br?: Buffer; gzip?: Buffer }, enc: 'br' | 'gzip'): Buffer {
  if (enc === 'br') return (entry.br ??= zlib.brotliCompressSync(entry.raw, { params: brotliFast }));
  return (entry.gzip ??= zlib.gzipSync(entry.raw));
}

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

const gzipAsync = promisify(zlib.gzip);
const deflateAsync = promisify(zlib.deflate);
// The same compression off the event loop.
async function compressAsync(enc: Encoding, data: string | Buffer): Promise<Buffer> {
  if (enc === 'br') return brotliAsync(data, { params: brotliFast });
  if (enc === 'gzip') return gzipAsync(data);
  return deflateAsync(data);
}

// Send a full HTML document, compressed when the client accepts it. Async because the compression is - see compressAsync.
async function sendHtml(req: any, res: any, status: number, html: string, extraHeaders?: Record<string, string>): Promise<void> {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  applyRequestId(req, res);
  applyServerTiming(res);
  // A rendered document is a MISS by definition: no file answered, the server
  // just built these bytes. The static/ISR lanes overwrite this with their own
  // state before the body goes out.
  cacheState(res, 'MISS');
  // 'no-cache', not 'no-store': the document MAY be stored, but it must be revalidated before every reuse - which is exactly what the weak ETag below.
  if (!Object.keys(extraHeaders || {}).some((k) => k.toLowerCase() === 'cache-control')) {
    res.setHeader('Cache-Control', 'no-cache');
  }
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  // After the app's headers: a route may carry its own Vary, and the body
  // below is still content-negotiated - both dimensions must survive.
  addVary(res, 'Accept-Encoding');
  // A weak ETag over the rendered bytes: revalidation answers a bodiless 304 for dynamic renders too (a middleware makes every page route dynamic).
  // The `-` marks a content-derived tag, next to the file lane's size-mtime shape.
  const etag = 'W/"-' + createHash('sha1').update(html, 'utf8').digest('base64url').slice(0, 24) + '"';
  // RFC 9110: a 304 must carry the validators a 200 would have carried, so the header is
  // set BEFORE the match …
  res.setHeader('ETag', etag);
  if (ifNoneMatch(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }
  const enc = devMode ? null : pickEncoding(req, Buffer.byteLength(html));
  // The document is complete before the first byte leaves, so say how long it is:
  // without Content-Length Node frames the body as Transfer-Encoding: chunked,
  // which is indistinguishable on the wire from a real stream (and costs caches
  // and download progress their size). A streamed page never comes through here.
  if (enc) {
    const body = await compressAsync(enc, html);
    res.setHeader('Content-Encoding', enc);
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
  } else {
    res.setHeader('Content-Length', String(Buffer.byteLength(html)));
    res.end(html);
  }
}


// Hop-by-hop and framing headers describe ONE connection's encoding, not the
// representation: Node derives them itself when the body is written …
const FRAMING_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive']);

function writeWebHeaders(web: any, res: any): void {
  const cookies = web.headers.getSetCookie?.() ?? [];
  web.headers.forEach((v: string, k: string) => {
    if (cookies.length && k.toLowerCase() === 'set-cookie') return;
    if (FRAMING_HEADERS.has(k.toLowerCase())) return;
    res.setHeader(k, v);
    
  });
  if (cookies.length) res.setHeader('set-cookie', cookies);
}


async function sendWebResponse(req: any, web: any, res: any): Promise<void> {
  if (isEventStream(web)) {
    await pipeWebResponse(req, res, web, serverWriteTimeout);
    return;
  }
  const raw = Buffer.from(await web.arrayBuffer());
  writeWebHeaders(web, res);
  // Same dimension the streamed and buffered page branches declare: the worker that fronts
  // `rosetack serve` adds it to every dynamic response …
  addVary(res, 'Accept-Encoding');
  res.statusCode = web.status;
 // a short-circuit used to be the one exit in this server with no validator at all - a 302
 // from middleware, a JSON error from an auth guard, a static file the app served itself …
  if (raw.length > 0) {
    const etag = responseEtag(web, raw);
    // RFC 9110: a 304 must carry the validators a 200 would have carried.
    res.setHeader('ETag', etag);
    if (req && req.method === 'GET' && ifNoneMatch(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }
  }
  const accept = String(req?.headers?.['accept-encoding'] || '');
  const enc = shouldCompressResponse({ method: req?.method, status: web.status, headers: web.headers, acceptEncoding: accept, bodyLength: raw.length })
    ? pickContentEncoding(accept, raw.length)
    : null;
  if (enc) {
    const body = await compressAsync(enc, raw);
    res.setHeader('Content-Encoding', enc);
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
    return;
  }
  res.end(raw);
}

// Send a rendered page document - through onResponse first .
function pjaxFragment(html: string): string {
  const mi = html.indexOf('<main id="sk-main"');
  if (mi < 0) return html;
  const me = html.indexOf('</main>', mi);
  if (me < 0) return html;
  const main = html.slice(mi, me + '</main>'.length);
  const tm = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = tm ? tm[0] : '';
  return title + main;
}

function pjaxRequested(req: any): boolean {
  const h = req.headers;
  if (!h) return false;
  const v = typeof h.get === 'function' ? h.get('x-pjax') : h['x-pjax'];
  return !!v;
}

async function sendPage(req: any, res: any, ssrModule: any, hookCtx: any, page: any, routePath: string): Promise<void> {
  let status = page.status ?? 200;
  // The control-flow pair: a page (or one of its actions) called redirect() - the render threw the signal and the server bundle turned.
  if (page.redirect) {
    const target = escapeHtml(page.redirect);
    const body = `<!DOCTYPE html><title>Redirecting</title><p>Redirecting to <a href="${target}">${target}</a>.</p>`;
    let headers: Record<string, any> = pageHeaders(ssrModule, routePath, '');
    if (hookCtx) {
      const out = await ssrModule.runResponseHooks(hookCtx, new Response(body, {
        status,
        headers: { 'content-type': 'text/html; charset=utf-8', location: page.redirect, ...headers },
      }));
      status = out.status;
      headers = webHeadersToNode(out);
    }
    headers.location = page.redirect;
    // A cookie set during the action ($setCookie, a refreshed session, a sealed
    // flash value) must ride the redirect too - the browser follows the 3xx
    // and would otherwise never see it. The non-redirect path merges these;
    // this one used to drop them.
    if (page.setCookies?.length) {
      const existing = headers['set-cookie'];
      headers['set-cookie'] = existing ? [...[].concat(existing), ...page.setCookies] : page.setCookies;
    }
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Location', page.redirect);
    for (const [k, v] of Object.entries(headers)) if (k !== 'location') res.setHeader(k, v);
    // A redirect is a dynamic response too: declare the negotiated-encoding
    // dimension every other dynamic branch declares (merged, never overwritten).
    addVary(res, 'Accept-Encoding');
    res.end(body);
    return;
  }
 // Page.lang/page.dir are the locale the render used: the document's <html> attributes follow the route's [lang] segment.
  const nonce = nonceFor(ssrModule, routePath);
  // A nonce route is dynamic by construction (the compiler put it in dynamicRoutes)
  let html = getHtmlShell(page.html, page.state, page.head, page.csr !== false, page.lang, page.dir, nonce, page.shell !== false, ssrModule.sliceKeyFor?.(routePath) ?? null);
  if (pjaxRequested(req)) html = pjaxFragment(html);
  let headers: Record<string, any> = pageHeaders(ssrModule, routePath, nonce);
  // AR: cookies a middleware or page collected via $setCookie merge into the rendered
  // response …
  if (page.setCookies?.length) {
    const existing = headers['set-cookie'];
    headers['set-cookie'] = existing ? [...[].concat(existing), ...page.setCookies] : page.setCookies;
  }
  if (hookCtx) {
    // P0-3: the document's content-type travels WITH the Response.
    const out = await ssrModule.runResponseHooks(hookCtx, new Response(html, {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    }));
    status = out.status;
    headers = webHeadersToNode(out);
    // P0-4: a hook that READ the body and returned the same Response cannot have it read again (TypeError: body already used) - and that throw used.
    html = out.bodyUsed ? html : await out.text();
  }
  await sendHtml(req, res, status, html, headers);
}

// Static files: raw + whichever compressed form was asked for, cached per mtime (dev rebuilds change mtime; preview never does).
const fileCache = new Map<string, { mtimeMs: number; raw: Buffer; br?: Buffer; gzip?: Buffer; compressible: boolean; etag: string }>();

/**
 * Say where the bytes came from, on the wire. "Was this document just
 * rendered or served from the ISR file?" used to be answerable only by
 * timing; a header answers it in devtools and in a load-test log.
 * ROSETACK_CACHE_HEADER=0 turns it off (a site that spends its header budget
 * elsewhere, or pins an exact header set).
 */
const CACHE_STATE_HEADER = process.env.ROSETACK_CACHE_HEADER !== '0';
function cacheState(res: any, state: 'HIT' | 'MISS' | 'STALE' | 'REVALIDATED'): void {
  if (CACHE_STATE_HEADER) res.setHeader('x-rosetack-cache', state);
}

const __portArg = process.argv.find((a) => a === '--port' || a.startsWith('--port='));
if (__portArg) {
  const __v = __portArg.includes('=') ? __portArg.slice('--port='.length) : process.argv[process.argv.indexOf(__portArg) + 1];
  if (__v && Number(__v) > 0) process.env.PORT = __v;
}

// --strict-port: bind the asked port or die. The default hops up to 20 ports (nice for a
// human running dev) …
const STRICT_PORT = process.argv.includes('--strict-port');


const SRC_DIR = process.argv[3] && !process.argv[3].startsWith('-') ? path.resolve(process.argv[3]) : process.cwd();
// The deploy dir is ./dist of the directory the command ran from - a documented contract (tests/test-cli.mjs asserts it): building a project.
// `--out <dir>` (or `--out=<dir>`) overrides it, which is what lets two builds
// run side by side without fighting over one dist/.
const OUT_DIR = (() => {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--out' && process.argv[i + 1] && !process.argv[i + 1].startsWith('-')) return path.resolve(process.argv[i + 1]);
    if (arg.startsWith('--out=') && arg.length > 6) return path.resolve(arg.slice(6));
  }
  return path.join(process.cwd(), 'dist');
})();

/**
 * pathname -> cache tags, persisted beside the ISR files, and the epoch that
 * guards write-backs: a render that started before a revalidateTag/
 * revalidatePath refuses to write its pre-invalidation bytes.
 */
const cacheIndex = new CacheIndex(OUT_DIR);
const revalidateHost = installRevalidateHost({
  dir: OUT_DIR,
  index: cacheIndex,
  invalidateHot: () => {
    // This half keeps no in-memory response cache; the static file cache must
    // re-stat, and the render memo is cleared below.
    fileCache.clear();
    return 0;
  },
  invalidateRender: () => { if (invalidateHook) invalidateHook(); },
});

const PORT = Number(process.env.PORT) || 3000;

// Set by each long-running command from its resolved server options; the
// handlers below are shared by dev, preview, and serve.
let serverWriteTimeout: number = SERVER_TIMEOUT_DEFAULTS.writeTimeout;
let serverReadBodyTimeout: number = SERVER_TIMEOUT_DEFAULTS.readBodyTimeout;

// Import dist/server.js, cached until the file changes on disk. Preview and serve never rebuild, so they import dist/server.js itself.
let serverModule: any = null;
let serverMtime = -1;
let serverVersion = 0;

// Zero-dependency .env loading: KEY=VALUE lines from the project's .env.
function loadDotEnv(dir: string): void {
  try {
    const raw = fs.readFileSync(path.join(dir, '.env'), 'utf-8');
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
  } catch {  }
}
loadDotEnv(process.cwd());

async function loadServer(): Promise<any> {
  const file = path.join(OUT_DIR, 'server.js');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (!serverModule || mtimeMs !== serverMtime) {
    serverMtime = mtimeMs;
    serverVersion++;
    // A fresh FILE per version, not a ?v= query: the tsx loader (how the CLI runs) caches
    // by resolved path and would serve a stale module for a query-busted URL.
    let target = pathToFileURL(file).href;
    if (devMode) {
      const dir = path.join(SRC_DIR, '.rosetack-dev');
      const copy = path.join(dir, `server-${process.pid}-${serverVersion}.mjs`);
      // Write the new version, then drop the previous one: an rm -rf + mkdir per rebuild
      // measured 2.5x the cost of copy+unlink on Windows …
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.copyFile(file, copy);
      await fs.promises.rm(path.join(dir, `server-${process.pid}-${serverVersion - 1}.mjs`), { force: true });
      target = pathToFileURL(copy).href;
    }
    serverModule = await import(target);
  }
  return serverModule;
}

/** Write only when the bytes differ: an unchanged file keeps its mtime, so writeBrotli's freshness check skips it and the server's prebuiltBro stays valid. */
async function writeIfChanged(file: string, content: string): Promise<void> {
  let prev: string | null = null;
  try { prev = await fs.promises.readFile(file, 'utf-8'); } catch { /* new file: always write */ }
  if (prev !== content) await fs.promises.writeFile(file, content);
}

async function build(planned?: RuntimePlan): Promise<void> {
  // Say WHICH tree is being compiled, out loud. A build that silently compiled a different
  // directory than the one on screen cost a downstream project a day of debugging …
  if (!asJson) {
    const realSrc = (() => { try { return fs.realpathSync(SRC_DIR); } catch { return SRC_DIR; } })();
    console.log(`build ${SRC_DIR}${realSrc === SRC_DIR ? '' : ` (realpath ${realSrc})`} -> ${OUT_DIR}`);
  }
  // The runtime banner follows the tree line: the build's first line is its
  // contract (tests and log scrapers read it), and the runtime is context.
  const runtime = planned ?? runtimePlan();
  const minify = !devMode && !argv.includes('--no-minify');
  // --static-routes '/' ,'/admin' : force-bake the named routes even when the prerender
  // predicates skip them (a middleware wall, per-request state).
  const staticRoutes = (argv.find((a) => a.startsWith('--static-routes')) ? (flagArg('--static-routes') ?? '') : '')
    .split(',').map((x) => x.trim()).filter(Boolean);
  // `--pages /a,/blog/:id` prunes the tree to a route subset (a desktop
  // client ships no /admin document and no admin JS).
  const onlyPages = (flagArg('--pages') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  await typecheckBeforeBuild();
  const { routes, bundle, config } = await buildProject(SRC_DIR, OUT_DIR, { minify, incremental: devMode, pages: onlyPages.length ? onlyPages : undefined, cjs: argv.includes('--cjs'), sourcemap: argv.includes('--sourcemap'), cache: !argv.includes('--no-cache'), mode: devMode ? 'development' : 'production', onWarning: (message) => devtools?.addWarning(message) });
  // Dev: say which layer a page came from, so a multi-brand tree is debuggable
  // without opening routes.json.
  if (devMode) for (const r of routes) if (r.layer && r.layer !== '.') console.log(`  layer ${r.layer}: ${r.routePath} <- ${r.filePath}`);
  // Before anything serves it: every emitted JS file must be JavaScript, not TS that
  // happens to look like it - the server bundle …
  await assertEmittedJsParseable(OUT_DIR);
  const brotliQuality = config.brotli?.quality ?? 11;
  // dist/server.js is ESM in a .js file. Node >= 22.7 detects the syntax, but engines allow
  // 22.0-22.6 (where it parses as CJS and fails on import) …
  await writeIfChanged(path.join(OUT_DIR, 'package.json'), '{"type":"module"}\n');
  setBundleMode(bundle);
  // A CDN origin for images must be allowed by img-src, or the browser blocks
  // every variant the pipeline rewrites to it.
  setExtraCsp(config.csp?.connectSrc ?? '', [config.csp?.imgSrc ?? '', (config.images as { cdn?: string } | false | undefined) ? ((config.images as { cdn?: string }).cdn ?? '') : ''].filter(Boolean).join(' '));
  setExtraSecurityHeaders(config.securityHeaders);
  // Dev serves documents on demand (renderPage per request) so a save only has to
  // recompile, never re-render every route …
  // A full build bakes a fresh set of documents, so its tag index starts fresh too
  // (the prerender pass below records each route's tags as it writes the file).
  if (!devMode) cacheIndex.reset();
  const skipped = devMode ? [] : await prerender(routes, staticRoutes, flagArg('--bake-cookie') ?? '');
  await writeIfChanged(path.join(OUT_DIR, 'broken.json'), JSON.stringify(skipped));
  const ssrModule = await loadServer();
  // Sliced mode: each route's document inlines its OWN bundle, so each route needs its own
  // script hash …
  let routeHeaders: Array<{ pattern: string; headers: Record<string, string> }> = ssrModule.routeHeaders ?? [];
  if (bundle === 'sliced') {
    const merged = new Map<string, Record<string, string>>();
    for (const r of routeHeaders) merged.set(r.pattern, { ...r.headers });
    for (const r of routes) {
      const key = ssrModule.sliceKeyFor?.(r.routePath);
      if (!key) continue;
      const own = merged.get(r.pattern) ?? {};
      const hasOwnCsp = Object.keys(own).some((k) => k.toLowerCase() === 'content-security-policy');
      if (hasOwnCsp) continue;
      merged.set(r.pattern, { ...own, 'content-security-policy': securityHeaders(getClientSource(key))['Content-Security-Policy'] });
    }
    routeHeaders = [...merged].map(([pattern, headers]) => ({ pattern, headers }));
  }
  await writeIfChanged(path.join(OUT_DIR, 'headers.json'), JSON.stringify({
    default: securityHeaders(getClientSource()),
    routes: routeHeaders,
  }));
  // The document shell, with the three places a baker fills in: the route's <head> tags,
  // the SSR fragment, and the state script + inline bundle.
  await writeIfChanged(path.join(OUT_DIR, 'shell.html'),
    getHtmlShell('<!--rosetack:app-->', '{}', [], true, 'en', '', '', true, null)
      .replace('<div id="app"><!--rosetack:app--></div>', '<div id="app">\n    <!--rosetack:app-->\n  </div>')
      .replace('<script type="application/json" id="__rosetack_state">{}</script>', '<!--rosetack:tail-->')
      .replace('<title>RoseTack</title>', '<title>RoseTack</title>\n  <!--rosetack:head-->'));
  if (!devMode) await writeBrotli(OUT_DIR, brotliQuality, runtime.env);
  // --br-only: a desktop package ships the prerendered documents once, as their .br sibling
  // (a 2.3MB page + its 476KB copy becomes 476KB).
  if (argv.includes('--br-only') && !devMode) {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };
    for (const f of walk(OUT_DIR)) {
      if (f.endsWith('.html') && fs.existsSync(f + '.br')) fs.unlinkSync(f);
    }
  }
  if (!devMode) await analyze(OUT_DIR, (ssrModule.dynamicRoutes as string[] | undefined) ?? []);
  if (!devMode && config.budget) {
    const overruns = await enforceBudget(config.budget);
    if (overruns.length) {
      const enforce = (config.budget as { enforce?: boolean }).enforce !== false;
      for (const o of overruns) console.error(`rosetack ${enforce ? 'error' : 'warning'}: budget exceeded - ${o}`);
      if (enforce) {
        console.error('rosetack: build failed on a bundle budget (raise it in rosetack.config.js or drop budget.enforce)');
        process.exit(1);
      }
    }
  }
/** Enforce rosetack.config's bundle budgets after a production build. Returns
 *  the list of overruns so the caller can fail (or the caller prints them). */
async function enforceBudget(budget: any): Promise<string[]> {
  if (!budget || budget === false) return [];
  const { parseByteSize } = await import('../compiler/index.js');
  const overruns: string[] = [];
  const walk = async (dir: string): Promise<Array<{ file: string; bytes: number }>> => {
    const out: Array<{ file: string; bytes: number }> = [];
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { out.push(...await walk(full)); continue; }
      if (/\.(br|gz|map)$/.test(e.name)) continue;
      out.push({ file: path.relative(OUT_DIR, full).replace(/\\/g, '/'), bytes: (await fs.promises.stat(full)).size });
    }
    return out;
  };
  const files = await walk(OUT_DIR);
  const jsTotal = files.filter((f) => f.file.endsWith('.js')).reduce((n, f) => n + f.bytes, 0);
  const total = files.reduce((n, f) => n + f.bytes, 0);
  const check = (label: string, actual: number, limit: string | number | undefined): void => {
    if (limit === undefined) return;
    const max = parseByteSize(limit);
    if (actual > max) overruns.push(`${label}: ${(actual / 1024).toFixed(1)} KB over the ${(max / 1024).toFixed(1)} KB budget`);
  };
  check('client JS', jsTotal, budget.js);
  check('dist total', total, budget.total);
  if (budget.perRoute !== undefined) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, '.rosetack-build', 'routes.json'), 'utf-8')) as {
        routes?: Array<{ pattern: string; jsBytes?: number }>;
      };
      const max = parseByteSize(budget.perRoute);
      for (const r of manifest.routes ?? []) {
        if ((r.jsBytes ?? 0) > max) overruns.push(`route ${r.pattern}: ${((r.jsBytes ?? 0) / 1024).toFixed(1)} KB over the ${(max / 1024).toFixed(1)} KB per-route budget`);
      }
    } catch { /* no manifest: per-route budgets are skipped, totals still enforced */ }
  }
  return overruns;
}
  if (argv.includes('--analyze') && !devMode) await analyzeAssets(OUT_DIR, asJson);
  if (!devMode) await generateSitemap(OUT_DIR, config, ssrModule, SRC_DIR);

  const projectName = path.basename(SRC_DIR) || 'App';
  // Layers can supply public/ and src/pages/offline.rose too: resolve the
  // merged view once for the PWA helpers below.
  const layers = await resolveProjectLayers(SRC_DIR);
  const mergedPublic = layers.publicDir();
  const pwaCfg = resolvePwaConfig(config, projectName, !!layers.resolve('public/manifest.webmanifest') || !!layers.resolve('public/manifest.json'));
  if (pwaCfg) {
    try {
      const pwaOptions: PwaOptions = pwaCfg.options ?? { name: projectName };
      await generatePwaFiles(OUT_DIR, pwaOptions, mergedPublic ? path.dirname(mergedPublic) : SRC_DIR, await renderOfflineDocument(ssrModule, !!layers.resolve('src/pages/offline.rose')));
      // Head tags (manifest link + theme-color); registration rides the client bundle.
      await injectPwaIntoHtml(OUT_DIR, pwaOptions);
      await writeBrotli(OUT_DIR, brotliQuality, runtime.env);
    } catch (e) {
      console.error('rosetack: PWA generation failed:', e instanceof Error ? e.message : String(e));
    }
  }

  if (argv.includes('--static')) {
    const dyn = (ssrModule.dynamicRoutes as string[] | undefined) ?? [];
    const unbakedApi = Object.entries((ssrModule.apiPrerender ?? {}) as Record<string, boolean>)
      .filter(([, baked]) => !baked)
      .map(([routePath]) => routePath);
    const paramless = routes
      .filter((r) => r.paramNames.length > 0 && !((ssrModule.routeParams ?? {}) as Record<string, unknown>)[r.routePath])
      .map((r) => r.routePath);
    const problems = [...new Set([...dyn, ...unbakedApi, ...paramless, ...skipped])];
    if (problems.length > 0) {
      console.error('rosetack: --static export refused - these routes need a server:');
      for (const p of problems) console.error(`  ${p}`);
      console.error('(getContext()/$store()/$query(), csp.nonce, buffer = true, an unbaked /api route, a param route with no export const params, or a route the middleware walled)');
      console.error('drop --static to build the normal dist (the dynamic half renders on demand on Node/edge)');
      console.error('to bake selected routes anyway, drop --static and pass --static-routes <paths> (optionally --bake-cookie <cookie>)');
      process.exit(1);
    }
    console.log('rosetack: static export verified - every route is a baked file, no server needed');
  }
}

/**
 * Write dist/<file>.br next to every compressible text file. trade-off:
 * extension allowlist + zlib's default quality - a 30 KB document
 * compresses in ~10 ms at build time, once, forever.
 */
const BROTLI_EXT = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
const brotliAsync = promisify(zlib.brotliCompress);
const BROTLI_PARALLEL = 8;

/**
 * A worker pool for build-time precompression. Quality 11 (zlib's default,
 * which this pass has always used) costs ~860ms on a 520KB prerendered page -
 * so a 300-route app spent ~31s compressing, 96% of its cold build, and the
 * async pool it used runs on libuv's threadpool, fixed at 4 threads: real
 * threads scale with the machine instead (measured 2.1x on 16 cores; brotli
 * q11 is memory-bound, so it scales worse than a pure-CPU workload).
 *
 * The worker is built from a source string, so there is no extra file to ship
 * in the package or to resolve differently under tsx. It reads the file
 * itself (handing a 500KB buffer over per message would serialize on the main
 * thread) and always writes the .br: every text file gets a sibling, because
 * the server, the Go binary and the docs all assume one exists.
 */
function brotliPool(size: number, quality: number): { run: (file: string) => void; done: () => Promise<void> } {
  const src = `
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');
const fs = require('node:fs');
const params = { [zlib.constants.BROTLI_PARAM_QUALITY]: workerData.quality };
parentPort.on('message', (file) => {
  try {
    const raw = fs.readFileSync(file);
    fs.writeFileSync(file + '.br', zlib.brotliCompressSync(raw, { params }));
  } catch (e) { parentPort.postMessage(String((e && e.message) || e)); return; }
  parentPort.postMessage(null);
});
`;
  const workers: Worker[] = [];
  const waiting: string[] = [];
  let pending = 0;
  let failure: string | null = null;
  const pump = (): void => {
    // Each worker holds at most one job: a message in flight IS the busy flag,
    // and the reply returns the worker to the queue.
    for (const w of workers) {
      if (waiting.length === 0) break;
      if (busy.has(w)) continue;
      busy.add(w);
      pending++;
      w.postMessage(waiting.shift()!);
    }
  };
  const busy = new Set<Worker>();
  for (let i = 0; i < size; i++) {
    const w = new Worker(src, { eval: true, workerData: { quality } });
    w.on('message', (err) => {
      pending--;
      busy.delete(w);
      if (err) failure = failure ?? String(err);
      pump();
    });
    w.on('error', (e) => { failure = failure ?? String(e?.message ?? e); busy.delete(w); });
    workers.push(w);
  }
  return {
    run: (file: string) => { waiting.push(file); pump(); },
    done: async () => {
      while (pending > 0 || waiting.length > 0) {
        if (failure) break;
        pump();
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all(workers.map((w) => w.terminate()));
      if (failure) throw new Error(failure);
    },
  };
}

async function writeBrotli(dir: string, quality = 11, runtime = runtimeEnv()): Promise<void> {
  const targets: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (BROTLI_EXT.has(path.extname(e.name).toLowerCase())) targets.push(p);
    }
  };
  await walk(dir);
  // Freshness by mtime (the same rule the server's prebuiltBro uses): a .br at least as new
  // as its raw was compressed from these exact bytes.
  const fresh: Array<{ file: string; size: number }> = [];
  let freshBytes = 0;
  for (const p of targets) {
    const rst = await fs.promises.stat(p).catch(() => null);
    if (!rst) continue; // vanished mid-walk
    const bst = await fs.promises.stat(p + '.br').catch(() => null);
    if (bst && bst.mtimeMs >= rst.mtimeMs) continue; // fresh: compressed from these exact bytes
    fresh.push({ file: p, size: rst.size });
    freshBytes += rst.size;
  }
  if (fresh.length === 0) return;
  // Whether the worker pool is worth its ~80ms startup depends on how much work there is:
  // the in-process pool already runs on libuv's 4 threads …
  const size = Math.min(Math.max(2, os.cpus().length - 1), 12, Math.ceil(freshBytes / (4 * 1024 * 1024)));
  if (size >= 2 && runtime.capabilities.workerThreads) {
    try {
      const pool = brotliPool(size, quality);
      for (const { file } of fresh) pool.run(file);
      await pool.done();
      return;
    } catch (e) {
      // A pool can be refused (an exotic sandbox, a bundler that rewrites the
      // eval path). Precompression is not optional, so fall back in-process.
      console.warn(`rosetack: parallel precompression unavailable (${e instanceof Error ? e.message : String(e)}), falling back to in-process`);
    }
  }
  const params = { [zlib.constants.BROTLI_PARAM_QUALITY]: quality };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < fresh.length) {
      const p = fresh[next++].file;
      const raw = await fs.promises.readFile(p);
      await fs.promises.writeFile(p + '.br', await brotliAsync(raw, { params }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(BROTLI_PARALLEL, fresh.length) }, worker));
}

/**
 * Resolve `pwa` config + `public/manifest.webmanifest` passthrough.
 * Returns null when PWA is off. `pwa: true` uses project defaults;
 * `pwa.register: false` disables registration only; `pwa.offline: false`
 * drops the offline page; a project `public/manifest.webmanifest` (or
 * `public/manifest.json`) passes through verbatim when no `pwa` config
 * overrides it.
 */
function resolvePwaConfig(config: { pwa?: unknown }, projectName: string, publicManifest: boolean): { options: PwaOptions | null } | null {
  const raw = config.pwa;
  if (!raw) {
    if (!publicManifest) return null;
    return { options: { name: projectName } };
  }
  if (raw === true) return { options: { name: projectName } };
  if (typeof raw !== 'object') return null;
  const opts = { ...(raw as PwaOptions) };
  if (opts.name === undefined) opts.name = projectName;
  return { options: opts };
}

/**
 * `src/pages/offline.rose` as a complete document, for the PWA offline page.
 *
 * The route is an ordinary page, so prerender already wrote
 * `dist/offline/index.html` - reuse those exact bytes. A route the prerender
 * skipped (middleware wall, per-request state) is rendered once here through
 * the server module. Null when the project has no offline page.
 */
async function renderOfflineDocument(ssrModule: any, hasOfflinePage: boolean): Promise<string | null> {
  if (!hasOfflinePage) return null;
  try { return await fs.promises.readFile(path.join(OUT_DIR, 'offline', 'index.html'), 'utf8'); } catch { /* not baked */ }
  try {
    let html: string | null = null;
    await requestAls.run({}, async () => {
      ssrModule.setQuery?.({});
      const page = await ssrModule.renderPage('/offline');
      html = getHtmlShell(page.html, page.state, page.head, page.csr !== false, page.lang, page.dir, '', page.shell !== false, ssrModule.sliceKeyFor?.('/offline') ?? null, (await loadConfig(SRC_DIR)).viewport ?? '');
    });
    return html;
  } catch (err) {
    console.error('rosetack: offline page render failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

async function injectPwaIntoHtml(dir: string, opts: PwaOptions): Promise<void> {
  const targets: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.html') && !e.name.endsWith('.br')) targets.push(p);
    }
  };
  await walk(dir);
  for (const p of targets) {
    const html = await fs.promises.readFile(p, 'utf8');
    const next = injectPwaHead(html, opts);
    if (next !== html) await fs.promises.writeFile(p, next);
  }
}

/**
 * The build analysis. The zero-JS report says
 * WHICH routes ship no runtime; this says what every route costs on the
 * wire, measured from the files this build just wrote - never from a number
 * (the exact bytes the Go binary serves); gzip is computed here because the
 * Node server compresses per request and gzip is the fallback every proxy
 * eventually falls back to. Dynamic routes are not baked, so they are
 */
/**
 * `build --analyze`: where the bytes went. The document table above answers
 * "what does a route weigh on the wire"; this answers "what is in dist".
 * Writes .rosetack-build/analyze.json so a CI job can diff it across commits,
 * and keeps the console to the ten largest assets unless --json is asked for.
 */
async function analyzeAssets(outDir: string, json: boolean): Promise<void> {
  const files: Array<{ file: string; bytes: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      // .br/.gz siblings are derived; counting them double-books the same bytes.
      if (/\.(br|gz|map)$/.test(e.name)) continue;
      files.push({ file: path.relative(outDir, full).replace(/\\/g, '/'), bytes: (await fs.promises.stat(full)).size });
    }
  };
  await walk(outDir);
  const totals = files.reduce((n, f) => n + f.bytes, 0);
  const byType: Record<string, number> = {};
  for (const f of files) {
    const ext = path.extname(f.file) || '(none)';
    byType[ext] = (byType[ext] ?? 0) + f.bytes;
  }
  const top = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 10);
  let routeRows: Array<{ pattern: string; jsBytes: number; htmlBytes: number }> = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, '.rosetack-build', 'routes.json'), 'utf-8')) as {
      routes?: Array<{ pattern: string; jsBytes?: number }>;
    };
    routeRows = (manifest.routes ?? []).map((r) => {
      const rel = r.pattern.replace(/^\/+/, '');
      const html = path.join(outDir, rel ? `${rel}/index.html` : 'index.html');
      let htmlBytes = 0;
      try { htmlBytes = fs.statSync(html).size; } catch {  }
      return { pattern: r.pattern, jsBytes: r.jsBytes ?? 0, htmlBytes };
    });
  } catch {
    // A tree built before the manifest existed still gets asset totals.
  }
  const large = files.filter((f) => f.file.endsWith('.js') && f.bytes > 200 * 1024);
  const report = { generatedAt: new Date().toISOString(), totals: { files: files.length, bytes: totals }, byType, top, routes: routeRows, large };
  try {
    fs.mkdirSync(path.join(SRC_DIR, '.rosetack-build'), { recursive: true });
    fs.writeFileSync(path.join(SRC_DIR, '.rosetack-build', 'analyze.json'), JSON.stringify(report, null, 2));
  } catch { /* read-only tree: the console report still prints */ }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('largest assets:');
  for (const f of top) console.log(`  ${humanBytes(f.bytes).padStart(9)}  ${f.file}`);
  console.log(`  total ${humanBytes(totals)} across ${files.length} files`);
  for (const f of large) console.warn(`rosetack warning: ${f.file} is ${humanBytes(f.bytes)} (> 200 KB)`);
}

/**
 * `rosetack build` with `site` in rosetack.config.js: write sitemap.xml from the
 * documents that actually exist after prerender (static routes, expanded
 * params, locale variants - a dynamic route leaves no file and is skipped),
 * plus robots.txt pointing at it. `export const sitemap = false` on a page
 * removes its URLs.
 */
async function generateSitemap(outDir: string, config: { site?: string }, ssrModule: any, projectRoot: string): Promise<void> {
  const site = config.site?.trim().replace(/\/+$/, '');
  if (!site) return;
  let off: string[] = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, '.rosetack-build', 'routes.json'), 'utf-8')) as {
      routes?: Array<{ pattern: string; sitemap?: boolean }>;
    };
    off = (manifest.routes ?? []).filter((r) => r.sitemap === false).map((r) => r.pattern);
  } catch { /* a build without the manifest still gets the documents it wrote */ }
  const urls: Array<{ loc: string; lastmod: string }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(full, `${prefix}/${e.name}`); continue; }
      if (e.name !== 'index.html') continue;
      const urlPath = prefix || '/';
      if (/^\/(404|500)(\/|$)/.test(urlPath)) continue;
      if (off.some((p) => ssrModule.matchRoute?.(p, urlPath))) continue;
      const stat = await fs.promises.stat(full);
      urls.push({ loc: `${site}${urlPath}`, lastmod: stat.mtime.toISOString().slice(0, 10) });
    }
  };
  await walk(outDir, '');
  urls.sort((a, b) => (a.loc < b.loc ? -1 : 1));
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${esc(u.loc)}</loc><lastmod>${u.lastmod}</lastmod></url>`),
    '</urlset>',
    '',
  ].join('\n');
  await fs.promises.writeFile(path.join(outDir, 'sitemap.xml'), xml);
  // A robots.txt the project ships in public/ wins: the build copies it and the
  // generated file must not overwrite the app's own rules.
  const robots = path.join(outDir, 'robots.txt');
  if (!fs.existsSync(robots)) {
    await fs.promises.writeFile(robots, `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`);
  }
}

async function analyze(outDir: string, dynamic: string[]): Promise<void> {
  const rows: Array<{ route: string; raw: number; gzip: number; br: number; js: boolean }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        await walk(path.join(dir, e.name), `${prefix}/${e.name}`);
        continue;
      }
      if (!e.name.endsWith('.html')) continue;
      const file = path.join(dir, e.name);
      const raw = await fs.promises.readFile(file);
      const brFile = `${file}.br`;
      rows.push({
        route: prefix || '/',
        raw: raw.length,
        gzip: zlib.gzipSync(raw, { level: 9 }).length,
        br: fs.existsSync(brFile) ? (await fs.promises.stat(brFile)).size : 0,
        js: /<script type="module"/.test(raw.toString('utf8')),
      });
    }
  };
  await walk(outDir, '');
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
  const lines = ['build analysis (measured from dist/; br = the precompressed bytes the Go binary serves):'];
  for (const r of rows.sort((a, b) => (a.route < b.route ? -1 : 1))) {
    lines.push(`  ${r.route.padEnd(16)}${kb(r.raw).padStart(9)} raw ${kb(r.gzip).padStart(8)} gzip ${kb(r.br).padStart(8)} br   ${r.js ? 'bundle inlined' : 'zero-JS'}`);
  }
  const client = path.join(outDir, 'client.js');
  if (fs.existsSync(client)) {
    const raw = await fs.promises.readFile(client);
    lines.push(`  shared bundle  ${kb(raw.length).padStart(9)} raw ${kb(zlib.gzipSync(raw, { level: 9 }).length).padStart(8)} gzip ${kb(fs.existsSync(`${client}.br`) ? (await fs.promises.stat(`${client}.br`)).size : 0).padStart(8)} br   inlined into every interactive document`);
  }
  if (dynamic.length > 0) {
    lines.push(`  dynamic (rendered per request, measured live by \`npm run benchmark\`): ${dynamic.join(' ')}`);
  }
  for (const l of lines) console.log(l);
}

/**
 * Prerender every static route to dist/<route>/index.html at build time.
 * Those files are served straight from disk: zero server work, instant TTFB.
 * any other and then kept fresh by the preview server's stale-while-
 * revalidate pass (ISR).
 */
const PRERENDER_CONCURRENCY = 4;

const requestAls = new AsyncLocalStorage<Record<string, unknown>>();

function installContextStore(ssrModule: any): void {
  ssrModule.installContextStore?.({
    getStore: () => requestAls.getStore(),
    run: (store: Record<string, unknown>, fn: () => unknown) => requestAls.run(store, fn),
  });
}

/** The tags a render collected on its own context bag (empty when none). */
function tagsOf(store: Record<string, unknown>, ssrModule?: any): string[] {
  const fn = ssrModule?.takeCacheTags;
  if (typeof fn === 'function') {
    try { return fn(store) ?? []; } catch { return []; }
  }
  const raw = store['__rosetackCacheTags'];
  return Array.isArray(raw) ? raw.map(String) : [];
}

async function runPool(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      await tasks[next++]();
    }
  }));
}

/** The value after a `--name value` flag on the build argv, or undefined. */
function flagArg(name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

interface RuntimePlan {
  env: RuntimeEnv;
  preset: ResolvedRuntimePreset;
  capabilities: RuntimeCapabilities;
}

/**
 * Detect the runtime once per command, resolve `--preset` / rosetack.config.js
 * `runtime` against it, and say what is running. Capabilities are the
 * intersection of what this runtime has and what the preset promises: a preset
 * can narrow behaviour (no cluster under Bun), never pretend.
 */
function runtimePlan(configured?: unknown): RuntimePlan {
  const env = runtimeEnv();
  let preset: ResolvedRuntimePreset;
  try {
    preset = resolveRuntimePreset(flagArg('--preset') ?? configured, env.runtime);
  } catch (err) {
    throw new RoseError('E-CONFIG-RUNTIME', err instanceof Error ? err.message : String(err), {
      file: configured !== undefined ? 'rosetack.config.js' : undefined,
      hint: "set `runtime` (or --preset) to 'node', 'bun', 'deno' or 'auto'",
    });
  }
  const capabilities = effectiveCapabilities(
    env.capabilities,
    preset.configured ? RUNTIME_CAPABILITIES[preset.preset] : undefined,
  );
  if (!asJson) {
    console.log(`rosetack: runtime ${runtimeLabel(env)}${preset.configured ? ` (preset ${preset.preset})` : ''}`);
    const notice = runtimeNotice(preset, env);
    if (notice) console.warn(notice);
  }
  return { env, preset, capabilities };
}

// === PPR (partial prerendering) === The build bakes a ppr page's STATIC SHELL:
// renderPprShell renders with every dynamic hole as a ⟦ppr⟧ placeholder, so the
// file on disk is the static half only. The sibling `<file>.ppr.json` names the
// hole count and the build's route list, which is how a server knows the page
// needs a fill (and can refuse a shell from another build).
const pprManifestFile = (file: string): string => file + '.ppr.json';

async function prerender(routes: RouteInfo[], forcedRoutes: string[] = [], bakeCookie = ''): Promise<string[]> {
  const ssrModule = await loadServer();
  installContextStore(ssrModule);
  const skipped: string[] = [];
  const pprList = new Set((ssrModule.pprRoutes as string[]) ?? []);

  // First pass: the exact files this prerender will write. The prune below then deletes
  // only prerendered files OUTSIDE that set (routes that vanished) …
  const targetFile = (routePath: string): string =>
    routePath === '/' ? path.join(OUT_DIR, 'index.html') : path.join(OUT_DIR, routePath.slice(1), 'index.html');
  const planned: Array<{ routePath: string; file: string }> = [];
  for (const info of routes) {
    if (pprList.has(info.routePath)) {
      // ppr pages DO bake (their static shell) though they read request data.
      if (info.paramNames.length === 0) {
        planned.push({ routePath: info.routePath, file: targetFile(info.routePath) });
      } else {
        try {
          const paramsExport = (ssrModule.routeParams as Record<string, unknown>)?.[info.routePath];
          const raw = typeof paramsExport === 'function' ? await (paramsExport as () => unknown)() : paramsExport;
          for (const p of enumerateParams(info.pattern, info.paramNames, (raw ?? {}) as Record<string, unknown>)) {
            planned.push({ routePath: p, file: targetFile(p) });
          }
        } catch (err) {
          console.error(`prerender skipped for ${info.routePath}: ${err instanceof Error ? err.message : err}`);
          skipped.push(info.routePath);
        }
      }
      continue;
    }
    if (((ssrModule.prerenderSkipRoutes as string[]) ?? []).includes(info.routePath)) {
      console.log(`dynamic route ${info.routePath}: per-request state (getContext/$store), rendered on demand`);
      continue;
    }
    if (info.paramNames.length === 0) {
      planned.push({ routePath: info.routePath, file: targetFile(info.routePath) });
      continue;
    }
    try {
      const paramsExport = (ssrModule.routeParams as Record<string, unknown>)?.[info.routePath];
      const raw = typeof paramsExport === 'function' ? await (paramsExport as () => unknown)() : paramsExport;
      const paths = enumerateParams(info.pattern, info.paramNames, (raw ?? {}) as Record<string, unknown>);
      for (const p of paths) planned.push({ routePath: p, file: targetFile(p) });
      if (paths.length === 0) console.log(`dynamic route ${info.routePath}: no params export, rendered on demand`);
    } catch (err) {
      console.error(`prerender skipped for ${info.routePath}: ${err instanceof Error ? err.message : err}`);
      skipped.push(info.routePath);
    }
  }
  // A prerendered route also carries its own state as a sibling JSON file: the document's
  // script tag is absent on a zero-JS route (there is no client to hydrate) …
  const stateFile = (file: string): string => path.join(path.dirname(file), 'rosetack-state.json');
  const keep = new Set(planned.flatMap(({ file }) => [file, stateFile(file)]));
  const apiPrerender = (ssrModule.apiPrerender as Record<string, boolean>) ?? {};
  const apiPlanned = Object.entries(apiPrerender).filter(([, on]) => on).map(([routePath]) => routePath);
  for (const routePath of apiPlanned) keep.add(path.join(OUT_DIR, routePath.slice(1) + '.json'));
  // Build-owned metadata, not route output: the prune below runs BEFORE this build writes
  // them …
  keep.add(path.join(OUT_DIR, 'broken.json'));
  keep.add(path.join(OUT_DIR, 'headers.json'));
  keep.add(path.join(OUT_DIR, 'package.json'));
  // The image manifest (dimensions/format/hash per variant) is build metadata too.
  keep.add(path.join(OUT_DIR, 'images.json'));
  // PPR shell manifests: build metadata beside their documents.
  for (const { file } of planned) keep.add(pprManifestFile(file));
  await prunePrerendered(OUT_DIR, keep);

  const write = async (routePath: string, file: string, forced = false) => {
    const store: Record<string, unknown> = {};
    await requestAls.run(store, async () => {
      // The bake cookie rides ONLY a forced route: a normal prerender probes
      // anonymously, so naming one route never bake-authenticates the others.
      const mw = await ssrModule.runMiddleware({ method: 'GET', url: routePath, headers: forced && bakeCookie ? { cookie: bakeCookie } : {} });
      if (mw) {
        if (forced && bakeCookie) {
          console.error(`prerender skipped for ${routePath}: the middleware still short-circuits with the bake cookie - the gate refuses this document`);
        } else if (forced) {
          console.error(`prerender skipped for ${routePath}: the middleware walls this route - supply --bake-cookie '<cookie>' to bake the document an authenticated visit sees`);
        } else {
          console.error(`prerender skipped for ${routePath}: the middleware short-circuits at build time`);
        }
        skipped.push(routePath);
        await fs.promises.rm(file, { force: true });
        return;
      }
      if (forced) console.log(`forced prerender of ${routePath} (--static-routes): the document is the build-time render - per-request state inside it is frozen`);
      ssrModule.setQuery?.({});
      const ppr = pprList.has(routePath);
      const page = ppr ? await ssrModule.renderPprShell(routePath) : await ssrModule.renderPage(routePath);
      if (page.status === 500) {
        console.error(`prerender skipped for ${routePath}: render failed, the error page rendered`);
        skipped.push(routePath);
        await fs.promises.rm(file, { force: true });
        return;
      }
      const html = getHtmlShell(page.html, page.state, page.head, page.csr !== false, page.lang, page.dir, '', page.shell !== false, ssrModule.sliceKeyFor?.(routePath) ?? null, (await loadConfig(SRC_DIR)).viewport ?? '');
      let prev: string | null = null;
      try { prev = await fs.promises.readFile(file, 'utf-8'); } catch { /* new file: always write */ }
      if (prev !== html) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, html);
      }
      if (ppr) {
        // A shell's sibling manifest: the hole count the fill must supply. A
        // document without it is never treated as a fillable shell.
        const manifest = JSON.stringify({ ppr: 1, holes: Number(page.pprHoles) || 0 });
        const manifestPath = pprManifestFile(file);
        let prevManifest: string | null = null;
        try { prevManifest = await fs.promises.readFile(manifestPath, 'utf-8'); } catch { /* new file */ }
        if (prevManifest !== manifest) {
          await fs.promises.mkdir(path.dirname(manifestPath), { recursive: true });
          await fs.promises.writeFile(manifestPath, manifest);
        }
      }
      // The state the export bakes: a device has no server to ask. shortcut: a zero-JS
      // route carries no state (there is no client to hydrate), so it bakes nothing …
      const statePath = stateFile(file);
      const rawState = page.state;
      const stateJson = typeof rawState === 'string' ? rawState : JSON.stringify(rawState ?? {});
      const parsedState = (() => { try { return JSON.parse(stateJson); } catch { return null; } })();
      if (parsedState && typeof parsedState === 'object' && Object.keys(parsedState).length) {
        let prevState: string | null = null;
        try { prevState = await fs.promises.readFile(statePath, 'utf-8'); } catch { /* new file */ }
        if (prevState !== stateJson) await fs.promises.writeFile(statePath, stateJson);
      } else {
        await fs.promises.rm(statePath, { force: true });
      }
      // The document is cached bytes: index the tags its render declared. The
      // build owns the process, so the epoch cannot move mid-prerender - but the
      // record still names it, the same contract a runtime write-back follows.
      const tags = tagsOf(store, ssrModule);
      if (tags.length) cacheIndex.record(routePath, tags, cacheIndex.currentEpoch());
      console.log(`prerendered ${routePath} -> ${path.relative(process.cwd(), file)}`);
    });
  };

  await runPool(planned.map(({ routePath, file }) => () => write(routePath, file).catch((err) => {
    console.error(`prerender skipped for ${routePath}: ${err instanceof Error ? err.message : err}`);
    skipped.push(routePath);
  })), PRERENDER_CONCURRENCY);

  // --static-routes: the caller-named routes, baked even when the predicates above skipped
  // them (a middleware wall, per-request state).
  if (forcedRoutes.length) {
    // An api route's body is JSON baked by the route's own `export const prerender = true`,
    // not a document: forcing one would write an HTML index.html at the api path.
    for (const routePath of forcedRoutes.filter((r) => r.startsWith('/api'))) {
      console.error(`prerender skipped for ${routePath}: an api route bakes through its own 'export const prerender = true', not --static-routes`);
    }
    const plannedFiles = new Set(planned.map((p) => p.file));
    const extra = forcedRoutes
      .filter((routePath) => !routePath.startsWith('/api'))
      .map((routePath) => {
        const file = targetFile(routePath);
        if (plannedFiles.has(file)) return null;
        planned.push({ routePath, file });
        keep.add(file);
        keep.add(stateFile(file));
        return { routePath, file };
      })
      .filter((entry): entry is { routePath: string; file: string } => entry !== null);
    const retry = forcedRoutes.filter((routePath) => !routePath.startsWith('/api') && skipped.includes(routePath));
    await runPool(
      [
        ...extra.map(({ routePath, file }) => () => write(routePath, file, true)),
        ...retry.map((routePath) => () => write(routePath, targetFile(routePath), true)),
      ].map((task) => () => task().catch((err) => {
        console.error(`prerender skipped: ${err instanceof Error ? err.message : err}`);
      })),
      PRERENDER_CONCURRENCY,
    );
  }

  await runPool(apiPlanned.map((routePath) => async () => {
    try {
      await requestAls.run({}, async () => {
        const res = await ssrModule.handleApi('GET', routePath, new Request('http://localhost' + routePath));
        if (res.status !== 200) {
          console.error(`api prerender skipped for ${routePath}: GET answered ${res.status}`);
          return;
        }
        const body = await res.text();
        const outFile = path.join(OUT_DIR, routePath.slice(1) + '.json');
        let prev: string | null = null;
        try { prev = await fs.promises.readFile(outFile, 'utf-8'); } catch { /* new file: always write */ }
        if (prev !== body) {
          await fs.promises.mkdir(path.dirname(outFile), { recursive: true });
          await fs.promises.writeFile(outFile, body);
        }
        console.log(`prerendered api ${routePath} -> ${path.relative(process.cwd(), outFile)}`);
      });
    } catch (err) {
      console.error(`api prerender skipped for ${routePath}: ${err instanceof Error ? err.message : err}`);
    }
  }), PRERENDER_CONCURRENCY);
  return skipped;
}

/** Cartesian product of the params map -> concrete URL paths for the pattern. */
function enumerateParams(pattern: string, names: string[], raw: Record<string, unknown>): string[] {
  let combos: string[][] = [[]];
  for (const name of names) {
    const values = (Array.isArray(raw[name]) ? raw[name] : []).map((v) => String(v));
    combos = combos.flatMap((c) => values.map((v) => [...c, v]));
  }
  return combos.map((values) => {
    let i = 0;
    return pattern
      .split('/')
      .map((seg) => {
        if (seg.startsWith(':')) return encodeURIComponent(values[i++]);
        if (seg.startsWith('*')) return values[i++].split('/').map(encodeURIComponent).join('/');
        return seg;
      })
      .join('/');
  });
}

const ASSET_EXT = new Set(['.js', '.css', '.json', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif', '.woff', '.woff2', '.mp4', '.webm', '.mp3', '.m4a', '.ogg', '.wav', '.pdf', '.wasm', '.map', '.txt', '.xml', '.webmanifest']);

function pageHeaders(ssrModule: any, pathname: string, nonce = ''): Record<string, string> {
  const headers: Record<string, string> = {};
  // Sliced mode: the hash covers THIS route's inline bundle, so the header is
  // per route; the other modes have one bundle for the whole app.
  for (const [k, v] of Object.entries(securityHeaders(getClientSource(ssrModule.sliceKeyFor?.(pathname) ?? null), nonce))) headers[k.toLowerCase()] = v;
  const own = ssrModule.headersFor?.(pathname) as Record<string, string> | null | undefined;
  if (own) for (const [k, v] of Object.entries(own)) headers[k.toLowerCase()] = v;
  return headers;
}

/**
 * The nonce for one response, or '' when the route keeps the hashed policy
 * so every other document is byte-for-byte what it was.
 */
function nonceFor(ssrModule: any, pathname: string): string {
  return ssrModule.cspNonce?.(pathname) ? mintNonce() : '';
}

/**
 * ISR background rebuild: one render per (route, generation). The in-flight
 * registry replaces the old isrBusy set, so a burst of stale requests rides one
 * rebuild instead of the first one winning and every other request re-queueing
 * after it settles. No waiter bound applies (`timeoutMs: 0`): the rebuild is
 * not a request, and a half-budgeted rebuild would write a late file.
 *
 * The generation participating in joining is the cache epoch: a request that
 * saw an invalidation never joins a rebuild started before it. An abandoned
 * old task may still finish; every write below re-checks the epoch first, so
 * its bytes can never replace the post-invalidation file.
 */
const inflightIsr = new KeyedInflight<void>({ timeoutMs: 0 });
function revalidateInBackground(routePath: string, filePath: string): void {
  const epoch = cacheIndex.currentEpoch();
  void inflightIsr.run(`isr:${filePath}`, async (scope) => {
    try {
      const ssrModule = await loadServer();
      installContextStore(ssrModule);
      const store: Record<string, unknown> = {};
      await requestAls.run(store, async () => {
        ssrModule.setQuery?.({});
        const page = await ssrModule.renderPage(routePath);
        if (page.status === 200) {
          // A revalidateTag/revalidatePath that landed while this render ran owns
          // the file now: its next request must rebuild, not adopt these bytes.
          if (!scope.isCurrent() || scope.wasAbandoned() || epoch !== cacheIndex.currentEpoch()) {
            console.log(`rosetack: dropped a stale background render of ${routePath} (invalidated mid-render)`);
            return;
          }
          const html = getHtmlShell(page.html, page.state, page.head, page.csr !== false, page.lang, page.dir, '', page.shell !== false, ssrModule.sliceKeyFor?.(routePath) ?? null, (await loadConfig(SRC_DIR)).viewport ?? '');
          // The shell build awaits; an invalidation may have landed in that window.
          if (!scope.isCurrent() || scope.wasAbandoned() || epoch !== cacheIndex.currentEpoch()) {
            console.log(`rosetack: dropped a stale background render of ${routePath} (invalidated before write)`);
            return;
          }
          await fs.promises.writeFile(filePath, html);
          // The write itself is async: if the epoch moved under it, remove exactly
          // the bytes this render wrote (never a newer render's file).
          if (epoch !== cacheIndex.currentEpoch()) {
            try { if (fs.readFileSync(filePath, 'utf-8') === html) fs.rmSync(filePath, { force: true }); } catch { /* replaced already */ }
            console.log(`rosetack: dropped a stale background render of ${routePath} (invalidated during write)`);
            return;
          }
          fileCache.delete(filePath);
          const tags = tagsOf(store, ssrModule);
          if (tags.length) cacheIndex.record(routePath, tags, epoch);
          console.log(`rosetack: revalidated ${routePath} in the background`);
        }
      });
    } catch (err) {
      console.error('rosetack: background revalidation failed for', routePath, err instanceof Error ? err.message : err);
    }
  }, { generation: epoch });
}

/** A request body is bounded. 1 MB holds any form and any JSON API call a
 * site this size makes; a deployment that needs more sets it explicitly. */
const MAX_BODY = Number(process.env.rosetack_MAX_BODY) || 1024 * 1024;

/**
 * Collect a request body, refusing anything past MAX_BODY with a 413. The
 * refusal stops buffering immediately, so a client streaming 10 GB gets one
 * small response instead of a 10 GB buffer.
 */
function readBody(req: any, res: any, onDone: (body: any) => void, opts: { destroyOnLimit?: boolean } = {}): void {
  readBodyBounded(req, res, serverReadBodyTimeout, MAX_BODY, onDone, opts);
}

/**
 * CSRF: a state-changing request that did not come from this site is
 * refused before anything else runs. Browsers stamp every cross-origin POST
 * with an Origin header, so the check is free for real browsers; a client
 * that sends neither Origin nor Sec-Fetch-Site (curl, a health check, the
 * test suites) is not attackable by CSRF - the attack rides the victim's
 * cookies in a browser - so it passes. Returns the refusal, or null.
 */
/**
 * The authority a browser used to reach this deployment. A reverse proxy
 * rewrites Host to the upstream socket and states the public one in
 * x-forwarded-host; comparing Origin against the raw Host therefore rejects
 * every form post behind nginx / Fly / Cloud Run while GET keeps working.
 * An HTML form cannot add that header - only the proxy in front can - so
 * honouring it does not weaken the check, and ROSETACK_ORIGIN pins it for a
 * multi-domain deployment that knows its public origin.
 */
function requestAuthority(req: any): string {
  const configured = process.env.ROSETACK_ORIGIN;
  if (configured) {
    try { return new URL(configured).host; } catch { /* fall through to the request */ }
  }
  try { return new URL(requestOrigin(req, PORT)).host; } catch { return String(req.headers.host || ''); }
}

/** host:port with the scheme's default port spelled out, so `example.com`,
 *  `example.com:443` and an Origin of `https://example.com` compare equal. */
function authorityKey(host: string, scheme: string): string {
  const fallback = scheme === 'https' ? '443' : '80';
  const m = /^([^:]+)(?::(\d+))?$/.exec(host.trim().toLowerCase());
  return m ? `${m[1]}:${m[2] ?? fallback}` : host.trim().toLowerCase();
}

function crossSiteWrite(req: any): { status: number; body: string } | null {
  const m = req.method;
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') return null;
  const origin = req.headers.origin;
  if (origin) {
    let expected: string;
    let key: string;
    try {
      const u = new URL(origin);
      expected = requestAuthority(req);
      key = authorityKey(expected, u.protocol === 'https:' ? 'https' : 'http');
      const mine = authorityKey(u.host, u.protocol === 'https:' ? 'https' : 'http');
      return mine === key ? null : { status: 403, body: 'Cross-site request blocked (Origin does not match Host)' };
    } catch {
      return { status: 403, body: 'Cross-site request blocked (unparsable Origin header)' };
    }
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
    return { status: 403, body: `Cross-site request blocked (sec-fetch-site: ${site})` };
  }
  return null;
}

/**
 * One access line per request on stdout - the same greppable shape the Go
 * in front when several workers share one stdout. Logged on the response's
 * finish, so a streamed route is recorded when it is actually done.
 */
/**
 * The access line itself, shared by withAccessLog and the dynamic-render
 * through the wrapper). One formatter means both paths emit byte-identical
 * shapes - the greppable contract tests/test-cli asserts on.
 */
function writeAccessLine(req: any, res: any, bytes: number, tag?: string, startedNs?: bigint): void {
  const ms = Number(highResNow() - (startedNs ?? highResNow())) / 1e6;
  const dur = ms >= 1 ? `${ms.toFixed(3)}ms` : `${(ms * 1000).toFixed(0)}us`;
  // The request id the render assigned, when there is one: a log line and a
  // client error report then join on the same string.
  const rid = typeof req.__rosetackRequestId === 'string' ? req.__rosetackRequestId : '';
  // ROSETACK_LOG_FORMAT=json emits one object per request for a log pipeline;
  // the default stays the human line the docs have always shown.
  if (process.env.ROSETACK_LOG_FORMAT === 'json') {
    console.log(JSON.stringify({
      ts: new Date().toISOString(), tag: tag ?? null, method: req.method, url: req.url,
      status: res.statusCode, bytes, ms: Number(ms.toFixed(3)), requestId: rid || null,
    }));
    return;
  }
  console.log(`${new Date().toISOString().slice(0, 19)}Z${tag ? ` [${tag}]` : ''} ${req.method} ${req.url} ${res.statusCode} ${bytes}B ${dur}${rid ? ` rid=${rid}` : ''}`);
}

function withAccessLog(handler: (req: any, res: any) => void, tag?: string): (req: any, res: any) => void {
  return (req, res) => {
    const started = highResNow();
    let bytes = 0;
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = (chunk: any, ...rest: any[]) => { if (chunk) bytes += Buffer.byteLength(chunk); return write(chunk, ...rest); };
    res.end = (chunk: any, ...rest: any[]) => { if (chunk) bytes += Buffer.byteLength(chunk); return end(chunk, ...rest); };
    res.on('finish', () => writeAccessLine(req, res, bytes, tag, started));
    handler(req, res);
  };
}

/**
 * The context a runtime plugin hook receives. Node's
 * IncomingMessage is not a Web Request and a hook must not care which server
 * it runs on, so the CLI builds the same object the edge adapter already
 * has. Built only when the project declares a runtime hook (the server
 * bundle exports the flags) - the hot path never pays for the feature.
 *
 * The body is deliberately not attached: the servers read it lazily, and
 * buffering it for every request would cost the fast path. A hook that needs
 * the submitted form uses pages/_middleware.rose, which already rides with
 * the parsed FormData.
 */
async function hookContext(req: any): Promise<{
  request: Request;
  url: URL;
  method: string;
  pathname: string;
  state: Record<string, unknown>;
}> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  const request = new Request(`http://${req.headers?.host || 'localhost'}${req.url}`, {
    method: req.method || 'GET',
    headers,
  });
  const url = new URL(request.url);
  return { request, url, method: request.method, pathname: url.pathname, state: {} };
}

/** A Web Response's headers as a Node header record, set-cookie kept whole. */
function webHeadersToNode(web: any): Record<string, any> {
  const out: Record<string, any> = {};
  const cookies = web.headers.getSetCookie?.() ?? [];
  web.headers.forEach((v: string, k: string) => {
    if (cookies.length && k.toLowerCase() === 'set-cookie') return;
    out[k] = v;
  });
  if (cookies.length) out['set-cookie'] = cookies;
  return out;
}

// --- dev-only live reload + state bridge --- The dev server rebuilds on change; without a
// signal the browser keeps showing the previous document.
//
// Two messages, not one:
// - 'css': only style text changed (a .css file, or a <style> block of a .rose file). The
//   client re-fetches its own document and swaps the <style> elements in place - no reload,
//   so scroll, form fields and open menus survive.
// - 'rebuild': anything else (markup, script, state) recompiled: a full reload, but the
//   scroll offset is stashed in sessionStorage and restored, and the live state snapshot
//   is posted back so the render resumes where the visitor left it.
//
// The EventSource is never closed: EventSource reconnects on its own after the dev server
// restarts (that is the whole point of keeping it).
const DEV_BRIDGE = `<script>/*rosetack-dev-bridge*/(function(){
if(typeof EventSource==='undefined')return;
var SCROLL='__rosetack_scroll';
function saveScroll(){try{sessionStorage.setItem(SCROLL,String(window.scrollY||0))}catch(e){}}
function restoreScroll(){try{var y=sessionStorage.getItem(SCROLL);if(y===null)return;sessionStorage.removeItem(SCROLL);if(+y)window.scrollTo(0,+y)}catch(e){}}
function saveState(){try{var s=window.__rosetack?window.__rosetack.state():null;if(s)fetch('/__rosetack_state',{method:'POST',body:s,headers:{'content-type':'application/json'},keepalive:true}).catch(function(){})}catch(e){}}
function reload(){saveScroll();saveState();setTimeout(function(){location.reload()},40)}
function swapStyles(html){
  var fresh=new DOMParser().parseFromString(html,'text/html');
  var next=fresh.querySelectorAll('style');
  var live=document.querySelectorAll('style');
  var plain=[];
  for(var k=0;k<live.length;k++)if(!live[k].getAttribute('id'))plain.push(live[k]);
  var n=0;
  for(var i=0;i<next.length;i++){
    var el=next[i];
    var id=el.getAttribute('id');
    var target=id?document.getElementById(id):plain[n++];
    if(target)target.textContent=el.textContent;
    else if(document.head&&document.importNode)document.head.appendChild(document.importNode(el,true));
  }
}
function applyCss(){fetch(location.href,{cache:'no-store'}).then(function(r){return r.text()}).then(swapStyles,reload)}
try{if('scrollRestoration' in history)history.scrollRestoration='manual'}catch(e){}
if(document.readyState==='complete')restoreScroll();else window.addEventListener('load',restoreScroll);
var es=new EventSource('/__rosetack_reload');
es.onmessage=function(m){
  var data=m&&m.data;
  if(data==='css')applyCss();
  else if(data==='rebuild'||data==='reload')reload();
};
})()</script>`;

// The floating rose button on every dev document that already ships the client
// bundle. It loads the panel lazily (no request, no SSE connection until the
// user clicks), so a zero-JS document keeps its zero-script contract and a dev
// page costs nothing while the panel stays closed.
const DEVTOOLS_LOADER = `<script>/*rosetack-devtools*/(function(){
if(window.__rosetack_devtools_loaded||typeof document==='undefined'||!document.body)return;
function open(){
  if(window.__rosetack_devtools_loaded)return;
  window.__rosetack_devtools_open=true;
  if(b&&b.remove)b.remove();
  var s=document.createElement('script');
  s.src='/__rosetack/devtools/panel.js';
  s.onerror=function(){s.remove();};
  document.body.appendChild(s);
}
var b=document.createElement('button');
b.type='button';
b.title='RoseTack DevTools';
b.setAttribute('aria-label','Open RoseTack DevTools');
b.textContent='\\uD83C\\uDF39';
b.style.cssText='position:fixed;right:16px;bottom:16px;z-index:2147483000;width:38px;height:38px;border-radius:50%;border:1px solid #5a3a4a;background:#241a20;color:#f2c1d6;font-size:18px;cursor:pointer;opacity:.72;box-shadow:0 3px 12px #0006';
b.onmouseenter=function(){b.style.opacity='1';};
b.onmouseleave=function(){b.style.opacity='.72';};
b.onclick=open;
document.body.appendChild(b);
})()</script>`;

let devResume: string | null = null;
const devClients = new Set<any>();
// Last source text seen per .rose file, for isStyleOnlyChange: one edit's before/after.
const devSnapshots = new Map<string, string>();

let devMode = false;

// The dev-only DevTools panel (see src/cli/devtools.ts). Null in every other
// command, and null in dev unless the server bound a loopback address.
let devtools: Devtools | null = null;

// The durable job worker (`$job`/`$dispatch`/`$cron`). Started by dev, preview
// and serve; null in short-lived commands (build, export, ...).
let jobsQueue: JobQueue | null = null;

/** Push a NAMED SSE event on the dev channel. The HMR bridge only handles
 *  plain `data:` messages, so a named `devtools` event is invisible to it -
 *  and to any EventSource that does not subscribe to the name. */
function devEmit(name: string, payload: unknown): void {
  let text: string;
  try {
    text = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
  } catch {
    return;
  }
  for (const res of devClients) {
    try {
      res.write(text);
    } catch {
      devClients.delete(res);
    }
  }
}

function devReload(req: any, res: any): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write(': ok\n\n');
  devClients.add(res);
  // A panel that connects late gets the whole table at once, then deltas.
  if (devtools) {
    try {
      res.write(`event: devtools\ndata: ${JSON.stringify({ type: 'snapshot', data: devtools.snapshot() })}\n\n`);
    } catch { /* the client vanished while connecting */ }
  }
  req.on('close', () => devClients.delete(res));
}

function devSaveState(req: any, res: any): void {
  readBodyBounded(req, res, serverReadBodyTimeout, MAX_BODY, (raw) => {
    const body = raw.toString('utf-8');
    try {
      JSON.parse(body);
      devResume = body;
    } catch { /* a corrupt snapshot is dropped: the next render is simply fresh */ }
    res.writeHead(204).end();
  }, { destroyOnLimit: true });
}

/** Push the rebuild signal to every open dev tab. */
function devNotify(kind: 'css' | 'rebuild' = 'rebuild'): void {
  for (const res of devClients) {
    try {
      res.write(`data: ${kind}\n\n`);
    } catch {
      devClients.delete(res);
    }
  }
}

// How a change relates to the styles: true = style text only, false = something else,
// null = the file's content did not actually change (fs.watch delivers one save as several
// events; the duplicates must not downgrade a style-only window). A .css file is style-only,
// and a .rose edit is compared with the compiler's own styleOnlyChange, which strips the
// <style> blocks with its scanners (splitScriptBlocks, stripStyleBlocks) - a script that
// merely mentions "<style>" is never mistaken for one. A new or deleted file is never
// style-only: the route set itself changed.
//
// Classified when the build is about to start, not when the event arrives: fs.watch fires
// while the writer still holds the file, so an immediate read sees a half-written source.
function isStyleOnlyChange(filename: string | null): boolean | null {
  const name = String(filename ?? '');
  if (!name) return false;
  const file = path.join(SRC_DIR, name.replace(/^[\\/]+/, ''));
  const ext = path.extname(name).toLowerCase();
  if (ext === '.css') return true;
  if (ext !== '.rose') return false;
  try {
    const before = devSnapshots.get(file);
    const after = fs.readFileSync(file, 'utf-8');
    devSnapshots.set(file, after);
    if (before === undefined) return false;
    if (before === after) return null;
    return styleOnlyChange(before, after);
  } catch {
    // A vanished file is a structural change (its route goes away).
    devSnapshots.delete(file);
    return false;
  }
}

// Q2 (bug report): dev rebuild orchestration - one build at a time. devDirty marks a change
// no started build has consumed yet …
let devBuild: Promise<void> | null = null;
let devDirty = false;
let devDirtyMid = false;
let devBuildStartMs = 0;
// The changed files the pending build has not classified yet. One save is several fs.watch
// events (and the same file may be saved twice), so the set holds paths, not events.
const devPending = new Set<string | null>();

/** The message the pending build should push: 'css' only when every change is style text,
 *  'none' when the events carried no actual change (fs.watch duplicates one save). */
function pendingKind(): 'css' | 'rebuild' | 'none' {
  let kind: 'css' | 'rebuild' | 'none' = devPending.size ? 'css' : 'none';
  for (const file of devPending) {
    if (isStyleOnlyChange(file) !== true) kind = 'rebuild';
  }
  devPending.clear();
  return kind;
}

/** Run one build while forwarding console warnings to the DevTools build log.
 *  Builds are serialized (devBuild), so the temporary console.warn wrapper can
 *  never nest; the wrapper restores itself in `finally`. */
async function buildWithDevtoolsWarnings(run: () => Promise<void>): Promise<void> {
  if (!devtools) return run();
  const previous = console.warn;
  console.warn = (...args: unknown[]) => {
    try {
      devtools?.addWarning(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    } catch { /* the panel never breaks a build */ }
    previous(...args);
  };
  try {
    await run();
  } finally {
    console.warn = previous;
  }
}

function startDevBuild(): Promise<void> {
  if (devBuild) return devBuild;
  // Fold in the changes queued while the previous build ran: this build reads the latest
  // files, so one build covers them all (and a duplicate event alone builds nothing).
  const files = [...devPending].filter((f): f is string => !!f);
  const kind = pendingKind();
  devDirty = false;
  devDirtyMid = false;
  if (kind === 'none') return Promise.resolve();
  devBuildStartMs = Date.now();
  devtools?.startBuild(files);
  devBuild = (async () => {
    try {
      console.log('Rebuilding...');
      await buildWithDevtoolsWarnings(build);
      // The build record and HMR event go out first: a panel that missed the
      // reload still has the data, and the tab acts on the single plain message.
      devtools?.finishBuild(true, undefined, __compileCacheStats());
      devtools?.recordHmr(kind, files, Date.now() - devBuildStartMs);
      devNotify(kind);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Build failed (server still running):', message);
      devtools?.finishBuild(false, message, __compileCacheStats());
      devtools?.recordHmr('build-failed', files, Date.now() - devBuildStartMs);
    } finally {
      devBuild = null;
      if (devDirtyMid) {
        devDirtyMid = false;
        startDevBuild();
      }
    }
  })();
  return devBuild;
}

/** Q2: the promise to await before routing, or null when nothing is building. */
function settleDevBuild(): Promise<void> | null {
  if (!devMode || (!devBuild && !devDirty)) return null;
  return startDevBuild();
}

let invalidateHook: (() => void) | null = null;

// set by serve: clears the render memo
function storeStream(req: any, res: any): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': ok\n\n');
  // A live SSE must outlive the server's request/socket timeouts (serve sets
  // requestTimeout=30s); the 15s heartbeat keeps the socket from ever looking idle.
  if (req.socket) req.socket.setTimeout(0);
  // The client set is shared with the server bundle's __broadcastStore via globalThis,
  // so a dev hot-re-import keeps pushing to the same live connections.
  const clients: Set<any> = (globalThis as any).__rosetack_storeClients || ((globalThis as any).__rosetack_storeClients = new Set());
  clients.add(res);
  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* connection gone */ } }, 15000);
  const done = () => { clearInterval(hb); clients.delete(res); };
  req.on('close', done);
  res.on('close', done);
}

function devWrap(inner: (req: any, res: any) => void): (req: any, res: any) => void {
  devMode = true;
  return (req, res) => {
    const url = req.url || '/';
    // The queue snapshot endpoint, guarded exactly like the revalidate one.
    if (handleJobsEndpoint(req, res, jobsQueue, process.env.rosetack_REVALIDATE_TOKEN || '')) return;
    // The DevTools panel and its script. Answered before the app router so a
    // page route can never shadow them, and only while devtools exists (dev +
    // loopback): every other server 404s the path like any unknown URL.
    if (devtools && devtools.handle(req, res)) return;
    if (url.startsWith('/__rosetack_reload')) return devReload(req, res);
    if (url.startsWith('/__rosetack_state') && req.method === 'POST') return devSaveState(req, res);
    if (url.startsWith('/__rosetack_store')) return storeStream(req, res);
    // The resumed snapshot belongs to the NEXT request, whatever it turns out to be: a document that answers 304 (nothing changed) consumes it too.
    const seed = devResume;
    devResume = null;
    const isHtml = () => String(res.getHeader('content-type') || '').includes('text/html');
    // The reload bridge is injected from the COMPLETE document at end(). Deciding per chunk
    // looked at a document that had not arrived yet: a zero-JS route is buffered …
    const parts: Buffer[] = [];
    let html = false;
    const take = (chunk: any): void => {
      if (chunk === undefined || chunk === null) return;
      parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    };
    const withBridge = (bridge: string): Buffer => {
      const whole = Buffer.concat(parts).toString('utf8');
      const at = whole.indexOf('<head>');
      if (at < 0 || !bridge) return Buffer.from(whole, 'utf8');
      // The seed is JSON TEXT; the shell reads it back with
      // JSON.parse(window.__rosetack_resume), so it must arrive as a STRING.
      const resume = seed ? '<script>window.__rosetack_resume=' + JSON.stringify(seed).replace(/<\/script>/g, '') + '</script>' : '';
      return Buffer.from(whole.slice(0, at + 6) + resume + bridge + whole.slice(at + 6), 'utf8');
    };
    // DevTools request capture: one record per app request, emitted on finish.
    // The body is only kept when devtools asked for it (an HTML document), and
    // the state it exposes is the very JSON the browser already received.
    const captured = devtools ? { started: process.hrtime.bigint(), bytes: 0, html: '' } : null;
    let streamCapable = false;
    if (captured) {
      try { streamCapable = serverModule?.canStream?.(pathnameOf(url)) === true; } catch { streamCapable = false; }
    }
    const capture = (chunk: any): void => {
      if (captured && chunk) captured.bytes += Buffer.byteLength(chunk);
    };
    const write = res.write.bind(res);
    res.write = (chunk: any, ...rest: any[]) => {
      html = html || isHtml();
      if (!html) {
        capture(chunk);
        return write(chunk, ...rest);
      }
      take(chunk);
      return true;
    };
    const end = res.end.bind(res);
    res.end = (chunk: any, ...rest: any[]) => {
      html = html || isHtml();
      if (captured && !html) capture(chunk);
      if (!html) {
        if (!res.headersSent && isHtml()) res.removeHeader('Content-Security-Policy');
        return end(chunk, ...rest);
      }
      take(chunk);
      const shipsJs = /<script/.test(Buffer.concat(parts).toString('utf8'));
      const bridge = shipsJs ? DEV_BRIDGE + (devtools ? DEVTOOLS_LOADER : '') : '';
      const body = withBridge(bridge);
      if (captured) {
        captured.html = body.toString('utf8');
        captured.bytes = body.length;
      }
      if (!res.headersSent) {
        res.removeHeader('Content-Security-Policy');
        res.setHeader('content-length', String(body.length));
      }
      return end(body, ...rest);
    };
    if (captured && devtools) {
      const recorder = devtools;
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - captured.started) / 1e6;
        const pathname = pathnameOf(req.url || '/');
        const contentType = String(res.getHeader('content-type') || '');
        recorder.recordRequest({
          at: Date.now(),
          method: req.method || 'GET',
          url: redactUrl(req.url || '/'),
          status: res.statusCode || 0,
          ms: Number(ms.toFixed(3)),
          bytes: captured.bytes,
          cache: String(res.getHeader('x-rosetack-cache') || ''),
          streamed: false,
          streamCapable,
          contentType,
          state: captured.html ? extractSerializedState(captured.html) : undefined,
        });
      });
    }
    inner(req, res);
  };
}

function serveStatic(dir: string, isr = false, dev = false): (req: any, res: any) => void {
  return (req, res) => {
    // The origin guard runs before everything else - middleware, api dispatch.
    const blocked = crossSiteWrite(req);
    if (blocked) {
      res.statusCode = blocked.status;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(blocked.body);
      return;
    }
    // Q0 (bug report): one canonical URL per route.
    if (req.method === 'POST' && (req.url || '').startsWith('/__rosetack/revalidate')) {
      const token = process.env.rosetack_REVALIDATE_TOKEN || '';
      if (!token) { res.statusCode = 404; res.end(); return; }
      if (!tokenEqual(req.headers['x-rosetack-token'], token)) {
        res.statusCode = 403; res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'invalid token' })); return;
      }
      readBodyBounded(req, res, serverReadBodyTimeout, MAX_BODY, (raw) => {
        const body = raw.toString('utf-8');
        try {
          const payload = JSON.parse(body || '{}');
          // `{ all }`, `{ tag }`/`{ tags }`, `{ path }`/`{ paths }`, `prefix: true`:
          // the host drops the ISR files, the file cache and the render memo.
          const outcome = revalidateHost.run(payload);
          // Cluster mode: tell the primary so every sibling reloads the index and
          // drops its in-memory copies (the file itself already changed).
          if (typeof process.send === 'function') {
            try { process.send({ type: 'rosetack:revalidate' }); } catch { /* primary gone */ }
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ revalidated: true, ...outcome }));
        } catch (e: any) {
          res.statusCode = 400; res.end(JSON.stringify({ error: String(e).slice(0, 120) }));
        }
      }, { destroyOnLimit: true });
      return;
    }
    const want = pathnameOf(req.url || '/');
    const canonical = want.replace(/\/+$/, '') || '/';
    if (canonical !== want) {
      let search = '';
      try { search = new URL(req.url || '/', 'http://localhost').search; } catch {  }
      
      const to = canonical + search;
      const safe = escapeHtml(to);
      res.statusCode = 308;
      res.setHeader('Location', to);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!DOCTYPE html><title>Redirecting</title><p>Redirecting to <a href="${safe}">${safe}</a>.</p>`);
      return;
    }
    // Everything below needs the server module (API dispatch, POST actions, SSR)
    const settled = settleDevBuild();
    const ready = settled ? settled.then(() => loadServer()) : loadServer();
    ready.then(async (ssrModule: any) => {
      installContextStore(ssrModule);
      const renderStore: Record<string, unknown> = {};
      const ruleRedir = ssrModule.redirectFor?.(pathnameOf(req.url || '/'));
      if (ruleRedir && req.method !== 'POST') {
        const location = String(ruleRedir.to ?? '');
        res.statusCode = Number(ruleRedir.status) || 308;
        res.setHeader('location', location);
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(`<!DOCTYPE html><title>Redirecting</title><p>Redirecting to <a href="${escapeHtml(location)}">${escapeHtml(location)}</a>.</p>`);
        return;
      }
      return requestAls.run(renderStore, async () => {
        // The body-bearing callbacks below fire from the socket's 'end' event, which Node
        // triggers OUTSIDE this scope: capture the store so they can re-enter it …
        const requestStore = requestAls.getStore();
        // The epoch this render belongs to: a revalidate that lands mid-render rejects
        // this request's tag record instead of indexing pre-invalidation bytes.
        const reqEpoch = cacheIndex.currentEpoch();
        // Opt-in rate limits run before anything that executes app code: a page
        // action or an api handler is the expensive half of a write.
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const overLimit = checkLimit(ssrModule.routeLimits, ssrModule.matchRoute, pathnameOf(req.url), clientIp(req.headers, req.socket?.remoteAddress));
          if (overLimit) {
            res.statusCode = 429;
            res.setHeader('Retry-After', String(overLimit.retryAfter));
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Too many requests');
            return;
          }
        }
// Runtime hooks: onRequest runs after the origin guard and BEFORE middleware and routing.
      const hookCtx = ssrModule.hasRequestHooks === true || ssrModule.hasResponseHooks === true
        ? await hookContext(req)
        : null;
      if (hookCtx) {
        const short = await ssrModule.runRequestHooks(hookCtx);
        if (short) {
          
          await sendWebResponse(req, await ssrModule.runResponseHooks(hookCtx, short), res);
          return;
        }
      }
      
      const apiPath0 = pathnameOf(req.url);
      const isPagePost = req.method === 'POST' && !ssrModule.isApi(apiPath0);
      if (!isPagePost && ssrModule.middleware) {
        const mw = await ssrModule.runMiddleware(req);
        if (mw) {
          await sendWebResponse(req, hookCtx ? await ssrModule.runResponseHooks(hookCtx, mw) : mw, res);
          return;
        }
      }
      // BL: the middleware gate. A client-side navigation renders in the browser, where no
      // middleware can run - so it asks this before painting anything.
      if (pathnameOf(req.url) === '/__rosetack/gate' && req.method === 'GET') {
        let target = '/';
        try {
          target = new URL(req.url || '/', 'http://localhost').searchParams.get('path') || '/';
        } catch { /* a malformed url asks about the home page */ }
        const split = target.indexOf('?');
        const targetPath = dataChannelPath(split < 0 ? target : target.slice(0, split));
        const targetQuery = split < 0 ? '' : target.slice(split);
        const targetUrl = targetPath + targetQuery;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('cache-control', 'no-store');
        if (!ssrModule.middleware) {
          res.statusCode = 204;
          res.end();
          return;
        }
        try {
          const mw = await ssrModule.runMiddleware({ url: targetUrl, method: 'GET', headers: req.headers });
          if (!mw) {
            res.statusCode = 204;
            res.end();
            return;
          }
          // Always 200 with a JSON body - never a 3xx. `fetch` follows a redirect
          // transparently …
          const setCookie = mw.headers.get('set-cookie');
          if (setCookie) res.setHeader('set-cookie', setCookie);
          res.statusCode = 200;
          res.end(JSON.stringify({ redirect: mw.headers.get('location') || '', status: mw.status }));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
        return;
      }
      // 0.2.0: the native data channel. An exported mini program / mobile client cannot
      // execute the render …
      if (pathnameOf(req.url) === '/__rosetack/data' && req.method === 'GET') {
        let target = '/';
        try {
          target = new URL(req.url || '/', 'http://localhost').searchParams.get('path') || '/';
        } catch { /* a malformed url asks for the home page */ }
        // The channel is handed a PATH, and both the wall and the renderer have to judge
        // the SAME string the document request would.
        const split = target.indexOf('?');
        const targetPath = dataChannelPath(split < 0 ? target : target.slice(0, split));
        const targetQuery = split < 0 ? '' : target.slice(split);
        const targetUrl = targetPath + targetQuery;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('cache-control', 'no-store');
        try {
          // The wall must judge the TARGET, not the channel URL: the middleware routes on
          // the pathname it is given …
          if (ssrModule.middleware) {
            const mw = await ssrModule.runMiddleware({ url: targetUrl, method: 'GET', headers: req.headers });
            if (mw) {
              // Every header the gate set travels - not just location. A wall that
              // refreshes a session (`$sessionCookie` + a redirect) sent its Set-Cookie
              // through …
              writeWebHeaders(mw, res);
              res.statusCode = mw.status;
              if (!mw.headers.get('content-type')) res.setHeader('content-type', 'application/json; charset=utf-8');
              res.end(Buffer.from(await mw.arrayBuffer()));
              return;
            }
          }
          // renderPage takes a pathname: passing '/search?q=rose' matched no route and
          // answered a JSON 404 envelope.
          ssrModule.setQuery?.(queryOf(targetUrl));
          const page = await ssrModule.renderPage(targetPath, undefined, { withState: true });
          let state: unknown = {};
          try { state = JSON.parse(page?.state || '{}'); } catch { state = {}; }
          res.statusCode = 200;
          res.end(JSON.stringify({ path: targetUrl, status: page?.status ?? 200, state }));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err instanceof Error ? err.message : err).slice(0, 200) }));
        }
        return;
      }
      // API routes (pages/api/*.rose) dispatch FIRST: the /api namespace answers JSON.
      const apiPath = pathnameOf(req.url);
      if (ssrModule.isApi(apiPath)) {
        readBody(req, res, async (body) => requestAls.run(requestStore ?? {}, async () => {
          try {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
              if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
            }
            // GET and HEAD may legally carry a body (RFC 9110 does not forbid it; curl -X
            // GET --data and some SDKs send one) …
            const reqMethod = req.method || 'GET';
            const wantsBody = reqMethod !== 'GET' && reqMethod !== 'HEAD';
            const request = new Request(`http://${req.headers.host || 'localhost'}${req.url}`, {
              method: reqMethod,
              headers,
              body: wantsBody && body.length > 0 ? body : undefined,
            });
            ssrModule.setQuery?.(queryOf(req.url));
            if ((req.method || 'GET') !== 'GET') ssrModule.invalidateRenderCache?.();
            let apiRes = await ssrModule.handleApi(reqMethod, apiPath, request);
            // An event stream is never buffered: hand the body to the socket as
            // it is produced, and let the reader cancel on disconnect.
            let apiHook = hookCtx;
            if (isEventStream(apiRes)) {
              if (apiHook) {
                apiRes = await ssrModule.runResponseHooks(apiHook, apiRes);
                apiHook = null;
              }
              if (isEventStream(apiRes)) {
                await pipeWebResponse(req, res, apiRes, serverWriteTimeout);
                return;
              }
            }
 // the JSON half of an app is the most-polled dynamic document there is, and it used to be
 // the one buffered exit with no validator at all.
            let apiRaw = Buffer.from(await apiRes.arrayBuffer());
            if (apiHook) {
              const hooked = await ssrModule.runResponseHooks(
                apiHook,
                new Response(apiRaw, { status: apiRes.status, headers: apiRes.headers }),
              );
              apiRes = hooked;
              if (!hooked.bodyUsed) apiRaw = Buffer.from(await hooked.arrayBuffer());
            }
            writeWebHeaders(apiRes, res);
            res.statusCode = apiRes.status;
            if (apiRaw.length > 0) {
              const apiEtag = responseEtag(apiRes, apiRaw);
              res.setHeader('ETag', apiEtag);
              if ((reqMethod === 'GET' || reqMethod === 'HEAD') && ifNoneMatch(req.headers['if-none-match'], apiEtag)) {
                res.statusCode = 304;
                res.end();
                return;
              }
            }
            const apiAccept = String(req.headers['accept-encoding'] || '');
            const apiEnc = shouldCompressResponse({ method: reqMethod, status: apiRes.status, headers: apiRes.headers, acceptEncoding: apiAccept, bodyLength: apiRaw.length })
              ? pickContentEncoding(apiAccept, apiRaw.length)
              : null;
            if (apiEnc) {
              const body = await compressAsync(apiEnc, apiRaw);
              res.setHeader('Content-Encoding', apiEnc);
              res.setHeader('Content-Length', String(body.length));
              res.end(body);
            } else {
              res.end(apiRaw);
            }
          } catch (err) {
            console.error(`rosetack: ${req.method} ${req.url} api handler failed:`, err instanceof Error ? err.stack ?? err.message : String(err));
            // A throw after the headers went out (a bad header value, a body stream that
            // died mid-write) cannot become a 500: the status line is already on the wire.
            if (res.headersSent) { res.destroy(); return; }
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end('{"error":"api handler failed"}');
          }
        }), { destroyOnLimit: true });
        return;
      }

      if (req.method === 'POST') {
        readBody(req, res, async (body) => requestAls.run(requestStore ?? {}, async () => {
          try {
            const form = await new Response(body, {
              headers: { 'content-type': req.headers['content-type'] || 'application/x-www-form-urlencoded' },
            }).formData();
            if (ssrModule.middleware) {
              const mw = await ssrModule.runMiddleware(req, form);
              if (mw) {
                await sendWebResponse(req, hookCtx ? await ssrModule.runResponseHooks(hookCtx, mw) : mw, res);
                return;
              }
            }
            ssrModule.setQuery?.(queryOf(req.url));
            ssrModule.invalidateRenderCache?.();
            const page = await ssrModule.renderPage(pathnameOf(req.url || '/'), form);
            await sendPage(req, res, ssrModule, hookCtx, page, pathnameOf(req.url || '/'));
          } catch (err) {
            console.error(`rosetack: POST ${pathnameOf(req.url || '/')} failed:`, err instanceof Error ? err.stack : err);
            if (!res.headersSent) {
              res.statusCode = 400;
              res.end('Bad request');
            }
          }
        }));
        return;
      }

      let safe = path.normalize(pathnameOf(req.url || '/')).replace(/^(\.\.(\/)?)+/, '');
      if (safe === '\\' || safe === '/') safe = '/';
      // Build-owned cache state (the tag index) is never a public asset.
      const safeUrl = safe.replace(/\\/g, '/');
      if (safeUrl === '/.rosetack' || safeUrl.startsWith('/.rosetack/')) {
        res.statusCode = 404;
        res.end();
        return;
      }
      let filePath = path.join(dir, safe);
      // A file in public/ answers at the root too: pages link /logo.svg, not
      // /public/logo.svg, and the build keeps the bytes under public/.
      if (!fs.existsSync(filePath) && ASSET_EXT.has(path.extname(safe).toLowerCase())) {
        const pubFile = path.join(dir, 'public', safe);
        if (fs.existsSync(pubFile)) filePath = pubFile;
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }

      if (/\.(?:br|gz)$/i.test(safe)) {
        const base = filePath.replace(/\.(?:br|gz)$/i, '');
        if (fs.existsSync(base)) filePath = base;
      }

      const isAsset = ASSET_EXT.has(path.extname(safe).toLowerCase());
      const safe2 = pathnameOf(req.url || '/');
      // PPR: a baked shell is filled per request, so the document is NOT served
      // from disk as-is and never answers 304 against the shell's ETag - the
      // body differs per request. Filled documents go through the stream path
      // below (shell first, holes after).
      const isPprShell = !isAsset && req.method === 'GET' && !devMode && isPprPath(ssrModule, safe2);
      const isDynamic = !isAsset && (ssrModule.dynamicRoutes as string[] | undefined)?.includes(pathnameOf(req.url));
      // Dev renders documents on demand, so a stale prerendered file never wins
      // over the freshly-recompiled server. Production still serves from disk.
      const isDocInDev = devMode && path.extname(filePath).toLowerCase() === '.html';
      // A --br-only tree carries the document once, as .br: decompress it into
      // the same cache entry so the negotiate/etag path below is unchanged.
      if (!isDynamic && !isPprShell && !isDocInDev && !fs.existsSync(filePath) && filePath.endsWith('.html') && fs.existsSync(filePath + '.br')) {
        const st = fs.statSync(filePath + '.br');
        let entry = fileCache.get(filePath);
        if (!entry || entry.mtimeMs !== st.mtimeMs) {
          const brBytes = fs.readFileSync(filePath + '.br');
          entry = {
            mtimeMs: st.mtimeMs,
            raw: zlib.brotliDecompressSync(brBytes),
            br: brBytes,
            gzip: undefined,
            compressible: true,
            etag: `W/"${brBytes.length}-${st.mtimeMs}"`,
          };
          fileCache.set(filePath, entry);
        }
        const ext2 = path.extname(filePath);
        cacheState(res, 'HIT');
        const types2: Record<string, string> = { '.html': 'text/html' };
        const rev2 = ((ssrModule.revalidate as { pattern: string; seconds: number }[]) || [])
          .find((r) => ssrModule.matchRoute(r.pattern, pathnameOf(req.url)));
        const headers2: Record<string, string> = {
          'Content-Type': types2[ext2] || 'application/octet-stream',
          'Cache-Control': rev2 ? isrCacheControl(rev2.seconds) : 'public, max-age=3600',
          'ETag': entry.etag,
        };
        Object.assign(headers2, pageHeaders(ssrModule, pathnameOf(req.url)));
        for (const [k, v] of Object.entries(headers2)) res.setHeader(k, v);
        addVary(res, 'Accept-Encoding');
        if (ifNoneMatch(req.headers['if-none-match'], entry.etag)) {
          res.statusCode = 304;
          res.end();
          return;
        }
        const enc2 = pickEncoding(req);
        res.statusCode = 200;
        if (enc2) {
          res.setHeader('Content-Encoding', enc2);
          res.end(enc2 === 'deflate' ? compress('deflate', entry.raw) : encodedFile(entry, enc2));
        } else {
          res.end(entry.raw);
        }
        return;
      }
      if (!isDynamic && !isPprShell && !isDocInDev && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const st = fs.statSync(filePath);
        const rev = isAsset ? undefined : ((ssrModule.revalidate as { pattern: string; seconds: number }[]) || [])
          .find((r) => ssrModule.matchRoute(r.pattern, pathnameOf(req.url)));
        const stale = !!(isr && rev && Date.now() - st.mtimeMs > rev.seconds * 1000);
        if (stale) {
          revalidateInBackground(pathnameOf(req.url), filePath);
        }
        const cached = fileCache.get(filePath);
        // An entry whose mtime moved was replaced by a background revalidation:
        // this request is the first to see the new bytes.
        cacheState(res, stale ? 'STALE' : cached && cached.mtimeMs !== st.mtimeMs ? 'REVALIDATED' : cached ? 'HIT' : 'MISS');
        let entry = cached;
        if (!entry || entry.mtimeMs !== st.mtimeMs) {
          const raw = fs.readFileSync(filePath);
          const compressible = raw.length > 1024 && !NO_COMPRESS_EXT.has(path.extname(filePath).toLowerCase());
          entry = {
            mtimeMs: st.mtimeMs,
            raw,
            br: compressible ? (prebuiltBro(filePath, st.mtimeMs) ?? undefined) : undefined,
            gzip: undefined,
            compressible,
            etag: `W/"${st.size}-${st.mtimeMs}"`,
          };
          fileCache.set(filePath, entry);
        }
        const ext = path.extname(filePath);
        const types: Record<string, string> = {
          '.html': 'text/html',
          '.js': 'application/javascript',
          '.css': 'text/css',
          '.json': 'application/json',
          '.png': 'image/png',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
          '.woff2': 'font/woff2',
          '.mp4': 'video/mp4',
          '.mp3': 'audio/mpeg',
          '.webmanifest': 'application/manifest+json',
        };
        const fileHeaders: Record<string, string> = {
          'Content-Type': types[ext] || 'application/octet-stream',
          'Cache-Control': devMode ? 'no-cache' : rev ? isrCacheControl(rev.seconds) : 'public, max-age=3600',
          'ETag': entry.etag,
          'Last-Modified': lastModified(entry.mtimeMs),
        };
        // An ISR document tells a shared cache how old it already is (RFC 9111
        // Age): a CDN that just fetched a 40s-old file must not count its
        // s-maxage window from zero.
        if (rev && !devMode) fileHeaders['Age'] = String(Math.max(0, Math.floor((Date.now() - entry.mtimeMs) / 1000)));
        if (ext === '.html') Object.assign(fileHeaders, pageHeaders(ssrModule, pathnameOf(req.url)));
        let status = 200;
        if (hookCtx) {
          const out = await ssrModule.runResponseHooks(hookCtx, new Response(null, { status, headers: fileHeaders }));
          status = out.status;
          for (const [k, v] of Object.entries(webHeadersToNode(out))) res.setHeader(k, v);
        } else {
          for (const [k, v] of Object.entries(fileHeaders)) res.setHeader(k, v);
        }
        // After the route headers and the response hooks: an app-declared Vary must not
        // drop the negotiated-encoding dimension (and vice versa) …
        addVary(res, 'Accept-Encoding');
        if (ifNoneMatch(req.headers['if-none-match'], entry.etag) || (!req.headers['if-none-match'] && ifModifiedSince(req.headers['if-modified-since'], entry.mtimeMs))) {
          res.statusCode = 304;
          res.end();
          return;
        }
        // A <video>/<audio> seeks by asking for bytes: 206 with Content-Range,
        // and 416 with the size when the offset is past the end. Only the
        // identity representation is sliced - an encoded body has other offsets.
        if (req.headers.range && ifRangeAllows(req.headers['if-range'], entry.etag, entry.mtimeMs)) {
          const parsed = parseByteRanges(String(req.headers.range), entry.raw.length);
          if (parsed.kind === 'invalid') {
            res.statusCode = 416;
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Range', `bytes */${entry.raw.length}`);
            res.setHeader('Content-Length', '0');
            res.end();
            return;
          }
          // A single range answers 206; multiple ranges answer the whole file.
          if (parsed.kind === 'ranges' && parsed.ranges.length === 1) {
            const range = parsed.ranges[0]!;
            res.statusCode = 206;
            // The slice is identity: never inherit an encoding header.
            res.removeHeader('Content-Encoding');
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${entry.raw.length}`);
            res.setHeader('Content-Length', String(range.end - range.start + 1));
            res.end(entry.raw.subarray(range.start, range.end + 1));
            return;
          }
        }
        const enc = devMode ? null : entry.compressible ? pickEncoding(req) : null;
        res.statusCode = status;
        if (enc) {
          // The encoded body has other offsets: do not advertise ranges on it.
          res.setHeader('Content-Encoding', enc);
          res.end(enc === 'deflate' ? compress('deflate', entry.raw) : encodedFile(entry, enc));
        } else {
          res.setHeader('Accept-Ranges', 'bytes');
          res.end(entry.raw);
        }
        return;
      }

      let broken = new Set<string>();
      try {
        broken = new Set(JSON.parse(fs.readFileSync(path.join(dir, 'broken.json'), 'utf-8')));
      } catch { /* no manifest: nothing known-broken */ }
      ssrModule.setQuery?.(queryOf(req.url));
      // A conditional GET cannot be streamed: the validator is a hash of the whole document
      // and a streamed render only knows its bytes at the end …
      const inm = req.headers['if-none-match'];
      const conditional = Array.isArray(inm) ? inm.length > 0 : typeof inm === 'string' && inm.length > 0;
      // PPR: the shell is baked bytes (static half only), the holes render now.
      const pprShell = isPprShell ? readPprShell(dir, safe2, ssrModule) : null;
      if (pprShell && !conditional) {
        const nonce = nonceFor(ssrModule, safe2);
        let headers: Record<string, any> = pageHeaders(ssrModule, safe2, nonce);
        let status = 200;
        if (hookCtx) {
          const out = await ssrModule.runResponseHooks(hookCtx, new Response(null, { status, headers }));
          status = out.status;
          headers = webHeadersToNode(out);
        }
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        cacheState(res, 'MISS');
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        applyRequestId(req, res);
        applyServerTiming(res);
        addVary(res, 'Accept-Encoding');
        const enc = pickEncoding(req);
        let writePpr: (chunk: string) => void;
        let donePpr: () => void;
        if (enc) {
          res.setHeader('Content-Encoding', enc);
          const compressor = createCompressor(enc);
          compressor.pipe(res);
          let flushed = false;
          writePpr = (chunk) => {
            compressor.write(chunk);
            if (!flushed) { flushed = true; compressor.flush(zlib.constants.Z_FULL_FLUSH); }
          };
          compressor.on('error', () => res.destroy());
          donePpr = () => compressor.end();
        } else {
          writePpr = (chunk) => res.write(chunk);
          donePpr = () => res.end();
        }
        await streamPprShell(ssrModule, safe2, pprShell, writePpr, (err) => {
          console.error(`rosetack: ppr fill failed for ${safe2}:`, err instanceof Error ? err.message : err);
        });
        donePpr();
        if (req.method === 'GET') {
          const tags = tagsOf(renderStore, ssrModule);
          if (tags.length) cacheIndex.record(safe2, tags, reqEpoch);
        }
        return;
      }
      if (!dev && !conditional && !broken.has(safe2) && !pprShell && !ssrModule.isBuffered?.(safe2) && ssrModule.canStream(safe2) && !ssrModule.isNoJs(safe2)) {
        const enc = pickEncoding(req);
        let status = 200;
        const nonce = nonceFor(ssrModule, safe2);
        let headers: Record<string, any> = pageHeaders(ssrModule, safe2, nonce);
        if (hookCtx) {
          const out = await ssrModule.runResponseHooks(hookCtx, new Response(null, { status, headers }));
          status = out.status;
          headers = webHeadersToNode(out);
        }
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        cacheState(res, 'MISS');
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        applyRequestId(req, res);
        applyServerTiming(res);
        // After the route headers and the response hooks: an app-declared Vary must not
        // drop the negotiated-encoding dimension (and vice versa) …
        addVary(res, 'Accept-Encoding');
        let write: (chunk: string) => void;
        let done: () => void;
        if (enc) {
          res.setHeader('Content-Encoding', enc);
          const compressor = createCompressor(enc);
          compressor.pipe(res);
          let flushed = false;
          write = (chunk) => {
            compressor.write(chunk);
            if (!flushed) {
              flushed = true;
              compressor.flush(zlib.constants.Z_FULL_FLUSH);
            }
          };
          compressor.on('error', () => res.destroy());
          done = () => compressor.end();
        } else {
          write = (chunk) => res.write(chunk);
          done = () => res.end();
        }
        const doc = ssrModule.docAttrs(safe2);
        let streamError: unknown;
        const streamStatus = await ssrModule.renderPageStream(safe2, write, shellOpen(getStyles(), doc.lang, doc.dir, !ssrModule.shellOff(safe2)), clientScriptTag(getClientSource(ssrModule.sliceKeyFor?.(safe2) ?? null), nonce), (err: unknown) => { streamError = err; });
        if (streamStatus >= 500) {
          if (res.headersSent) {
            // The shell (or a chunk of it) is already on the wire: the status line is gone, and the
            // stream itself carries the in-band error notice. Nothing left to do but log.
            console.error(`rosetack: streaming render failed for ${safe2} (status ${streamStatus}, response already started)`);
          } else {
            // Nothing was written yet - the stream held its shell - so this is still a real 500. Answer
            // with the same complete error document the edge adapter fills its stream with.
            console.error(`rosetack: streaming render failed for ${safe2} (status ${streamStatus})`);
            res.statusCode = 500;
            write(streamErrorDocument(doc.lang, doc.dir, devErrorDetail(streamError, safe2)));
          }
        }
        done();
        if (req.method === 'GET') {
          const tags = tagsOf(renderStore, ssrModule);
          if (tags.length) cacheIndex.record(safe2, tags, reqEpoch);
        }
        return;
      }
      const hasQuery = (req.url || '').includes('?');
      const page = req.method === 'GET' && !hasQuery && ssrModule.renderPageCached
        ? await ssrModule.renderPageCached(safe2, String(req.headers.cookie || ''), '', hotVaryValues(safe2, ssrModule.hotVaryFor, (n) => req.headers[n] as string | undefined).join('\u0000'))
        : await ssrModule.renderPage(safe2);
      if (req.method === 'GET') {
        const tags = tagsOf(renderStore, ssrModule);
        if (tags.length) cacheIndex.record(safe2, tags, reqEpoch);
      }
      // An ISR document whose file an invalidation deleted is re-baked from this
      // render - the next request is a HIT again. Only a route with a revalidate
      // window, only the plain URL, only an anonymous request (a baked document
      // must not carry one visitor's session), and only when the epoch did not
      // move mid-render.
      if (req.method === 'GET' && !hasQuery && isr && !devMode && !req.headers.cookie && page.status === 200 && reqEpoch === cacheIndex.currentEpoch()) {
        const rev = ((ssrModule.revalidate as { pattern: string; seconds: number }[]) || [])
          .find((r) => ssrModule.matchRoute(r.pattern, safe2));
        const target = isrFileFor(dir, safe2);
        if (rev && target && !fs.existsSync(target)) {
          try {
            const html = getHtmlShell(page.html, page.state, page.head, page.csr !== false, page.lang, page.dir, '', page.shell !== false, ssrModule.sliceKeyFor?.(safe2) ?? null, (await loadConfig(SRC_DIR)).viewport ?? '');
            if (reqEpoch === cacheIndex.currentEpoch()) {
              await fs.promises.mkdir(path.dirname(target), { recursive: true });
              await fs.promises.writeFile(target, html);
              if (reqEpoch !== cacheIndex.currentEpoch()) {
                // An invalidation landed during the write: remove only our bytes.
                try { if (fs.readFileSync(target, 'utf-8') === html) fs.rmSync(target, { force: true }); } catch { /* replaced already */ }
              } else {
                fileCache.delete(target);
              }
            }
          } catch (err) {
            console.error(`rosetack: re-bake of ${safe2} failed:`, err instanceof Error ? err.message : err);
          }
        }
      }
      await sendPage(req, res, ssrModule, hookCtx, page, safe2);
      });
    }).catch((err: unknown) => {
      console.error(`rosetack: ${req.method} ${req.url} failed:`, err instanceof Error ? err.stack ?? err.message : err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h1>500</h1><p>Something went wrong rendering this page.</p>' + devErrorDetail(err, req.url || ''));
    });
  };
}

/** The dev-mode error overlay for a 500 body (empty outside dev). */
function devErrorDetail(err: unknown, pathname: string): string {
  if (process.env.rosetack_DEV !== '1' || !err) return '';
  const devErr = err as { file?: string; line?: number | string; hint?: string };
  const stack = err instanceof Error ? (err.stack || '').split('\n').slice(1, 7).join('\n') : '';
  return '<div style="margin:24px auto;max-width:860px;font:13px/1.6 ui-monospace,monospace;background:#1b1b1f;color:#e6e6ea;border:1px solid #3a3a42;border-radius:10px;padding:20px 24px;text-align:left;white-space:pre-wrap;word-break:break-word">' +
    '<div style="font:600 15px/1.4 system-ui,sans-serif;color:#ff8b8b">Render failed: ' + escapeHtml(pathname) + '</div>' +
    '<div style="margin:10px 0 0;color:#ffd479">' + escapeHtml(err instanceof Error ? err.message : err) + '</div>' +
    (devErr.file ? '<div style="margin:6px 0 0;color:#9ad1ff">' + escapeHtml(devErr.file) + (devErr.line != null ? ':' + devErr.line : '') + '</div>' : '') +
    (devErr.hint ? '<div style="margin:10px 0 0;color:#9fe8b0">Fix: ' + escapeHtml(devErr.hint) + '</div>' : '') +
    (stack ? '<pre style="margin:12px 0 0;color:#8f8f9a">' + escapeHtml(stack) + '</pre>' : '') +
    '</div>';
}

/** HTML-escape for the dev error overlay (F10). */
function escapeHtml(v: unknown): string {
  return String(v ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

/** Strip the query string: routing matches the pathname, handlers read the full URL. */
function pathnameOf(url: string | undefined): string {  try {
    return new URL(url || '/', 'http://localhost').pathname;
  } catch {
    return (url || '/').split('?')[0];
  }
}

/**
 * The parsed query string of a URL (?page=2&q=x -> {page:'2',q:'x'}), for
 * $query() (P0-1). First value wins per key, the way every server-side
 * framework reads a repeated parameter.
 */
function queryOf(url: string | undefined): Record<string, string> {
  const q: Record<string, string> = {};
  try {
    new URL(url || '/', 'http://localhost').searchParams.forEach((v, k) => { if (!(k in q)) q[k] = v; });
  } catch { /* an unparsable url carries no query */ }
  return q;
}

/**
 * One canonical pathname for the data channel, so the middleware's wall and
 * the router see the same string. A passed `path` is attacker-controlled, and
 * every normalization step below is one a browser or proxy may have applied to
 * the document URL but the channel's `?path=` value never goes through: the
 * leading-slash run is collapsed first (two of them made `new URL` read
 * `//vault` as a HOST, resolving the path to `/`), `.`/`..` are then resolved
 * by the URL parser, and a trailing slash is dropped exactly as matchRoute
 * drops it. Without this, `?path=/vault/` skipped a `pathname === '/vault'`
 * wall and still rendered the gated page.
 */
function dataChannelPath(target: string): string {
  let p: string;
  try {
    p = new URL('/' + target.replace(/^\/+/, ''), 'http://localhost').pathname;
  } catch {
    p = target.split('?')[0];
  }
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+$/, '') || '/';
}

function listenFree(server: any, port: number, onReady: (port: number, host: string) => void): void {
  // A bare listen(port) binds every interface. The default is loopback; a
  // deployment that wants the LAN sets ROSETACK_HOST (the production server
  // reads the same name), and the banner names the host actually bound.
  const host = process.env.ROSETACK_HOST || '127.0.0.1';
  const attempt = (p: number): void => {
    const cleanup = (): void => {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
    };
    const onError = (err: any): void => {
      cleanup();
      if (err && err.code === 'EADDRINUSE' && STRICT_PORT) {
        console.error(`rosetack: port ${p} is in use and --strict-port is set - free the port or drop the flag (the default hops up to 20 ports)`);
        process.exit(1);
      }
      if (err && err.code === 'EADDRINUSE' && p - port < 20) {
        // CM-06: a silent hop is how "the code did not take effect" happens -
        // the old process on the asked port answers the probes. Name the move.
        console.error(`rosetack: port ${p} is in use - serving on ${p + 1} instead (pass --strict-port to refuse)`);
        attempt(p + 1);
        return;
      }
      console.error(`rosetack: cannot listen on port ${p}:`, err instanceof Error ? err.message : err);
      process.exit(1);
    };
    const onListening = (): void => {
      cleanup();
      onReady(p, host);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(p, host);
  };
  attempt(port);
}

/**
 * throwaway socket. The cluster's primary needs this because the workers must
 * all land on the SAME port - letting each of them hop on its own would put
 * them on different ports and split the traffic between them. Racy by nature
 * (a port can be taken between the probe and the workers' listen); the
 * workers' own listenFree fallback covers that last step.
 */
async function freePort(from: number): Promise<number> {
  // Strict: no probe, no hop - hand the port back and let the bind answer
  // with the strict error, so one message covers both paths.
  if (STRICT_PORT) return from;
  const net = await import('node:net');
  for (let p = from; p < from + 20; p++) {
    // Bind on 0.0.0.0 explicitly. The default probe listened on :: (IPv6 any), and a
    // squatter bound to 127.0.0.1 on the same port is INVISIBLE to it …
    const free = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(p, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return p;
    // CM-06: name the hop. The old process on the asked port is what answers
    // the probes after this - "the code did not take effect" starts here.
    console.error(`rosetack: port ${p} is in use - serving on ${p + 1} instead (pass --strict-port to refuse)`);
  }
  return from;
}

/**
 * The FRAMEWORK's version. FRAMEWORK_VERSION first because it is the only
 * candidate that survives embedding: an app copies this src/ into its own
 * tree, where the nearest package.json is the APP's.
 */
function version(): string {
  for (const rel of ['../FRAMEWORK_VERSION', '../../FRAMEWORK_VERSION', '../../package.json', '../package.json']) {
    try {
      const raw = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');
      const v = rel.endsWith('FRAMEWORK_VERSION') ? raw.trim() : JSON.parse(raw).version;
      if (v) return v;
    } catch { /* not this layout */ }
  }
  return '0.0.0';
}

/**
 * The PROJECT's version, when it is a different package from the framework.
 * A project that embeds the CLI source (the way a real app does) has its own
 * package.json, and a banner that named only that one left the operator
 * unable to tell which FRAMEWORK build was actually running - the two
 * versions advanced independently for weeks. The banner now names both:
 * "rosetack v0.4.0 - project: my-app v0.1.1". Absent (running inside the
 * framework repo itself, or a directory with no package.json) -> nothing.
 */
function projectTag(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8'));
    if (!pkg.version || pkg.name === 'rosetack') return '';
    return ` - project: ${pkg.name} v${pkg.version}`;
  } catch {
    return '';
  }
}

/**
 * The compiler's own fingerprint: 8 hex over the compiler source bytes. A dev
 * server is long-lived and ESM caches the compiler module - after a framework
 * fix the running dev keeps emitting OLD code until it is restarted (in the
 * packed layout, until pack.mjs re-runs besides). The banner names the
 * fingerprint so "I fixed it but nothing changed" is visible at a glance:
 * two servers printing different fingerprints are running different
 * compilers, whatever their version line says.
 */
function compilerFingerprint(): string {
  for (const rel of ['../compiler/index.ts', '../../src/compiler/index.ts']) {
    try {
      return createHash('sha1').update(fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)))).digest('hex').slice(0, 8);
    } catch { /* not this layout */ }
  }
  return 'unknown';
}

/** --tls --cert <pem> --key <pem> [--passphrase <text>] for the Node servers. */
function tlsFromFlags(): TlsOptions | undefined {
  if (!argv.includes('--tls')) return undefined;
  const cert = flagArg('--cert');
  const key = flagArg('--key');
  if (!cert || !key) throw new Error('rosetack: --tls needs --cert <pem> and --key <pem>');
  const passphrase = flagArg('--passphrase');
  return { cert, key, ...(passphrase ? { passphrase } : {}) };
}

function serverScheme(tls: TlsOptions | null | undefined): 'http' | 'https' {
  return tls ? 'https' : 'http';
}

/**
 * One signal path for every long-running Node server: first signal drains,
 * a second is ignored (the deadline owns the exit), and a deadline forces
 * the sockets closed. Exit 1 reports a forced shutdown.
 */
function installServerLifecycle(
  server: any,
  timeoutMs: number,
  label: string,
  hooks?: () => Promise<unknown>,
  onDrain?: () => void,
): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`rosetack: ${signal} - draining ${label}`);
    void drainServer(server, {
      reason: signal,
      timeoutMs,
      hooks,
      onDrain,
      log: (message) => console.log('rosetack:', message),
    }).then((result) => {
      console.log(`rosetack: ${label} ${result.drained ? 'drained' : 'forced'} in ${result.durationMs}ms`);
      process.exit(result.timedOut ? 1 : 0);
    });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  // Only a cluster worker has an IPC channel; a single-process Bun/Deno run
  // has no 'message' event to subscribe to.
  if (typeof (process as { send?: unknown }).send === 'function') {
    process.on('message', (message: any) => {
      if (message && message.type === 'rosetack:shutdown') stop(String(message.signal || 'SIGTERM'));
      // A sibling worker invalidated a tag/path: its index write is the truth, so
      // reload it and drop this worker's in-memory copies of the same documents.
      if (message && message.type === 'rosetack:revalidate') {
        cacheIndex.reload();
        fileCache.clear();
        if (invalidateHook) invalidateHook();
      }
    });
  }
}

/**
 * Watch the source tree. Recursive fs.watch is the fast path; Linux (and a
 * runtime that refuses the flag) falls back to one watcher per directory plus a
 * 500ms mtime scan, so dev still rebuilds instead of silently never seeing a save.
 * Output trees are skipped in both modes.
 */
function watchSourceTree(
  recursive: boolean,
  onEvent: (event: string, filename: string | null) => void,
): { close(): void } {
  return watchTree(SRC_DIR, recursive, onEvent, { extensions: SOURCE_EXT });
}

async function dev(): Promise<void> {
  devMode = true;
  process.env.rosetack_DEV = '1';
  let config: any = {};
  try { config = await loadConfig(SRC_DIR); } catch { /* the build reports it */ }
  const plan = runtimePlan(config.runtime);
  console.log(`🌹 RoseTack v${version()}${projectTag()} compiler ${compilerFingerprint()} dev server starting...`);
  // The panel exists only when the bind is loopback (the same host listenFree
  // will use), and `preview`/`serve` never construct it at all.
  devtools = isLoopbackHost(process.env.ROSETACK_HOST || '127.0.0.1')
    ? new Devtools({
      routesFile: path.join(SRC_DIR, '.rosetack-build', 'routes.json'),
      getServer: () => serverModule,
      send: (event) => devEmit('devtools', event),
      getJobs: () => jobsQueue?.snapshot() ?? null,
    })
    : null;
  // The durable job worker: registrations arrive as the build loads pages, and
  // the panel listens to every queue change through the dev SSE channel.
  jobsQueue = openJobQueue({
    config: config.jobs,
    root: process.cwd(),
    onChange: () => {
      if (devtools) devEmit('devtools', { type: 'jobs', data: jobsQueue?.snapshot() ?? null });
    },
  });
  jobsQueue?.installShutdownHook();
  jobsQueue?.start();
  devtools?.startBuild([]);
  try {
    await buildWithDevtoolsWarnings(() => build(plan));
    devtools?.finishBuild(true, undefined, __compileCacheStats());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Initial build failed (server still running):', message);
    devtools?.finishBuild(false, message, __compileCacheStats());
  }
  // The baseline isStyleOnlyChange compares an edit against: seeded from the tree as the
  // first build saw it, so the first save is already judged (not treated as brand new).
  for (const f of [...await scanRoseFiles(SRC_DIR), ...await scanComponentFiles(SRC_DIR)]) {
    try { devSnapshots.set(f, fs.readFileSync(f, 'utf-8')); } catch { /* vanished: no baseline */ }
  }

  let timeout: any;
  watchSourceTree(plan.capabilities.recursiveWatch, (_ev, filename) => {
    // Build output must not retrigger the build: dist/ (prerendered HTML, bundles),
    // .rosetack-build/ (esbuild intermediates) …
    if (filename) {
      // A sync client feeding events back (BaiduSync on Windows did) can hand over a
      // filename with a leading backslash or mixed separators; strip it before normalising …
      const norm = String(filename).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      const segs = norm.split('/').filter(Boolean);
      if (segs.some((s) => s === 'dist' || s === 'node_modules' || s === '.git' || s === '.rosetack' || s === '.rosetack-build' || s === '.rosetack-dev')) return;
      // A document an export target wrote (the .iframe.html shells) is output, not source:
      // rebuilding on it would loop, and it is not a style-only change anyway.
      if (norm.endsWith('.iframe.html')) return;
      // A directory event is the parent's mtime moving because a child was written - the
      // build's own write into src/.rosetack/routes.ts is exactly this, and rebuilding for
      // it queued a spurious second build after every startup. The child's own event
      // carries the change; a removed directory comes back as its files' delete events.
      try {
        if (fs.statSync(path.join(SRC_DIR, String(filename))).isDirectory()) return;
      } catch { /* vanished: keep the conservative path below */ }
    }
    if (devBuild) {
      // A change racing a running build. The build reads sources within its first instants,
      // so a file last written BEFORE the build began is already in it …
      try {
        const st = fs.statSync(path.join(SRC_DIR, filename ?? ''));
        if (st.mtimeMs > devBuildStartMs) {
          devPending.add(filename ?? null);
          devDirtyMid = true;
        }
      } catch {
        // filename can be null (fs.watch omits it when unavailable): path.extname would
        // throw on null …
        const name = String(filename ?? '');
        const norm = name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        const segs = norm.split('/').filter(Boolean);
        const excluded = segs.some((s) => s === 'dist' || s === 'node_modules' || s === '.git' || s === '.rosetack' || s === '.rosetack-build' || s === '.rosetack-dev');
        if (!excluded && SOURCE_EXT.has(path.extname(segs[segs.length - 1] ?? '').toLowerCase())) {
          devPending.add(filename ?? null);
          devDirtyMid = true;
        }
      }
      return;
    }
    devPending.add(filename ?? null);
    devDirty = true;
    clearTimeout(timeout);
    // A short window, not the classic 200ms: raw fs.watch delivers a save in ~5-10ms
    // (measured), so an editor save's 1-3 events all land inside it …
    timeout = setTimeout(() => { void startDevBuild(); }, 50);
  });

  // Base layers live outside SRC_DIR: watch each one too, or an edit in
  // ../shared-base never rebuilds the dev server. Linux has no recursive
  // fs.watch, so the same per-directory fallback is used here instead of a
  // silent no-op.
  try {
    const layers = await resolveProjectLayers(SRC_DIR);
    for (const layer of layers.roots.slice(1)) {
      try {
        const watcher = watchTree(layer.root, plan.capabilities.recursiveWatch, () => {
          devPending.add(null);
          devDirty = true;
          clearTimeout(timeout);
          timeout = setTimeout(() => { void startDevBuild(); }, 50);
        }, { extensions: SOURCE_EXT });
        watcher.unref?.();
      } catch { /* an unwatchable layer still builds on the next project save */ }
    }
  } catch { /* a broken layer graph already failed the initial build */ }

  // `config` was loaded at the top of dev(): reuse it (layers included).
  const serverOptions = resolveServerOptions({ https: tlsFromFlags() }, config.server ?? {});
  const timeouts = serverOptions.timeouts;
  serverWriteTimeout = timeouts.writeTimeout;
  serverReadBodyTimeout = timeouts.readBodyTimeout;
  const handler = withProbes(devWrap(serveStatic(OUT_DIR, false, true)));
  const server = createHttpServer((req, res) => {
    (res as any).__rosetackStartedAt = Date.now();
    trackResponseWrites(res, timeouts.writeTimeout);
    handler(req, res);
  }, serverOptions.https);
  applyServerTimeouts(server, timeouts);
  installServerLifecycle(server, timeouts.shutdownTimeout, 'dev server', () => runShutdownHooks('dev signal'));

  listenFree(server, PORT, (port, host) => {
    // A second gate behind the constructor's: a LAN bind never offers the panel.
    if (devtools && !isLoopbackHost(host)) devtools = null;
    console.log(`🌹 ${serverScheme(serverOptions.https)}://${host}:${port}`);
    if (devtools) console.log(`🌹 devtools: ${serverScheme(serverOptions.https)}://${host}:${port}/__rosetack/devtools (dev + loopback only)`);
  });
}

async function preview(): Promise<void> {
  let config: any = {};
  try { config = await loadConfig(SRC_DIR); } catch { /* build already reported it */ }
  const plan = runtimePlan(config.runtime);
  await build(plan);
  if (plan.preset.preset === 'deno') { await serveDenoPreset(); return; }
  const serverOptions = resolveServerOptions({ https: tlsFromFlags() }, config.server ?? {});
  const timeouts = serverOptions.timeouts;
  serverWriteTimeout = timeouts.writeTimeout;
  serverReadBodyTimeout = timeouts.readBodyTimeout;
  // The build above loaded every page module, so cron/job registrations are in
  // place before the worker starts claiming.
  jobsQueue = openJobQueue({ config: config.jobs, root: process.cwd() });
  jobsQueue?.installShutdownHook();
  jobsQueue?.start();
  const staticHandler = withProbes(serveStatic(OUT_DIR, true));
  const handler = (req: any, res: any): void => {
    if (handleJobsEndpoint(req, res, jobsQueue, process.env.rosetack_REVALIDATE_TOKEN || '')) return;
    staticHandler(req, res);
  };
  const server = createHttpServer((req, res) => {
    (res as any).__rosetackStartedAt = Date.now();
    trackResponseWrites(res, timeouts.writeTimeout);
    handler(req, res);
  }, serverOptions.https);
  applyServerTimeouts(server, timeouts);
  installServerLifecycle(server, timeouts.shutdownTimeout, 'preview server', () => runShutdownHooks('preview signal'));

  listenFree(server, PORT, (port, host) => {
    console.log(`🌹 RoseTack v${version()}${projectTag()} compiler ${compilerFingerprint()} preview at ${serverScheme(serverOptions.https)}://${host}:${port}`);
  });
}

/** Is an executable on PATH? (Used only to decide whether to start Deno.) */
function commandAvailable(command: string): boolean {
  const probe = spawnSync(command, ['--version'], { stdio: 'ignore' });
  return probe.status === 0;
}

/**
 * The Deno preset's launcher: write a Deno.serve entry beside dist/ and run it
 * when Deno is installed. Without Deno the wrapper is still written, so the
 * project can be served on a machine that has it, and the exact command is
 * printed instead of a dead end.
 */
async function serveDenoPreset(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const wrapper = path.join(OUT_DIR, 'deno-serve.mjs');
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.ROSETACK_HOST || '127.0.0.1';
  fs.writeFileSync(wrapper, denoServerSource({ port, hostname: host }));
  const rel = path.relative(process.cwd(), wrapper) || wrapper;
  const args = ['run', '--allow-net', '--allow-read', '--allow-env', rel];
  if (!commandAvailable('deno')) {
    console.log(`rosetack: wrote the Deno preset wrapper ${rel}`);
    console.log(`rosetack: Deno is not on PATH - run: deno ${args.join(' ')}`);
    return;
  }
  console.log(`rosetack: starting the Deno preset - deno ${args.join(' ')}`);
  const child = spawn('deno', args, {
    stdio: 'inherit',
    env: { ...process.env, PORT: String(port), ROSETACK_HOST: host },
  });
  await new Promise<void>((resolve) => {
    child.on('error', (err) => {
      console.error('rosetack: could not start deno:', err.message);
      process.exitCode = 1;
      resolve();
    });
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      resolve();
    });
  });
}

async function serve(): Promise<void> {
  if (!fs.existsSync(path.join(OUT_DIR, 'server.js'))) {
    console.error(`rosetack: ${OUT_DIR} has no server.js - run rosetack build first`);
    process.exit(1);
  }
  // Parse and validate the transport flags before forking: a worker is the
  // wrong place to discover a missing --cert, and the primary would otherwise
  // exit 0 after the worker failed.
  const cliTls = tlsFromFlags();
  if (cliTls) resolveServerOptions({ https: cliTls });
  // The config decides the runtime preset too, so it is loaded before the
  // cluster split; the worker reuses it instead of importing it twice.
  let serveConfig: any = {};
  let serveConfigError: unknown = null;
  try { serveConfig = await loadConfig(SRC_DIR, devMode ? 'development' : 'production'); } catch (err) { serveConfigError = err; }
  const plan = runtimePlan(serveConfig.runtime);
  // Deno gets its own Web-standard entry (Deno.serve + the edge handler):
  // node:cluster and the CLI's socket lifecycle do not exist there.
  if (plan.preset.preset === 'deno') { await serveDenoPreset(); return; }
  const clusterEnabled = plan.capabilities.cluster;
  const cluster = clusterEnabled ? (await import('node:cluster')).default as any : null;
  if (cluster) cluster.schedulingPolicy = cluster.SCHED_RR;
  const os = await import('node:os');
  const workers = clusterEnabled ? Math.max(1, Number(process.env.rosetack_WORKERS) || os.cpus().length) : 1;
  if (cluster && cluster.isPrimary) {
    const port = await freePort(Number(process.env.PORT) || 3000);
    for (let i = 0; i < workers; i++) cluster.fork({ PORT: String(port) });
    cluster.on('message', (worker: any, msg: any) => {
      if (!msg) return;
      if (msg.type === 'rosetack:revalidate') {
        // One worker dropped the documents: every sibling must drop its own
        // in-memory copies and adopt the new epoch.
        for (const w of Object.values<any>(cluster.workers ?? {})) {
          if (w && w.id !== worker.id) w.send(msg);
        }
        return;
      }
      if (msg.type !== 'rosetack:store') return;
      for (const w of Object.values<any>(cluster.workers ?? {})) {
        if (w && w.id !== worker.id) w.send(msg);
      }
    });
    let live = workers;
    let stopping = false;
    let failed = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = (signal: string) => {
      if (stopping) return;
      stopping = true;
      console.log(`rosetack: ${signal} - asking ${live} worker${live === 1 ? '' : 's'} to drain`);
      for (const w of Object.values<any>(cluster.workers ?? {})) {
        try { w.send({ type: 'rosetack:shutdown', signal }); } catch { w.kill(); }
      }
      force = setTimeout(() => {
        console.error('rosetack: workers did not drain before the deadline - forcing exit');
        for (const w of Object.values<any>(cluster.workers ?? {})) { try { w.kill('SIGKILL'); } catch { /* gone */ } }
        process.exit(1);
      }, 15_000);
      force.unref();
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
    cluster.on('exit', (worker: any) => {
      // A crash or a failed worker boot is not a clean shutdown: report it.
      if (!stopping && worker?.exitedAfterDisconnect !== true) failed = true;
      if (--live > 0) return;
      if (force) clearTimeout(force);
      process.exit(failed ? 1 : 0);
    });
    const scheme = argv.includes('--tls') ? 'https' : 'http';
    console.log(`🌹 RoseTack v${version()}${projectTag()} compiler ${compilerFingerprint()} serve: ${workers} worker${workers > 1 ? 's' : ''} on ${scheme}://localhost:${port} (cluster, bounded bodies, graceful shutdown, access log on stdout)`);
    return;
  }
  
  if (cluster) process.on('disconnect', () => process.exit(0));

  let servicePlugins: any[] = [];
  // serveConfig was loaded before the cluster split (the runtime preset needs it).
  if (serveConfigError) {
    console.error('rosetack: rosetack.config.js failed to load for the serve hooks:', serveConfigError instanceof Error ? serveConfigError.message : String(serveConfigError));
  } else {
    setExtraCsp(serveConfig.csp?.connectSrc ?? '', [serveConfig.csp?.imgSrc ?? '', (serveConfig.images as { cdn?: string } | false | undefined) ? ((serveConfig.images as { cdn?: string }).cdn ?? '') : ''].filter(Boolean).join(' '));
    setExtraSecurityHeaders(serveConfig.securityHeaders);
    servicePlugins = (serveConfig.plugins ?? []).filter((p: any) => p && p.onServe);
  }
  const serverOptions = resolveServerOptions({ https: cliTls }, serveConfig.server ?? {});
  const timeouts = serverOptions.timeouts;
  serverWriteTimeout = timeouts.writeTimeout;
  serverReadBodyTimeout = timeouts.readBodyTimeout;
 
  const storeBridge = {
    install: (send: ((name: string, value: unknown) => void) | null) => {
      try { serverModule?.__installStoreTransport?.(send); } catch {  }
      /* a stale dist: no bridge, no crash */
    },
    deliver: (name: string, value: unknown) => {
      try { serverModule?.__deliverStorePatch?.(name, value); } catch {  }
      
    },
  };
  try {
    const hooksMod = await loadServer();
    invalidateHook = () => { try { hooksMod.invalidateRenderCache(); } catch {  } };
    // Serve-worker boot: bind every listener the app registered with $udp/$tcp/$listen.
    try { (hooksMod as { __startNetwork?: () => void }).__startNetwork?.(); }
    catch (err) { console.error('rosetack: network listener start failed:', err instanceof Error ? err.message : String(err)); }
  } catch (err) {
    console.error('rosetack: dist/server.js failed to load for the serve hooks:', err instanceof Error ? err.message : String(err));
  }
  // The durable job worker. Every cluster worker runs one; the store's atomic
  // claim is what keeps a job or a cron minute from running twice.
  jobsQueue = openJobQueue({ config: serveConfig.jobs, root: process.cwd() });
  jobsQueue?.installShutdownHook();
  jobsQueue?.start();
  // T9: dynamic GET/HEAD rides the edge handler - the same compiled code the adapters run.
  const edgeReady = createEdgeHandler(OUT_DIR);
  // Warm every fixed dynamic route once per worker: the render memo is per-worker.
  edgeReady.then(async (handle) => {
    await loadServer();
    const list = ((serverModule?.dynamicRoutes as string[] | undefined) || []).filter((r) => !r.includes(':'));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
      while (next < list.length) {
        const r = list[next++];
        try {
          const res = await handle(new Request('http://localhost' + r));
          await res.arrayBuffer();
        } catch {  }
      }
    }));
  }).catch(() => {});
  const baseHandler = withAccessLog(serveStatic(OUT_DIR, true), `w${process.pid}`);
  const earlyHintLinks: string[] = (() => {
    try { return earlyHintLinksOf(fs.readFileSync(path.join(OUT_DIR, 'index.html'), 'utf8')); } catch { return []; }
  })();
  let dynRouteSet: Set<string> | null = null;
  const dynRoutesOf = (): Set<string> => {
    const list = (serverModule?.dynamicRoutes as string[] | undefined) || [];
    if (!dynRouteSet || dynRouteSet.size !== list.length) dynRouteSet = new Set(list);
    return dynRouteSet;
  };
  // Prometheus metrics, matching the Go server's /metrics so an operator reads
  // the same series from either. Process-local; a cluster reports per worker.
  const metricsBoot = Date.now();
  const metricsCodes = new Map<number, number>();
  let metricsDurSumMs = 0;
  let metricsCount = 0;
  let metricsInFlight = 0;
  const metricsEnabled = (): boolean => process.env.ROSETACK_METRICS !== '0';
  const metricsText = (): string => {
    const lines: string[] = [];
    lines.push('# HELP rosetack_http_requests_total Total HTTP requests by status code.');
    lines.push('# TYPE rosetack_http_requests_total counter');
    for (const code of [...metricsCodes.keys()].sort((a, b) => a - b)) {
      lines.push(`rosetack_http_requests_total{code="${code}"} ${metricsCodes.get(code)}`);
    }
    lines.push('# HELP rosetack_http_request_duration_seconds Request duration sum and count.');
    lines.push('# TYPE rosetack_http_request_duration_seconds summary');
    lines.push(`rosetack_http_request_duration_seconds_sum ${(metricsDurSumMs / 1000).toFixed(6)}`);
    lines.push(`rosetack_http_request_duration_seconds_count ${metricsCount}`);
    lines.push('# HELP rosetack_http_requests_in_flight Requests currently being served.');
    lines.push('# TYPE rosetack_http_requests_in_flight gauge');
    lines.push(`rosetack_http_requests_in_flight ${metricsInFlight}`);
    lines.push('# HELP rosetack_uptime_seconds Process uptime.');
    lines.push('# TYPE rosetack_uptime_seconds gauge');
    lines.push(`rosetack_uptime_seconds ${((Date.now() - metricsBoot) / 1000).toFixed(3)}`);
    // The durable job queue's gauges, when the worker is running in this process.
    try {
      const snap = jobsQueue?.snapshot();
      if (snap) {
        const st = snap.stats;
        const gauge = (name: string, help: string, value: number): void => {
          lines.push(`# HELP ${name} ${help}`);
          lines.push(`# TYPE ${name} gauge`);
          lines.push(`${name} ${value}`);
        };
        gauge('rosetack_jobs_queued', 'Jobs waiting to run.', st.queued);
        gauge('rosetack_jobs_running', 'Jobs running right now.', st.running);
        gauge('rosetack_jobs_succeeded', 'Jobs that finished successfully.', st.succeeded);
        gauge('rosetack_jobs_dead', 'Jobs that exhausted their retries.', st.dead);
      }
    } catch { /* a queue that cannot answer must not break the scrape */ }
    return lines.join('\n') + '\n';
  };
  const server = createHttpServer(async (req: any, res: any) => {
    let bytesWritten = 0;
    const started = highResNow();
    (res as any).__rosetackStartedAt = Date.now();
    trackResponseWrites(res, timeouts.writeTimeout);
    // One request id for the access log, the render context and the response:
    // an upstream id is reused only when it is a sane token, else a fresh one
    // is generated here and handed to the render as a header, so
    // getContext().requestId, the log line and the response agree.
    {
      const incoming = String(req.headers['x-request-id'] ?? '').trim();
      const rid = /^[A-Za-z0-9._-]{1,200}$/.test(incoming)
        ? incoming
        : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      req.headers['x-request-id'] = rid;
      req.__rosetackRequestId = rid;
    }
    metricsInFlight++;
    // One settle per request: 'finish' on a normal response, but a client that
    // disconnects early fires only 'close' - without it the in-flight gauge
    // would climb forever.
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      metricsInFlight--;
      metricsCount++;
      metricsDurSumMs += Date.now() - (res as any).__rosetackStartedAt;
      const code = res.statusCode || 0;
      metricsCodes.set(code, (metricsCodes.get(code) ?? 0) + 1);
    };
    res.once('finish', settle);
    res.once('close', settle);
    // The queue snapshot, guarded exactly like the revalidate endpoint.
    if (handleJobsEndpoint(req, res, jobsQueue, process.env.rosetack_REVALIDATE_TOKEN || '')) return;
    // /metrics is the server's own endpoint, answered before routing - the same
    // contract the Go server keeps. A scrape is itself counted like any request.
    if (req.method === 'GET' && pathnameOf(req.url || '/') === '/metrics' && metricsEnabled()) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.end(metricsText());
      return;
    }
    // Liveness and readiness, matching the Go server: answered from memory
    // before the SPA fallback can render a document, so a probe never pays for
    // a page and a dead app surfaces as 503 rather than a slow 200.
    if (req.method === 'GET' && (pathnameOf(req.url || '/') === '/healthz' || pathnameOf(req.url || '/') === '/readyz')) {
      const isReady = pathnameOf(req.url || '/') === '/readyz';
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (isReady && !serverModule) {
        res.statusCode = 503;
        res.end('not ready: server bundle failed to load');
        return;
      }
      res.statusCode = 200;
      res.end(isReady ? 'ready' : 'ok');
      return;
    }
    if ((req.url || '').startsWith('/__rosetack_store')) return storeStream(req, res);
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && dynRoutesOf().has(pathnameOf(req.url || '/'))) {
        const handle = await edgeReady;
        if (earlyHintLinks.length && req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')) {
          try { res.writeEarlyHints({ link: earlyHintLinks }); } catch { /* client gone: the render still finishes */ }
        }
        const url = requestOrigin(req, PORT) + (req.url || '/');
        const response = await handle(new Request(url, { method: req.method, headers: req.headers }));
        const access = () => writeAccessLine(req, res, bytesWritten, `w${process.pid}`, started);
        res.statusCode = response.status;
        // set-cookie is a list header: forEach delivers it per value and setHeader
        // replaces, so a multi-cookie response would keep only the last one.
        const webHeaders = webHeadersToNode(response);
        for (const [k, v] of Object.entries(webHeaders)) res.setHeader(k, v);
        // The edge branch copies the app's headers directly, so the request id
        // (assigned at the top of this handler) is echoed here explicitly.
        applyRequestId(req, res);
        // The body below is content-negotiated on Accept-Encoding, so a cache must know the
        // response varies by it - the same header the static and streamed branches set.
        addVary(res, 'Accept-Encoding');
        if (isEventStream(response)) {
          bytesWritten = await pipeWebResponse(req, res, response, timeouts.writeTimeout);
          access();
          return;
        }
 // the validator no longer lives behind the text/html gate. A feed, a sitemap …
        if (response.body) {
          const raw = Buffer.from(await response.arrayBuffer());
          if (raw.length > 0) {
            const etag = responseEtag(response, raw);
            // RFC 9110: a 304 must carry the validators a 200 would have carried.
            res.setHeader('ETag', etag);
            if (req.method === 'GET' && ifNoneMatch(req.headers['if-none-match'], etag)) {
              res.statusCode = 304;
              bytesWritten = 0;
              res.end();
              access();
              return;
            }
          }
          const accept = String(req.headers['accept-encoding'] || '');
          const enc = shouldCompressResponse({ method: req.method, status: response.status, headers: response.headers, acceptEncoding: accept, bodyLength: raw.length })
            ? pickContentEncoding(accept, raw.length)
            : null;
          if (enc) {
            const body = await compressAsync(enc, raw);
            res.setHeader('Content-Encoding', enc);
            res.setHeader('Content-Length', String(body.length));
            res.end(body);
            bytesWritten = body.length;
          } else {
            res.end(raw);
            bytesWritten = raw.length;
          }
          access();
        } else {
          res.end();
          bytesWritten = 0;
          access();
        }
        return;
      }
    } catch { /* any edge hiccup falls through to the proven pipeline */ }
    baseHandler(req, res);
  }, serverOptions.https);
  applyServerTimeouts(server, timeouts);
  listenFree(server, PORT, async (port, host) => {
    console.log(`🌹 RoseTack worker ${process.pid} listening on ${serverScheme(serverOptions.https)}://${host}:${port}`);
    for (const p of servicePlugins) {
      try {
        await p.onServe({ port, workers, store: storeBridge }, createPluginContext(p, { mode: devMode ? 'development' : 'production' }));
      } catch (err) {
        console.error('rosetack: plugin', p.name, 'onServe failed:', err instanceof Error ? err.message : String(err));
      }
    }
  });
  installServerLifecycle(
    server,
    timeouts.shutdownTimeout,
    `worker ${process.pid}`,
    async () => {
      const pluginHooks = servicePlugins.map((p: any) => {
        if (!p.onShutdown) return Promise.resolve();
        return Promise.resolve()
          .then(() => p.onShutdown(createPluginContext(p, { mode: devMode ? 'development' : 'production' })))
          .catch((err: unknown) => {
            console.error('rosetack: plugin', p.name, 'onShutdown failed:', err instanceof Error ? err.message : err);
          });
      });
      await Promise.all([runShutdownHooks('worker signal'), Promise.allSettled(pluginHooks)]);
    },
    () => {
      // Close the app's network listeners ($udp/$tcp/$listen) before draining.
      try { (serverModule as { __stopNetwork?: () => void } | null)?.__stopNetwork?.(); } catch { /* best-effort */ }
    },
  );
}


function templatesDir(): string | null {
  for (const rel of ['../../templates', '../templates']) {
    const p = fileURLToPath(new URL(rel, import.meta.url));
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** The TypeScript-ready files every scaffolded project gets: the ambient
 *  globals (editors and tsc both see them) and a strict tsconfig. */
/**
 * The app's identity, written into a new project so its store name is not the
 * framework default. Never overwrites: a template that ships its own manifest
 * keeps it.
 */
function writeAppIdentity(dir: string): void {
  const file = path.join(dir, 'rosetack.app.json');
  if (fs.existsSync(file)) return;
  const name = path.basename(dir);
  const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
  fs.writeFileSync(file, JSON.stringify({
    id: `dev.rosetack.${slug.replace(/-/g, '')}`,
    name,
    version: '0.1.0',
    slug,
  }, null, 2) + '\n');
}

function writeTypeScriptReady(dir: string): void {
  fs.writeFileSync(path.join(dir, 'rosetack-env.d.ts'), `/// <reference types="rosetack" />\n`);
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    // the env file first (it is what makes the globals visible), then any
    include: ['rosetack-env.d.ts', 'src/**/*.ts'],
  }, null, 2) + '\n');
}


function copyTemplate(dir: string, name: string, display: string): void {
  const base = templatesDir();
  
  const shipped = base ? path.resolve(base, name) : '';
  const src = fs.existsSync(shipped) ? shipped : path.resolve(name);
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    const available = base ? fs.readdirSync(base).join(', ') : '(none found)';
    const hint = base
      ? ''
      : `\n  this install ships no official templates - clone https://github.com/xdunli/rosetack and pass the path:\n  rosetack new <name> --template ./rosetack/templates/blog`;
    console.error(`rosetack: no template '${name}' - available: ${available} (or pass a path to any project directory)${hint}`);
    process.exit(1);
  }
  fs.cpSync(src, dir, {
    recursive: true,
    // The filter must judge the path RELATIVE to the template root. An installed package
    // lives under node_modules/ …
    filter: (s) => {
      const rel = path.relative(src, s);
      if (rel === '') return true;
      // Build residue is not part of a template: the repo's own templates/ get built
      // while the suites run, and a copy that carried .rosetack-build/ into a fresh
      // project would hand the new app last build's chunks.
      if (/(^|[\\/])(node_modules|dist|\.git|\.rosetack|\.rosetack-build|\.rosetack-dev|\.rosetack-export|\.data)([\\/]|$)/.test(rel)) return false;
      if (/(^|[\\/])[^\\/]+\.log$/.test(rel) || /(^|[\\/])\.DS_Store$/.test(rel)) return false;
      return true;
    },
  });
  const pkgFile = path.join(dir, 'package.json');
  if (fs.existsSync(pkgFile)) {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    pkg.name = path.basename(dir);
    if (pkg.dependencies?.rosetack) pkg.dependencies.rosetack = `^${version()}`;
    // `check` plus the node types are what makes a template type-check: the api routes
    // import node:sqlite and read process.env …
    pkg.scripts = { ...pkg.scripts, check: 'rosetack check', 'check:strict': 'rosetack check --strict' };
    pkg.devDependencies = { ...pkg.devDependencies, '@types/node': '^22.0.0', typescript: '^5.6.0' };
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  }
  writeTypeScriptReady(dir);
  writeAppIdentity(dir);
  console.log(`🌹 RoseTack new: ${display}/ from the '${path.basename(src)}' template`);
  console.log(`\n   cd ${display}`);
  console.log(`   npm install && npm run dev`);
  console.log(`   npm run build    # then deploy dist/`);
}

/**
 * and runs and shows the syntax: one page (state, {#if}, {#each}, a scoped
 * style), one README naming the three commands. Not a second demo app - the
 *
 * official templates (blog, api, admin, site) copied verbatim, with the
 * shipped template is resolved as a PATH, so any project directory works as
 * a template (a team's own starter, a checkout's examples/).
 *
 * Trade-off: three files, written from strings. No template engine, no
 * pnpm/yarn/bun, and a surprise install is worse than a printed command).
 */
async function scaffold(): Promise<void> {
  const args = argv.slice(1);
  const tplIdx = args.indexOf('--template');
  const template = tplIdx >= 0 ? args[tplIdx + 1] : null;
  const name = args.find((a, i) => !a.startsWith('-') && i !== (tplIdx >= 0 ? tplIdx + 1 : -1));
  if (!name || (tplIdx >= 0 && !template)) {
    const base = templatesDir();
    const shipped = base ? `an official template (${fs.readdirSync(base).join(', ')})` : 'a project directory (this install ships no official templates)';
    console.log(`Usage: rosetack new <name> [--template <name|path>]   (creates <name>/ with a page that builds; --template copies ${shipped}, or any project directory)`);
    return;
  }
  const dir = path.resolve(name);
  if (fs.existsSync(dir)) {
    console.error(`rosetack: ${dir} already exists - pick another name`);
    process.exit(1);
  }

  if (template) {
    copyTemplate(dir, template, name);
    return;
  }

  const pages = path.join(dir, 'src', 'pages');
  fs.mkdirSync(pages, { recursive: true });

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: path.basename(dir),
    private: true,
    type: 'module',
    scripts: {
      dev: 'rosetack dev',
      build: 'rosetack build',
      preview: 'rosetack preview',
      serve: 'rosetack serve',
      check: 'rosetack check',
      // The opt-in counterpart: a project that has driven its unproven names
      // to zero can fail the build on them, without every scaffold failing
      // out of the box on a name the check merely cannot prove.
      'check:strict': 'rosetack check --strict',
    },
    dependencies: { rosetack: `^${version()}` },
    devDependencies: { typescript: '^5.6.0' },
  }, null, 2) + '\n');

  writeTypeScriptReady(dir);
  writeAppIdentity(dir);

  fs.writeFileSync(path.join(pages, 'index.rose'), `<script>
  
  interface Item { label: string }

  let count = $state(0);
  let items = $state<string[]>(['zero hydration', 'one request', 'no build config']);
  let showList = $state(true);

  function increment() { $setState('count', count() + 1); }
  function toggleList() { $setState('showList', !showList()); }
  
  let first = $data((): Item => ({ label: items()[0] ?? 'nothing yet' }));
</script>

<h1>🌹 RoseTack</h1>
<p>Count: <strong>{count()}</strong> - first item: {first().label}</p>
<button on:click={increment}>Increment</button>
<button on:click={toggleList}>{showList() ? 'Hide' : 'Show'} the list</button>

{#if showList()}
<ul>
  {#each items() as item}
    <li>{item}</li>
  {/each}
</ul>
{/if}

<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; }
  button { padding: 0.5rem 1rem; margin-right: 0.5rem; }
</style>
`);

  fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}

A rosetack project. One file per route in \`src/pages/\`.

\`\`\`bash
npm install     # pulls the rosetack package (and typescript, for checking)
npm run dev     # dev server with hot rebuild: http://localhost:3000
npm run build   # compiles to dist/
npm run serve   # production runner (cluster, access log, graceful shutdown)
npm run check   # type-checks every .rose script
\`\`\`

Add a route by adding a file: \`src/pages/about.rose\` serves \`/about\`.
\`src/pages/_layout.rose\` wraps every route, \`src/pages/_middleware.rose\`
runs before every request, \`src/pages/api/*.rose\` answers JSON.
`);

  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\ndist/\n');

  console.log(`🌹 Created ${dir}`);
  console.log(`   src/pages/index.rose  - a typed page that builds and runs`);
  console.log(`   rosetack-env.d.ts + tsconfig.json - the script globals, typed`);
  console.log(`\n   cd ${name}`);
  console.log(`   npm install && npm run dev`);
  console.log(`   npm run check    # type-checks every .rose script`);
}

/**
 * PROJECT's own TypeScript and templates.
 *
 * esbuild strips types without checking them, so a wrong argument type or a
 * typo in an interface is invisible at build time: the build succeeds and the
 * bug ships. src/cli/check.ts owns the work: it extracts the script blocks at
 * their true source positions, runs the project's TypeScript over them (the
 * project's tsconfig when there is one, a conservative strict program when
 * there is not), checks generated declarations under src/.rosetack, and walks
 * templates for identifiers nothing declares. Everything comes back as one
 * RoseError shape, so a diagnostic has the same file/line/column/code/frame
 * whether it came from tsc or from the template pass.
 *
 * No TypeScript in the project is a hard error for `check`: a check that
 * cannot run must never pass silently. The build hook (below) skips instead.
 */
async function checkCmd(): Promise<void> {
  // `--strict` is for a project that has turned the warning tier down to zero
  // on purpose: a W-TMPL is a name the check could not prove, and a green run
  // would let it rot until it becomes an error nobody added.
  const strict = argv.includes('--strict');
  // `--baseline <file>` holds the findings a previous run recorded (the array
  // `--json` prints, or the whole document - both are read). A finding already
  // in the file is suppressed, so a project with a known backlog can gate CI on
  // NEW problems instead of switching the check off. The key ignores line and
  // column on purpose: a 30k-line page moves every finding below an edit, and a
  // baseline that only matches exact positions is a baseline nobody refreshes.
  const baselineAt = argv.indexOf('--baseline');
  const baselineArg = baselineAt >= 0 ? (argv[baselineAt + 1] ?? '') : '';
  if (baselineAt >= 0 && (!baselineArg || baselineArg.startsWith('-'))) {
    console.error('rosetack check: --baseline needs a file (write one with `rosetack check --json > .check-baseline.json`)');
    process.exitCode = 1;
    return;
  }
  const result = await runCheck(SRC_DIR, { full: !argv.includes('--no-check') });
  let issues = result.issues;
  let suppressed = 0;
  if (baselineArg) {
    const baselinePath = path.resolve(baselineArg);
    let known: Array<{ code?: unknown; file?: unknown; message?: unknown }> = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { issues?: unknown }).issues)
          ? (parsed as { issues: unknown[] }).issues
          : null);
      if (!list) throw new Error('the file holds neither a findings array nor a check --json document with issues');
      known = list.filter((f): f is { code: string; file: string; message: string } =>
        !!f && typeof f === 'object'
        && typeof (f as { code?: unknown }).code === 'string'
        && typeof (f as { message?: unknown }).message === 'string'
        // A finding with no file (E-TS-MISSING: the project has no typescript)
        // is still a finding; `info()` omits the field rather than spelling ''.
        && ((f as { file?: unknown }).file === undefined || typeof (f as { file?: unknown }).file === 'string'));
    } catch (err) {
      console.error(`rosetack check: cannot use baseline ${baselinePath} - ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    const keyOf = (f: { code: string; file?: string; message: string }): string => {
      const rel = f.file ? (path.relative(SRC_DIR, path.resolve(SRC_DIR, f.file)) || f.file) : '';
      return `${f.code}\u0000${rel}\u0000${f.message}`;
    };
    // A multiset: the same finding twice in the file suppresses two, so a second
    // copy of a known problem is still new.
    const budget = new Map<string, number>();
    for (const f of known) {
      const k = keyOf(f as { code: string; file: string; message: string });
      budget.set(k, (budget.get(k) ?? 0) + 1);
    }
    issues = result.issues.filter((err) => {
      const info = err.info();
      const left = budget.get(keyOf({ code: info.code, file: info.file ?? '', message: info.message })) ?? 0;
      if (left === 0) return true;
      budget.set(keyOf({ code: info.code, file: info.file ?? '', message: info.message }), left - 1);
      suppressed++;
      return false;
    });
  }
  const errors = checkErrors({ ...result, issues });
  const warnings = issues.filter((err) => err.code.startsWith('W-'));
  const strictFail = strict && warnings.length > 0;
  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      ok: errors.length === 0 && !strictFail,
      checked: result.scripts,
      templates: result.templates,
      tsconfig: result.tsconfig ?? null,
      typescript: !result.tsSkipped,
      // Warnings never fail the run (`ok` follows the errors); the count lets a
      // caller surface them without parsing stderr. `--strict` opts into the
      // opposite, and says so in the payload so a caller can tell the two apart.
      warnings: warnings.length,
      ...(strict ? { strict: true } : {}),
      ...(baselineArg ? { suppressed } : {}),
      // `issues` is the whole list, warnings included, so this document can be
      // written straight to `--baseline`: `errors` alone could not record a
      // warning, and a baseline that forgets warnings turns --strict into a
      // flag that fails forever.
      issues: issues.map((err) => err.info()),
      errors: errors.map((err) => err.info()),
    })}\n`);
    if (errors.length > 0 || strictFail) process.exitCode = 1;
    return;
  }
  printCheckIssues(issues, SRC_DIR);
  if (errors.length > 0) {
    // Keep the historical summary text: tests and log scrapers look for
    // "N type error(s) in M script(s)" and the word "no errors".
    const typeErrors = issues.filter((i) => /^E-TS\d+$/.test(i.code)).length;
    const templateErrors = issues.filter((i) => i.code === 'E-TMPL').length;
    if (typeErrors > 0) {
      console.error(`rosetack: ${typeErrors} type error${typeErrors === 1 ? '' : 's'} in ${result.scripts} script${result.scripts === 1 ? '' : 's'}`);
    }
    const others = errors.length - typeErrors;
    if (others > 0) {
      const parts: string[] = [];
      if (templateErrors > 0) parts.push(`${templateErrors} template error${templateErrors === 1 ? '' : 's'}`);
      if (others - templateErrors > 0) parts.push(`${others - templateErrors} other error${others - templateErrors === 1 ? '' : 's'}`);
      console.error(`rosetack: ${parts.join(', ')}`);
    }
    if (suppressed > 0) console.error(`rosetack: ${suppressed} known finding${suppressed === 1 ? '' : 's'} suppressed by the baseline - fix them or refresh it with \`rosetack check --json > <file>\``);
    process.exitCode = 1;
    return;
  }
  const configNote = result.tsconfig
    ? ` against ${path.relative(SRC_DIR, result.tsconfig) || result.tsconfig}`
    : ' against the built-in strict config';
  // A warning is printed above but does not fail the run - the summary says so
  // instead of claiming a clean sheet over an unproven name.
  const warningCount = warnings.length;
  const warnNote = warningCount > 0 ? `, ${warningCount} warning${warningCount === 1 ? '' : 's'}` : '';
  const baseNote = suppressed > 0 ? ` (${suppressed} known suppressed)` : '';
  console.log(`rosetack: ${result.scripts} script${result.scripts === 1 ? '' : 's'} type-checked${configNote}, ${result.templates} template${result.templates === 1 ? '' : 's'} checked, no ${baselineArg ? 'new ' : ''}errors${warnNote}${baseNote}`);
  if (strictFail) {
    console.error(`rosetack: ${warningCount} warning${warningCount === 1 ? '' : 's'} fail the run - --strict is set, and a warning is a name the check could not prove`);
    process.exitCode = 1;
  }
  if (baselineArg) {
    console.log('new findings only - fix them, or refresh the baseline with `rosetack check --json > <file>`');
  }
}

/**
 * The build hook: a project that opted into TypeScript (it has a tsconfig)
 * gets the same check before its bundle is written. Off by `typecheck: 'off'`
 * in rosetack.config.js or `--no-check`; never runs in dev (a rebuild must not
 * pay for a full program), and a project without a tsconfig is untouched.
 */
async function typecheckBeforeBuild(): Promise<void> {
  if (devMode || argv.includes('--no-check') || !projectTsconfig(SRC_DIR)) return;
  let config = {} as { typecheck?: 'on' | 'off' };
  try { config = await loadConfig(SRC_DIR, 'production'); } catch { /* buildProject reports a broken config */ }
  if (config.typecheck === 'off') return;
  const result = await runCheck(SRC_DIR, { full: true, requireTypeScript: false });
  const errors = checkErrors(result);
  if (errors.length === 0) return;
  printCheckIssues(result.issues, SRC_DIR);
  throw new RoseError(
    'E-TYPECHECK',
    `${errors.length} type/template error${errors.length === 1 ? '' : 's'} - the build stopped before writing dist`,
    { hint: "fix the errors above, or pass --no-check (or typecheck: 'off' in rosetack.config.js) to build without the check" },
  );
}

/** `rosetack export <target|all> [dir] [--api <base>] [--out <dir>]`: compile the same
 *  source tree into a non-web runtime (0.2.0). The contract is that a construct
 *  which cannot map is WARNED about, never silently dropped. */
/**
 * `--css <path>`: the site's own stylesheet for the export. A file is read as
 * it is; a directory contributes every `.css` under it (sorted, so the output
 * is byte-stable). It is the one input the exporter cannot infer from a page:
 * the theme that makes an export look like the site rather than like a stack
 * of default widgets (CF).
 */
function readGlobalCss(cssPath: string | undefined): string | undefined {
  if (!cssPath) return undefined;
  const abs = path.resolve(cssPath);
  try {
    if (fs.statSync(abs).isDirectory()) {
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.css')) files.push(full);
        }
      };
      walk(abs);
      return files.sort().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    }
    return fs.readFileSync(abs, 'utf8');
  } catch (err) {
    throw new RoseError('E-EXPORT-CSS', `cannot read --css "${cssPath}" - ${err instanceof Error ? err.message : String(err)}`, { hint: 'pass a .css file or a directory of them' });
  }
}

/** Bytes as a reader wants them: 1.2 MB, not 1258291. */
function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function assetsCmd(): Promise<void> {
  const projectRoot = path.resolve(process.argv[3] ?? '.');
  const { emitAssets } = await import('../export/assets.js');
  const report = await emitAssets(projectRoot);
  console.log(`🌹 RoseTack assets -> ${report.written.length} picture(s) laid out`);
  for (const w of report.written) console.log(`  wrote ${w}`);
  for (const nx of report.next) console.log(`  next: ${nx}`);
}

/** `rosetack doctor`: the toolchain, item by item. Every target names the tools
 *  it needs; this walks the whole list and says what is missing before an
 *  export discovers it mid-build. A check that would download something
 *  (npx-curling a CLI that is not installed) never runs - the shell CLIs are
 *  only reported when they are installed locally. */
/**
 * `rosetack routes [dir] [--json] [--diff <file|->]` - what the build decided
 * per route, without rebuilding: pattern, render mode, bundle mode, JS shipped
 * (chain bytes), bake params, revalidate, headers, cache tags, rate limit.
 * Reads the manifest the last build wrote to .rosetack-build/; `--diff`
 * compares the route facts against a saved `routes --json` snapshot (`-` is
 * stdin) and exits non-zero when the route table changed.
 */
interface RouteRow {
  pattern: string;
  routePath?: string;
  file?: string;
  layer?: string | null;
  renderMode?: string | null;
  isApi?: boolean;
  isNoJs?: boolean;
  isBuffered?: boolean;
  canStream?: boolean;
  prerender?: boolean;
  revalidate?: number | null;
  headers?: Record<string, string>;
  cacheTags?: string[];
  [k: string]: unknown;
}

/** The facts that make two builds' route tables "different" for CI. The
 *  build-time noise (jsBytes, baked, generatedAt) is deliberately left out:
 *  one source edit would otherwise flag every route. */
const ROUTE_DIFF_FIELDS = ['routePath', 'file', 'layer', 'renderMode', 'isApi', 'isNoJs', 'isBuffered', 'canStream', 'prerender', 'revalidate', 'headers', 'cacheTags'] as const;

function routeField(route: RouteRow, field: (typeof ROUTE_DIFF_FIELDS)[number]): unknown {
  const value = route[field];
  return value === undefined ? null : value;
}

function diffRoutes(previous: RouteRow[], current: RouteRow[]): {
  added: string[];
  removed: string[];
  changed: Array<{ pattern: string; fields: string[] }>;
} {
  const before = new Map(previous.map((r) => [r.pattern, r]));
  const after = new Map(current.map((r) => [r.pattern, r]));
  const added = [...after.keys()].filter((p) => !before.has(p));
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const changed: Array<{ pattern: string; fields: string[] }> = [];
  for (const [pattern, next] of after) {
    const prev = before.get(pattern);
    if (!prev) continue;
    const fields = ROUTE_DIFF_FIELDS.filter((f) => JSON.stringify(routeField(prev, f)) !== JSON.stringify(routeField(next, f)));
    if (fields.length) changed.push({ pattern, fields });
  }
  return { added, removed, changed };
}

async function routesCmd(): Promise<void> {
  const file = path.join(SRC_DIR, '.rosetack-build', 'routes.json');
  let data: { bundle?: string; generatedAt?: string; routes?: RouteRow[] };
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    console.error(`rosetack routes: no route manifest at ${file} - run \`rosetack build\` first`);
    process.exitCode = 1;
    return;
  }
  const routes = data.routes ?? [];
  const diffAt = argv.indexOf('--diff');
  if (diffAt >= 0) {
    const source = argv[diffAt + 1];
    if (!source || source.startsWith('--')) {
      console.error('rosetack routes --diff: needs a file (or - for stdin) holding a previous `rosetack routes --json`');
      process.exitCode = 2;
      return;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(source === '-' ? 0 : source, 'utf-8');
    } catch (err) {
      console.error(`rosetack routes --diff: cannot read ${source === '-' ? 'stdin' : source} (${err instanceof Error ? err.message : err})`);
      process.exitCode = 2;
      return;
    }
    let parsed: { routes?: RouteRow[] } | RouteRow[];
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(`rosetack routes --diff: ${source === '-' ? 'stdin' : source} is not JSON (${err instanceof Error ? err.message : err})`);
      process.exitCode = 2;
      return;
    }
    const previous = Array.isArray(parsed) ? parsed : (parsed.routes ?? []);
    const diff = diffRoutes(previous, routes);
    const total = diff.added.length + diff.removed.length + diff.changed.length;
    if (asJson) {
      console.log(JSON.stringify({ ok: true, hasChanges: total > 0, count: total, added: diff.added, removed: diff.removed, changed: diff.changed }, null, 2));
    } else if (total === 0) {
      console.log(`rosetack routes: no change since ${source === '-' ? 'stdin' : source} (${routes.length} route(s))`);
    } else {
      console.log(`rosetack routes: ${routes.length} route(s), ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed`);
      for (const p of diff.added) console.log(`  + ${p}`);
      for (const p of diff.removed) console.log(`  - ${p}`);
      for (const c of diff.changed) console.log(`  ~ ${c.pattern}  (${c.fields.join(', ')})`);
    }
    if (total > 0) process.exitCode = 1;
    return;
  }
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  // The compiled classes carry the decision the route rules made; the manifest
  // carries it too (the build derives both from the same inputs), so the server
  // is consulted only when it exists and the manifest stays authoritative when
  // there is no build. Either way the table cannot disagree with a request.
  let serverMod: any = null;
  try {
    const entry = path.join(OUT_DIR, 'server.js');
    if (fs.existsSync(entry)) serverMod = await import(pathToFileURL(entry).href + `?t=${Date.now()}`);
  } catch { /* no build: the manifest alone still prints */ }
  const modeOf = (r: RouteRow): string => {
    if (r.isApi) return 'api';
    try {
      const mode = serverMod?.renderModeFor?.(String(r.pattern));
      if (typeof mode === 'string') return mode;
    } catch { /* fall through to the manifest */ }
    return r.renderMode ?? (r.isNoJs ? 'zero-js' : r.baked ? 'ssg' : 'ssr');
  };
  const tagsOf = (r: RouteRow): string[] => {
    let fromServer: string[] = [];
    try { fromServer = (serverMod?.cacheTagsFor?.(String(r.pattern)) ?? []) as string[]; } catch { /* manifest only */ }
    return [...new Set([...(r.cacheTags ?? []), ...fromServer])];
  };
  console.log(`rosetack routes (${routes.length}${data.bundle ? `, ${data.bundle} bundle` : ''}${data.generatedAt ? `, built ${data.generatedAt}` : ''}):`);
  console.log(`  ${'MODE'.padEnd(10)} ${'PATTERN'.padEnd(24)} ${'FILE'.padEnd(34)} FLAGS`);
  for (const r of routes) {
    const flags = [
      r.api ? 'api' : r.csr ? 'csr' : 'zero-JS',
      `${Math.round(Number(r.jsBytes ?? 0) / 1024)} KB js`,
      r.baked ? 'baked' : r.params && (r.params as string[]).length ? `params:${(r.params as string[]).join(',')}` : 'dynamic',
      r.isBuffered ? 'buffered' : r.canStream ? 'stream' : '',
      r.revalidate !== undefined && r.revalidate !== null ? `revalidate:${r.revalidate}s` : '',
      r.limit ? `limit:${(r.limit as { max: number }).max}/${(r.limit as { window: number }).window}s` : '',
      r.layer ? `layer:${r.layer}` : '',
    ].filter(Boolean);
    const tags = tagsOf(r);
    // One `tag:` per tag: a reader greps for a tag name and finds a line, and a
    // tag that happens to be a prefix of another is not hidden inside the list.
    console.log(`  ${modeOf(r).padEnd(10)} ${String(r.pattern).padEnd(24)} ${String(r.file ?? '').padEnd(34)} ${flags.join('  ')}${tags.map((t) => `  tag:${t}`).join('')}`);
  }
}

/** `rosetack jobs [dir] [--json]`: inspect the durable job queue on disk
 *  without starting a worker. Reads `.rosetack/jobs.db` (or the configured
 *  file) and prints the per-status counts, the most recent rows and the cron
 *  leases. A missing or empty file is a plain message, not an error. */
async function jobsCmd(): Promise<void> {
  const rest = argv.slice(1);
  // `jobs retry <id> [dir]` re-queues a dead job; `jobs [dir]` inspects.
  const isRetry = rest[0] === 'retry';
  const retryId = isRetry ? rest[1] : undefined;
  const dirArg = isRetry ? rest[2] : rest.find((a) => a && !a.startsWith('-'));
  const root = path.resolve(dirArg ?? '.');
  const { SqliteJobStore, resolveJobsConfig } = await import('./jobs.js');
  let config: any = {};
  try { config = await loadConfig(root); } catch { /* no config: defaults */ }
  const cfg = resolveJobsConfig(config.jobs as any, root, process.env);
  if (!cfg.enabled) {
    console.log('rosetack jobs: the queue is disabled (jobs.enabled = false or ROSETACK_JOBS=0)');
    return;
  }
  if (cfg.driver === 'memory') {
    console.log('rosetack jobs: the memory driver keeps no on-disk queue - start the server to inspect it live at /__rosetack/jobs');
    return;
  }
  if (!fs.existsSync(cfg.file)) {
    console.log(`rosetack jobs: no queue at ${cfg.file} yet (it is created on first dispatch)`);
    return;
  }
  const store = SqliteJobStore.open(cfg.file);
  try {
    const now = Date.now();
    if (isRetry) {
      if (!retryId) {
        console.error('rosetack jobs retry: needs a job id (see `rosetack jobs`)');
        process.exitCode = 1;
        return;
      }
      const ok = store.requeue(retryId, now);
      console.log(ok
        ? `rosetack jobs: re-queued ${retryId}`
        : `rosetack jobs: ${retryId} is not a dead job - nothing to retry`);
      return;
    }
    const stats = store.stats(now);
    const recent = store.recent(20);
    const crons = store.crons();
    if (asJson) {
      console.log(JSON.stringify({ file: cfg.file, stats, recent, crons }, null, 2));
      return;
    }
    console.log(`rosetack jobs (${cfg.file}):`);
    console.log(`  queued ${stats.queued}  running ${stats.running}  succeeded ${stats.succeeded}  dead ${stats.dead}  total ${stats.total}` +
      (stats.oldestQueuedMs !== null ? `  oldest queued ${Math.round(stats.oldestQueuedMs / 1000)}s` : ''));
    if (recent.length) {
      console.log('  recent:');
      for (const r of recent) {
        console.log(`    ${r.id}  ${r.status.padEnd(9)} ${r.name}${r.last_error ? '  - ' + String(r.last_error).split(/\r?\n/)[0]!.slice(0, 80) : ''}`);
      }
    }
    if (crons.length) {
      console.log('  crons:');
      for (const c of crons) console.log(`    ${c.expression}  next ${new Date(c.next_run).toISOString()}`);
    }
    if (stats.dead > 0) console.log(`  ${stats.dead} dead job(s) need attention - inspect them, fix the handler, then re-run`);
  } finally {
    store.close();
  }
}

async function doctorCmd(): Promise<void> {
  const rows: Array<{ name: string; ok: boolean; note: string; requiredBy: string[]; warn?: boolean }> = [];
  const probe = (name: string, cmd: string, args: string[], note: string, requiredBy: string[] = []): void => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });
    const version = (r.stdout || r.stderr || '').split('\n')[0].trim();
    rows.push({ name, ok: r.status === 0, note: r.status === 0 ? version.slice(0, 60) : note, requiredBy });
  };
  const localBin = (name: string, bin: string, note: string, requiredBy: string[] = []): void => {
    const p = path.join('node_modules', '.bin', process.platform === 'win32' ? `${bin}.cmd` : bin);
    rows.push({ name, ok: fs.existsSync(p), note: fs.existsSync(p) ? 'installed locally' : `${note} (npm i ${bin === 'cap' ? '@capacitor/cli' : bin} - the export will not download it)`, requiredBy });
  };
  rows.push({ name: 'node', ok: true, note: process.version, requiredBy: ['everything'] });
  probe('npm', process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'], 'npm not found', ['new installs']);
  probe('tsc', path.join('node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'), ['--version'], 'no local typescript (npm i -D typescript) - `rosetack check` needs it', ['check']);
  probe('javac', 'javac', ['-version'], 'no JDK - the android gate and its compile check are skipped without it', ['export android']);
  probe('gradle', 'gradle', ['--version'], 'no gradle - android APK builds need it (or Android Studio)', ['export android apk']);
  probe('adb', 'adb', ['version'], 'no adb - --install cannot reach a device without it', ['export android --install']);
  probe('flutter', 'flutter', ['--version'], 'no flutter - the flutter target compiles without it', ['export flutter']);
  probe('dotnet', 'dotnet', ['--version'], 'no dotnet - the WPF target compiles without it', ['export dotnet']);
  probe('go', 'go', ['version'], 'no go - the single-binary server builds without it', ['single binary']);
  localBin('cap', 'cap', 'no Capacitor CLI', ['export capacitor']);
  localBin('cordova', 'cordova', 'no Cordova CLI', ['export cordova']);
  localBin('ionic', 'ionic', 'no Ionic CLI', ['export ionic']);
  // `new --template blog` needs a templates/ directory; the npm tarball ships
  // none on purpose (the pack test asserts it), so this row states where the
  // checkout has to come from instead of failing later with "(none found)".
  const templates = templatesDir();
  rows.push({
    name: 'templates',
    ok: !!templates,
    note: templates ? templates : 'not in this install - clone the repo and pass --template <path>',
    requiredBy: ['new --template'],
  });
  // Project health, not just the toolchain: a doctor that only checks javac
  // misses the failures that actually break a build - two pages claiming one
  // route, a config that does not load, a cached index that cannot parse.
  {
    const projectRows: Array<{ name: string; ok: boolean; note: string; requiredBy: string[]; warn?: boolean }> = [];
    const pagesDir = path.join(SRC_DIR, 'src', 'pages');
    const patterns = new Map<string, string[]>();
    const walk = (dir: string): void => {
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!e.name.endsWith('.rose')) continue;
        const rel = path.relative(pagesDir, full).split(path.sep).join('/');
        // Mirror the framework's own route derivation closely enough to spot a
        // clash: a (group) segment is not part of the URL, [param] is dynamic,
        // and a trailing index is the directory's own route.
        const segments = rel
          .replace(/\.rose$/, '')
          .split('/')
          .filter((seg) => seg && !/^\(.*\)$/.test(seg)); // drop route groups
        if (segments[segments.length - 1] === 'index') segments.pop();
        const pattern = '/' + segments
          .map((seg) => (/^\[.*\]$/.test(seg) ? ':param' : seg))
          .join('/');
        const key = pattern === '/' ? '/' : pattern.replace(/\/+$/, '');
        const hit = patterns.get(key) ?? [];
        hit.push(rel);
        patterns.set(key, hit);
      }
    };
    walk(pagesDir);
    if (patterns.size === 0) {
      projectRows.push({ name: 'pages', ok: false, note: 'no src/pages/*.rose - nothing to render', requiredBy: ['build'] });
    } else {
      const dupes = [...patterns.entries()].filter(([, files]) => files.length > 1);
      projectRows.push({
        name: 'routes', ok: dupes.length === 0,
        note: dupes.length ? dupes.map(([pat, files]) => `${pat} <- ${files.join(', ')}`).join('; ') : `${patterns.size} distinct route(s)`,
        requiredBy: ['build'],
      });
    }
    const configPath = path.join(SRC_DIR, 'rosetack.config.js');
    if (fs.existsSync(configPath)) {
      let cfgNote = 'loads';
      let cfgOk = true;
      try {
        // The same loader every command uses, so a config that fails here fails
        // the build too - and one that passes is proven, not pattern-matched.
        await loadConfig(SRC_DIR);
      } catch (err) {
        cfgOk = false;
        cfgNote = err instanceof Error ? err.message.split('\n')[0]! : String(err);
      }
      projectRows.push({ name: 'config', ok: cfgOk, note: cfgNote, requiredBy: ['build'] });
    } else {
      projectRows.push({ name: 'config', ok: true, note: 'no rosetack.config.js (defaults)', requiredBy: [] });
    }
    const cachePath = path.join(OUT_DIR, '.rosetack', 'cache-index.json');
    if (fs.existsSync(cachePath)) {
      let cacheOk = true;
      let cacheNote = 'parses';
      try { JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (err) { cacheOk = false; cacheNote = 'corrupt - delete dist/.rosetack/cache-index.json'; }
      projectRows.push({ name: 'cache', ok: cacheOk, note: cacheNote, requiredBy: ['serve'] });
    }
    // Accessibility is project health too: report the warning count here so the
    // audit is discoverable, but never fail doctor for warnings - `rosetack a11y
    // --strict` is the gate when a project decides to adopt it.
    try {
      const { auditProject } = await import('./a11y.js');
      const a11y = auditProject(SRC_DIR);
      const warned = a11y.findings.length;
      projectRows.push({
        name: 'a11y',
        ok: true,
        warn: warned > 0,
        note: warned > 0
          ? `${warned} warning(s) in ${new Set(a11y.findings.map((f) => f.file)).size} of ${a11y.files.length} template(s) - run rosetack a11y`
          : `no findings in ${a11y.files.length} template(s)`,
        requiredBy: [],
      });
    } catch { /* the audit is advisory: a broken import must not break doctor */ }
    rows.push(...projectRows);
  }
  const missing = rows.filter((r) => !r.ok).length;
  if (asJson) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log('rosetack doctor:');
    for (const row of rows) console.log(`  ${row.warn ? '!' : row.ok ? '✓' : '·'} ${row.name.padEnd(9)} ${row.note}`);
    console.log(missing ? `${missing} tool(s) missing - only the targets that need them are affected; the rest export fine` : 'the whole toolchain is present');
  }
  // CI wants one bit: --strict turns "some optional target cannot run here"
  // into a failing exit code.
  if (argv.includes('--strict') && missing > 0) process.exitCode = 1;
}

/** `rosetack version <major|minor|patch|X.Y.Z> [dir]`: one version number for
 *  every platform. The webapp's package.json and the app identity read the
 *  same semver, and the native versionName/versionCode derive from it - so
 *  the bump writes both files here and the next export carries it. A bare
 *  `rosetack version` prints what is on record. */
async function versionCmd(): Promise<void> {
  // Two spellings: `version <bump> [dir]` and `version [dir] <bump>` - the
  // bump is whichever argument names an amount, the dir the other one.
  const isBump = (a?: string) => !!a && /^(major|minor|patch|\d+\.\d+\.\d+)$/.test(a);
  const bumpArg = process.argv.slice(3).find(isBump);
  const dirArg = process.argv.slice(3).find((a) => a && !a.startsWith('-') && !isBump(a));
  const projectRoot = path.resolve(dirArg ?? '.');
  const bump = bumpArg ?? '';
  const identityPath = path.join(projectRoot, 'rosetack.app.json');
  const pkgPath = path.join(projectRoot, 'package.json');
  const current = (() => {
    try { return JSON.parse(fs.readFileSync(identityPath, 'utf8')).version as string; } catch { return null; }
  })();
  if (!bump) {
    const pkgVersion = (() => { try { return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version as string; } catch { return '(no package.json)'; } })();
    console.log(`app: ${current ?? '(no rosetack.app.json)'}  webapp: ${pkgVersion}`);
    console.log('usage: rosetack version <major|minor|patch|X.Y.Z> [dir]');
    return;
  }
  if (!current) {
    console.error('rosetack version: no rosetack.app.json in this project - an app identity is what carries the version to every store');
    process.exit(1);
  }
  const [maj = '0', min = '0', pat = '0'] = current.split('.');
  let next: string;
  if (/^\d+\.\d+\.\d+$/.test(bump)) next = bump;
  else if (bump === 'major') next = `${Number(maj) + 1}.0.0`;
  else if (bump === 'minor') next = `${maj}.${Number(min) + 1}.0`;
  else next = `${maj}.${min}.${Number(pat) + 1}`;
  const identity = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
  identity.version = next;
  fs.writeFileSync(identityPath, JSON.stringify(identity, null, 2) + '\n', 'utf8');
  let webapp = '';
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = next;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
    webapp = ' + package.json';
  }
  console.log(`🌹 RoseTack version: ${current} -> ${next} (rosetack.app.json${webapp})`);
}

/** `rosetack build --target electron` -> build + export one desktop target.
 *  exportCmd() reads its target from process.argv[2], so temporarily place
 *  the target there and restore the original argv afterwards. */
async function exportCmdWithTarget(target: string): Promise<void> {
  const saved = process.argv.slice();
  // Rebuild argv as `rosetack export <target> [projectDir] [flags]`: drop the original verb
  // (`build`), the --target pair, and any positional directory that preceded the flags …
  const rest = saved.slice(2);
  const flags: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--target') { i++; continue; }         // consume its value too
    if (a.startsWith('-')) { flags.push(a); continue; }
  }
  // exportCmd computes rest = argv.slice(2) and reads rest[1] as the target: rest[0] must
  // stay the command verb, so the synthesized argv is [node, script, 'export', target …
  process.argv = [saved[0], saved[1], 'export', target, ...flags];
  try {
    await exportCmd();
  } finally {
    process.argv = saved;
  }
}

async function exportCmd(): Promise<void> {
  const { exportProject, treeSize, isTarget, targetList, TARGETS } = await import('../export/index.js');
  // argv[0] is the command itself (`export`), argv[1] the target, argv[2] the dir.
  const rest = process.argv.slice(2);
  const target = rest[1];
  if (!target || target.startsWith('-')) {
    // No target: show the matrix. A CI or an IDE can read the same table with --json.
    const rows = Object.values(TARGETS).map((info: { name: string; family: string; status: string; summary: string }) => ({ name: info.name, family: info.family, status: info.status, summary: info.summary }));
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, targets: rows })}\n`);
      return;
    }
    console.log('rosetack export targets:');
    for (const row of rows) console.log(`  ${row.status === 'ready' ? '✓' : '·'} ${row.name.padEnd(10)} ${row.family.padEnd(13)} ${row.summary}`);
    console.log('\nUsage: rosetack export <target|all> [dir] [--api <base>] [--out <dir>] [--kernel <path>] [--build] [--watch] [--install] [--json]');
    console.log('       --webview  Android / Xcode / Flutter / ArkTS / .NET / Python / Java / C++: ship the built site in a native WebView (pixel-faithful DOM/CSS)');
    return;
  }
  // `export surface` prints what a vendored consumer may key on: the module exports, the
  // CLI verbs and every target's kit, plus one hash over the lot.
  if (target === 'surface') {
    const { publicSurface } = await import('../export/surface.js');
    const surface = await publicSurface(version());
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...surface })}\n`);
      return;
    }
    console.log(`rosetack ${surface.version} public surface - sha256 ${surface.hash}`);
    for (const [name, names] of Object.entries(surface.modules)) console.log(`  ${name.padEnd(10)} ${names.length} exports`);
    console.log(`  ${'cli'.padEnd(10)} ${surface.cli.join(' ')}`);
    for (const [name, info] of Object.entries(surface.targets)) {
      const kit = info.kit ? `${info.kit}${info.helper ? ` (${info.helper})` : ''}` : '(embeds the site)';
      console.log(`  ${name.padEnd(10)} ${kit}${info.capabilities.length ? ` - ${info.capabilities.length} capabilities` : ''}`);
    }
    return;
  }
  // `export all` compiles every ready target into one tree - the one command that
  // shows the whole matrix, and the one CI would call.
  if (target === 'all') {
    const dirArgAll = rest[2] && !rest[2].startsWith('-') ? rest[2] : '.';
    const projectRootAll = path.resolve(dirArgAll);
    const flagAll = (name: string): string | undefined => {
      const i = rest.findIndex((a) => a === name || a.startsWith(name + '='));
      if (i < 0) return undefined;
      const arg = rest[i];
      return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : rest[i + 1];
    };
    const outRootAll = flagAll('--out');
    const apiAll = flagAll('--api');
    const cssAll = flagAll('--css');
    const startedAll = Date.now();
    const done: string[] = [];
    // The batch's WebView shells bake dist/index.html; a fresh checkout has no built site …
    if (rest.includes('--build')) {
      const built = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'build', '.'], {
        cwd: projectRootAll,
        stdio: asJson ? ['ignore', 'ignore', 'inherit'] : 'inherit',
      });
      if (built.status !== 0) {
        console.error('rosetack export all: the project build failed - nothing was exported (fix the build first)');
        process.exit(1);
      }
    }
    const failures: Array<{ target: string; error: string }> = [];
    const allResults: Array<{ target: string; pages: number; components: number; outDir: string; warnings: number; bytes?: number; files?: number; ms?: number; error?: string; kernelChecks?: number }> = [];
    // One target's failure must not hide the other sixteen: a batch command reports
    // everything it did, everything that failed …
    const manifestRoot = path.resolve(outRootAll ?? path.join(projectRootAll, '.rosetack-export'));
    process.env.ROSETACK_KERNEL_TARGET_DIR = path.join(manifestRoot, '.rosetack-kernel-target');
    beginStageBatch(projectRootAll);
    try {
    for (const info of Object.values(TARGETS)) {
      if (info.status !== 'ready') continue;
      try {
        const at = Date.now();
        const result = await exportProject(info.name, projectRootAll, { apiBase: apiAll, outRoot: outRootAll, globalCss: readGlobalCss(cssAll), cloud: rest.includes('--cloud') ? true : undefined, cloudEnv: flagAll('--cloud-env'), force: rest.includes('--force'), clean: rest.includes('--clean'), webview: (info.name === 'arkts' || info.name === 'android' || info.name === 'xcode' || info.name === 'flutter' || info.name === 'dotnet' || info.name === 'python' || info.name === 'java' || info.name === 'cpp') && rest.includes('--webview') ? true : undefined });
        // What the tree costs on disk, and what it took: the two numbers a team
        // shipping seventeen targets actually argues about.
        const size = await treeSize(result.outDir);
        const ms = Date.now() - at;
        allResults.push({ target: info.name, pages: result.pages.length, components: result.components.length, outDir: result.outDir, warnings: result.warnings.length, bytes: size.bytes, files: size.files, ms, kernelChecks: result.kernelChecks });
        if (!asJson) console.log(`  ${info.name.padEnd(10)} ${String(result.pages.length).padStart(3)} page(s) ${humanBytes(size.bytes).padStart(9)} ${String(ms).padStart(5)}ms gate:${result.kernelChecks ?? '-'} -> ${result.outDir}`);
        done.push(info.name);
      } catch (err) {
        allResults.push({ target: info.name, pages: 0, components: 0, outDir: '', warnings: 0, error: err instanceof Error ? err.message : String(err) });
        failures.push({ target: info.name, error: err instanceof Error ? err.message : String(err) });
        if (!asJson) console.log(`  ${info.name.padEnd(10)} FAILED - ${err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err)}`);
      }
    }
    } finally {
      endStageBatch();
      delete process.env.ROSETACK_KERNEL_TARGET_DIR;
    }
    // One file a CI can read: `export all` writes seventeen trees, and this is
    // the index that says where each one landed.
    try {
      await fs.promises.mkdir(manifestRoot, { recursive: true });
      // The batch's shared cargo cache must not ride into the first commit.
      const giPath = path.join(manifestRoot, '.gitignore');
      const giLine = '.rosetack-kernel-target/';
      const gi = await fs.promises.readFile(giPath, 'utf8').catch(() => '');
      if (!gi.split(/\r?\n/).includes(giLine)) {
        await fs.promises.writeFile(giPath, gi + (gi === '' || gi.endsWith('\n') ? '' : '\n') + giLine + '\n', 'utf8');
      }
      await fs.promises.writeFile(path.join(manifestRoot, 'rosetack-export-all.json'), JSON.stringify({
        framework: 'rosetack',
        generatedBy: 'rosetack export all',
        ok: failures.length === 0,
        targets: allResults.map((entry) => ({ ...entry, outDir: path.relative(manifestRoot, entry.outDir).split(path.sep).join('/') })),
      }, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.warn(`rosetack: could not write the export manifest (${err instanceof Error ? err.message : String(err)}) - the trees are complete`);
    }
    if (asJson) {
      // The machine reader gets ok:false AND a process that exits non-zero: a
      // CI step that only checks $LASTEXITCODE must still stop.
      process.exitCode = failures.length ? 1 : 0;
      process.stdout.write(`${JSON.stringify({ ok: failures.length === 0, targets: allResults, failed: failures, ms: Date.now() - startedAll })}\n`);
      return;
    }
    const totalWarnings = allResults.reduce((n, entry) => n + entry.warnings, 0);
    console.log(`rosetack exported ${done.length} targets in ${Date.now() - startedAll}ms: ${done.join(', ')}`);
    if (totalWarnings) console.log(`  ${totalWarnings} warning(s) across targets - run one target to see them`);
    if (failures.length) {
      // A batch that fails everywhere says so once, at the end, and leaves the
      // exit code non-zero so CI stops here instead of publishing half a matrix.
      console.error(`rosetack export all: ${failures.length} target(s) failed - ${failures.map((f) => f.target).join(', ')}`);
      process.exitCode = 1;
    }
    return;
  }
  if (!isTarget(target)) {
    console.error(`rosetack export: unknown target "${target}"\n${targetList()}`);
    process.exit(1);
  }
  const dirArg = rest[2] && !rest[2].startsWith('-') ? rest[2] : '.';
  const projectRoot = path.resolve(dirArg);
  const flag = (name: string): string | undefined => {
    const i = rest.findIndex((a) => a === name || a.startsWith(name + '='));
    if (i < 0) return undefined;
    const arg = rest[i];
    return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : rest[i + 1];
  };
  const apiBase = flag('--api');
  const outRoot = flag('--out');
  const kernelPath = flag('--kernel');
  const kernelRoot = flag('--kernel-root');
  const info = TARGETS[target];
  if (info.status !== 'ready') {
    console.error(`rosetack export: "${target}" (${info.summary}) is planned, not implemented yet.\nShipping targets today:\n${targetList()}`);
    process.exit(1);
  }
  const started = Date.now();
  // --build: the export bakes what `rosetack build` computed, so a stale dist/ is a stale
  // first frame.
  const withBuild = rest.includes('--build');
  // --install only means something for a target with a device build; the other
  // targets ignore it rather than pretending.
  const withInstall = rest.includes('--install') && (target === 'android' || target === 'capacitor' || target === 'cordova' || target === 'ionic');
  const runProjectBuild = (): boolean => {
    // Inside the project, so its dist/ lands next to its own sources - the export bakes
    // from THAT tree, never from wherever the shell happened to be.
    const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'build', '.'], {
      stdio: asJson ? ['ignore', 'ignore', 'inherit'] : 'inherit',
      cwd: projectRoot,
    });
    return r.status === 0;
  };
  if (withBuild && !runProjectBuild()) {
    console.error('rosetack export: the project build failed - nothing was exported (fix the build first)');
    process.exit(1);
  }
  const cloudMode = rest.includes("--cloud");
  const cloudEnvRaw = flag("--cloud-env");
  const webviewSupported = target === 'arkts' || target === 'android' || target === 'xcode' || target === 'flutter' || target === 'dotnet' || target === 'python' || target === 'java' || target === 'cpp';
  if (rest.includes('--webview') && !webviewSupported) {
    console.warn(`rosetack export: --webview is not supported for ${target}; exporting the native widget tree instead`);
  }
  // Say "watching" BEFORE the first export: it can take longer than a consumer's startup
  // timeout when a build lock is held elsewhere.
  let watchStartedAt = 0;
  if (rest.includes('--watch')) {
    const srcRootEarly = path.join(projectRoot, 'src');
    if (fs.existsSync(srcRootEarly)) {
      console.log(`  watching ${path.relative(process.cwd(), srcRootEarly)} - Ctrl+C to stop`);
      // An edit made while the first export runs would be invisible to the
      // fs.watch set up below; the timestamp lets the loop catch it.
      watchStartedAt = Date.now();
    }
  }
  const result = await exportProject(target, projectRoot, {
    apiBase,
    force: rest.includes('--force'),
    clean: rest.includes('--clean'),
    outRoot: outRoot ? path.resolve(outRoot) : undefined,
    kernelPath: kernelPath ? path.resolve(kernelPath) : undefined,
    kernelRoot: kernelRoot ?? undefined,
    cloud: cloudMode ? true : undefined,
    cloudEnv: cloudEnvRaw,
    webview: webviewSupported && rest.includes('--webview') ? true : undefined,
    globalCss: readGlobalCss(flag('--css')),
  });
  // BUG 71: the re-export loop closes itself - www is new, the native dirs
  // may be old. The quiet form keeps the --json envelope clean.
  if (target === 'capacitor' || target === 'cordova' || target === 'ionic') syncWebViewShell(target, result.outDir, asJson);
  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      target,
      outDir: result.outDir,
      pages: result.pages,
      components: result.components,
      warnings: result.warnings,
      ms: Date.now() - started,
    })}\n`);
    return;
  }
  const rel = path.relative(process.cwd(), result.outDir) || result.outDir;
  console.log(`🌹 RoseTack v${version()} export ${target} -> ${rel}`);
  console.log(`  ${result.pages.length} page(s), ${result.components.length} component(s) in ${Date.now() - started}ms${result.kernelChecks !== undefined ? `, gate ran ${result.kernelChecks} cargo check(s)` : ''}`);
  if (webviewSupported && !rest.includes('--webview')) {
    console.log(`  pixel parity: rerun with --webview to ship the built site in a native WebView (${target} keeps this widget tree too)`);
  }
  {
    // What it costs on disk: the number a team shipping a native app asks for
    // first, and the one nobody could answer before.
    const size = await treeSize(result.outDir);
    console.log(`  ${humanBytes(size.bytes)} on disk, ${size.files} file(s)`);
  }
  // Where to go next. Not a guessed command: the file that ships with the tree
  // and already says it (and the emitter guarantees one exists).
  for (const doc of ['DEPLOY.md', 'README.md']) {
    if (fs.existsSync(path.join(result.outDir, doc))) {
      console.log(`  next: read ${path.join(rel, doc)}`);
      break;
    }
  }
  if (result.pages.length) console.log(`  pages: ${result.pages.join(', ')}`);
  if (withInstall) {
    if (target === 'android') installAndroid(result.outDir);
    else installWebViewShell(target, result.outDir);
  }
  // Warnings grouped by kind: 38 one-line notes from one page is noise, not
  // information. --json keeps the full list for a tool.
  const grouped = new Map<string, number>();
  for (const warning of result.warnings) {
    const key = warning
      .replace(/^[a-z]+: /, '')
      .replace(/[A-Za-z]:\\[^:]+?\.rose/g, '<file>')
      .replace(/\b[\w./-]+\.rose\b/g, '<file>')
      .replace(/load from GET \/__rosetack\/data \([^)]*\)/, 'load from the data channel')
      // The missing-endpoint warning counts calls in its text; the count and the
      // file list are the noise, the fact is one line.
      .replace(/^\d+ server call\(s\) in .*/, 'server calls with no --api endpoint');
    grouped.set(key, (grouped.get(key) ?? 0) + 1);
  }
  if (grouped.size) {
    console.log(`  ${result.warnings.length} warning(s) - ${grouped.size} kind(s):`);
    const entries = [...grouped.entries()].sort((a, b) => b[1] - a[1]);
    for (const [key, count] of entries.slice(0, 8)) console.log(`    - ${key}${count > 1 ? ` (x${count})` : ''}`);
    if (entries.length > 8) console.log(`    ... and ${entries.length - 8} more kind(s); pass --json for the full list`);
  }
  // --watch: a native target is a build artifact, so the loop is "edit a .rose, get a new
  // tree".
  if (rest.includes('--watch')) {
    const srcRoot = path.join(projectRoot, 'src');
    if (!fs.existsSync(srcRoot)) {
      console.error(`rosetack export --watch: no ${path.relative(process.cwd(), srcRoot)} to watch`);
      process.exit(1);
    }
    let timer: NodeJS.Timeout | null = null;
    let busy = false;
    const again = async (): Promise<void> => {
      if (busy) { timer = setTimeout(again, 150); return; }
      busy = true;
      const at = Date.now();
      try {
        if (withBuild) runProjectBuild();
        const next = await exportProject(target, projectRoot, {
          apiBase,
          outRoot: outRoot ? path.resolve(outRoot) : undefined,
          cloud: cloudMode ? true : undefined,
          cloudEnv: cloudEnvRaw,
          globalCss: readGlobalCss(flag('--css')),
        });
        console.log(`↻ ${next.pages.length} page(s), ${next.components.length} component(s) in ${Date.now() - at}ms${next.warnings.length ? ` - ${next.warnings.length} warning(s)` : ''}${next.kernelChecks !== undefined ? `, gate ${next.kernelChecks}` : ''}`);
        // BUG 73: the watch loop for a WebView shell needs the sync - www is new, the
        // native project still holds the old copy until the shell's own CLI copies it.
        if (target === 'capacitor' || target === 'cordova' || target === 'ionic') syncWebViewShell(target, next.outDir, true);
        if (withInstall) {
          if (target === 'android') installAndroid(next.outDir);
          else installWebViewShell(target, next.outDir);
        }
      } catch (err) {
        // The tree on disk is the last good one; the page that broke it is the
        // user's next edit.
        console.error(`rosetack export: ${err instanceof Error ? err.message : String(err)}`);
      }
      busy = false;
    };
    // The export watcher uses the same per-directory fallback as dev: Linux
    // fs.watch has no recursive mode, and it must watch the layer roots with
    // the project tree (a base page edit re-exports too).
    const EXPORT_EXT = new Set(['.rose', '.json', '.css']);
    const watchRoots = [srcRoot];
    try {
      for (const layer of (await resolveProjectLayers(projectRoot)).roots.slice(1)) {
        watchRoots.push(path.join(layer.root, 'src'));
      }
    } catch { /* a broken layer graph already failed the export */ }
    for (const watchRoot of watchRoots) {
      if (!fs.existsSync(watchRoot)) continue;
      try {
        watchTree(watchRoot, true, (_ev, filename) => {
          if (filename && !EXPORT_EXT.has(path.extname(String(filename)).toLowerCase())) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { void again(); }, 120);
        }, { extensions: EXPORT_EXT });
      } catch { /* the stat walk below still catches the change */ }
    }
    // Catch edits the watcher could not see (they landed during the first
    // export). One stat walk is cheaper than losing the change.
    const newest = (dir: string): number => {
      let best = 0;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) best = Math.max(best, newest(full));
        else if (/\.(rose|json|css)$/.test(e.name)) best = Math.max(best, fs.statSync(full).mtimeMs);
      }
      return best;
    };
    if (watchStartedAt && watchRoots.some((dir) => fs.existsSync(dir) && newest(dir) > watchStartedAt!)) void again();
  }
}

/** The WebView shells deploy through their own CLI: `cap run android` /
 *  `cordova run android` build the native project on first run (npx fetches
 *  the CLI if the shell does not pin it) and install on the attached device.
 *  A missing CLI or phone is a named note, never a failed export. */
/** BUG 71: a re-export must not rely on the developer remembering `cap sync`.
 *  When the native platform dirs are already there (a previous `cap add`) AND
 *  the shell's own CLI is installed locally in the export, run the sync right
 *  after the export writes www. Anything else - a first export, a missing CLI
 *  (a surprise download is worse than a printed command) - stays a no-op: the
 *  deploy manual's steps still own the first run. */
function syncWebViewShell(target: string, outDir: string, quiet = false): void {
  const hasPlatform = fs.existsSync(path.join(outDir, 'android')) || fs.existsSync(path.join(outDir, 'ios'));
  if (!hasPlatform) return;
  const name = target === 'cordova' ? 'cordova' : target === 'ionic' ? 'ionic' : 'cap';
  const bin = path.join(outDir, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
  if (!fs.existsSync(bin)) return;
  const args = target === 'cordova' ? ['prepare'] : target === 'ionic' ? ['capacitor', 'sync'] : ['sync'];
  const run = spawnSync(bin, args, { cwd: outDir, stdio: quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit' });
  if (run.status !== 0) {
    console.error(`  sync skipped - \`${name} ${args.join(' ')}\` did not finish (run it by hand to see why)`);
    return;
  }
  // stderr even on success: in --json mode stdout is the envelope, and a progress line is
  // human output no matter the mode.
  if (!quiet) console.error(`  synced the native projects (${name} ${args.join(' ')})`);
}

function installWebViewShell(target: string, outDir: string): void {
  const cmd = target === 'cordova' ? 'cordova' : target === 'ionic' ? 'ionic' : 'cap';
  const args = ['run', 'android'];
  // The export's own CLI first, then whatever the PATH carries, and npx -- which downloads
  // from the registry when it finds neither - only as the last resort.
  const local = path.join(outDir, 'node_modules', '.bin', process.platform === 'win32' ? `${cmd}.cmd` : cmd);
  let run = fs.existsSync(local)
    ? spawnSync(local, args, { cwd: outDir, stdio: 'inherit' })
    : spawnSync(cmd, args, { cwd: outDir, stdio: 'inherit' });
  if (run.status === null || run.error) {
    run = spawnSync('npx', ['--yes', cmd, ...args], { cwd: outDir, stdio: 'inherit' });
  }
  if (run.status !== 0) {
    console.error(`  install skipped - \`${cmd} run android\` did not finish (is a device attached, and the Android SDK on PATH?)`);
    return;
  }
  console.log(`  installed on the connected device (${cmd} run android)`);
}

/** `--install`: put the freshly exported Android tree on the attached device.
 *  The native half of the "save, see it run" loop the web dev server already
 *  gives. A missing SDK or an unplugged phone is a named note, never a failed
 *  export - the tree on disk is still the truth. */
function installAndroid(outDir: string): void {
  const gradlew = path.join(outDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const cmd = fs.existsSync(gradlew) ? gradlew : 'gradle';
  const r = spawnSync(cmd, ['installDebug', '--console=plain'], { cwd: outDir, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`  install skipped - \`${cmd} installDebug\` did not finish (is a device attached, and the Android SDK on PATH?)`);
    return;
  }
  console.log('  installed on the connected device (gradle installDebug)');
  // Installing replaces the APK; only a launch shows the change. The activity
  // lives in the framework's fixed package, the app id is the project's own.
  const gradleFile = path.join(outDir, 'app', 'build.gradle.kts');
  const appId = (() => {
    try { return /applicationId\s*=\s*"([^"]+)"/.exec(fs.readFileSync(gradleFile, 'utf8'))?.[1] ?? ''; } catch { return ''; }
  })();
  if (!appId) return;
  const launch = spawnSync('adb', ['shell', 'am', 'start', '-n', `${appId}/dev.rosetack.app.MainActivity`], { stdio: 'inherit' });
  if (launch.status === 0) console.log(`  launched ${appId} on the device`);
  else console.error('  installed, but the launch was skipped - is `adb` on PATH?');
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const asJson = argv.includes('--json');

/** Print a failure the way its reader needs it. A RoseError is the
 *  developer's (or the agent's) to fix from its code alone; anything else
 *  keeps its stack, because it is not. Always exits non-zero: a build that
 *  says nothing and succeeds is the worst failure mode there is. */
function reportFailure(err: unknown): never {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: false, errors: [errorInfo(err)] })}\n`);
  } else if (err instanceof RoseError) {
    console.error(`rosetack: ${err.message}`);
    if (err.hint) console.error(`  hint: ${err.hint}`);
    if (err.file && err.line) {
      try { console.error(codeFrame(fs.readFileSync(err.file, 'utf-8'), err.line)); } catch {  }
    }
    const at = err.file ? `${err.file}${err.line ? `:${err.line}` : ''}` : null;
    if (at) console.error(`  at ${at}`);
  } else {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  }
  process.exit(1);
}

if (cmd === 'dev') void dev().catch(reportFailure);
else if (cmd === 'build' && argv.includes('--target')) {
  // `rosetack build --target electron` is the documented desktop workflow: build the web
  // bundle from source first, then emit the Electron shell.
  const t = flagArg('--target');
  if (t !== 'electron') reportFailure(new Error(`rosetack build --target: unknown target '${t}' (supported: electron)`));
  else void build()
    .then(() => exportCmdWithTarget('electron'))
    .catch(reportFailure);
}
else if (cmd === 'build') void build().catch(reportFailure);
else if (cmd === 'preview') void preview().catch(reportFailure);
else if (cmd === 'serve') void serve().catch(reportFailure);
else if (cmd === 'new') void scaffold().catch(reportFailure);
else if (cmd === 'check') void checkCmd().catch(reportFailure);
else if (cmd === 'fmt') void import('./fmt.js').then((m) => m.fmtCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'doc') void import('./doc.js').then((m) => m.docCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'export') void exportCmd().catch(reportFailure);
else if (cmd === 'assets') void assetsCmd().catch(reportFailure);
else if (cmd === 'version') void versionCmd().catch(reportFailure);
else if (cmd === 'doctor') void doctorCmd().catch(reportFailure);
else if (cmd === 'a11y') void import('./a11y.js').then((m) => m.a11yCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'jobs') void jobsCmd().catch(reportFailure);
else if (cmd === 'routes') void routesCmd().catch(reportFailure);
else if (cmd === 'pqc') void import('../pqc/cli.js').then((m) => m.pqcCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'db') void import('../data/cli.js').then((m) => m.dbCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'ui') void import('../roseui/cli.js').then((m) => m.roseuiCmd(argv.slice(1))).catch(reportFailure);
else if (cmd === 'prompt') console.log(AI_PROMPT);
else console.log('Usage: rosetack dev|build|preview|serve|routes|new|check|fmt|doc|export|assets|version|doctor|a11y|jobs|db|ui|pqc|prompt [dir] [--out <dir>] [--json] [--static] [--no-minify] [--strict-port] [--preset node|bun|deno] [--static-routes <paths>] [--bake-cookie <cookie>]   (dir defaults to the current directory; dist/ is written there; --json prints build failures as machine-readable JSON; --preset selects the runtime preset (default: auto-detect, also settable as `runtime` in rosetack.config.js); --static verifies the build is deployable with no server at all; --static-routes force-bakes the named routes even when a wall or per-request state skips them; --no-minify keeps server.js/prod.mjs unminified for debugging; --no-cache (or ROSETACK_NO_COMPILE_CACHE=1) skips the persistent compile cache in .rosetack/cache/compile; --strict-port binds the asked port or exits instead of hopping; `check [--strict] [--baseline <file>] [--json]` type-checks the scripts and the templates, where --strict makes an unproven name fail and --baseline suppresses the findings a previous run recorded (the array or document `--json` prints) so CI fails only on new ones; `routes [--json] [--diff <file|->]` lists the last build\'s route table, diffs it against a saved JSON snapshot (`-` is stdin) and exits 1 when the routes changed; `new <name> [--template blog|api|admin|site]` scaffolds a project; `export <target|all> [dir] [--api <base>] [--out <dir>] [--css <file|dir>] [--cloud] [--webview] [--build] [--watch] [--install] [--force] [--clean]` compiles the same pages to 5 mini programs, 4 native mobile targets, 3 store-ready WebView shells and 8 desktop/server runtimes, 5 Rust targets (a std-only static server, a native wry/tao desktop shell, a full-stack web server, a mobile FFI kernel, and a standalone rust-ts kernel crate) and a Vue 3/Vite shell - 27 targets, one source tree; `export surface [--json]` prints the public API surface a vendored gate can pin; `pqc <keygen|seal|open|sign|verify|inspect|migrate|info>` manages post-quantum keys and data migration; `db <migrate|status|generate> [name] [dir]` applies, reports or diffs the built-in data layer migrations; `a11y [--built] [--json|--sarif] [--strict] [--baseline <file>]` audits .rose templates (or rendered dist pages) for missing alt/title/lang, duplicate ids, a positive tabindex, input/select/textarea fields without an accessible name and empty buttons/links (input type=image needs its alt; --baseline suppresses findings a previous --json run recorded)');
