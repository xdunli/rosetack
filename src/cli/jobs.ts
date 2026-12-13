/**
 * Durable background jobs: the queue, the worker and the cron leases behind
 * `$job` / `$dispatch` / `$cron`.
 *
 * The store is deliberately tiny and boring, because the hard part is not the
 * schema - it is the guarantees:
 *   - dispatch persists the job BEFORE it returns an id, so a crash right after
 *     an action responds cannot lose the work;
 *   - a claim is one conditional UPDATE, so two workers (or two processes on
 *     the same SQLite file) can never run the same row;
 *   - a failed run is rescheduled with exponential backoff and becomes `dead`
 *     only after the last attempt - never silently dropped;
 *   - a timed-out run is aborted through its signal and still counted as a
 *     failed attempt, so a hung promise cannot hold a slot forever;
 *   - shutdown stops claiming first, then waits for in-flight work, bounded by
 *     a deadline.
 *
 * The memory store mirrors the SQLite store's contract (claim fencing lives in
 * both); the queue's transitions are tested against memory and its multi-worker
 * claim/durability against SQLite.
 */
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { cronFieldMatches, cronIsValid } from '../runtime/jobs.ts';
import { onShutdown } from './shutdown.ts';
import { tokenEqual } from './validator.ts';

/* ------------------------------------------------------------------ types */

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'dead';

export interface JobContext {
  /** The queue row id (the same id `$dispatch` returned). */
  id: string;
  name: string;
  /** 1-based attempt number of this run. */
  attempt: number;
  maxAttempts: number;
  /** Aborted when the run exceeds its timeout or the queue drains. */
  signal: AbortSignal;
}

export type JobBackoff = number | ((attempt: number) => number);

export interface JobDefinition {
  run: (payload: unknown, ctx: JobContext) => unknown;
  /** Extra attempts after the first one (default 0). */
  retries?: number;
  /** Base delay in ms (exponential per attempt) or a function of the attempt. */
  backoff?: JobBackoff;
  /** Per-run deadline in ms. */
  timeout?: number;
}

export interface JobRow {
  id: string;
  name: string;
  payload: string | null;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  timeout_ms: number | null;
  run_at: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  claimed_by: string | null;
  claimed_at: number | null;
  last_error: string | null;
}

export interface CronRow {
  expression: string;
  next_run: number;
  locked_until: number | null;
  locked_by: string | null;
  last_run: number | null;
  last_status: string | null;
  last_error: string | null;
  runs: number;
  errors: number;
}

export interface JobStats {
  queued: number;
  running: number;
  succeeded: number;
  dead: number;
  total: number;
  /** Age of the oldest ready job in ms, null when nothing waits. */
  oldestQueuedMs: number | null;
}

export interface JobSummary {
  id: string;
  name: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  runAt: number;
  startedAt?: number;
  finishedAt?: number;
  lastError?: string;
}

export interface CronSummary {
  expression: string;
  nextRun: number;
  lastRun?: number;
  lastStatus?: string;
  lastError?: string;
  runs: number;
  errors: number;
}

export interface JobsSnapshot {
  worker: string;
  draining: boolean;
  config: { driver: 'sqlite' | 'memory'; concurrency: number; pollMs: number; timeout: number };
  stats: JobStats;
  recent: JobSummary[];
  crons: CronSummary[];
}

export interface EnqueueInput {
  name: string;
  payload?: unknown;
  maxAttempts?: number;
  timeoutMs?: number | null;
  runAt?: number;
}

/* ------------------------------------------------------------------ store */

export interface JobStore {
  readonly kind: 'sqlite' | 'memory';
  enqueue(input: EnqueueInput, now: number, id: string): JobRow;
  claim(worker: string, now: number, names: string[]): JobRow | null;
  /** Complete a run only if THIS worker still owns the row (claim fencing). */
  complete(id: string, worker: string, now: number): boolean;
  /** Put a claimed row back untouched (the definition vanished, not the work). */
  release(id: string, worker: string): void;
  retry(id: string, worker: string, runAt: number, error: string): boolean;
  dead(id: string, worker: string, error: string, now: number): boolean;
  recover(now: number, staleMs: number): number;
  /** Requeue a DEAD row for another run (an operator fixed the cause). */
  requeue(id: string, now: number): boolean;
  stats(now: number): JobStats;
  recent(limit: number): JobRow[];
  registerCron(expression: string, nextRun: number): void;
  cronClaim(expression: string, worker: string, now: number, lockMs: number): CronRow | null;
  cronDone(expression: string, worker: string, nextRun: number, now: number, ok: boolean, error?: string): boolean;
  cronRelease(expression: string, worker: string): void;
  crons(): CronRow[];
  close(): void;
}

function emptyRow(input: EnqueueInput, now: number, id: string): JobRow {
  return {
    id,
    name: input.name,
    payload: input.payload === undefined ? null : JSON.stringify(input.payload),
    status: 'queued',
    attempts: 0,
    max_attempts: Math.max(1, Math.floor(input.maxAttempts ?? 1)),
    timeout_ms: input.timeoutMs ?? null,
    run_at: input.runAt ?? now,
    created_at: now,
    started_at: null,
    finished_at: null,
    claimed_by: null,
    claimed_at: null,
    last_error: null,
  };
}

