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
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Date) return String(value.getTime());
  if (typeof value === 'object') return quoteLiteral(JSON.stringify(value));
  return quoteLiteral(String(value));
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** One column definition line, for CREATE TABLE (and ALTER TABLE ADD COLUMN). */
export function columnSql(column: ColumnDefinition, opts: { forAlter?: boolean } = {}): string {
  const parts = [quoteIdent(column.name), columnSqlType(column.kind)];
  const singlePk = column.primaryKey && !opts.forAlter;
  if (singlePk) {
    parts.push('PRIMARY KEY');
    if (column.autoIncrement || column.kind === 'integer') parts.push('AUTOINCREMENT');
  } else if (column.notNull) {
    parts.push('NOT NULL');
  }
  if (column.unique && !opts.forAlter) parts.push('UNIQUE');
  if (column.defaultValue !== undefined && !opts.forAlter) parts.push(`DEFAULT ${defaultSql(column.defaultValue)}`);
  if (column.references) parts.push(`REFERENCES ${quoteIdent(column.references.table)} (${quoteIdent(column.references.column)})`);
  return parts.join(' ');
}

/** CREATE TABLE for a definition. `ifNotExists` is for the runtime's own setup,
 *  generated migrations use the plain form so a mistake surfaces. */
export function tableSql(definition: TableDefinition, opts: { ifNotExists?: boolean } = {}): string {
  const columns = Object.values(definition.columns);
  const compositePk = definition.primaryKey.length > 1;
  const lines = columns.map((column) => {
    if (compositePk && column.primaryKey) return `${quoteIdent(column.name)} ${columnSqlType(column.kind)} NOT NULL`;
    return columnSql(column);
  });
  if (compositePk) lines.push(`PRIMARY KEY (${definition.primaryKey.map(quoteIdent).join(', ')})`);
  return `CREATE TABLE ${opts.ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdent(definition.name)} (\n  ${lines.join(',\n  ')}\n)`;
}

export interface CompiledWhere {
  sql: string;
  params: unknown[];
}

const OPERATOR_KEYS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'like', 'notLike', 'isNull', 'between']);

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
 * identifiers and comments never split. Comments are dropped, whitespace-only
 * fragments skipped.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let i = 0;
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
      if (current.trim()) out.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
