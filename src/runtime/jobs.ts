/**
 * Background jobs: a process-wide scheduler for intervals, cron expressions
 * and one-shot delays. Dependency-free so it runs unchanged in a Node server,
 * an edge worker, or a desktop shell.
 *
 * The design is deliberately conservative:
 *   - a named job can only be registered once (a duplicate is a no-op, not a
 *     second callback firing twice a minute);
 *   - callbacks never overlap: a slow run cannot stack another run on top of
 *     itself, which is how a polling job turns into a self-inflicted stampede;
 *   - a throw is counted, reported once, and does NOT cancel the schedule -
 *     a transient upstream failure must not silently stop a job forever;
 *   - start() is idempotent and stop() waits for an in-flight callback, so a
 *     graceful shutdown does not tear the process out from under a write.
 */
export type JobFn = () => void | Promise<void> | boolean | Promise<boolean>;

export interface JobOptions {
  every?: number;
  cron?: string;
  once?: number;
  onError?: (err: unknown) => void;
}

export interface JobStatus {
  name: string;
  kind: 'every' | 'cron' | 'once';
  running: boolean;
  runs: number;
  errors: number;
  lastRun?: number;
  lastError?: string;
}

interface JobRecord extends JobRecordStatus {
  fn: JobFn;
  everyMs?: number;
  expression?: string;
  due?: number;
  timer?: ReturnType<typeof setTimeout>;
  onError?: (err: unknown) => void;
  stopped: boolean;
}

interface JobRecordStatus {
  name: string;
  kind: 'every' | 'cron' | 'once';
  running: boolean;
  runs: number;
  errors: number;
  lastRun?: number;
  lastError?: string;
}

/** Match one cron field against a value. Supports `*`, lists, ranges and `/n` steps. */
export function cronFieldMatches(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    const step = part.split('/');
    const base = step[0]!;
    const stride = step.length > 1 ? Number(step[1]) : 1;
    if (!Number.isFinite(stride) || stride <= 0) continue;
    let lo = min;
    let hi = max;
    if (base !== '*') {
      const range = base.split('-');
      if (range.length > 1) {
        lo = Number(range[0]);
        hi = Number(range[1]);
      } else lo = hi = Number(base);
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    if (value >= lo && value <= hi && (value - lo) % stride === 0) return true;
  }
  return false;
}

export function cronIsValid(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  return parts.length === 5 && parts.every((p) => /^[\d*,\-/]+$/.test(p));
}

/** A five-field cron: minute hour day-of-month month day-of-week. */
export function cronMatches(expression: string, at: Date): boolean {
  const [mi, hr, dom, mon, dow] = expression.trim().split(/\s+/) as string[];
  return cronFieldMatches(dom!, at.getDate(), 1, 31)
    && cronFieldMatches(mon!, at.getMonth() + 1, 1, 12)
    && (cronFieldMatches(dow!, at.getDay(), 0, 6) || (at.getDay() === 0 && cronFieldMatches(dow!, 7, 0, 7)))
    && cronFieldMatches(mi!, at.getMinutes(), 0, 59)
    && cronFieldMatches(hr!, at.getHours(), 0, 23);
}

/** Milliseconds from `from` to the next cron minute, capped to one hour ahead. */
export function msUntilCron(expression: string, from: number): number {
  // A cron fires at most once per minute, so look only at minute boundaries.
  // Scanning from `from + 1s` used to match the CURRENT minute and re-fire the
  // job every second until the minute rolled over.
  const start = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let t = start; t <= start + 3_660_000; t += 60_000) {
    if (cronMatches(expression, new Date(t))) return Math.max(0, t - from);
  }
  return 60_000;
}

export class JobScheduler {
  private jobs = new Map<string, JobRecord>();
  private started = false;
  private warned = new Set<string>();
  /** Injectable clock for deterministic tests; defaults to the wall clock. */
  now: () => Date = () => new Date();

