
// rosetack Edge adapter - Web-standard fetch handler.
import { pathToFileURL } from 'url';
import { join } from 'path';
import { buildShell, shellOpen, clientScriptTag, securityHeaders, mintNonce, getClientSource, setBundleMode, streamErrorDocument } from './shell.js';
import { streamPprShell, readPprShell, pprShellFrom } from './ppr.js';
import { hotVaryValues } from './hot-vary.js';
import { checkLimit, clientIp } from './limit.js';

type ServerModule = {
  renderPage(pathname: string, form?: FormData): Promise<{ html: string; state: string; head: string[]; status?: number; csr?: boolean; shell?: boolean; lang?: string; dir?: string }>;
  renderPageStream(pathname: string, write: (chunk: string) => void, shellOpen: string, clientTag: string): Promise<number>;
  canStream(pathname: string): boolean;
  isNoJs(pathname: string): boolean;
  /** the matched route exported `shell = false` - the streaming shell must ask before it flushes */
  shellOff?(pathname: string): boolean;
  /** P0-2: routes that exported `buffer = true` - buffered, never streamed */
  isBuffered(pathname: string): boolean;
  isApi(pathname: string): boolean;
  /** opt-in per-route rate limits (export const limit) */
  routeLimits?: Array<{ pattern: string; window: number; max: number }>;
  matchRoute?(pattern: string, pathname: string): boolean;
  handleApi(method: string, pathname: string, request: Request): Promise<Response>;
 /** The document's <html lang>/<dir> for a pathname (streaming needs them before the render) */
  docAttrs(pathname: string): { lang: string; dir: string };
  /** The headers the matched route declared with `export const hotVary` - extra cache-key dimensions, or null when it declared none */
  hotVaryFor?(pathname: string): string[] | null;
  /** pages/_middleware.rose's handler, or null when the project has none */
  middleware: ((request: Request) => Promise<Response | void | null>) | null;
  /** run the middleware once per request; returns its short-circuit Response or null.
   *  fresh=false on a repeat call for the same request keeps the query/context already set. */
  runMiddleware(rawReq: any, form?: FormData, fresh?: boolean): Promise<Response | null>;
 /** The runtime plugin hooks, and whether the project declares any */
  runRequestHooks(ctx: {
    request: Request; url: URL; method: string; pathname: string; state: Record<string, unknown>;
  }): Promise<Response | null>;
  runResponseHooks(ctx: {
    request: Request; url: URL; method: string; pathname: string; state: Record<string, unknown>;
  }, res: Response): Promise<Response>;
  hasRequestHooks: boolean;
  hasResponseHooks: boolean;
  /** routes whose component reads getContext(): never prerendered, always live */
  dynamicRoutes: string[];
 /** per-route response headers [] when no route exports any */
  routeHeaders: Array<{ pattern: string; headers: Record<string, string> }>;
  /** the route's own exported headers for a pathname, or null */
  headersFor(pathname: string): Record<string, string> | null;
 /** Routes that exported `csp = { nonce: true }` - nonce policy, never baked */
  cspNonce(pathname: string): boolean;
  /** P0-1: the query of the request being rendered, for $query() */
  setQuery(query: Record<string, string>): void;
  /** route rules: resolved mode, redirect and cache tags for a pathname */
  renderModeFor?(pathname: string): string | null;
  redirectFor?(pathname: string): { to: string; status?: number } | null;
  cacheTagsFor?(pathname: string): string[];
};


export { onShutdown, runShutdownHooks, shutdownHookCount } from './shutdown.js';
export { corsMiddleware, csrfMiddleware, csrfToken, verifyCsrfToken, rateLimitMiddleware, cookieValue } from './middleware.js';
export type { CorsOptions, CsrfOptions, RateLimitOptions, MiddlewareHooks } from './middleware.js';

