/**
 * Opt-in fixed-window rate limits for page actions and api handlers.
 *
 * A route declares `export const limit = { window: 60, max: 20 }`; the build
 * emits it into `routeLimits` on the server module. Every server (dev, preview,
 * serve, prod.mjs, edge) calls `checkLimit` before dispatching a write, so the
 * budget is spent in one place and the answer is the same everywhere.
 *
 * Semantics, stated once:
 *   - per process: two workers have two budgets. Cross-process budgets need an
 *     external store (Redis); this module deliberately keeps zero dependencies.
 *   - per caller address: the socket peer, or the first X-Forwarded-For hop when
 *     a proxy fronted the server (the same address the access log shows).
 *   - fixed window: the counter resets `window` seconds after the first request
 *     of the window, not on a sliding basis. Cheap, predictable, and enough to
 *     stop a form being hammered.
 */

export interface RouteLimit {
  pattern: string;
  window: number;
  max: number;
}

export interface LimitVerdict {
  /** seconds until the window resets - the value of Retry-After */
  retryAfter: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
// A public form under attack can mint one key per source address; the map must
// not grow without bound. Old windows are swept on a timer and on pressure.
const MAX_BUCKETS = 10_000;
let sweeper: ReturnType<typeof setInterval> | null = null;

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key);
  }, 60_000);
  // Never hold the process open for a counter.
  (sweeper as { unref?: () => void }).unref?.();
}

/** The caller's address, as the access log sees it. */
export function clientIp(headers: Record<string, unknown>, peer?: string | null): string {
  const forwarded = headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : String(forwarded ?? '')).split(',')[0]!.trim();
  return first || peer || 'unknown';
}

/**
 * Spend one unit of `pathname`'s budget. Returns null when the request may
 * proceed, or the Retry-After seconds once the window is exhausted.
 * `routes`/`matchRoute` come from the generated server module.
 */
export function checkLimit(
  routes: RouteLimit[] | undefined,
  matchRoute: ((pattern: string, pathname: string) => boolean) | undefined,
  pathname: string,
  ip: string,
): LimitVerdict | null {
  if (!routes || routes.length === 0 || typeof matchRoute !== 'function') return null;
  let rule: RouteLimit | undefined;
  for (const candidate of routes) {
    if (matchRoute(candidate.pattern, pathname)) { rule = candidate; break; }
  }
  if (!rule) return null;
  startSweeper();
  const now = Date.now();
  const key = `${rule.pattern}\0${ip}`;
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
      if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value as string);
    }
    bucket = { count: 0, resetAt: now + rule.window * 1000 };
    buckets.set(key, bucket);
  }
  bucket.count++;
  if (bucket.count <= rule.max) return null;
  return { retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
}

/** Test seam: forget every window. */
export function resetLimits(): void {
  buckets.clear();
}
