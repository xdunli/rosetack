// SQL generation for the data layer. Every identifier comes from a table
// definition (or is validated against one); every value is a `?` parameter.

import type { ColumnDefinition, ColumnKind, OrderBy, TableDefinition, Where } from './table.js';
import { toDbValue } from './table.js';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Quote an identifier, refusing anything that is not a plain name. */
export function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(`data: '${name}' is not a valid SQL identifier`);
  return `"${name}"`;
}

export function columnSqlType(kind: ColumnKind): string {
  switch (kind) {
    case 'integer':
    case 'boolean':
    case 'timestamp':
      return 'INTEGER';
    case 'real':
      return 'REAL';
    case 'blob':
      return 'BLOB';
    case 'text':
    case 'json':
    default:
      return 'TEXT';
  }
}

function defaultSql(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`data: a default must be a finite number, got ${value}`);
    return String(value);
  }
  if (typeof value === 'bigint') throw new Error('data: a default must not be a BigInt - use a number or a string literal');
  if (typeof value === 'function') throw new Error('data: a default must be a value, not a function - pass the result (e.g. Date.now())');
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Date) return String(value.getTime());
  if (typeof value === 'object') return quoteLiteral(JSON.stringify(value));
  return quoteLiteral(String(value));
}

/** The SQL literal a column definition's default renders to (null: none). */
export function defaultSqlOf(column: ColumnDefinition): string | null {
  return column.defaultValue === undefined ? null : defaultSql(column.defaultValue);
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * One column definition line, for CREATE TABLE (and ALTER TABLE ADD COLUMN).
 *
 * `AUTOINCREMENT` is only emitted for `.autoIncrement()`: a plain
 * `INTEGER PRIMARY KEY` already assigns max(rowid) + 1, while AUTOINCREMENT
 * keeps a monotonic `sqlite_sequence` counter that never reuses an id (see
 * the driver notes in docs/data-layer.md).
 *
 * For an ALTER, SQLite refuses UNIQUE columns outright, and a NOT NULL
 * column without a default when the table has rows. `columnSql` keeps a safe
 * NOT NULL DEFAULT; `generateMigration` refuses what is left.
 */
export function columnSql(column: ColumnDefinition, opts: { forAlter?: boolean; compositeMember?: boolean } = {}): string {
  const parts = [quoteIdent(column.name), columnSqlType(column.kind)];
  // A member of a table-level PRIMARY KEY carries no per-column PRIMARY KEY.
  const singlePk = column.primaryKey && !opts.forAlter && !opts.compositeMember;
  if (singlePk) {
    // AUTOINCREMENT must directly follow PRIMARY KEY (NOT NULL after it).
    parts.push('PRIMARY KEY');
    if (column.autoIncrement) parts.push('AUTOINCREMENT');
    parts.push('NOT NULL');
  } else if (column.notNull) {
    parts.push('NOT NULL');
  }
  if (column.unique && !opts.forAlter) parts.push('UNIQUE');
  // ALTER TABLE ADD COLUMN cannot carry UNIQUE or PRIMARY KEY, but it CAN (and
  // for a NOT NULL column on a non-empty table must) carry a DEFAULT - dropping
  // it would turn a valid migration into one SQLite always refuses.
  if (column.defaultValue !== undefined) parts.push(`DEFAULT ${defaultSql(column.defaultValue)}`);
  if (column.references) parts.push(`REFERENCES ${quoteIdent(column.references.table)} (${quoteIdent(column.references.column)})`);
  return parts.join(' ');
}

/** CREATE TABLE for a definition. `ifNotExists` is for the runtime's own setup,
 *  generated migrations use the plain form so a mistake surfaces. */
export function tableSql(definition: TableDefinition, opts: { ifNotExists?: boolean } = {}): string {
  const columns = Object.values(definition.columns);
  const compositePk = definition.primaryKey.length > 1;
  const lines = columns.map((column) => {
    // A member of the table-level PRIMARY KEY below: NOT NULL (it is a PK),
    // DEFAULT and REFERENCES stay on the line, but no per-column PRIMARY KEY.
    if (compositePk && column.primaryKey) return columnSql(column, { compositeMember: true });
    return columnSql(column);
  });
  if (compositePk) lines.push(`PRIMARY KEY (${definition.primaryKey.map(quoteIdent).join(', ')})`);
  return `CREATE TABLE ${opts.ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdent(definition.name)} (\n  ${lines.join(',\n  ')}\n)`;
}

export interface CompiledWhere {
  sql: string;
  params: unknown[];
}

const OPERATOR_KEYS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'like', 'notLike', 'contains', 'isNull', 'between']);

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Uint8Array) return false;
  return Object.keys(value).some((key) => OPERATOR_KEYS.has(key));
}

