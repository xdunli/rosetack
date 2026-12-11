/**
 * Configurable request middleware for rosetack.config.js plugins. Every
 * factory returns the subset of the plugin contract it needs, so a project
 * opts in explicitly:
 *
 *   import { corsMiddleware, csrfMiddleware, rateLimitMiddleware } from 'rosetack/edge';
 *   export default [
 *     corsMiddleware({ origin: ['https://app.example'], credentials: true }),
 *     csrfMiddleware({ secret: process.env.CSRF_SECRET! }),
 *     rateLimitMiddleware({ window: 60, max: 120 }),
 *   ];
 *
 * Nothing here is installed by default. The framework's own origin guard and
 * per-route `limit` stay independent of these opt-in layers.
 */

export interface MiddlewareContext {
  request: Request;
  pathname?: string;
  state: Record<string, unknown>;
}

export interface MiddlewareHooks {
  name: string;
  /** Middleware only runs request hooks, so it declares exactly that capability. */
  capabilities: ['hooks:request'];
  onRequest?(ctx: MiddlewareContext): Response | void | Promise<Response | void>;
  onResponse?(ctx: MiddlewareContext, res: Response): Response | void | Promise<Response | void>;
}

const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

// --- shared helpers -----------------------------------------------------------

function appendVary(headers: Headers, name: string): void {
  const have = headers.get('vary');
  const parts = (have ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === name.toLowerCase())) parts.push(name);
  headers.set('vary', parts.join(', '));
}