// CSRF guard: a state-changing request that did not come from this site is refused before middleware, hooks and routing see it.
function crossSiteWrite(request: Request): Response | null {
  const m = request.method;
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH' && m !== 'DELETE') return null;
  const origin = request.headers.get('origin');
  if (origin) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return new Response('Cross-site request blocked (unparsable Origin header)', { status: 403 });
    }
    return host === new URL(request.url).host
      ? null
      : new Response('Cross-site request blocked (Origin does not match Host)', { status: 403 });
  }
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
    return new Response(`Cross-site request blocked (sec-fetch-site: ${site})`, { status: 403 });
  }
  return null;
}

/**
 * The whole request unit - setQuery through the rendered response - runs one
 * at a time, on the same promise-chain shape as the runtime's fallback render
 * mutex. The runtime lock protects the render MAPS (isolateRender swaps them
 * once it is inside the render), but setQuery writes a module-level variable
 * OUTSIDE that lock, so without this queue two concurrent requests could
 * still overwrite each other's query before either render began - a render
 * then read the other request's $query(). Queueing the unit also means the
 * render lock inside is always free when a unit is admitted, so the two locks
 * can never deadlock against each other. Under a context store (Node) none of
 * this applies: each chain carries its own maps and query bag.
 */
let edgeQueue: Promise<void> = Promise.resolve();
const withEdgeQueue = <T>(fn: () => Promise<T>): Promise<T> => {
  const prev = edgeQueue;
  let release!: () => void;
  edgeQueue = new Promise<void>((r) => { release = r; });
  return prev.then(fn).finally(release);
};

/**
 * Run one request unit. Under a per-request async-local context store (Node,
 * installed by prod-server on the SSR module after this handler is created)
 * each chain carries its own maps and query bag, so the global queue is not
 * needed and would needlessly cap throughput at one request at a time. The
 * flag is mirrored on globalThis by the runtime's installContextStore(); it
 * is read here at request time, not at handler creation, because the store is
 * installed just after createEdgeHandler() resolves. Edge/client runtimes
 * have no store, so they keep the queue and its correctness guarantee.
 */
const runRequestUnit = <T>(fn: () => Promise<T>): Promise<T> =>
  (globalThis as any).__rosetack_hasContextStore === true ? fn() : withEdgeQueue(fn);

/**
 * Create a fetch handler from a built rosetack project.
 * @param outDir directory containing server.js and client.js
 * @param preloaded for runtimes with NO filesystem (Cloudflare Workers /
 *   Pages): the caller statically imports the server bundle (so the deploy
 *   compiler bundles it in) and fetches the site's own static assets once
 *   per isolate. Anything provided here is used verbatim; anything absent
 *   falls back to reading it from outDir, exactly as before.
 */
/**
 * The path the middleware judges, canonicalized the way a document request
 * reaches it: dot segments resolved, duplicate slashes collapsed, one trailing
 * slash dropped. The data channel learned this the hard way - ?path=/vault was
 * walled while ?path=/vault/ sailed through.
 */
function canonicalTarget(target: string): string {
  let p: string;
  try {
    p = new URL('/' + target.replace(/^\/+/, ''), 'http://localhost').pathname;
  } catch {
    p = target.split('?')[0];
  }
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+$/, '') || '/';
}

export function cspTailFromHeaders(baked: unknown): string {
  const defaults = (baked as { default?: Record<string, string> } | null)?.default ?? {};
  const csp = Object.entries(defaults).find(([k]) => k.toLowerCase() === 'content-security-policy')?.[1] ?? '';
  const semi = csp.indexOf(';');
  return semi > 0 ? csp.slice(semi + 1).trim() : '';
}