  register(name: string, fn: JobFn, opts: JobOptions = {}): boolean {
    if (this.jobs.has(name) || !name || typeof fn !== 'function') return false;
    const spec = opts.every !== undefined ? 'every'
      : opts.cron !== undefined ? 'cron'
      : opts.once !== undefined ? 'once' : '';
    if (!spec) return false;
    const rec: JobRecord = {
      name, fn, kind: spec, running: false, stopped: false,
      runs: 0, errors: 0, onError: opts.onError,
    } as JobRecord;
    if (spec === 'every') {
      const ms = Number(opts.every) * 1000;
      if (!Number.isFinite(ms) || ms <= 0) return false;
      rec.everyMs = ms;
    } else if (spec === 'cron') {
      if (!cronIsValid(String(opts.cron))) return false;
      rec.expression = String(opts.cron);
    } else {
      const due = Number(opts.once) * 1000;
      if (!Number.isFinite(due) || due < 0) return false;
      rec.due = Date.now() + due;
    }
    this.jobs.set(name, rec);
    if (this.started) this.arm(rec);
    return true;
  }

  every(name: string, seconds: number, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { every: seconds, onError });
  }

  cron(name: string, expression: string, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { cron: expression, onError });
  }

  once(name: string, delaySeconds: number, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { once: delaySeconds, onError });
  }

  /** Idempotent. Call at server boot. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const rec of this.jobs.values()) {
      rec.stopped = false;
      this.arm(rec);
    }
  }

  /** Stop all jobs and wait for in-flight callbacks to settle. */
  async stop(): Promise<void> {
    this.started = false;
    const pending: Promise<void>[] = [];
    for (const rec of this.jobs.values()) {
      rec.stopped = true;
      if (rec.timer !== undefined) {
        clearTimeout(rec.timer);
        rec.timer = undefined;
      }
      if (rec.running) {
        pending.push(new Promise<void>((resolve) => {
          const wait = (): void => { if (rec.running) setTimeout(wait, 5); else resolve(); };
          wait();
        }));
      }
    }
    await Promise.all(pending);
  }

  cancel(name: string): void {
    const rec = this.jobs.get(name);
    if (!rec) return;
    rec.stopped = true;
    if (rec.timer !== undefined) {
      clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    this.jobs.delete(name);
  }

  cancelAll(): void {
    for (const name of [...this.jobs.keys()]) this.cancel(name);
  }

  status(): JobStatus[] {
    return [...this.jobs.values()].map((r) => ({
      name: r.name, kind: r.kind, running: r.running, runs: r.runs,
      errors: r.errors, lastRun: r.lastRun, lastError: r.lastError,
    }));
  }

  private arm(rec: JobRecord): void {
    if (rec.stopped || rec.timer !== undefined) return;
    let delay: number;
    if (rec.kind === 'every') delay = rec.everyMs!;
    else if (rec.kind === 'once') delay = Math.max(0, rec.due! - Date.now());
    else delay = msUntilCron(rec.expression!, Date.now());
    if (!Number.isFinite(delay) || delay < 0) return;
    rec.timer = setTimeout(() => {
      rec.timer = undefined;
      // A cron timer is a WAKEUP, not a permission to run. A busy event loop
      // can deliver it late, and msUntilCron's safety fallback can wake on a
      // non-matching minute; both must re-check before running the callback.
      if (rec.kind === 'cron' && !cronMatches(rec.expression!, this.now())) {
        if (!rec.stopped) this.arm(rec);
        return;
      }
      void this.fire(rec);
      if (rec.kind !== 'once' && !rec.stopped) this.arm(rec);
    }, Math.min(delay, 2 ** 31 - 1));
  }

  private async fire(rec: JobRecord): Promise<void> {
    if (rec.stopped || rec.running) return; // overlap guard
    rec.running = true;
    rec.runs++;
    rec.lastRun = Date.now();
    try {
      const result = await rec.fn();
      if (result === false) rec.stopped = true; // a job can ask to stop itself
    } catch (err) {
      rec.errors++;
      rec.lastError = err instanceof Error ? err.message : String(err);
      if (rec.onError) {
        try { rec.onError(err); } catch { /* an error hook cannot break the scheduler */ }
      } else if (!this.warned.has(rec.name)) {
        this.warned.add(rec.name);
        console.error('rosetack: job ' + rec.name + ' failed: ' + rec.lastError);
      }
    } finally {
      rec.running = false;
      if (rec.kind === 'once') this.jobs.delete(rec.name);
    }
  }
}

export const jobs = new JobScheduler();

/** Install the scheduler on globalThis so generated page modules can register jobs
 *  without importing a server-only path. Idempotent. */
export function installJobs(): void {
  const g = globalThis as unknown as { __rosetackJobs?: JobScheduler };
  g.__rosetackJobs = jobs;
}
