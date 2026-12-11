// The table client behind `$db.<table>`: a small typed query builder. Every
// value is a bound parameter and every identifier is checked against the table
// definition (or at least a plain-name regex), so a hostile key or value never
// becomes SQL text.

import type { DataDriver } from './types.js';
import type { InsertOf, OrderBy, RowOf, TableDefinition, Where } from './table.js';
import { fromDbRow, getTable, toDbValue } from './table.js';
import { compileLimit, compileOrderBy, compileWhere, quoteIdent } from './sql.js';

export interface FindOptions<T extends TableDefinition<any>> {
  where?: Where<T>;
  orderBy?: OrderBy<T> | readonly OrderBy<T>[];
  limit?: number;
  offset?: number;
  /** Columns to return; all of them when omitted. */
  select?: readonly (keyof T['columns'] & string)[];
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
    if (options?.select?.length) {
      checkColumns(definition(), name, options.select as string[]);
      select = options.select.map((column) => quoteIdent(column as string)).join(', ');
    }
    const driver = await getDriver();
    const rows = await driver.query<Record<string, unknown>>(
      `SELECT ${select} FROM ${quoteIdent(name)}${where.sql}${order}${limit.sql}`,
      [...where.params, ...limit.params],
    );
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
    const result = await driver.execute(
      `INSERT INTO ${quoteIdent(name)} (${names.map(quoteIdent).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      params,
    );
    const pk = def?.primaryKey[0];
    const id = pk ? record[pk] ?? result.lastInsertRowid : null;
    if (pk && id !== null && id !== undefined) {
      const row = await findOne({ where: { [pk]: id } as Where<T> });
      if (row) return row;
    }
    return convert(record);
  };

  const insert = async (values: InsertOf<T> | readonly InsertOf<T>[]): Promise<RowOf<T> | RowOf<T>[]> => {
    if (Array.isArray(values)) return Promise.all(values.map((value) => insertOne(value)));
    return insertOne(values as InsertOf<T>);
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

  return {
    name,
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
