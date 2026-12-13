/**
 * A tiny HTTP client for server code - the shape Go's `http.Client` gives you
 * without a dependency: a default timeout, bounded retries on transient
 * failures, concurrency limits, and a hook for tracing. Built on global fetch
 * so it works in Node, Bun, Deno and edge runtimes alike.
 *
 * Safety rules that are easy to get wrong:
 *  - only IDEMPOTENT methods are retried automatically (GET/HEAD/OPTIONS/
 *    PUT/DELETE). A POST may have side effects, so a retry could double-charge;
 *  - a body passed as a string/Buffer is snapshotted before a retry, because a
 *    Request body can be read only once;
 *  - timeout counts from the START of the whole call, not per attempt, so
 *    retries cannot stretch a 2s budget into 10s;
 *  - a cancelled caller (AbortSignal) ends every attempt at once.
 */
export interface HttpClientOptions {
  /** Total budget in ms across all attempts. Default 10_000. */
  timeout?: number;
  /** Extra attempts on 5xx / 429 / network errors. Default 2 (3 tries total). */
  retries?: number;
  /** Base backoff in ms; doubled per retry, capped. Default 200. */
  backoff?: number;
  /** Max simultaneous requests per client. 0 disables the limit. */
  concurrency?: number;
  /** Called once per attempt with method, URL, status/error and duration. */
  onAttempt?: (info: { method: string; url: string; status?: number; error?: string; ms: number; attempt: number }) => void;
}

export interface HttpRequestOptions extends Omit<RequestInit, 'signal'> {
  /** Per-request timeout override. */
  timeout?: number;
  /** Per-request retry override. */
  retries?: number;
  /** Caller cancellation. */
  signal?: AbortSignal;
}

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/** A non-2xx response, carrying the Response and its body (like Go's typed errors). */
export class HttpError extends Error {
  constructor(public readonly response: Response, public readonly body: string) {
    super(`http: ${response.status} ${response.statusText} ${response.url}`);
    this.name = 'HttpError';
  }
  get status(): number { return this.response.status; }
}

export class HttpClient {
  private readonly timeout: number;
  private readonly retries: number;
  private readonly backoff: number;
  private readonly onAttempt?: HttpClientOptions['onAttempt'];
  private active = 0;
  private queue: Array<() => void> = [];
  private readonly concurrency: number;

  constructor(opts: HttpClientOptions = {}) {
    this.timeout = Math.max(1, Math.floor(opts.timeout ?? 10_000));
    this.retries = Math.max(0, Math.floor(opts.retries ?? 2));
    this.backoff = Math.max(0, Math.floor(opts.backoff ?? 200));
    this.onAttempt = opts.onAttempt;
    this.concurrency = Math.max(0, Math.floor(opts.concurrency ?? 0));
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.concurrency) return fn();
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try { return await fn(); } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  async request(url: string, init: HttpRequestOptions = {}): Promise<Response> {
    const method = String(init.method ?? 'GET').toUpperCase();
    const totalMs = Math.max(1, Math.floor(init.timeout ?? this.timeout));
    const maxRetries = IDEMPOTENT.has(method) ? Math.max(0, Math.floor(init.retries ?? this.retries)) : 0;
    const deadline = Date.now() + totalMs;
    const caller = init.signal;
    // Snapshot a body so a retry can replay it. Headers are cloned too because
    // a caller may mutate the object after the first attempt.
    const body = init.body instanceof ArrayBuffer ? init.body.slice(0)
      : ArrayBuffer.isView(init.body) ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength).slice()
      : init.body;
    const headers = new Headers(init.headers);
    const { timeout: _t, retries: _r, signal: _s, ...rest } = init;

    return this.slot(async () => {
      let last: unknown;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (caller?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw last ?? new Error(`http: ${method} ${url} timed out after ${totalMs}ms`);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        const abort = (): void => controller.abort();
        caller?.addEventListener('abort', abort, { once: true });
        const started = Date.now();
        try {
          const response = await fetch(url, { ...rest, method, headers, body, signal: controller.signal });
          this.onAttempt?.({ method, url, status: response.status, ms: Date.now() - started, attempt: attempt + 1 });
          const retryable = response.status === 429 || response.status >= 500;
          if (!retryable || attempt === maxRetries) return response;
          last = new Error(`http: ${method} ${url} answered ${response.status}`);
        } catch (err) {
          this.onAttempt?.({ method, url, error: err instanceof Error ? err.message : String(err), ms: Date.now() - started, attempt: attempt + 1 });
          if (caller?.aborted) throw err;
          last = err;
          if (attempt === maxRetries) throw err;
        } finally {
          clearTimeout(timer);
          caller?.removeEventListener('abort', abort);
        }
        // Backoff cannot extend past the caller's total budget.
        const wait = Math.min(this.backoff * 2 ** attempt, Math.max(0, deadline - Date.now()));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      throw last ?? new Error(`http: ${method} ${url} failed`);
    });
  }

  /** Request and parse JSON, throwing HttpError on a non-2xx status. */
  async json<T = unknown>(url: string, init?: HttpRequestOptions): Promise<T> {
    const response = await this.request(url, init);
    if (!response.ok) throw new HttpError(response, await response.text());
    return (await response.json()) as T;
  }

  get(url: string, init?: HttpRequestOptions): Promise<Response> { return this.request(url, { ...init, method: 'GET' }); }
  post(url: string, init?: HttpRequestOptions): Promise<Response> { return this.request(url, { ...init, method: 'POST' }); }
  put(url: string, init?: HttpRequestOptions): Promise<Response> { return this.request(url, { ...init, method: 'PUT' }); }
  delete(url: string, init?: HttpRequestOptions): Promise<Response> { return this.request(url, { ...init, method: 'DELETE' }); }
}

/** One shared client for a process, matching the default Go transport. */
export const http = new HttpClient();
