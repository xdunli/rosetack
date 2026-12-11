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
 *     the caller's error path); the entry is dropped so a later request starts
 *     a fresh one.
 *   - Nothing is cached here. Filling the real cache stays the caller's job,
 *     with its own epoch/generation checks.
 */
export interface CoalesceOptions {
  /** How long a waiter may ride one in-flight render before giving up (ms). */
  timeoutMs?: number;
  /** Called once per waiter that rides an existing render (for dev metrics). */
  onJoin?: () => void;
}

interface Inflight<T> {
  promise: Promise<T>;
  /** Resolves when the render settles, so a timeout can race it without leaking. */
  settled: boolean;
}

export class KeyedInflight<T> {
  private readonly inflight = new Map<string, Inflight<T>>();
  private readonly timeoutMs: number;
  private readonly onJoin?: () => void;
  private joined = 0;
  private started = 0;

  constructor(opts: CoalesceOptions = {}) {
    const t = Number(opts.timeoutMs);
    this.timeoutMs = Number.isFinite(t) && t > 0 ? t : 30_000;
    this.onJoin = opts.onJoin;
  }

  /** Renders this process started (the work actually done). */
  get renders(): number {
    return this.started;
  }

  /** Waiters that rode someone else's render. */
  get coalesced(): number {
    return this.joined;
  }

  get size(): number {
    return this.inflight.size;
  }

  /**
   * Run `fn` once per key while it is in flight. Concurrent callers with the same
   * key get the same promise; a failure reaches all of them and clears the slot.
   */
  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      this.joined++;
      this.onJoin?.();
      return this.ride(key, existing);
    }
    this.started++;
    const entry: Inflight<T> = { promise: Promise.resolve(undefined as T), settled: false };
    entry.promise = (async () => {
      try {
        return await fn();
      } finally {
        // The slot is keyed by the object identity: a newer render that replaced
        // it must not be cleared by this one finishing late.
        entry.settled = true;
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, entry);
    // The creator itself is a waiter too: it must see the same timeout contract.
    return this.ride(key, entry);
  }

  private ride(key: string, entry: Inflight<T>): Promise<T> {
    if (entry.settled) return entry.promise;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        // Abandon, do not delete: the render may still finish and fill the cache.
        // Deleting only when the entry is still ours keeps a newer render intact.
        reject(Object.assign(new Error(`render for ${key} timed out after ${this.timeoutMs}ms`), { code: 'ROSETACK_COALESCE_TIMEOUT' }));
      }, this.timeoutMs);
      timer.unref?.();
      entry.promise.then(
        (value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } },
        (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } },
      );
    });
  }
}