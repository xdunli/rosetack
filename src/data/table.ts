// Table definitions: the TypeScript schema the data layer compiles to SQL and
// uses to type every query result. Zero dependencies - a definition is plain
// data, registered on globalThis so the runtime bundle and the app bundle (two
// copies in one process) share one registry.

import { normalizeParam } from './types.js';

export type ColumnKind = 'integer' | 'text' | 'real' | 'boolean' | 'timestamp' | 'json' | 'blob';

export interface ColumnDefinition<T = unknown, NotNull extends boolean = boolean> {
  readonly name: string;
  readonly kind: ColumnKind;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly notNull: NotNull;
  readonly autoIncrement: boolean;
  readonly defaultValue?: unknown;
  readonly references?: { table: string; column: string };
  /** Phantom: carries the TS type of a row value. Never exists at runtime. */
  readonly _type?: T;
}

interface ColumnOptions {
  primaryKey: boolean;
  unique: boolean;
  notNull: boolean;
  autoIncrement: boolean;
  defaultValue?: unknown;
  references?: { table: string; column: string };
}

const COLUMN_DEFAULTS: ColumnOptions = {
  primaryKey: false,
  unique: false,
  notNull: false,
  autoIncrement: false,
};

/**
 * One column. Chain the constraints:
 * `integer().primaryKey()`, `text().unique().notNull()`, `timestamp().default(Date.now)`.
 *
 * `NotNull` is the type-level record of `.notNull()`/`.primaryKey()`: it lets
 * `RowOf` say `string | null` for a plain `text()` (the runtime returns null
 * for a missing value) and plain `string` for a NOT NULL one.
 */
export class ColumnBuilder<T, NotNull extends boolean = false> {
  private readonly kind: ColumnKind;
  private readonly options: ColumnOptions;

  constructor(kind: ColumnKind, options: ColumnOptions = COLUMN_DEFAULTS) {
    this.kind = kind;
    this.options = options;
  }

  private with(patch: Partial<ColumnOptions>): ColumnBuilder<T, NotNull> {
    return new ColumnBuilder<T, NotNull>(this.kind, { ...this.options, ...patch });
  }

  primaryKey(): ColumnBuilder<T, true> {
    return this.with({ primaryKey: true, notNull: true }) as ColumnBuilder<T, true>;
  }

  unique(): ColumnBuilder<T, NotNull> {
    return this.with({ unique: true });
  }

  notNull(): ColumnBuilder<T, true> {
    return this.with({ notNull: true }) as ColumnBuilder<T, true>;
  }

  autoIncrement(): ColumnBuilder<T, NotNull> {
    return this.with({ autoIncrement: true });
  }

  default(value: T): ColumnBuilder<T, NotNull> {
    return this.with({ defaultValue: value });
  }

  references(table: string, column = 'id'): ColumnBuilder<T, NotNull> {
    return this.with({ references: { table, column } });
  }

  /** Internal: defineTable stamps the property name and freezes the definition. */
  define(name: string): ColumnDefinition<T, NotNull> {
    const value = this.options.defaultValue;
    // A default must be a value SQLite can store: a function's source text or
    // NaN would become a bogus DEFAULT clause.
    if (typeof value === 'function') {
      throw new Error(`defineTable: '${name}' default must be a value, not a function - pass the result, e.g. .default(Date.now())`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`defineTable: '${name}' default must be a finite number, got ${value}`);
    }
    if (typeof value === 'bigint') {
      throw new Error(`defineTable: '${name}' default must not be a BigInt - use a number or a string literal`);
    }
    return Object.freeze({
      name,
      kind: this.kind,
      ...this.options,
      ...(this.options.defaultValue !== undefined ? { defaultValue: this.options.defaultValue } : {}),
    }) as ColumnDefinition<T, NotNull>;
  }
}

export function integer(): ColumnBuilder<number> {
  return new ColumnBuilder<number>('integer');
}

export function text(): ColumnBuilder<string> {
  return new ColumnBuilder<string>('text');
}

export function real(): ColumnBuilder<number> {
  return new ColumnBuilder<number>('real');
}

export function boolean(): ColumnBuilder<boolean> {
  return new ColumnBuilder<boolean>('boolean');
}

/** Epoch milliseconds in the database, a Date in every row. */
export function timestamp(): ColumnBuilder<Date> {
  return new ColumnBuilder<Date>('timestamp');
}

/** JSON text in the database, the parsed value in every row. */
export function json<T = unknown>(): ColumnBuilder<T> {
  return new ColumnBuilder<T>('json');
}

export function blob(): ColumnBuilder<Uint8Array> {
  return new ColumnBuilder<Uint8Array>('blob');
}

export type AnyColumn = ColumnBuilder<unknown, boolean> | ColumnDefinition<unknown>;

export type NormalizeColumn<C> =
  C extends ColumnBuilder<infer T, infer N> ? ColumnDefinition<T, N> :
  C extends ColumnDefinition<infer T, infer N> ? ColumnDefinition<T, N> :
  never;

export interface TableDefinition<C extends Record<string, ColumnDefinition<any, any>> = Record<string, ColumnDefinition<any, any>>> {
  readonly name: string;
  readonly columns: C;
  readonly primaryKey: readonly string[];
}

/**
 * A row as the database returns it: a nullable column is `V | null` (SQLite
 * stores and returns NULL), a NOT NULL or primary key column is just `V`.
 */