function cloneWithHeaders(res: Response, patch: Record<string, string>, vary: string[] = [], append: Record<string, string[]> = {}): Response {
  const headers = new Headers(res.headers);
  // A list header such as set-cookie cannot survive a naive Headers copy.
  const cookies = res.headers.getSetCookie?.() ?? [];
  if (cookies.length) headers.delete('set-cookie');
  for (const [k, v] of Object.entries(patch)) headers.set(k, v);
  for (const name of vary) appendVary(headers, name);
  // The delete above only removed the merged value; each cookie goes back
  // before the caller's own cookies, or CORS/CSRF would drop the session.
  for (const c of cookies) headers.append('set-cookie', c);
  for (const [k, values] of Object.entries(append)) for (const v of values) headers.append(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** One cookie value from a Cookie header, decoded; '' when absent. */
export function cookieValue(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  return '';
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return base64url(new Uint8Array(signature));
}

/** Length-independent comparison over the ASCII token alphabet. */
function constantEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// --- CORS ---------------------------------------------------------------------

export interface CorsOptions {
  /** Allowed origins: exact strings, `*`, a RegExp, or a predicate. */
  origin: string | string[] | RegExp | ((origin: string) => boolean);
  methods?: string[];
  /** Lowercased header names; [] echoes the preflight's requested headers. */
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  credentials?: boolean;
  maxAge?: number;
}

const CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

function originAllowed(origin: string, rule: CorsOptions['origin']): boolean {
  if (typeof rule === 'string') return rule === '*' || rule === origin;
  if (Array.isArray(rule)) return rule.includes('*') || rule.includes(origin);
  if (rule instanceof RegExp) return rule.test(origin);
  return rule(origin);
}

/**
 * Cross-origin headers for real requests and complete OPTIONS preflights.
 * A disallowed origin gets no CORS headers on a real request (the browser
 * blocks it) and a 403 on a preflight (the request is never sent).
 */
export function corsMiddleware(options: CorsOptions): MiddlewareHooks {
  const methods = (options.methods ?? CORS_METHODS).map((m) => m.toUpperCase());
  const credentials = options.credentials === true;
  if (credentials && options.origin === '*') {
    throw new Error('rosetack: CORS with credentials needs an explicit origin list, not *');
  }
  const allowedHeaders = (options.allowedHeaders ?? []).map((h) => h.toLowerCase());

  const headersFor = (origin: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const wildcard = typeof options.origin === 'string' && options.origin === '*';
    out['access-control-allow-origin'] = wildcard && !credentials ? '*' : origin;
    if (credentials) out['access-control-allow-credentials'] = 'true';
    if (options.exposedHeaders?.length) out['access-control-expose-headers'] = options.exposedHeaders.join(', ');
    return out;
  };

  return {
    name: 'cors',
    capabilities: ['hooks:request'],
    onRequest(ctx) {
      const origin = ctx.request.headers.get('origin');
      if (!origin) return;
      const preflight = ctx.request.method === 'OPTIONS' && ctx.request.headers.get('access-control-request-method');
      if (!preflight) return;
      const allowed = originAllowed(origin, options.origin);
      const requestedMethod = (ctx.request.headers.get('access-control-request-method') || '').toUpperCase();
      const requestedHeaders = (ctx.request.headers.get('access-control-request-headers') || '')
        .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
      const methodOk = methods.includes(requestedMethod);
      const headersOk = allowedHeaders.length === 0 || requestedHeaders.every((h) => allowedHeaders.includes(h) || allowedHeaders.includes('*'));
      if (!allowed || !methodOk || !headersOk) {
        return new Response('CORS preflight refused', {
          status: 403,
          headers: { 'content-type': 'text/plain; charset=utf-8', vary: 'origin' },
        });
      }
      const headers: Record<string, string> = {
        ...headersFor(origin),
        'access-control-allow-methods': methods.join(', '),
        vary: 'origin, access-control-request-method, access-control-request-headers',
      };
      if (requestedHeaders.length) headers['access-control-allow-headers'] = allowedHeaders.length ? allowedHeaders.join(', ') : requestedHeaders.join(', ');
      if (options.maxAge !== undefined) headers['access-control-max-age'] = String(Math.max(0, Math.floor(options.maxAge)));
      return new Response(null, { status: 204, headers });
    },
    onResponse(ctx, res) {
      const origin = ctx.request.headers.get('origin');
      if (!origin || !originAllowed(origin, options.origin)) return;
      return cloneWithHeaders(res, headersFor(origin), ['origin']);
    },
  };
}

// --- CSRF token scheme ---------------------------------------------------------

export interface CsrfOptions {
  /** At least 16 random bytes, kept server-side. */
  secret: string;
  cookieName?: string;
  headerName?: string;
  /** A query/body parameter accepted when the header is absent. */
  paramName?: string;
  /** Bind the token to this cookie's value (a session id). */
  sessionCookie?: string;
  /** Token lifetime in seconds; default 1 hour. */
  tokenTtl?: number;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  cookiePath?: string;
  /** Requests to leave alone (webhooks, health checks, token-authenticated APIs). */
  exempt?: (request: Request) => boolean;
}

/**
 * A signed double-submit token: `expiry.nonce.HMAC(secret, expiry.nonce.binding)`.
 * The cookie and the header/parameter must be equal and the signature valid,
 * so a subdomain that can write cookies still cannot forge one.
 */
export async function csrfToken(secret: string, binding = '', ttlSeconds = 3600): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
  const nonce = randomNonce();
  const signature = await hmac(secret, `${expires}.${nonce}.${binding}`);
  return `${expires}.${nonce}.${signature}`;
}

export async function verifyCsrfToken(token: string, secret: string, binding = ''): Promise<boolean> {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return false;
  const [expires, nonce, signature] = parts as [string, string, string];
  const at = Number(expires);
  if (!Number.isFinite(at) || at < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmac(secret, `${expires}.${nonce}.${binding}`);
  return constantEqual(signature, expected);
}

/**
 * Validate state-changing requests against the signed token and keep the
 * token cookie fresh on safe requests. The cookie is intentionally readable by
 * client script (HttpOnly off): a fetch client echoes it in the header, while
 * a form can put the same value in its action URL's query under `paramName`
 * (the request body is never consumed by this middleware).
 */
export function csrfMiddleware(options: CsrfOptions): MiddlewareHooks {
  const {
    secret,
    cookieName = 'csrf',
    headerName = 'x-csrf-token',
    paramName = '_csrf',
    sessionCookie,
    tokenTtl = 3600,
    secure = false,
    sameSite = 'Lax',
    cookiePath = '/',
    exempt,
  } = options;
  if (!secret || secret.length < 16) throw new Error('rosetack: CSRF needs a secret of at least 16 characters');
  const bindingOf = (request: Request): string => (sessionCookie ? cookieValue(request, sessionCookie) : '');

  return {
    name: 'csrf',
    capabilities: ['hooks:request'],
    async onRequest(ctx) {
      const request = ctx.request;
      if (!UNSAFE_METHODS.includes(request.method.toUpperCase())) {
        const existing = cookieValue(request, cookieName);
        if (!existing || !(await verifyCsrfToken(existing, secret, bindingOf(request)))) {
          ctx.state.__rosetackCsrfToken = await csrfToken(secret, bindingOf(request), tokenTtl);
        }
        return;
      }
      if (exempt?.(request)) return;
      const cookie = cookieValue(request, cookieName);
      const provided = request.headers.get(headerName) || new URL(request.url).searchParams.get(paramName) || '';
      const valid = Boolean(cookie && provided)
        && constantEqual(cookie, provided)
        && (await verifyCsrfToken(cookie, secret, bindingOf(request)));
      if (valid) return;
      return new Response('CSRF token missing or invalid', {
        status: 403,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    },
    onResponse(ctx, res) {
      const token = ctx.state.__rosetackCsrfToken;
      if (typeof token !== 'string' || !token) return;
      const cookie = `${cookieName}=${encodeURIComponent(token)}; Path=${cookiePath}; Max-Age=${tokenTtl}; SameSite=${sameSite}${secure || sameSite === 'None' ? '; Secure' : ''}`;
      return cloneWithHeaders(res, {}, [], { 'set-cookie': [cookie] });
    },
  };
}

// --- Rate limiting -------------------------------------------------------------

export interface RateLimitOptions {
  /** Window length in seconds; default 60. */
  window?: number;
  /** Requests per window per key; default 60. */
  max?: number;
  /** Defaults to the first X-Forwarded-For hop, then the socket peer. */
  key?: (request: Request) => string | Promise<string>;
  skip?: (request: Request) => boolean;
  /** Response body for a refused request. */
  message?: string;
}

interface Bucket { count: number; resetAt: number }

/**
 * A fixed-window limiter as opt-in middleware. One instance owns one budget;
 * like the per-route limiter it is per process, so a multi-worker deploy has
 * one window per worker unless a shared store fronts it.
 */
export function rateLimitMiddleware(options: RateLimitOptions = {}): MiddlewareHooks {
  const windowSeconds = Math.max(1, Math.floor(options.window ?? 60));
  const max = Math.max(1, Math.floor(options.max ?? 60));
  const buckets = new Map<string, Bucket>();
  const MAX_BUCKETS = 10_000;
  let sweeper: ReturnType<typeof setInterval> | null = null;
  const sweep = () => {
    if (sweeper) return;
    sweeper = setInterval(() => {
      const now = Date.now();
      for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key);
    }, 60_000);
    (sweeper as unknown as { unref?: () => void }).unref?.();
  };
  const keyOf = async (request: Request): Promise<string> => {
    if (options.key) return String(await options.key(request));
    const forwarded = (request.headers.get('x-forwarded-for') || '').split(',')[0]!.trim();
    const peer = (request as unknown as { __rosetackPeer?: string }).__rosetackPeer || '';
    return forwarded || peer || 'unknown';
  };

  return {
    name: 'rate-limit',
    capabilities: ['hooks:request'],
    async onRequest(ctx) {
      const request = ctx.request;
      if (options.skip?.(request)) return;
      const key = await keyOf(request);
      const now = Date.now();
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        if (buckets.size >= MAX_BUCKETS) {
          for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
          if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value as string);
        }
        bucket = { count: 0, resetAt: now + windowSeconds * 1000 };
        buckets.set(key, bucket);
        sweep();
      }
      bucket.count++;
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      const remaining = Math.max(0, max - bucket.count);
      if (bucket.count <= max) return;
      return new Response(options.message ?? 'Too many requests', {
        status: 429,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'retry-after': String(retryAfter),
          'x-ratelimit-limit': String(max),
          'x-ratelimit-remaining': String(remaining),
          'x-ratelimit-reset': String(Math.ceil(bucket.resetAt / 1000)),
        },
      });
    },
  };
}
