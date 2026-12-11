// The data layer's driver contract. Everything above this file (the query
// builder, migrations, `$db`) talks to a database through these four methods,
// so a new backend is one class, never a change to the callers.

export type DataDriverKind = 'sqlite' | 'memory';

/** What a write reports back. SQLite hands these out per statement. */
export interface ExecuteResult {
  /** Rows the statement changed (INSERT/UPDATE/DELETE). */
  changes: number;
  /** The rowid an INSERT assigned, when the table has one. */
  lastInsertRowid: number | bigint | null;
}

/**
 * A database connection.
 *
 * `execute`/`query` take SQL with `?` placeholders and a separate parameter
 * array - values never enter the SQL string. `transaction` runs `fn` inside
 * one atomic unit: a throw rolls everything back and the error is rethrown.
 * The callback receives a driver bound to that transaction, so a nested call
 * stays inside it instead of opening a second one.
 */
export interface DataDriver {
  readonly kind: DataDriverKind;
  execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult>;
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  transaction<T>(fn: (tx: DataDriver) => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Bind-safe conversion: node:sqlite takes these scalar shapes. */
export function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (value instanceof Uint8Array) return value;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

export function normalizeParams(params: readonly unknown[] | undefined): unknown[] {
  return (params ?? []).map(normalizeParam);
}

/** A serialized FIFO lock: one transaction or statement at a time. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    return previous.then(fn).finally(() => release());
  }
}