/** Shared shape checks: a row is only ever mutated by the store that owns it. */
function claimRow(row: JobRow, worker: string, now: number): JobRow {
  row.status = 'running';
  row.claimed_by = worker;
  row.claimed_at = now;
  row.started_at = now;
  row.attempts += 1;
  return row;
}

export class MemoryJobStore implements JobStore {
  readonly kind = 'memory' as const;
  private rows = new Map<string, JobRow>();
  private cronRows = new Map<string, CronRow>();

  enqueue(input: EnqueueInput, now: number, id: string): JobRow {
    const row = emptyRow(input, now, id);
    this.rows.set(id, row);
    return row;
  }

  claim(_worker: string, now: number, names: string[]): JobRow | null {
    const known = new Set(names);
    let best: JobRow | null = null;
    for (const row of this.rows.values()) {
      if (row.status !== 'queued' || row.run_at > now || !known.has(row.name)) continue;
      if (!best || row.run_at < best.run_at
        || (row.run_at === best.run_at && row.created_at < best.created_at)
        || (row.run_at === best.run_at && row.created_at === best.created_at && row.id < best.id)) best = row;
    }
    return best ? claimRow(best, _worker, now) : null;
  }

  complete(id: string, worker: string, now: number): boolean {
    const row = this.rows.get(id);
    if (!row || row.status !== 'running' || row.claimed_by !== worker) return false;
    row.status = 'succeeded';
    row.finished_at = now;
    row.last_error = null;
    return true;
  }

  release(id: string, worker: string): void {
    const row = this.rows.get(id);
    if (!row || row.status !== 'running' || row.claimed_by !== worker) return;
    row.status = 'queued';
    row.claimed_by = null;
    row.claimed_at = null;
    row.started_at = null;
    if (row.attempts > 0) row.attempts -= 1;
  }

  retry(id: string, worker: string, runAt: number, error: string): boolean {
    const row = this.rows.get(id);
    if (!row || row.status !== 'running' || row.claimed_by !== worker) return false;
    row.status = 'queued';
    row.run_at = runAt;
    row.last_error = error;
    row.claimed_by = null;
    row.claimed_at = null;
    return true;
  }

  dead(id: string, worker: string, error: string, now: number): boolean {
    const row = this.rows.get(id);
    if (!row || row.status !== 'running' || row.claimed_by !== worker) return false;
    row.status = 'dead';
    row.finished_at = now;
    row.last_error = error;
    return true;
  }

  recover(now: number, staleMs: number): number {
    const cutoff = now - staleMs;
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.status === 'running' && (row.claimed_at ?? 0) < cutoff) {
        row.status = 'queued';
        row.claimed_by = null;
        row.claimed_at = null;
        n++;
      }
    }
    return n;
  }

  requeue(id: string, now: number): boolean {
    const row = this.rows.get(id);
    if (!row || row.status !== 'dead') return false;
    row.status = 'queued';
    row.attempts = 0;
    row.run_at = now;
    row.started_at = null;
    row.finished_at = null;
    row.claimed_by = null;
    row.claimed_at = null;
    row.last_error = null;
    return true;
  }

  stats(now: number): JobStats {
    const out: JobStats = { queued: 0, running: 0, succeeded: 0, dead: 0, total: this.rows.size, oldestQueuedMs: null };
    let oldest: number | null = null;
    for (const row of this.rows.values()) {
      out[row.status]++;
      if (row.status === 'queued' && (oldest === null || row.run_at < oldest)) oldest = row.run_at;
    }
    if (oldest !== null) out.oldestQueuedMs = Math.max(0, now - oldest);
    return out;
  }

  recent(limit: number): JobRow[] {
    return [...this.rows.values()]
      .sort((a, b) => (b.finished_at ?? b.started_at ?? b.created_at) - (a.finished_at ?? a.started_at ?? a.created_at))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  registerCron(expression: string, nextRun: number): void {
    if (!this.cronRows.has(expression)) {
      this.cronRows.set(expression, {
        expression, next_run: nextRun, locked_until: null, locked_by: null,
        last_run: null, last_status: null, last_error: null, runs: 0, errors: 0,
      });
    }
  }

  cronClaim(expression: string, worker: string, now: number, lockMs: number): CronRow | null {
    const row = this.cronRows.get(expression);
    if (!row || row.next_run > now) return null;
    if (row.locked_until !== null && row.locked_until >= now) return null;
    row.locked_until = now + lockMs;
    row.locked_by = worker;
    return { ...row };
  }

  cronDone(expression: string, worker: string, nextRun: number, now: number, ok: boolean, error?: string): boolean {
    const row = this.cronRows.get(expression);
    if (!row || row.locked_by !== worker) return false;
    row.next_run = nextRun;
    row.locked_until = null;
    row.locked_by = null;
    row.last_run = now;
    row.last_status = ok ? 'ok' : 'error';
    row.last_error = ok ? null : (error ?? 'error');
    row.runs += 1;
    if (!ok) row.errors += 1;
    return true;
  }

  cronRelease(expression: string, worker: string): void {
    const row = this.cronRows.get(expression);
    if (!row || row.locked_by !== worker) return;
    row.locked_until = null;
    row.locked_by = null;
  }

  crons(): CronRow[] {
    return [...this.cronRows.values()].sort((a, b) => a.expression.localeCompare(b.expression)).map((r) => ({ ...r }));
  }

  close(): void { /* nothing to release */ }
}

