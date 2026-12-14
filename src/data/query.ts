// The table client behind `$db.<table>`: a small typed query builder. Every
// value is a bound parameter and every identifier is checked against the table
// definition (or at least a plain-name regex), so a hostile key or value never
// becomes SQL text.

import type { DataDriver } from './types.js';
import type { InsertOf, OrderBy, RowOf, TableDefinition, Where } from './table.js';
import { fromDbRow, getTable, toDbValue } from './table.js';
import { compileLimit, compileOrderBy, compileWhere, quoteIdent } from './sql.js';
import { loadRelations, relationOf, type IncludeMap } from './relations.js';

export interface FindOptions<T extends TableDefinition<any>> {
  where?: Where<T>;
  orderBy?: OrderBy<T> | readonly OrderBy<T>[];
  limit?: number;
  offset?: number;
  /** Columns to return; all of them when omitted. */
  select?: readonly (keyof T['columns'] & string)[];
  /** Eager-load declared relations, optionally nested (two queries per level). */
  include?: IncludeMap;
}

/** One aggregate in `aggregate()`: `true` for `_count`, a column for the rest. */
export interface AggregateSpec<T extends TableDefinition<any>> {
  where?: Where<T>;
  groupBy?: readonly (keyof T['columns'] & string)[];
  _count?: boolean | keyof T['columns'] & string;
  _sum?: readonly (keyof T['columns'] & string)[];
  _avg?: readonly (keyof T['columns'] & string)[];
  _min?: readonly (keyof T['columns'] & string)[];
  _max?: readonly (keyof T['columns'] & string)[];
}

export interface TableClient<T extends TableDefinition<any>> {
  readonly name: string;
  find(options?: FindOptions<T>): Promise<RowOf<T>[]>;
  findOne(options?: Omit<FindOptions<T>, 'limit'>): Promise<RowOf<T> | null>;
  insert(values: InsertOf<T>): Promise<RowOf<T>>;
  insert(values: readonly InsertOf<T>[]): Promise<RowOf<T>[]>;
  update(where: Where<T>, values: InsertOf<T>): Promise<number>;
  delete(where: Where<T>): Promise<number>;
  count(where?: Where<T>): Promise<number>;
  /** True when at least one row matches - LIMIT 1, not a full count. */
  exists(where?: Where<T>): Promise<boolean>;
  /** The row with this single-column primary key, or null. */
  findById(id: unknown): Promise<RowOf<T> | null>;
  aggregate(spec?: AggregateSpec<T>): Promise<Record<string, unknown>[]>;
  /** Insert, or update the row that conflicts on `conflict` (default: the
   *  primary key), atomically in one transaction. */
  upsert(values: InsertOf<T>, options?: { conflict?: readonly (keyof T['columns'] & string)[] }): Promise<RowOf<T>>;
}

/**
 * The registry a project augments to type `$db.<table>`:
 *
 *     declare module 'rosetack/data' {
 *       interface DataTables { users: typeof users; posts: typeof posts }
 *     }
 */
export interface DataTables {}

type RegistryClient = {
  [K in keyof DataTables]: DataTables[K] extends TableDefinition<any> ? TableClient<DataTables[K]> : never;
};

export type DbClient = RegistryClient & {
  [table: string]: TableClient<TableDefinition>;
} & {
  /** Run `fn` atomically: a throw rolls every write back. The callback's `db`
   *  stays inside the transaction, so its queries cannot escape it. */
  transaction<T>(fn: (db: DbClient) => T | Promise<T>): Promise<T>;
  /** Raw SQL escape hatch, parameterized (`?` placeholders). Use it for the
   *  query the builder cannot express; values never enter the SQL string. */
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
  /** Raw non-SELECT statement (DDL, a hand-written UPDATE). */
  execute(sql: string, params?: readonly unknown[]): Promise<{ changes: number; lastInsertRowid: number | bigint | null }>;
};

function definitionOf<T extends TableDefinition<any>>(name: string): T | undefined {
  return getTable(name) as T | undefined;
}

function knownColumns(definition: TableDefinition | undefined): Record<string, import('./table.js').ColumnDefinition> {
  return definition?.columns ?? {};
}

function checkColumns(definition: TableDefinition | undefined, table: string, names: string[]): void {
  if (!definition) return;
  for (const name of names) {
    if (!definition.columns[name]) throw new Error(`data: unknown column '${name}' on table '${table}'`);
  }
}

