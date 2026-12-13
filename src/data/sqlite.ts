// The SQLite driver, on Node's own node:sqlite (22.5+) - no native module, no
// build step. The import is computed so a browser bundle (the runtime is one
// bundle for both sides) never tries to resolve a Node builtin, and it happens
// lazily: a build or an edge deploy that never touches the database never
// loads it.

import type { DataDriver, ExecuteResult } from './types.js';
import { SerialQueue, normalizeParams } from './types.js';
import { splitStatements } from './sql.js';
import { detectRuntime, sqliteUnavailableHint } from '../runtime-env.js';

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

type DatabaseSyncCtor = new (file: string) => SqliteDatabase;

async function loadDatabaseSync(): Promise<DatabaseSyncCtor> {
  // process.getBuiltinModule reaches a Node builtin with no `import()` in the
  // bundle - the runtime is bundled once for the browser too, and a dynamic
  // import there would survive into every inline client entry.
  try {
    const proc = typeof process !== 'undefined'
      ? (process as unknown as { getBuiltinModule?: (id: string) => unknown })
      : undefined;
    if (!proc?.getBuiltinModule) throw new Error('process.getBuiltinModule is not available (needs Node 22.3+)');
    const mod = proc.getBuiltinModule('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor } | undefined;
    if (!mod?.DatabaseSync) throw new Error('the module has no DatabaseSync export (needs Node 22.5+)');
    return mod.DatabaseSync;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`RoseTack data: ${sqliteUnavailableHint(detectRuntime())} (${detail})`);
  }
}

export class SqliteDriver implements DataDriver {
  readonly kind = 'sqlite' as const;
  private readonly db: SqliteDatabase;
  private readonly queue = new SerialQueue();
  private closed = false;
  // Prepared statements are reused by SQL text: a bulk insert or a page that
  // runs the same query per row otherwise pays prepare() every time. Bounded
  // (LRU by re-insert) so a long-lived server cannot grow it forever, and
  // cleared on DDL because an ALTER/DROP can invalidate a cached plan.
  private readonly statements = new Map<string, SqliteStatement>();
  private static readonly MAX_STATEMENTS = 256;

  private constructor(db: SqliteDatabase) {
    this.db = db;
  }

  private prepared(sql: string): SqliteStatement {
    const hit = this.statements.get(sql);
    if (hit) {
      this.statements.delete(sql);
      this.statements.set(sql, hit);
      return hit;
    }
    const stmt = this.db.prepare(sql);
    this.statements.set(sql, stmt);
    if (this.statements.size > SqliteDriver.MAX_STATEMENTS) {
      const oldest = this.statements.keys().next().value;
      if (oldest !== undefined) this.statements.delete(oldest);
    }
    return stmt;
  }

  /** A schema change invalidates every cached plan. */
  private invalidateIfDdl(sql: string): void {
    if (/^\s*(?:CREATE|ALTER|DROP|VACUUM|ATTACH|DETACH|PRAGMA)\b/i.test(sql) && this.statements.size) this.statements.clear();
  }

  /** Open (or create) a database file; ':memory:' is a private in-memory one. */
  static async open(file: string): Promise<SqliteDriver> {
    const DatabaseSync = await loadDatabaseSync();
    const db = new DatabaseSync(file);
    try { db.exec('PRAGMA foreign_keys = ON'); } catch { /* an old SQLite without the pragma still runs */ }
    // A second connection (a CLI migrate beside a running server, two dev
    // processes) waits for the lock instead of failing at once.
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* older SQLite: immediate SQLITE_BUSY */ }
    return new SqliteDriver(db);
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult> {
    return this.queue.run(() => { this.checkOpen(); return this.rawExecute(sql, normalizeParams(params)); });
  }

  async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    const rows = await this.queue.run(() => { this.checkOpen(); return this.rawQuery(sql, normalizeParams(params)); });
    return rows as T[];
  }

  /**
   * BEGIN IMMEDIATE takes the write lock up front, so two migrating
   * connections serialize instead of one upgrading mid-transaction and
   * deadlocking; busy_timeout makes the second wait for the first.
   */
  async transaction<T>(fn: (tx: DataDriver) => T | Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      this.checkOpen();
      this.db.exec('BEGIN IMMEDIATE');
      let active = true;
      const guarded = (): void => {
        if (!active) throw new Error('data: this transaction handle is no longer active');
      };
      const tx = this.scoped(guarded);
      try {
        const out = await fn(tx);
        active = false;
        this.db.exec('COMMIT');
        return out;
      } catch (err) {
        active = false;
        try { this.db.exec('ROLLBACK'); } catch { /* the engine may already have rolled back */ }
        throw err;
      }
    });
  }

  /** Idempotent. A close while a statement or transaction runs waits for it
   *  (the queue); after it, every new statement is refused - SQLite would
   *  answer "database is not open". */
  async close(): Promise<void> {
    await this.queue.run(() => {
      if (this.closed) return;
      this.closed = true;
      this.statements.clear();
      this.db.close();
    });
  }

  private checkOpen(): void {
    if (this.closed) throw new Error('data: the SQLite driver is closed (database is not open)');
  }

  /** The handle a transaction callback gets: same connection, no queue (the
   *  transaction already owns it), no second BEGIN, and dead once it ends. */
  private scoped(guarded: () => void): DataDriver {
    return {
      kind: 'sqlite',
      execute: async (sql, params) => { guarded(); return this.rawExecute(sql, normalizeParams(params)); },
      query: async <T>(sql: string, params?: readonly unknown[]): Promise<T[]> => { guarded(); return this.rawQuery(sql, normalizeParams(params)) as T[]; },
      transaction: async () => { throw new Error('data: nested transactions are not supported'); },
      close: async () => { guarded(); },
    };
  }

  private rawExecute(sql: string, params: unknown[]): ExecuteResult {
    this.invalidateIfDdl(sql);
    // A parameterless multi-statement string is a migration body or setup
    // script. Count real statements with the same SQL-aware splitter the
    // migration runner uses: a semicolon inside a string literal, a comment or
    // a trigger body is not a second statement, so a single INSERT such as
    // `VALUES ('a;b')` still goes through prepare().run() and reports its
    // changes and lastInsertRowid (like the memory driver).
    if (params.length === 0) {
      const statements = splitStatements(sql);
      if (statements.length === 0) return { changes: 0, lastInsertRowid: null };
      if (statements.length > 1) {
        let changes = 0;
        let lastInsertRowid: number | bigint | null = null;
        for (const statement of statements) {
          const info = this.prepared(statement).run();
          changes += Number(info.changes ?? 0);
          if (info.lastInsertRowid !== undefined && info.lastInsertRowid !== null) lastInsertRowid = info.lastInsertRowid;
        }
        return { changes, lastInsertRowid };
      }
    }
    const info = this.prepared(sql).run(...params);
    return {
      changes: Number(info.changes ?? 0),
      lastInsertRowid: info.lastInsertRowid === undefined ? null : info.lastInsertRowid,
    };
  }

  private rawQuery(sql: string, params: unknown[]): unknown[] {
    return this.prepared(sql).all(...params);
  }
}