/* SQLite ------------------------------------------------------------------ */

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

type DatabaseSyncCtor = new (file: string) => SqliteDatabase;

function loadDatabaseSync(): DatabaseSyncCtor {
  const proc = typeof process !== 'undefined'
    ? (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    : undefined;
  if (!proc?.getBuiltinModule) throw new Error('process.getBuiltinModule is not available (needs Node 22.3+)');
  const mod = proc.getBuiltinModule('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor } | undefined;
  if (!mod?.DatabaseSync) throw new Error('node:sqlite has no DatabaseSync export (needs Node 22.5+)');
  return mod.DatabaseSync;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS _rosetack_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  timeout_ms INTEGER,
  run_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  claimed_by TEXT,
  claimed_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS _rosetack_jobs_ready ON _rosetack_jobs(status, run_at);
CREATE TABLE IF NOT EXISTS _rosetack_job_crons (
  expression TEXT PRIMARY KEY,
  next_run INTEGER NOT NULL,
  locked_until INTEGER,
  locked_by TEXT,
  last_run INTEGER,
  last_status TEXT,
  last_error TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0
);
`;

/** A file-backed store on Node's own SQLite; every claim is one conditional UPDATE. */
export class SqliteJobStore implements JobStore {
  readonly kind = 'sqlite' as const;
  private readonly db: SqliteDatabase;
  private readonly cache = new Map<string, SqliteStatement>();

  private constructor(db: SqliteDatabase) {
    this.db = db;
  }

  /** Open (or create) the queue file. `:memory:` is accepted for tests. */
  static open(file: string): SqliteJobStore {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const DatabaseSync = loadDatabaseSync();
    const db = new DatabaseSync(file);
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* older SQLite: immediate SQLITE_BUSY */ }
    if (file !== ':memory:') {
      try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* a filesystem without WAL still runs */ }
    }
    try { db.exec('PRAGMA synchronous = NORMAL'); } catch { /* default is fine */ }
    db.exec(SCHEMA);
    return new SqliteJobStore(db);
  }

  private stmt(sql: string): SqliteStatement {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }

  enqueue(input: EnqueueInput, now: number, id: string): JobRow {
    const row = emptyRow(input, now, id);
    this.stmt(`INSERT INTO _rosetack_jobs
      (id, name, payload, status, attempts, max_attempts, timeout_ms, run_at, created_at)
      VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?)`)
      .run(row.id, row.name, row.payload, row.max_attempts, row.timeout_ms, row.run_at, row.created_at);
    return row;
  }

  claim(worker: string, now: number, names: string[]): JobRow | null {
    // The IN list is chunked: SQLite binds at most ~999 parameters.
    for (let at = 0; at < names.length; at += 400) {
      const chunk = names.slice(at, at + 400);
      const marks = chunk.map(() => '?').join(',');
      const found = this.stmt(`SELECT id FROM _rosetack_jobs
        WHERE status = 'queued' AND run_at <= ? AND name IN (${marks})
        ORDER BY run_at ASC, created_at ASC, id ASC LIMIT 1`).get(now, ...chunk) as { id?: string } | undefined;
      const id = found?.id;
      if (!id) continue;
      const changed = this.stmt(`UPDATE _rosetack_jobs
        SET status = 'running', claimed_by = ?, claimed_at = ?, started_at = ?, attempts = attempts + 1
        WHERE id = ? AND status = 'queued'`).run(worker, now, now, id);
      if (Number(changed.changes) !== 1) continue; // another worker won this row
      return this.row(id);
    }
    return null;
  }

  private row(id: string): JobRow | null {
    const row = this.stmt('SELECT * FROM _rosetack_jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ?? null;
  }

  complete(id: string, worker: string, now: number): boolean {
    const changed = this.stmt(`UPDATE _rosetack_jobs SET status = 'succeeded', finished_at = ?, last_error = NULL
      WHERE id = ? AND status = 'running' AND claimed_by = ?`).run(now, id, worker);
    return Number(changed.changes) === 1;
  }

  release(id: string, worker: string): void {
    this.stmt(`UPDATE _rosetack_jobs SET status = 'queued', claimed_by = NULL, claimed_at = NULL, started_at = NULL,
      attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END
      WHERE id = ? AND status = 'running' AND claimed_by = ?`).run(id, worker);
  }

  retry(id: string, worker: string, runAt: number, error: string): boolean {
    const changed = this.stmt(`UPDATE _rosetack_jobs SET status = 'queued', run_at = ?, last_error = ?, claimed_by = NULL, claimed_at = NULL
      WHERE id = ? AND status = 'running' AND claimed_by = ?`).run(runAt, error, id, worker);
    return Number(changed.changes) === 1;
  }

  dead(id: string, worker: string, error: string, now: number): boolean {
    const changed = this.stmt(`UPDATE _rosetack_jobs SET status = 'dead', finished_at = ?, last_error = ?
      WHERE id = ? AND status = 'running' AND claimed_by = ?`).run(now, error, id, worker);
    return Number(changed.changes) === 1;
  }

  recover(now: number, staleMs: number): number {
    const changed = this.stmt(`UPDATE _rosetack_jobs SET status = 'queued', claimed_by = NULL, claimed_at = NULL, run_at = ?
      WHERE status = 'running' AND claimed_at < ?`).run(now, now - staleMs);
    return Number(changed.changes);
  }

  requeue(id: string, now: number): boolean {
    const changed = this.stmt(`UPDATE _rosetack_jobs SET status = 'queued', attempts = 0, run_at = ?,
      started_at = NULL, finished_at = NULL, claimed_by = NULL, claimed_at = NULL, last_error = NULL
      WHERE id = ? AND status = 'dead'`).run(now, id);
    return Number(changed.changes) > 0;
  }

  stats(now: number): JobStats {
    const out: JobStats = { queued: 0, running: 0, succeeded: 0, dead: 0, total: 0, oldestQueuedMs: null };
    const rows = this.stmt('SELECT status, COUNT(*) AS n FROM _rosetack_jobs GROUP BY status').all() as Array<{ status: JobStatus; n: number }>;
    for (const row of rows) {
      out[row.status] = Number(row.n);
      out.total += Number(row.n);
    }
    const oldest = this.stmt(`SELECT MIN(run_at) AS at FROM _rosetack_jobs WHERE status = 'queued'`).get() as { at?: number | null } | undefined;
    if (oldest?.at !== null && oldest?.at !== undefined) out.oldestQueuedMs = Math.max(0, now - Number(oldest.at));
    return out;
  }

  recent(limit: number): JobRow[] {
    return this.stmt(`SELECT * FROM _rosetack_jobs
      ORDER BY COALESCE(finished_at, started_at, created_at) DESC LIMIT ?`).all(limit) as JobRow[];
  }

  registerCron(expression: string, nextRun: number): void {
    this.stmt('INSERT OR IGNORE INTO _rosetack_job_crons (expression, next_run) VALUES (?, ?)').run(expression, nextRun);
  }

  cronClaim(expression: string, worker: string, now: number, lockMs: number): CronRow | null {
    const row = this.stmt('SELECT * FROM _rosetack_job_crons WHERE expression = ?').get(expression) as CronRow | undefined;
    if (!row || Number(row.next_run) > now) return null;
    if (row.locked_until !== null && Number(row.locked_until) >= now) return null;
    const changed = this.stmt(`UPDATE _rosetack_job_crons SET locked_until = ?, locked_by = ?
      WHERE expression = ? AND next_run <= ? AND (locked_until IS NULL OR locked_until < ?)`)
      .run(now + lockMs, worker, expression, now, now);
    if (Number(changed.changes) !== 1) return null;
    return row;
  }

  cronDone(expression: string, worker: string, nextRun: number, now: number, ok: boolean, error?: string): boolean {
    const changed = this.stmt(`UPDATE _rosetack_job_crons SET next_run = ?, locked_until = NULL, locked_by = NULL,
      last_run = ?, last_status = ?, last_error = ?, runs = runs + 1, errors = errors + ?
      WHERE expression = ? AND locked_by = ?`)
      .run(nextRun, now, ok ? 'ok' : 'error', ok ? null : (error ?? 'error'), ok ? 0 : 1, expression, worker);
    return Number(changed.changes) === 1;
  }

  cronRelease(expression: string, worker: string): void {
    this.stmt('UPDATE _rosetack_job_crons SET locked_until = NULL, locked_by = NULL WHERE expression = ? AND locked_by = ?')
      .run(expression, worker);
  }

  crons(): CronRow[] {
    return this.stmt('SELECT * FROM _rosetack_job_crons ORDER BY expression').all() as CronRow[];
  }

  close(): void {
    this.cache.clear();
    try { this.db.close(); } catch { /* already closed */ }
  }
}

/* ------------------------------------------------------------------- cron */

/**
 * The next minute a five-field expression matches, in local time, strictly
 * after `from`. Month/day/hour skips keep an impossible expression short.
 */
export function nextCronTime(expression: string, from: number): number {
  if (!cronIsValid(expression)) return from + 60_000;
  const [mi, hr, dom, mon, dow] = expression.trim().split(/\s+/) as [string, string, string, string, string];
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let guard = 0; guard < 10_000; guard++) {
    const d = new Date(t);
    if (!cronFieldMatches(mon, d.getMonth() + 1, 1, 12)) {
      t = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
      continue;
    }
    if (!cronFieldMatches(dom, d.getDate(), 1, 31) || !cronFieldMatches(dow, d.getDay() % 7, 0, 6)) {
      t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      continue;
    }
    if (!cronFieldMatches(hr, d.getHours(), 0, 23)) {
      t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
      continue;
    }
    if (!cronFieldMatches(mi, d.getMinutes(), 0, 59)) {
      t += 60_000;
      continue;
    }
    return t;
  }
  return t;
}

/* ------------------------------------------------------------------ queue */

export class JobTimeoutError extends Error {
  constructor(ms: number) {
    super(`job timed out after ${ms}ms`);
    this.name = 'JobTimeoutError';
  }
}

export interface JobQueueOptions {
  store: JobStore;
  concurrency?: number;
  pollMs?: number;
  timeout?: number;
  retries?: number;
  backoff?: number;
  drainTimeout?: number;
  workerId?: string;
  now?: () => number;
  onChange?: () => void;
  onError?: (err: unknown, job: JobRow) => void;
  log?: (message: string) => void;
}

interface NormalizedJob {
  run: JobDefinition['run'];
  retries: number;
  backoff: JobBackoff;
  timeout: number;
}

interface CronFn {
  fn: () => unknown;
  timeout?: number;
  /** Stable identity: a re-render replaces this entry instead of appending. */
  key?: string;
}

/** The identity a `$cron`/`registerCron` registration replaces on re-register. */
function cronKeyOf(fn: () => unknown, name?: string): string {
  return name ? 'name:' + name : 'fn:' + Function.prototype.toString.call(fn);
}

const HARD_MAX_BACKOFF = 5 * 60_000;
const STALE_CLAIM_MS = 5 * 60_000;
const ABORT_SETTLE_MS = 250;

let idCounter = 0;

export class JobQueue {
  readonly workerId: string;
  readonly store: JobStore;
  private readonly defs = new Map<string, NormalizedJob>();
  private readonly cronFns = new Map<string, CronFn[]>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly cronActive = new Map<string, Promise<void>>();
  private readonly concurrency: number;
  private readonly pollMs: number;
  private readonly defaultTimeout: number;
  private readonly defaultRetries: number;
  private readonly defaultBackoff: number;
  private readonly drainTimeout: number;
  private readonly now: () => number;
  private readonly onChange?: () => void;
  private readonly onError?: (err: unknown, job: JobRow) => void;
  private readonly log: (message: string) => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private draining = false;
  private ticking = false;
  private closed = false;

  constructor(options: JobQueueOptions) {
    this.store = options.store;
    this.workerId = options.workerId ?? `w_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
    this.pollMs = Math.max(5, Math.floor(options.pollMs ?? 500));
    this.defaultTimeout = Math.max(0, Math.floor(options.timeout ?? 30_000));
    this.defaultRetries = Math.max(0, Math.floor(options.retries ?? 0));
    this.defaultBackoff = Math.max(0, Math.floor(options.backoff ?? 1_000));
    this.drainTimeout = Math.max(0, Math.floor(options.drainTimeout ?? 10_000));
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    this.onError = options.onError;
    this.log = options.log ?? ((message) => console.error('rosetack: jobs: ' + message));
  }

  /** Make this queue the one `$job`/`$dispatch`/`$cron` in the app reach. */
  install(): this {
    (globalThis as unknown as { __rosetackJobQueue?: unknown }).__rosetackJobQueue = {
      register: (name: string, def: JobDefinition) => this.register(name, def),
      dispatch: (name: string, payload?: unknown) => this.dispatch(name, payload),
      cron: (expression: string, fn: () => unknown, options?: { timeout?: number; name?: string }) => this.registerCron(expression, fn, options),
      snapshot: () => this.snapshot(),
    };
    return this;
  }

  /** Drain on the process's shutdown path (serve/preview/dev/prod). */
  installShutdownHook(): () => void {
    return onShutdown('jobs', async () => { await this.stop(); });
  }

  register(name: string, def: JobDefinition): boolean {
    if (typeof name !== 'string' || !name || !def || typeof def.run !== 'function') return false;
    this.defs.set(name, this.normalize(def));
    return true;
  }

  registerCron(expression: string, fn: () => unknown, options?: { timeout?: number; name?: string }): boolean {
    const expr = String(expression ?? '').trim();
    if (!cronIsValid(expr) || typeof fn !== 'function') return false;
    const key = cronKeyOf(fn, options?.name);
    const list = this.cronFns.get(expr) ?? [];
    const at = list.findIndex((entry) => (entry.key ?? cronKeyOf(entry.fn)) === key);
    const registration: CronFn = { fn, timeout: options?.timeout, key };
    if (at >= 0) list[at] = registration; else list.push(registration);
    this.cronFns.set(expr, list);
    try { this.store.registerCron(expr, nextCronTime(expr, this.now())); } catch (err) { this.warn(err); }
    return true;
  }

  /** Persist a job and return its id. Throws before returning if it cannot. */
  dispatch(name: string, payload?: unknown): string {
    if (typeof name !== 'string' || !name) throw new Error('$dispatch: a job name is required');
    const def = this.definitionOf(name);
    const now = this.now();
    const id = `j_${now.toString(36)}_${(++idCounter).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let row: JobRow;
    try {
      row = this.store.enqueue({
        name,
        payload,
        maxAttempts: (def?.retries ?? this.defaultRetries) + 1,
        timeoutMs: def?.timeout ?? this.defaultTimeout,
        runAt: now,
      }, now, id);
    } catch (err) {
      throw new Error(`$dispatch(${name}): could not enqueue: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.changed();
    this.schedule(0);
    return row.id;
  }

  start(): void {
    if (this.running || this.closed) return;
    this.running = true;
    this.draining = false;
    try {
      const recovered = this.store.recover(this.now(), STALE_CLAIM_MS);
      if (recovered) this.log(`recovered ${recovered} stale running job${recovered === 1 ? '' : 's'}`);
    } catch (err) { this.warn(err); }
    this.schedule(0);
  }

  /**
   * Stop claiming, wait for in-flight jobs and cron runs up to `timeoutMs`,
   * then abort whatever remains and release the store. Returns whether
   * everything settled before the deadline.
   */
  async stop(timeoutMs = this.drainTimeout): Promise<{ drained: boolean; pending: number; durationMs: number }> {
    const started = this.now();
    this.draining = true;
    this.running = false;
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    const pending = [...this.active.values(), ...this.cronActive.values()];
    let drained = true;
    if (pending.length) {
      if (timeoutMs <= 0) {
        await Promise.allSettled(pending);
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
        const outcome = await Promise.race([Promise.allSettled(pending).then(() => 'done' as const), deadline]);
        if (timer) clearTimeout(timer);
        drained = outcome === 'done';
        if (!drained) {
          // The deadline reached: tell every run to stop, then give the
          // handlers one short turn to observe the signal and settle.
          for (const controller of this.activeControllers.values()) {
            try { controller.abort(); } catch { /* already aborted */ }
          }
          let settleTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.allSettled([...this.active.values(), ...this.cronActive.values()]),
            new Promise<void>((resolve) => { settleTimer = setTimeout(resolve, ABORT_SETTLE_MS); }),
          ]);
          if (settleTimer) clearTimeout(settleTimer);
        }
      }
    }
    const remaining = this.active.size + this.cronActive.size;
    this.changed();
    return { drained, pending: remaining, durationMs: this.now() - started };
  }

  /** Close the backing store explicitly (shutdown hooks call stop(), not this). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.store.close(); } catch { /* best effort */ }
  }

  snapshot(): JobsSnapshot {
    const now = this.now();
    let stats: JobStats = { queued: 0, running: 0, succeeded: 0, dead: 0, total: 0, oldestQueuedMs: null };
    let recent: JobRow[] = [];
    let crons: CronRow[] = [];
    try {
      stats = this.store.stats(now);
      recent = this.store.recent(20);
      crons = this.store.crons();
    } catch { /* a closed store still answers with the last known shape */ }
    return {
      worker: this.workerId,
      draining: this.draining,
      config: { driver: this.store.kind, concurrency: this.concurrency, pollMs: this.pollMs, timeout: this.defaultTimeout },
      stats,
      recent: recent.map(summaryOf),
      crons: crons.map(cronSummaryOf),
    };
  }

  pending(): number { return this.active.size + this.cronActive.size; }

  private normalize(def: JobDefinition): NormalizedJob {
    return {
      run: def.run,
      retries: Math.max(0, Math.floor(def.retries ?? this.defaultRetries)),
      backoff: def.backoff ?? this.defaultBackoff,
      timeout: Math.max(0, Math.floor(def.timeout ?? this.defaultTimeout)),
    };
  }

  private globalDefs(): Map<string, JobDefinition> | undefined {
    return (globalThis as unknown as { __rosetackJobDefs?: Map<string, JobDefinition> }).__rosetackJobDefs;
  }

  private globalCrons(): Map<string, CronFn[]> | undefined {
    return (globalThis as unknown as { __rosetackCronDefs?: Map<string, CronFn[]> }).__rosetackCronDefs;
  }

  private definitionOf(name: string): NormalizedJob | undefined {
    const own = this.defs.get(name);
    if (own) return own;
    const raw = this.globalDefs()?.get(name);
    return raw ? this.normalize(raw) : undefined;
  }

  private knownNames(): string[] {
    const names = new Set(this.defs.keys());
    for (const name of this.globalDefs()?.keys() ?? []) names.add(name);
    return [...names];
  }

  private cronList(expression: string): CronFn[] {
    // One list, deduped by stable key: the runtime registry and an explicit
    // registerCron for the same callback are the SAME task, never two runs.
    const merged = new Map<string, CronFn>();
    for (const entry of [...(this.cronFns.get(expression) ?? []), ...(this.globalCrons()?.get(expression) ?? [])]) {
      const key = entry.key ?? cronKeyOf(entry.fn);
      if (!merged.has(key)) merged.set(key, entry);
    }
    return [...merged.values()];
  }

  private cronExpressions(): string[] {
    const out = new Set(this.cronFns.keys());
    for (const expr of this.globalCrons()?.keys() ?? []) out.add(expr);
    return [...out];
  }

  private schedule(delay = this.pollMs): void {
    if (!this.running || this.draining || this.closed || this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, delay);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.draining) return;
    this.ticking = true;
    try {
      while (!this.draining && this.active.size < this.concurrency) {
        const names = this.knownNames();
        if (!names.length) break;
        const row = this.store.claim(this.workerId, this.now(), names);
        if (!row) break;
        const run = this.execute(row).finally(() => {
          this.active.delete(row.id);
          this.changed();
          this.schedule(0);
        });
        this.active.set(row.id, run);
      }
      if (!this.draining) this.fireCrons();
    } catch (err) {
      this.warn(err);
    } finally {
      this.ticking = false;
      this.schedule();
    }
  }

  private fireCrons(): void {
    const now = this.now();
    for (const expression of this.cronExpressions()) {
      if (this.cronActive.has(expression)) continue;
      const fns = this.cronList(expression);
      if (!fns.length) continue;
      // A registration can predate the worker (a build/render, an API module
      // loaded before the queue): the lease row is ensured HERE, not only in
      // registerCron, so a fresh database still gets its cron.
      try { this.store.registerCron(expression, nextCronTime(expression, now)); } catch (err) { this.warn(err); }
      // The lease covers every callback in this task, not just the default
      // timeout; a slow cron cannot be stolen by a second worker mid-run.
      const total = fns.reduce((sum, entry) => sum + Math.max(0, entry.timeout ?? this.defaultTimeout), 0);
      const lockMs = Math.max(60_000, total + 30_000);
      let row: CronRow | null = null;
      try { row = this.store.cronClaim(expression, this.workerId, now, lockMs); } catch (err) { this.warn(err); }
      if (!row) continue;
      const run = this.runCron(expression, fns).finally(() => {
        this.cronActive.delete(expression);
        this.changed();
        this.schedule(0);
      });
      this.cronActive.set(expression, run);
    }
  }

  private async runCron(expression: string, fns: CronFn[]): Promise<void> {
    let error: string | undefined;
    for (const entry of fns) {
      const controller = new AbortController();
      const timeout = entry.timeout ?? this.defaultTimeout;
      try {
        await withTimeout(Promise.resolve().then(() => entry.fn()), timeout, controller);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        this.report(err);
      }
    }
    try {
      // Next from the FINISH time: an overrunning run skips the minutes it
      // missed instead of immediately catching up on itself.
      const finished = this.now();
      const owned = this.store.cronDone(expression, this.workerId, nextCronTime(expression, finished), finished, !error, error);
      if (!owned) this.log(`cron ${expression}: lease was lost before completion; a newer worker owns the minute`);
    } catch (err) { this.warn(err); }
  }

  private async execute(row: JobRow): Promise<void> {
    const def = this.definitionOf(row.name);
    if (!def) {
      // Another worker may still have the definition loaded: put the row back
      // untouched - a claim that never ran must not count as an attempt.
      try { this.store.release(row.id, this.workerId); } catch (err) { this.warn(err); }
      return;
    }
    let payload: unknown = undefined;
    if (row.payload !== null) {
      try { payload = JSON.parse(row.payload); } catch { payload = row.payload; }
    }
    const controller = new AbortController();
    this.activeControllers.set(row.id, controller);
    const timeout = row.timeout_ms ?? def.timeout;
    const ctx: JobContext = { id: row.id, name: row.name, attempt: row.attempts, maxAttempts: row.max_attempts, signal: controller.signal };
    try {
      await withTimeout(Promise.resolve().then(() => def.run(payload, ctx)), timeout, controller);
      this.store.complete(row.id, this.workerId, this.now());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.report(err, row);
      try {
        if (row.attempts < row.max_attempts) {
          this.store.retry(row.id, this.workerId, this.now() + backoffFor(def, row.attempts), message);
        } else {
          this.store.dead(row.id, this.workerId, message, this.now());
        }
      } catch (storeErr) { this.warn(storeErr); }
    } finally {
      this.activeControllers.delete(row.id);
    }
  }

  private report(err: unknown, job?: JobRow): void {
    if (this.onError) {
      try { this.onError(err, job ?? ({} as JobRow)); } catch { /* a hook cannot break the worker */ }
      return;
    }
    this.log(err instanceof Error ? err.message : String(err));
  }

  private warn(err: unknown): void {
    this.log(err instanceof Error ? err.message : String(err));
  }

  private changed(): void {
    try { this.onChange?.(); } catch { /* a panel callback cannot break the queue */ }
  }
}