export type RowOf<T extends TableDefinition<any>> = {
  [K in keyof T['columns']]: T['columns'][K] extends ColumnDefinition<infer V, infer N>
    ? N extends true ? V : V | null
    : unknown;
};

/** A value to insert: a NOT NULL column takes no null, a nullable one does,
 *  and every column may be omitted (defaults, auto-assigned ids). */
export type InsertOf<T extends TableDefinition<any>> = Partial<RowOf<T>>;

export type WhereOperators<V> = {
  eq?: V;
  ne?: V;
  gt?: V;
  gte?: V;
  lt?: V;
  lte?: V;
  in?: readonly V[];
  notIn?: readonly V[];
  like?: string;
  notLike?: string;
  /** Case-insensitive substring; % and _ in the value are literal. */
  contains?: string;
  isNull?: boolean;
  between?: readonly [V, V];
};

export type WhereValue<V> = V | null | WhereOperators<V>;

export type Where<T extends TableDefinition<any>> = {
  [K in keyof T['columns']]?: WhereValue<RowOf<T>[K]>;
} & {
  AND?: readonly Where<T>[];
  OR?: readonly Where<T>[];
};

export type OrderDirection = 'asc' | 'desc' | 'ASC' | 'DESC';

export type OrderBy<T extends TableDefinition<any>> =
  | (keyof T['columns'] & string)
  | { column: keyof T['columns'] & string; direction?: OrderDirection };

/** Every definition in this process, shared across bundled copies. */
const registry: Map<string, TableDefinition> = (() => {
  const g = globalThis as { __rosetackDataTables?: Map<string, TableDefinition> };
  return (g.__rosetackDataTables ??= new Map());
})();

export function registerTable(definition: TableDefinition): void {
  registry.set(definition.name, definition);
}

export function getTable(name: string): TableDefinition | undefined {
  return registry.get(name);
}

export function definedTables(): TableDefinition[] {
  return [...registry.values()];
}

/**
 * Declare a table. The definition is both the migration source (see
 * `rosetack db generate`) and the type the query builder infers:
 *
 *     const users = defineTable('users', {
 *       id: integer().primaryKey(),
 *       email: text().unique().notNull(),
 *       age: integer(),
 *     });
 *     const row = await $db.users.findOne({ where: { email } }); // { id, email, age }
 */
export function defineTable<const Name extends string, C extends Record<string, AnyColumn>>(
  name: Name,
  columns: C,
): TableDefinition<{ [K in keyof C]: NormalizeColumn<C[K]> }> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`defineTable: '${name}' is not a valid table name`);
  }
  const built = {} as Record<string, ColumnDefinition>;
  for (const [key, column] of Object.entries(columns)) {
    if (!(column instanceof ColumnBuilder)) {
      throw new Error(`defineTable('${name}'): column '${key}' is not a column builder (use integer(), text(), ...)`);
    }
    built[key] = column.define(key);
  }
  const primaryKey = Object.values(built).filter((c) => c.primaryKey).map((c) => c.name);
  const definition = Object.freeze({ name, columns: Object.freeze(built), primaryKey: Object.freeze(primaryKey) }) as unknown as TableDefinition<{ [K in keyof C]: NormalizeColumn<C[K]> }>;
  registerTable(definition);
  return definition;
}

/**
 * A JS value in the database's own representation.
 *
 * A `json` column stores JSON text: every value, a string included, is
 * `JSON.stringify`-ed (the string '123' stores the JSON string "123", not the
 * number 123). `fromDbValue` parses it back, so a roundtrip returns the value
 * you wrote. A pre-encoded JSON document is not special-cased: pass the value,
 * not its text. The stringified result is checked, so a BigInt, a cycle or
 * `undefined` fails here with the column name instead of being stored as junk.
 */
export function toDbValue(column: ColumnDefinition | undefined, value: unknown): unknown {
  if (!column) return normalizeParam(value);
  if (value === null || value === undefined) return null;
  switch (column.kind) {
    case 'boolean':
      return value ? 1 : 0;
    case 'timestamp':
      return value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(String(value));
    case 'json': {
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`data: '${column.name}' is a json column and ${describeJsonFailure(value)} cannot be stored as JSON (${detail})`);
      }
      if (text === undefined) {
        throw new Error(`data: '${column.name}' is a json column and ${describeJsonFailure(value)} cannot be stored as JSON`);
      }
      return text;
    }
    case 'blob':
      return value;
    default:
      return normalizeParam(value);
  }
}

function describeJsonFailure(value: unknown): string {
  if (typeof value === 'bigint') return `a BigInt (${value})`;
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'symbol') return 'a symbol';
  return `a value of type ${typeof value}`;
}

/** A database value in the JS type the column declared. */
export function fromDbValue(column: ColumnDefinition | undefined, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (!column) return value;
  switch (column.kind) {
    case 'boolean':
      return value === true || value === 1 || value === 1n || value === '1' || value === 'true';
    case 'timestamp':
      return value instanceof Date ? value : new Date(Number(value));
    case 'json':
      if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return value; }
      }
      return value;
    case 'integer':
    case 'real':
      return typeof value === 'bigint' ? Number(value) : value;
    default:
      return value;
  }
}

export function fromDbRow<T extends TableDefinition<any>>(definition: T | undefined, row: Record<string, unknown>): RowOf<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = fromDbValue(definition?.columns[key], value);
  }
  return out as RowOf<T>;
}