function columnOf(columns: Record<string, ColumnDefinition>, name: string): ColumnDefinition | undefined {
  if (columns[name]) return columns[name];
  // No definition registered: still refuse anything that is not a plain name.
  if (Object.keys(columns).length > 0) throw new Error(`data: unknown column '${name}'`);
  quoteIdent(name);
  return undefined;
}

/** Compile a where object to ` WHERE ...` (empty string for no filter). */
export function compileWhere(where: Where<any> | undefined, columns: Record<string, ColumnDefinition>): CompiledWhere {
  if (!where) return { sql: '', params: [] };
  const params: unknown[] = [];
  const parts: string[] = [];

  const push = (sql: string, values: unknown[] = []): void => {
    parts.push(sql);
    params.push(...values);
  };

  for (const [key, raw] of Object.entries(where)) {
    if (raw === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const list = raw as Where<any>[];
      if (!Array.isArray(list) || list.length === 0) continue;
      const inner = list.map((item) => compileWhere(item, columns));
      push(`(${inner.map((i) => i.sql.replace(/^ WHERE /, '')).join(key === 'AND' ? ' AND ' : ' OR ')})`, inner.flatMap((i) => i.params));
      continue;
    }
    const column = columnOf(columns, key);
    const name = quoteIdent(key);
    const bind = (value: unknown): unknown => toDbValue(column, value);

    if (raw === null || !isOperatorObject(raw)) {
      if (raw === null) push(`${name} IS NULL`);
      else push(`${name} = ?`, [bind(raw)]);
      continue;
    }
    for (const [op, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      switch (op) {
        case 'eq':
          if (value === null) push(`${name} IS NULL`);
          else push(`${name} = ?`, [bind(value)]);
          break;
        case 'ne':
          if (value === null) push(`${name} IS NOT NULL`);
          else push(`${name} <> ?`, [bind(value)]);
          break;
        case 'gt': push(`${name} > ?`, [bind(value)]); break;
        case 'gte': push(`${name} >= ?`, [bind(value)]); break;
        case 'lt': push(`${name} < ?`, [bind(value)]); break;
        case 'lte': push(`${name} <= ?`, [bind(value)]); break;
        case 'in': {
          const list = value as unknown[];
          if (!Array.isArray(list) || list.length === 0) push('0 = 1');
          else push(`${name} IN (${list.map(() => '?').join(', ')})`, list.map(bind));
          break;
        }
        case 'notIn': {
          const list = value as unknown[];
          if (!Array.isArray(list) || list.length === 0) push('1 = 1');
          else push(`${name} NOT IN (${list.map(() => '?').join(', ')})`, list.map(bind));
          break;
        }
        case 'like': push(`${name} LIKE ?`, [bind(value)]); break;
        case 'contains': {
          // A literal substring search: escape the LIKE wildcards in the term
          // and use '!' as the escape, so searching for '50%' does not match
          // everything starting with '50'.
          const text = String(value ?? '').replace(/[!%_]/g, (m) => '!' + m);
          push(`${name} LIKE ? ESCAPE '!'`, [bind('%' + text + '%')]);
          break;
        }
        case 'notLike': push(`${name} NOT LIKE ?`, [bind(value)]); break;
        case 'isNull': push(value ? `${name} IS NULL` : `${name} IS NOT NULL`); break;
        case 'between': {
          const pair = value as readonly unknown[];
          if (!Array.isArray(pair) || pair.length !== 2) throw new Error(`data: between needs [low, high] for '${key}'`);
          push(`${name} BETWEEN ? AND ?`, [bind(pair[0]), bind(pair[1])]);
          break;
        }
        default:
          throw new Error(`data: unknown where operator '${op}' on '${key}'`);
      }
    }
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

/** Compile orderBy to ` ORDER BY ...` (empty string for none). */
export function compileOrderBy(orderBy: OrderBy<any> | readonly OrderBy<any>[] | undefined, columns: Record<string, ColumnDefinition>): string {
  if (!orderBy) return '';
  const list = Array.isArray(orderBy) ? orderBy : [orderBy];
  const parts: string[] = [];
  for (const item of list) {
    const column = typeof item === 'string' ? item : item.column;
    columnOf(columns, column);
    const direction = typeof item === 'string' ? 'ASC' : (item.direction ?? 'ASC').toUpperCase();
    if (direction !== 'ASC' && direction !== 'DESC') throw new Error(`data: invalid order direction '${direction}'`);
    parts.push(`${quoteIdent(column)} ${direction}`);
  }
  return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
}

/** ` LIMIT ? OFFSET ?`, values bound like every other value. */
export function compileLimit(limit: number | undefined, offset: number | undefined): { sql: string; params: number[] } {
  const params: number[] = [];
  if (limit === undefined && offset === undefined) return { sql: '', params };
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 0) throw new Error('data: limit must be a non-negative integer');
    params.push(limit);
  }
  if (offset !== undefined) {
    if (!Number.isInteger(offset) || offset < 0) throw new Error('data: offset must be a non-negative integer');
    if (limit === undefined) params.push(-1);
    params.push(offset);
  }
  return { sql: ` LIMIT ?${offset !== undefined ? ' OFFSET ?' : ''}`, params };
}

/**
 * Split a migration file into statements: semicolons inside strings, quoted
 * identifiers and comments never split, and neither do the semicolons of a
 * `CREATE TRIGGER ... BEGIN ... END;` body (a trigger is one statement to
 * SQLite). Comments are dropped, whitespace-only fragments skipped.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let i = 0;
  // The trigger body depth: 1 after BEGIN of a CREATE TRIGGER, closed by END.
  let triggerBody = 0;
  const wordAt = (word: string): boolean => {
    if (sql.slice(i, i + word.length).toUpperCase() !== word) return false;
    const before = i === 0 ? ' ' : sql[i - 1];
    const after = sql[i + word.length] ?? ' ';
    return !/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after);
  };
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      current += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      current += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      current += ch;
      i++;
      while (i < sql.length) {
        current += sql[i];
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { current += sql[i + 1]; i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '[') {
      while (i < sql.length) { current += sql[i]; if (sql[i] === ']') { i++; break; } i++; }
      continue;
    }
    if (ch === ';') {
      if (triggerBody > 0) { current += ch; i++; continue; }
      if (current.trim()) out.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      if (wordAt('BEGIN')) {
        // CREATE TRIGGER ... BEGIN: every following semicolon is body text
        // until the matching END. A CASE ... END inside the body is balanced
        // by counting BEGIN/END pairs.
        if (triggerBody > 0) triggerBody++;
        else if (/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(current)) triggerBody = 1;
        current += sql.slice(i, i + 5);
        i += 5;
        continue;
      }
      if (wordAt('END') && triggerBody > 0) {
        triggerBody--;
        current += sql.slice(i, i + 3);
        i += 3;
        continue;
      }
      if (wordAt('CASE') && triggerBody > 0) {
        // A CASE expression's END must not close the trigger body; count it
        // as a nested block by remembering it on the same counter.
        triggerBody++;
        current += sql.slice(i, i + 4);
        i += 4;
        continue;
      }
    }
    current += ch;
    i++;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