function backoffFor(def: NormalizedJob, attempt: number): number {
  const base = typeof def.backoff === 'function' ? def.backoff(attempt) : def.backoff;
  if (typeof def.backoff === 'function') return Math.max(0, Math.floor(base));
  return Math.min(HARD_MAX_BACKOFF, Math.max(0, Math.floor(base)) * 2 ** Math.max(0, attempt - 1));
}

function withTimeout<T>(promise: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  if (!ms || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new JobTimeoutError(ms));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function summaryOf(row: JobRow): JobSummary {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    createdAt: Number(row.created_at),
    runAt: Number(row.run_at),
    ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}),
    ...(row.finished_at !== null ? { finishedAt: Number(row.finished_at) } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
  };
}

function cronSummaryOf(row: CronRow): CronSummary {
  return {
    expression: row.expression,
    nextRun: Number(row.next_run),
    ...(row.last_run !== null ? { lastRun: Number(row.last_run) } : {}),
    ...(row.last_status ? { lastStatus: row.last_status } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    runs: Number(row.runs),
    errors: Number(row.errors),
  };
}

/* --------------------------------------------------------------- config */

export interface JobsConfig {
  enabled?: boolean;
  driver?: 'sqlite' | 'memory';
  file?: string;
  concurrency?: number;
  pollMs?: number;
  timeout?: number;
  retries?: number;
  backoff?: number;
  drainTimeout?: number;
}

export interface ResolvedJobsConfig {
  enabled: boolean;
  driver: 'sqlite' | 'memory';
  file: string;
  concurrency: number;
  pollMs: number;
  timeout: number;
  retries: number;
  backoff: number;
  drainTimeout: number;
}

function envInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** Config file < environment; `ROSETACK_JOBS=0` disables the worker entirely. */
export function resolveJobsConfig(config: JobsConfig | undefined, root: string, env: NodeJS.ProcessEnv = process.env): ResolvedJobsConfig {
  const file = env.ROSETACK_JOBS_DB ?? config?.file;
  return {
    enabled: env.ROSETACK_JOBS === '0' ? false : config?.enabled !== false,
    driver: (env.ROSETACK_JOBS_DRIVER as 'sqlite' | 'memory' | undefined) ?? config?.driver ?? 'sqlite',
    file: file ? path.resolve(root, file) : path.join(root, '.rosetack', 'jobs.db'),
    concurrency: envInt(env, 'ROSETACK_JOBS_CONCURRENCY') ?? config?.concurrency ?? 4,
    pollMs: envInt(env, 'ROSETACK_JOBS_POLL_MS') ?? config?.pollMs ?? 500,
    timeout: envInt(env, 'ROSETACK_JOBS_TIMEOUT') ?? config?.timeout ?? 30_000,
    retries: envInt(env, 'ROSETACK_JOBS_RETRIES') ?? config?.retries ?? 0,
    backoff: envInt(env, 'ROSETACK_JOBS_BACKOFF') ?? config?.backoff ?? 1_000,
    drainTimeout: envInt(env, 'ROSETACK_JOBS_DRAIN_MS') ?? config?.drainTimeout ?? 5_000,
  };
}

/**
 * Open the queue described by `config` and install it for the app. Returns
 * null when jobs are disabled. A missing driver (an old Node) falls back to
 * the memory store with one loud warning instead of failing the server boot.
 */
export function openJobQueue(options: {
  config?: JobsConfig;
  root: string;
  onChange?: () => void;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}): JobQueue | null {
  const cfg = resolveJobsConfig(options.config, options.root, options.env);
  if (!cfg.enabled) return null;
  const log = options.log ?? ((message: string) => console.warn('rosetack: jobs: ' + message));
  let store: JobStore;
  if (cfg.driver === 'memory') {
    store = new MemoryJobStore();
  } else {
    try {
      store = SqliteJobStore.open(cfg.file);
    } catch (err) {
      log(`SQLite unavailable (${err instanceof Error ? err.message : String(err)}) - using a per-process memory store; run a single worker, because cron tasks would otherwise run once per process`);
      store = new MemoryJobStore();
    }
  }
  const queue = new JobQueue({
    store,
    concurrency: cfg.concurrency,
    pollMs: cfg.pollMs,
    timeout: cfg.timeout,
    retries: cfg.retries,
    backoff: cfg.backoff,
    drainTimeout: cfg.drainTimeout,
    onChange: options.onChange,
    log,
  });
  return queue.install();
}

/* ------------------------------------------------------------- endpoint */

/**
 * `GET /__rosetack/jobs`, guarded exactly like the revalidate endpoint: no
 * token configured means the route does not exist (404), a wrong token is 403.
 */
export function handleJobsEndpoint(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  queue: JobQueue | null,
  token: string,
): boolean {
  const url = String(req.url ?? '');
  if (url !== '/__rosetack/jobs' && !url.startsWith('/__rosetack/jobs?')) return false;
  if (!token) { res.statusCode = 404; res.end(); return true; }
  if (!tokenEqual(req.headers['x-rosetack-token'], token)) {
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid token' }));
    return true;
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    res.end();
    return true;
  }
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(queue ? queue.snapshot() : { enabled: false }));
  return true;
}
