/**
 * Same-request coalescing: one render per key.
 *
 * A cold cache under a burst (a launch, a crawler, a retry storm) used to run the
 * same render N times and throw N-1 results away. Every waiter here rides the
 * one in-flight promise, so the work happens once.
 *
 * The rules that keep it safe:
 *   - A failed render is NOT shared as success: every waiter sees the same
 *     rejection, and the entry is dropped immediately so the next request can
 *     try again.
 *   - A render that outlives `timeoutMs` is abandoned by its waiters (they take
 *     the caller's error path); the entry is dropped at once, so a later request
 *     starts a fresh render instead of joining a task that is already too slow.
 *     The bound is measured from the render's start, not from each waiter's
 *     join. The abandoned task keeps running, but its scope reports
 *     `wasAbandoned()` true: it must not write its result back into any cache.
 *   - A `generation` (the server's cache epoch/generation) is part of joining:
 *     a request that started after an invalidation never rides a render that
 *     started before it. The old task may still finish; its write-back is
 *     refused by the same generation check.
 *   - Nothing is cached here. Filling the real cache stays the caller's job,
 *     with its own epoch/generation checks.
 */
export interface CoalesceOptions {
  /** How long a waiter may ride one in-flight render before giving up (ms).
   *  `0` disables the bound (for fire-and-forget background revalidation). */
  timeoutMs?: number;
  /** Called once per waiter that rides an existing render. */
  onJoin?: (key: string) => void;
  /** Called once per waiter that gives up on a render past the timeout. */
  onTimeout?: (key: string) => void;
}

export interface CoalesceRunOptions {
  /** Joining is refused when the in-flight entry belongs to another generation. */
  generation?: string | number;
}

/** What the task is handed: its own key and whether it may still write back. */
export interface CoalesceScope {
  readonly key: string;
  readonly generation: string | number | undefined;
  /** True while this task still owns the slot (false after settlement). */
  isCurrent(): boolean;
  /**
   * True once the entry was abandoned (a timeout) or replaced by a newer
   * generation. A completed task that was not abandoned reports false.
   */
  wasAbandoned(): boolean;
}

export interface CoalesceStats {
  /** Renders this process actually started. */
  renders: number;
  /** Waiters that rode someone else's render. */
  coalesced: number;
  /** Waiters that gave up on a slow render. */
  timeouts: number;
  /** Renders that rejected. */
  failures: number;
  /** Entries currently in flight. */
  size: number;
}

export const DEFAULT_COALESCE_TIMEOUT_MS = 30_000;

/** The configured waiter bound: ROSETACK_COALESCE_TIMEOUT_MS (ms, 0 = unbounded). */
export function coalesceTimeout(raw: string | undefined = process.env.ROSETACK_COALESCE_TIMEOUT_MS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_COALESCE_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_COALESCE_TIMEOUT_MS;
  return Math.floor(n);
}

interface Inflight<T> {
  promise: Promise<T>;
  settled: boolean;
  abandoned: boolean;
  startedAt: number;
  generation: string | number | undefined;
}

export class KeyedInflight<T> {
  private readonly inflight = new Map<string, Inflight<T>>();
  readonly timeoutMs: number;
  private readonly onJoin?: (key: string) => void;
  private readonly onTimeout?: (key: string) => void;
  private joined = 0;
  private started = 0;
  private timedOut = 0;
  private failed = 0;

  constructor(opts: CoalesceOptions = {}) {
    const t = Number(opts.timeoutMs);
    // 0 = explicitly unbounded; anything else invalid falls back to the default.
    this.timeoutMs = t === 0 || (Number.isFinite(t) && t > 0) ? Math.floor(t) : DEFAULT_COALESCE_TIMEOUT_MS;
    this.onJoin = opts.onJoin;
    this.onTimeout = opts.onTimeout;
  }

  get renders(): number {
    return this.started;
  }

  get coalesced(): number {
    return this.joined;
  }