/** Both built-in drivers answer INSERT ... RETURNING: SQLite natively, the
 *  memory driver in its INSERT parser. */
function supportsReturning(driver: DataDriver): boolean {
  return driver.kind === 'sqlite' || driver.kind === 'memory';
}

export function tableClient<T extends TableDefinition<any>>(name: string, getDriver: () => Promise<DataDriver>): TableClient<T> {
  quoteIdent(name);
  const definition = (): T | undefined => definitionOf<T>(name);
  const columns = (): Record<string, import('./table.js').ColumnDefinition> => knownColumns(definition());
  const convert = (row: Record<string, unknown>): RowOf<T> => fromDbRow(definition(), row) as RowOf<T>;

  const find = async (options?: FindOptions<T>): Promise<RowOf<T>[]> => {
    const where = compileWhere(options?.where, columns());
    const order = compileOrderBy(options?.orderBy, columns());
    const limit = compileLimit(options?.limit, options?.offset);
    let select = '*';
    // Extra columns pulled in only so a relation can join on them, removed
    // from the result afterwards. Without this, select + include silently
    // loads nothing when the local key was not selected.
    const includeOnly = new Set<string>();
    if (options?.select?.length) {
      checkColumns(definition(), name, options.select as string[]);
      const wanted = new Set(options.select as string[]);
      if (options.include) {
        for (const relName of Object.keys(options.include)) {
          const rel = relationOf(name, relName);
          if (rel && !wanted.has(rel.local)) includeOnly.add(rel.local);
        }
      }
      select = [...wanted, ...includeOnly].map((column) => quoteIdent(column)).join(', ');
    }
    const driver = await getDriver();
    const rows = await driver.query<Record<string, unknown>>(
      `SELECT ${select} FROM ${quoteIdent(name)}${where.sql}${order}${limit.sql}`,
      [...where.params, ...limit.params],
    );
    if (options?.include) await loadRelations(driver, name, rows, options.include);
    if (includeOnly.size) for (const row of rows) for (const key of includeOnly) delete row[key];
    return rows.map(convert);
  };

  const findOne = async (options?: Omit<FindOptions<T>, 'limit'>): Promise<RowOf<T> | null> => {
    const rows = await find({ ...options, limit: 1 });
    return rows[0] ?? null;
  };

  const insertOne = async (values: InsertOf<T>): Promise<RowOf<T>> => {
    const def = definition();
    const record = values as Record<string, unknown>;
    const names = Object.keys(record).filter((key) => record[key] !== undefined);
    if (names.length === 0) throw new Error(`data: insert into '${name}' needs at least one column`);
    checkColumns(def, name, names);
    const params = names.map((key) => toDbValue(def?.columns[key], record[key]));
    const driver = await getDriver();
    const sql = `INSERT INTO ${quoteIdent(name)} (${names.map(quoteIdent).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`;
    // RETURNING gives the stored row back (defaults, assigned ids, every
    // primary key column) - reading it back by key would need the key.
    let lastInsertRowid: number | bigint | null = null;
    if (supportsReturning(driver)) {
      const rows = await driver.query<Record<string, unknown>>(`${sql} RETURNING *`, params);
      if (rows[0]) return convert(rows[0]);
    } else {
      lastInsertRowid = (await driver.execute(sql, params)).lastInsertRowid;
    }
    // A driver without RETURNING (or an ignored conflict): look the row up by
    // what the caller gave (the whole primary key), falling back to the
    // assigned rowid for a single INTEGER PRIMARY KEY.
    const pk = def?.primaryKey ?? [];
    const key: Record<string, unknown> = {};
    let complete = pk.length > 0;
    for (const column of pk) {
      const value = record[column];
      if (value !== undefined && value !== null) key[column] = value;
      else complete = false;
    }
    if (complete) {
      const row = await findOne({ where: key as Where<T> });
      if (row) return row;
    }
    if (pk.length === 1 && lastInsertRowid !== null) {
      const row = await findOne({ where: { [pk[0]]: Number(lastInsertRowid) } as Where<T> });
      if (row) return row;
    }
    // No primary key: the database assigned everything (rowid, defaults); match
    // the stored row on the values the caller did give.
    const match: Record<string, unknown> = {};
    let any = false;
    for (const [column, value] of Object.entries(record)) {
      if (value === undefined) continue;
      match[column] = value;
      any = true;
    }
    if (any) {
      const row = await findOne({ where: match as Where<T> });
      if (row) return row;
    }
    return convert(record);
  };

  /**
   * Insert one row or an array of rows. An array is one transaction: if any
   * row fails, none of them is kept (SQLite would also leave a partial batch
   * after a bare loop of INSERTs).
   */
  const insert = async (values: InsertOf<T> | readonly InsertOf<T>[]): Promise<RowOf<T> | RowOf<T>[]> => {
    if (!Array.isArray(values)) return insertOne(values as InsertOf<T>);
    if (values.length === 1) return [await insertOne(values[0] as InsertOf<T>)];
    const driver = await getDriver();
    return driver.transaction(async (tx) => {
      const scoped = tableClient<T>(name, () => Promise.resolve(tx));
      const rows: RowOf<T>[] = [];
      for (const value of values as readonly InsertOf<T>[]) rows.push(await scoped.insert(value));
      return rows;
    });
  };

  const update = async (where: Where<T>, values: InsertOf<T>): Promise<number> => {
    const def = definition();
    const record = values as Record<string, unknown>;
    const names = Object.keys(record).filter((key) => record[key] !== undefined);
    if (names.length === 0) throw new Error(`data: update '${name}' needs at least one column`);
    checkColumns(def, name, names);
    const setParams = names.map((key) => toDbValue(def?.columns[key], record[key]));
    const filter = compileWhere(where, columns());
    const driver = await getDriver();
    const result = await driver.execute(
      `UPDATE ${quoteIdent(name)} SET ${names.map((key) => `${quoteIdent(key)} = ?`).join(', ')}${filter.sql}`,
      [...setParams, ...filter.params],
    );
    return result.changes;
  };

  const remove = async (where: Where<T>): Promise<number> => {
    const filter = compileWhere(where, columns());
    const driver = await getDriver();
    const result = await driver.execute(`DELETE FROM ${quoteIdent(name)}${filter.sql}`, filter.params);
    return result.changes;
  };

  const count = async (where?: Where<T>): Promise<number> => {
    const filter = compileWhere(where, columns());
    const driver = await getDriver();
    const rows = await driver.query<{ count: number }>(`SELECT COUNT(*) AS "count" FROM ${quoteIdent(name)}${filter.sql}`, filter.params);
    return Number(rows[0]?.count ?? 0);
  };

  const aggregate = async (spec: AggregateSpec<T> = {}): Promise<Record<string, unknown>[]> => {
    const def = definition();
    const selected: string[] = [];
    const alias = (key: string): string => quoteIdent(key);
    if (spec.groupBy?.length) {
      checkColumns(def, name, spec.groupBy as string[]);
      for (const column of spec.groupBy) selected.push(`${quoteIdent(column)} AS ${alias(column)}`);
    }
    if (spec._count) {
      if (spec._count === true) selected.push('COUNT(*) AS "count"');
      else {
        checkColumns(def, name, [spec._count]);
        selected.push(`COUNT(${quoteIdent(spec._count)}) AS ${alias('count_' + spec._count)}`);
      }
    }
    for (const op of ['_sum', '_avg', '_min', '_max'] as const) {
      const cols = spec[op];
      if (!cols?.length) continue;
      checkColumns(def, name, cols as string[]);
      for (const column of cols) selected.push(`${op.slice(1).toUpperCase()}(${quoteIdent(column)}) AS ${alias(op.slice(1) + '_' + column)}`);
    }
    if (!selected.length) throw new Error(`data.aggregate('${name}'): select at least one aggregate or groupBy column`);
    const filter = compileWhere(spec.where, columns());
    const sql = `SELECT ${selected.join(', ')} FROM ${quoteIdent(name)}${filter.sql}`
      + (spec.groupBy?.length ? ` GROUP BY ${spec.groupBy.map((c) => quoteIdent(c)).join(', ')}` : '');
    const driver = await getDriver();
    const rows = await driver.query<Record<string, unknown>>(sql, filter.params);
    // Both drivers already return numbers for the arithmetic functions; a
    // driver that returns a string is normalized here so a caller can sum.
    return rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        out[key] = typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
      }
      return out;
    });
  };

  const upsert = async (values: InsertOf<T>, options: { conflict?: readonly (keyof T['columns'] & string)[] } = {}): Promise<RowOf<T>> => {
    const def = definition();
    const record = values as Record<string, unknown>;
    const conflictCols = (options.conflict ?? def?.primaryKey ?? []) as string[];
    if (!conflictCols.length) throw new Error(`data.upsert('${name}'): the table has no primary key - pass options.conflict`);
    const names = Object.keys(record).filter((key) => record[key] !== undefined);
    checkColumns(def, name, names);
    for (const col of conflictCols) {
      if (record[col] === undefined) throw new Error(`data.upsert('${name}'): the conflict column '${col}' must be in the values`);
    }
    const filterWhere: Record<string, unknown> = {};
    for (const col of conflictCols) filterWhere[col] = record[col];
    const driver = await getDriver();
    // One transaction closes the select-then-write race between concurrent upserts
    // on the same connection; the WHERE re-check on the UPDATE keeps it honest even
    // if another writer slipped in.
    return driver.transaction(async (tx) => {
      const filter = compileWhere(filterWhere as never, columns());
      const existing = await tx.query<Record<string, unknown>>(`SELECT * FROM ${quoteIdent(name)}${filter.sql} LIMIT 1`, filter.params);
      if (existing.length) {
        const setCols = names.filter((k) => !conflictCols.includes(k));
        if (!setCols.length) return convert(existing[0]!);
        const setParams = setCols.map((k) => toDbValue(def?.columns[k], record[k]));
        await tx.execute(
          `UPDATE ${quoteIdent(name)} SET ${setCols.map((k) => `${quoteIdent(k)} = ?`).join(', ')}${filter.sql}`,
          [...setParams, ...filter.params],
        );
        const updated = await tx.query<Record<string, unknown>>(`SELECT * FROM ${quoteIdent(name)}${filter.sql} LIMIT 1`, filter.params);
        return convert(updated[0]!);
      }
      const params = names.map((k) => toDbValue(def?.columns[k], record[k]));
      const returning = supportsReturning(tx) ? ' RETURNING *' : '';
      const inserted = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${quoteIdent(name)} (${names.map(quoteIdent).join(', ')}) VALUES (${names.map(() => '?').join(', ')})${returning}`,
        params,
      );
      if (inserted.length) return convert(inserted[0]!);
      const fetch = await tx.query<Record<string, unknown>>(`SELECT * FROM ${quoteIdent(name)}${filter.sql} LIMIT 1`, filter.params);
      return convert(fetch[0]!);
    });
  };

  const exists = async (where?: Where<T>): Promise<boolean> => {
    const filter = compileWhere(where, columns());
    const driver = await getDriver();
    // SELECT * (not a literal) so the memory driver's parser handles it too.
    const rows = await driver.query<Record<string, unknown>>(`SELECT * FROM ${quoteIdent(name)}${filter.sql} LIMIT 1`, filter.params);
    return rows.length > 0;
  };

  const findById = async (id: unknown): Promise<RowOf<T> | null> => {
    const def = definition();
    const pk = def?.primaryKey ?? [];
    if (pk.length !== 1) throw new Error(`data.findById('${name}'): needs a single-column primary key (this table has ${pk.length})`);
    return findOne({ where: { [pk[0]!]: { eq: id } } as Where<T> });
  };

  return {
    name,
    aggregate,
    upsert,
    exists,
    findById,
    find,
    findOne,
    insert: insert as TableClient<T>['insert'],
    update,
    delete: remove,
    count,
  };
}

/** A `$db` facade over a driver getter: table names resolve lazily, so an
 *  unused table costs nothing. */
export function makeDbClient(getDriver: () => Promise<DataDriver>): DbClient {
  const cache = new Map<string, TableClient<TableDefinition>>();
  const target = {
    transaction: async <T>(fn: (db: DbClient) => T | Promise<T>): Promise<T> => {
      const driver = await getDriver();
      return driver.transaction(async (tx) => fn(makeDbClient(() => Promise.resolve(tx))));
    },
    // The raw escape hatch. Values are still bound parameters - only the SQL
    // text is the caller's, which is the point of an escape hatch.
    query: async <R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]> => {
      const driver = await getDriver();
      return driver.query<R>(sql, params);
    },
    execute: async (sql: string, params?: readonly unknown[]) => {
      const driver = await getDriver();
      return driver.execute(sql, params);
    },
  };
  return new Proxy(target as unknown as DbClient, {
    get(t, prop) {
      if (prop in t) return (t as Record<string | symbol, unknown>)[prop];
      if (typeof prop !== 'string') return undefined;
      let client = cache.get(prop);
      if (!client) {
        client = tableClient(prop, getDriver);
        cache.set(prop, client);
      }
      return client;
    },
  });
}