export async function createEdgeHandler(
  outDir: string,
  preloaded?: {
    server?: ServerModule;
    client?: string;
    styles?: string;
    broken?: string[];
    cspTail?: string;
    /** The baked baseline security header set (dist/headers.json default). */
    headers?: Record<string, string>;
    rateLimit?: boolean;
    /** runtimes without fs: pathname -> its baked ppr shell (manifest shape from cli/ppr) */
    ppr?: Record<string, { manifest: { ppr: number; holes: number; pattern?: string }; html: string }>;
  },
): Promise<(request: Request) => Promise<Response>> {
  const mod: ServerModule = preloaded?.server ?? await import(pathToFileURL(join(outDir, 'server.js')).href);
  const readPprShellFor = (pathname: string) => {
    if (preloaded && 'ppr' in preloaded) {
      const hit = preloaded.ppr?.[pathname];
      return hit ? pprShellFrom(hit.manifest, pathname, pathname, mod, hit.html) : null;
    }
    try { return readPprShell(outDir, pathname, mod); } catch { return null; }
  };
  let client: string | null = null;
  let styles = '';
  if (preloaded && 'client' in preloaded) {
    client = preloaded.client ?? null;
  } else {
    try {
      client = await (await import('fs/promises')).readFile(join(outDir, 'client.js'), 'utf-8');
    } catch {
      client = null;
    }
  }
  if (client && client.includes('chunks/')) client = null;
  // Sliced mode: every route's document inlines its OWN bundle, so the source is resolved
  // per request (mtime-cached inside shell.ts).
  const sliced = typeof (mod as { sliceKeyFor?: unknown }).sliceKeyFor === 'function';
  if (sliced) setBundleMode('sliced');
  // The dist this handler serves, not the process cwd's: an edge runtime is handed a
  // directory …
  const clientFor = (pathname: string): string | null =>
    sliced ? getClientSource((mod as unknown as { sliceKeyFor: (p: string) => string | null }).sliceKeyFor(pathname), outDir) : client;
  if (preloaded && 'styles' in preloaded) {
    styles = preloaded.styles ?? '';
  } else {
    try {
      styles = await (await import('fs/promises')).readFile(join(outDir, 'styles.css'), 'utf-8');
    } catch {
      styles = '';
    }
  }
  let broken = new Set<string>();
  if (preloaded && 'broken' in preloaded) {
    broken = new Set(preloaded.broken);
  } else {
    try {
      broken = new Set(JSON.parse(await (await import('fs/promises')).readFile(join(outDir, 'broken.json'), 'utf-8')));
    } catch {
      broken = new Set();
    }
  }
  // The build bakes the config's CSP extensions (rosetack.config.js csp.connectSrc /
  // csp.imgSrc) into dist/headers.json's default policy - computed in the build process …
  let cspTailFromBuild = '';
  // The baked baseline header set: config-declared securityHeaders (and a
  // removed baseline header) live here, and the edge has no config file to
  // re-read, so it starts from these and only re-mints the CSP for the nonce.
  let bakedHeaders: Record<string, string> = {};
  if (preloaded && 'cspTail' in preloaded) {
    cspTailFromBuild = preloaded.cspTail ?? '';
    bakedHeaders = (preloaded.headers as Record<string, string> | undefined) ?? {};
  } else {
    try {
      const doc = JSON.parse(await (await import('fs/promises')).readFile(join(outDir, 'headers.json'), 'utf-8'));
      cspTailFromBuild = cspTailFromHeaders(doc);
      const def = (doc?.default ?? {}) as Record<string, string>;
      for (const [k, v] of Object.entries(def)) bakedHeaders[k.toLowerCase()] = v;
    } catch {
      cspTailFromBuild = '';
    }
  }

  const pageHeaders = (pathname: string, nonce = ''): Record<string, string> => {
    // Start from the baked baseline: the edge cannot re-read rosetack.config.js,
    // so bakedHeaders is the only record of a header the app added or removed.
    // Only the CSP is re-minted here (the nonce/hash differs per document).
    const headers: Record<string, string> = { ...bakedHeaders };
    const fresh = securityHeaders(clientFor(pathname), nonce);
    if (fresh['Content-Security-Policy']) headers['content-security-policy'] = fresh['Content-Security-Policy'];
    else if (!('content-security-policy' in headers)) headers['content-security-policy'] = fresh['Content-Security-Policy'];
    if (cspTailFromBuild && headers['content-security-policy']) {
      const scriptSrc = headers['content-security-policy'].split(';')[0];
      headers['content-security-policy'] = `${scriptSrc}; ${cspTailFromBuild}`;
    }
    if (!headers['cache-control']) headers['cache-control'] = 'no-cache';
    // The edge adapter holds no render cache: every document here is rendered
    // now. Say so, so a log reads the same as the Node servers'.
    if ((globalThis as any).process?.env?.ROSETACK_CACHE_HEADER !== '0') headers['x-rosetack-cache'] = 'MISS';
    const own = mod.headersFor?.(pathname);
    if (own) for (const [k, v] of Object.entries(own)) headers[k.toLowerCase()] = v;
    return headers;
  };

  return async function handle(request: Request): Promise<Response> {
    const refused = crossSiteWrite(request);
    if (refused) return refused;
    const { pathname, searchParams } = new URL(request.url);
    const canonical = pathname.replace(/\/+$/, '') || '/';
    if (canonical !== pathname) {
      return new Response(null, { status: 308, headers: { location: canonical + new URL(request.url).search } });
    }
    // An app-declared limit is spent before any app code runs. The edge half has
    // no socket peer: the platform's forwarded header is the caller's address.
    // A host server that already checked (prod-server owns the socket) passes
    // rateLimit: false - one request must spend exactly one unit.
    if (request.method !== 'GET' && request.method !== 'HEAD' && preloaded?.rateLimit !== false) {
      const overLimit = checkLimit(mod.routeLimits, mod.matchRoute, pathname, clientIp(Object.fromEntries(request.headers)));
      if (overLimit) {
        return new Response('Too many requests', {
          status: 429,
          headers: { 'retry-after': String(overLimit.retryAfter), 'content-type': 'text/plain; charset=utf-8' },
        });
      }
    }
    // setQuery onward: the serialized unit. The streaming branch returns as soon as the
    // Response exists (its start() is lazy and runs outside the queue) …
    return runRequestUnit(async () => {
    mod.setQuery?.(Object.fromEntries(searchParams));
    const hookCtx = mod.hasRequestHooks || mod.hasResponseHooks
      ? { request, url: new URL(request.url), method: request.method, pathname, state: {} as Record<string, unknown> }
      : null;
    if (hookCtx) {
      const short = await mod.runRequestHooks(hookCtx);
      if (short) return mod.runResponseHooks(hookCtx, short);
    }
    if (mod.middleware) {
      const mw = await mod.runMiddleware(request);
      if (mw) return hookCtx ? mod.runResponseHooks(hookCtx, mw) : mw;
    }
    // Route-rule redirects take priority over rendering. Existing middleware and
    // render-time redirect() short-circuits above still win (they were declared
    // by the app); a rule is a config-level default applied before the render.
    const ruleRedirect = mod.redirectFor?.(pathname);
    if (ruleRedirect && request.method === 'GET') {
      return new Response(null, {
        status: ruleRedirect.status ?? 308,
        headers: {
          location: new URL(ruleRedirect.to, request.url).pathname + (new URL(ruleRedirect.to, request.url).search || ''),
          'cache-control': 'no-store',
        },
      });
    }
    // BL: the middleware gate - the door a client-side navigation knocks on, because it
    // renders in the browser where no middleware can run.
    if (pathname === '/__rosetack/gate' && request.method === 'GET') {
      const target = searchParams.get('path') || '/';
      const split = target.indexOf('?');
      const targetPath = canonicalTarget(split < 0 ? target : target.slice(0, split));
      const targetUrl = targetPath + (split < 0 ? '' : target.slice(split));
      const headers = new Headers({ 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'content-type': 'application/json; charset=utf-8' });
      if (!mod.middleware) return new Response(null, { status: 204, headers });
      try {
        const mw = await mod.runMiddleware(new Request(new URL(targetUrl, request.url), { method: 'GET', headers: request.headers }), undefined, false);
        if (!mw) return new Response(null, { status: 204, headers });
        for (const c of mw.headers.getSetCookie?.() ?? []) headers.append('set-cookie', c);
        return new Response(JSON.stringify({ redirect: mw.headers.get('location') || '', status: mw.status }), { status: 200, headers });
      } catch (err) {
        return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), { status: 500, headers });
      }
    }
    // 0.2.0: the native data channel. A mini program / mobile client cannot execute the
    // render, so it asks for the JSON half of one - the state the page's $data produced.
    if (pathname === '/__rosetack/data' && request.method === 'GET') {
      const target = searchParams.get('path') || '/';
      try {
        // The gate is per-page: judge the target path, not the channel URL.
        if (mod.middleware) {
          const mw = await mod.runMiddleware(new Request(new URL(target, request.url), { method: 'GET', headers: request.headers }), undefined, false);
          if (mw) {
            const headers = new Headers(mw.headers);
            headers.set('access-control-allow-origin', '*');
            return new Response(await mw.arrayBuffer(), { status: mw.status, headers });
          }
        }
        mod.setQuery?.(Object.fromEntries(new URL('http://x' + target).searchParams));
        const page = await (mod as any).renderPage(target, undefined, { withState: true });
        let state: unknown = {};
        try { state = JSON.parse(page?.state || '{}'); } catch { state = {}; }
        return new Response(JSON.stringify({ path: target, status: page?.status ?? 200, state }), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'access-control-allow-origin': '*',
            'cache-control': 'no-store',
          },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String((err as Error)?.message ?? err).slice(0, 200) }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' },
        });
      }
    }
    if (mod.isApi(pathname)) {
      if (request.method !== 'GET') {
        const fn = (mod as any).invalidateRenderCache;
        if (typeof fn === 'function') fn();
      }
      const apiRes = await mod.handleApi(request.method, pathname, request);
      return hookCtx ? mod.runResponseHooks(hookCtx, apiRes) : apiRes;
    }
    const form = request.method === 'POST' ? await request.formData() : undefined;
    if (form) {
      const fn = (mod as any).invalidateRenderCache;
      if (typeof fn === 'function') fn();
    }
    // PPR: a ppr route serves its baked shell (from disk, or from the
    // preloaded map on a filesystem-less runtime) and streams only the holes.
    // A pathname without a shell falls through to the ordinary render below.
    const pprShell = !form && request.method === 'GET' && !request.headers.get('x-pjax')
      ? readPprShellFor(pathname)
      : null;
    if (pprShell) {
      const nonce = mod.cspNonce?.(pathname) ? mintNonce() : '';
      const base = new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', ...pageHeaders(pathname, nonce) },
      });
      const head = hookCtx ? await mod.runResponseHooks(hookCtx, base) : base;
      const encoder = new TextEncoder();
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const enqueue = (chunk: string) => {
            try { controller.enqueue(encoder.encode(chunk)); } catch { /* client gone */ }
          };
          try {
            await streamPprShell(mod, pathname, pprShell, enqueue, (err) => {
              console.error(`rosetack(edge): ppr fill failed for ${pathname}`, err);
            });
          } finally {
            try { controller.close(); } catch { /* already closed */ }
            resolveDone();
          }
        },
      });
      return new Response(stream, { status: head.status, headers: head.headers });
    }
    if (!form && !broken.has(pathname) && !mod.isBuffered?.(pathname) && mod.canStream(pathname) && !mod.isNoJs(pathname) && !request.headers.get('x-pjax')) {
      const nonce = mod.cspNonce?.(pathname) ? mintNonce() : '';
      const streamed = new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', ...pageHeaders(pathname, nonce) }
      });
      const head = hookCtx ? await mod.runResponseHooks(hookCtx, streamed) : streamed;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const doc = mod.docAttrs(pathname);
          // The Response (and its status) is already created, so a failure after the stream starts can only be
          // reported in-band: renderPageStream returns >= 500 there and has written the error notice itself.
          let wrote = false;
          const enqueue = (chunk: string) => {
            controller.enqueue(encoder.encode(chunk));
            // Only a successful enqueue means bytes are out: a client that disconnected makes this throw,
            // and the catch below must not think the stream is still writable.
            wrote = true;
          };
          const errorMark = '<script>document.documentElement.dataset.renderError=\'1\';</script>';
          let status = 200;
          let threw = false;
          try {
            try {
              status = await mod.renderPageStream(
                pathname,
                enqueue,
                shellOpen(styles, doc.lang, doc.dir, !mod.shellOff?.(pathname)),
                clientScriptTag(clientFor(pathname), nonce)
              );
            } catch (err) {
              // An unexpected throw (not the reported failure): mark it in the stream ourselves.
              console.error(`rosetack(edge): streaming render failed for ${pathname}`, err);
              threw = true;
              enqueue(errorMark);
            }
            if (!threw && status >= 500) {
              console.error(`rosetack(edge): streaming render returned ${status} for ${pathname} (the Response status is already sent)`);
              // A fast failure holds the shell back (so the Node server can still send a real 500) - but this
              // Response's status is fixed already, and an empty 200 body would say nothing. Fill the stream
              // with a complete minimal error page instead. A late failure already wrote its own notice.
              if (!wrote) enqueue(streamErrorDocument(doc.lang, doc.dir));
            }
            // Close exactly once, and only after everything above settled.
            controller.close();
          } catch (err) {
            // The controller is unwritable (client gone) or a render throw escaped: error the stream once.
            console.error(`rosetack(edge): stream for ${pathname} aborted`, err);
            try { controller.error(err); } catch { /* already closed or errored */ }
          }
        }
      });
      return new Response(stream, { status: head.status, headers: head.headers });
    }
    const cookieHeader = request.headers.get('cookie') || '';
    const qs = searchParams.toString();
    // The render memo is shared across requests, so its key carries the negotiation
    // fingerprint too …
    const dims = hotVaryValues(pathname, (mod as any).hotVaryFor, (n) => request.headers.get(n)).join('\u0000');
    const memoHit = !form && (mod as any).isCachedRoute?.(pathname)
      ? (mod as any).peekRenderCache?.(pathname, cookieHeader, qs, dims)
      : null;
    const page = memoHit ?? ((mod as any).renderPageCached && !form
      ? await (mod as any).renderPageCached(pathname, cookieHeader, qs, dims)
      : await mod.renderPage(pathname, form));
    const nonce = mod.cspNonce?.(pathname) ? mintNonce() : '';
    // A page that called redirect() returns { redirect, status } with no html …
    if ((page as { redirect?: string }).redirect) {
      const target = (page as { redirect: string }).redirect;
      const loc = new URL(target, request.url);
      const safe = escapeHtml(target);
      const body = `<!DOCTYPE html><title>Redirecting</title><p>Redirecting to <a href="${safe}">${safe}</a>.</p>`;
      return new Response(body, { status: (page as { status?: number }).status ?? 302, headers: { 'content-type': 'text/html; charset=utf-8', location: loc.pathname + loc.search + loc.hash } });
    }
    let html = buildShell(page.html, page.state, clientFor(pathname), page.head, styles, page.csr !== false, page.lang, page.dir, nonce, page.shell !== false);
    if (request.headers.get('x-pjax')) html = pjaxFragment(html);
    // AR: cookies a middleware or page collected via $setCookie merge into the rendered
    // response.
    const bufferedHeaders = new Headers({ 'content-type': 'text/html; charset=utf-8', ...pageHeaders(pathname, nonce) });
    for (const c of (page as { setCookies?: string[] }).setCookies ?? []) bufferedHeaders.append('set-cookie', c);
    const buffered = new Response(html, {
      status: page.status ?? 200,
      headers: bufferedHeaders
    });
    return hookCtx ? mod.runResponseHooks(hookCtx, buffered) : buffered;
    });
  };
}

/** Escape text/attribute values embedded in an HTML response (redirect body). */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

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