  get size(): number {
    return this.inflight.size;
  }

  stats(): CoalesceStats {
    return {
      renders: this.started,
      coalesced: this.joined,
      timeouts: this.timedOut,
      failures: this.failed,
      size: this.inflight.size,
    };
  }

  /**
   * Run `fn` once per key while it is in flight. Concurrent callers with the same
   * key get the same promise; a failure reaches all of them and clears the slot.
   */
  run(key: string, fn: (scope: CoalesceScope) => Promise<T> | T, opts: CoalesceRunOptions = {}): Promise<T> {
    return this.runWithOwner(key, fn, opts).promise;
  }

  /**
   * The same contract as `run`, but the caller is told whether it created the
   * in-flight task. A result that must stay private (a Set-Cookie, a nonce, a
   * live stream) is used by its owner only; a joining request renders its own.
   */
  runWithOwner(
    key: string,
    fn: (scope: CoalesceScope) => Promise<T> | T,
    opts: CoalesceRunOptions = {},
  ): { owner: boolean; promise: Promise<T>; scope: CoalesceScope } {
    const existing = this.inflight.get(key);
    if (existing && !existing.abandoned && (opts.generation === undefined || existing.generation === opts.generation)) {
      this.joined++;
      this.onJoin?.(key);
      return { owner: false, promise: this.ride(key, existing), scope: this.scopeOf(key, existing) };
    }
    this.started++;
    const entry: Inflight<T> = {
      promise: Promise.resolve(undefined as T),
      settled: false,
      abandoned: false,
      startedAt: Date.now(),
      generation: opts.generation,
    };
    // Publish the entry BEFORE the task runs, so a re-entrant same-key call joins
    // rather than starting a second render.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    entry.promise = (async () => {
      await gate;
      try {
        return await fn(this.scopeOf(key, entry));
      } catch (err) {
        this.failed++;
        throw err;
      } finally {
        entry.settled = true;
        // Only the current entry may be cleared: a newer generation that replaced
        // this one owns the slot now.
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, entry);
    open();
    return { owner: true, promise: this.ride(key, entry), scope: this.scopeOf(key, entry) };
  }

  private scopeOf(key: string, entry: Inflight<T>): CoalesceScope {
    return {
      key,
      generation: entry.generation,
      isCurrent: () => !entry.settled && this.inflight.get(key) === entry,
      wasAbandoned: () => entry.abandoned,
    };
  }

  private ride(key: string, entry: Inflight<T>): Promise<T> {
    if (entry.settled) return entry.promise;
    if (this.timeoutMs === 0) return entry.promise;
    // The bound belongs to the render, not to each waiter: a request that joins
    // late waits only the remaining budget.
    const remaining = () => this.timeoutMs - (Date.now() - entry.startedAt);
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const giveUp = () => {
        if (done) return;
        done = true;
        clearTimeout(timer!);
        this.timedOut++;
        // Clear the entry AT ONCE: a request arriving after the deadline starts a
        // fresh render instead of joining a task that already failed its budget.
        entry.abandoned = true;
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
        this.onTimeout?.(key);
        reject(Object.assign(
          new Error(`render for ${key} timed out after ${this.timeoutMs}ms`),
          { code: 'ROSETACK_COALESCE_TIMEOUT' },
        ));
      };
      const left = remaining();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (left <= 0) {
        // Already past the budget: do not even arm a timer.
        queueMicrotask(giveUp);
      } else {
        // NOT unref'd: while a waiter is pending, this timer is the work that
        // keeps the process alive. An unref'd timer let an idle server (and a
        // test) report "unsettled top-level await" instead of timing out.
        timer = setTimeout(giveUp, left);
      }
      entry.promise.then(
        (value) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}

/** Is this error the timeout the registry raises for its waiters? */
export function isCoalesceTimeout(err: unknown): boolean {
  return !!err && (err as { code?: unknown }).code === 'ROSETACK_COALESCE_TIMEOUT';
}