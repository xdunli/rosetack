// The in-memory driver: zero configuration, zero native modules. It speaks the
// same SQL subset the query builder and the migration runner emit, so a test
// exercises the real SQL path (parameter binding included) on any Node.

import type { DataDriver, ExecuteResult } from './types.js';
import { SerialQueue, normalizeParams } from './types.js';
import { splitStatements } from './sql.js';

type Row = Record<string, unknown>;

interface MemoryColumn {
  name: string;
  type: string;
  pk: boolean;
  notNull: boolean;
  unique: boolean;
  autoIncrement: boolean;
  defaultSql?: string;
}

interface MemoryIndex {
  name: string;
  columns: string[];
}

interface MemoryTable {
  name: string;
  columns: MemoryColumn[];
  rows: Row[];
  indexes: MemoryIndex[];
  sql: string;
}

interface StatementResult extends ExecuteResult {
  rows: Row[];
}

type TokenType = 'word' | 'string' | 'number' | 'param' | 'punct';

interface Token {
  type: TokenType;
  value: string;
}

const PUNCT = ['<=', '>=', '<>', '!=', '||', '(', ')', ',', ';', '=', '<', '>', '+', '-', '*', '.', '%'];

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (ch === '/' && sql[i + 1] === '*') { i += 2; while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++; i += 2; continue; }
    if (ch === "'") {
      let value = '';
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { value += "'"; i += 2; continue; }
          i++;
          break;
        }
        value += sql[i++];
      }
      tokens.push({ type: 'string', value });
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let value = '';
      i++;
      while (i < sql.length && sql[i] !== close) value += sql[i++];
      i++;
      tokens.push({ type: 'word', value });
      continue;
    }
    if (ch === '?') { tokens.push({ type: 'param', value: '?' }); i++; continue; }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      let value = '';
      while (i < sql.length && /[0-9.]/.test(sql[i])) value += sql[i++];
      tokens.push({ type: 'number', value });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let value = '';
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) value += sql[i++];
      tokens.push({ type: 'word', value });
      continue;
    }
    const multi = PUNCT.find((p) => p.length > 1 && sql.startsWith(p, i));
    if (multi) { tokens.push({ type: 'punct', value: multi }); i += multi.length; continue; }
    tokens.push({ type: 'punct', value: ch });
    i++;
  }
  return tokens;
}

class Cursor {
  readonly tokens: Token[];
  readonly params: unknown[];
  pos = 0;
  paramIndex = 0;

  constructor(tokens: Token[], params: unknown[]) {
    this.tokens = tokens;
    this.params = params;
  }

  atEnd(): boolean { return this.pos >= this.tokens.length; }
  peek(): Token | undefined { return this.tokens[this.pos]; }
  next(): Token { const token = this.tokens[this.pos]; if (!token) throw new Error('data: unexpected end of SQL'); this.pos++; return token; }
  peekWord(): string | undefined { const token = this.peek(); return token && token.type === 'word' ? token.value.toUpperCase() : undefined; }
  matchWord(word: string): boolean {
    const token = this.peek();
    if (token && token.type === 'word' && token.value.toUpperCase() === word.toUpperCase()) { this.pos++; return true; }
    return false;
  }
  expectWord(word: string): void { if (!this.matchWord(word)) throw new Error(`data: expected ${word} near '${this.peek()?.value ?? 'end'}'`); }
  matchPunct(value: string): boolean {
    const token = this.peek();
    if (token && token.type === 'punct' && token.value === value) { this.pos++; return true; }
    return false;
  }
  expectPunct(value: string): void { if (!this.matchPunct(value)) throw new Error(`data: expected '${value}' near '${this.peek()?.value ?? 'end'}'`); }
  identifier(): string {
    const token = this.next();
    if (token.type !== 'word') throw new Error(`data: expected an identifier, got '${token.value}'`);
    return token.value;
  }
  identifierList(): string[] {
    const list = [this.identifier()];
    while (this.matchPunct(',')) list.push(this.identifier());
    return list;
  }
  value(): unknown {
    const token = this.next();
    switch (token.type) {
      case 'param': return this.params[this.paramIndex++];
      case 'string': return token.value;
      case 'number': return Number(token.value);
      case 'word': {
        const upper = token.value.toUpperCase();
        if (upper === 'NULL') return null;
        if (upper === 'TRUE') return 1;
        if (upper === 'FALSE') return 0;
        if (upper === 'CURRENT_TIMESTAMP') return new Date().toISOString();
        if (upper === 'CURRENT_DATE') return new Date().toISOString().slice(0, 10);
        throw new Error(`data: unexpected literal '${token.value}'`);
      }
      default:
        throw new Error(`data: unexpected token '${token.value}'`);
    }
  }
}

function cloneTables(tables: Map<string, MemoryTable>): Map<string, MemoryTable> {
  const out = new Map<string, MemoryTable>();
  for (const [key, table] of tables) {
    out.set(key, {
      ...table,
      columns: table.columns.map((c) => ({ ...c })),
      indexes: table.indexes.map((i) => ({ ...i, columns: [...i.columns] })),
      rows: table.rows.map((row) => ({ ...row })),
    });
  }
  return out;
}

function columnKey(table: MemoryTable, name: string): string | undefined {
  const lower = name.toLowerCase();
  return table.columns.find((c) => c.name.toLowerCase() === lower)?.name;
}

function uniqueSets(table: MemoryTable): Array<{ name: string; columns: string[] }> {
  const sets: Array<{ name: string; columns: string[] }> = table.indexes.map((i) => ({ name: i.name, columns: i.columns }));
  for (const column of table.columns) {
    if (column.unique) sets.push({ name: `sqlite_autoindex_${table.name}_${sets.length + 1}`, columns: [column.name] });
  }
  return sets;
}

function uniqueKey(row: Row, columns: string[]): string {
  return JSON.stringify(columns.map((c) => {
    const value = row[c];
    return value === null || value === undefined ? null : typeof value === 'bigint' ? value.toString() : value;
  }));
}

function evalDefault(sql: string | undefined): unknown {
  if (sql === undefined) return null;
  const trimmed = sql.trim();
  if (!trimmed) return null;
  if (/^null$/i.test(trimmed)) return null;
  if (/^true$/i.test(trimmed)) return 1;
  if (/^false$/i.test(trimmed)) return 0;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  if (/^current_timestamp$/i.test(trimmed)) return new Date().toISOString();
  return trimmed;
}

function likeToRegex(pattern: string): RegExp {
  let source = '^';
  for (const ch of pattern) {
    if (ch === '%') source += '[\\s\\S]*';
    else if (ch === '_') source += '[\\s\\S]';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(source + '$', 'i');
}

type Predicate = (row: Row) => boolean;
type Operand = (row: Row) => unknown;

function compareValues(left: unknown, op: string, right: unknown): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  const a = typeof left === 'bigint' ? Number(left) : left;
  const b = typeof right === 'bigint' ? Number(right) : right;
  switch (op) {
    case '=': return a === b || String(a) === String(b);
    case '<>':
    case '!=': return !(a === b || String(a) === String(b));
    case '<': return (a as never) < (b as never);
    case '<=': return (a as never) <= (b as never);
    case '>': return (a as never) > (b as never);
    case '>=': return (a as never) >= (b as never);
    default: throw new Error(`data: unknown comparison '${op}'`);
  }
}

function parseExpression(c: Cursor, table: MemoryTable): Predicate {
  const parseOr = (): Predicate => {
    let left = parseAnd();
    while (c.matchWord('OR')) {
      const right = parseAnd();
      const prev = left;
      left = (row) => prev(row) || right(row);
    }
    return left;
  };
  const parseAnd = (): Predicate => {
    let left = parseNot();
    while (c.matchWord('AND')) {
      const right = parseNot();
      const prev = left;
      left = (row) => prev(row) && right(row);
    }
    return left;
  };
  const parseNot = (): Predicate => {
    if (c.matchWord('NOT')) {
      const inner = parseNot();
      return (row) => !inner(row);
    }
    return parsePrimary();
  };
  const parseOperand = (): Operand => {
    const token = c.next();
    if (token.type === 'param') {
      const value = c.params[c.paramIndex++];
      return () => value;
    }
    if (token.type === 'string') return () => token.value;
    if (token.type === 'number') return () => Number(token.value);
    if (token.type === 'word') {
      const upper = token.value.toUpperCase();
      if (upper === 'NULL') return () => null;
      if (upper === 'TRUE') return () => 1;
      if (upper === 'FALSE') return () => 0;
      const actual = columnKey(table, token.value);
      if (!actual) throw new Error(`data: unknown column '${token.value}' in '${table.name}'`);
      return (row) => row[actual];
    }
    throw new Error(`data: unexpected token '${token.value}' in expression`);
  };
  const parsePrimary = (): Predicate => {
    if (c.matchPunct('(')) {
      const inner = parseOr();
      c.expectPunct(')');
      return inner;
    }
    const left = parseOperand();
    if (c.matchWord('IS')) {
      const negate = c.matchWord('NOT');
      c.expectWord('NULL');
      return (row) => (negate ? left(row) != null : left(row) == null);
    }
    if (c.matchWord('NOT')) {
      if (c.matchWord('IN')) {
        c.expectPunct('(');
        const list: Operand[] = [];
        if (!c.matchPunct(')')) {
          do { list.push(parseOperand()); } while (c.matchPunct(','));
          c.expectPunct(')');
        }
        return (row) => !list.some((item) => compareValues(left(row), '=', item(row)));
      }
      if (c.matchWord('LIKE')) {
        const right = parseOperand();
        return (row) => {
          const value = left(row);
          const pattern = right(row);
          return value != null && pattern != null && !likeToRegex(String(pattern)).test(String(value));
        };
      }
      throw new Error('data: unsupported NOT expression');
    }
    if (c.matchWord('IN')) {
      c.expectPunct('(');
      const list: Operand[] = [];
      if (!c.matchPunct(')')) {
        do { list.push(parseOperand()); } while (c.matchPunct(','));
        c.expectPunct(')');
      }
      return (row) => list.some((item) => compareValues(left(row), '=', item(row)));
    }
    if (c.matchWord('LIKE')) {
      const right = parseOperand();
      return (row) => {
        const value = left(row);
        const pattern = right(row);
        return value != null && pattern != null && likeToRegex(String(pattern)).test(String(value));
      };
    }
    const token = c.peek();
    if (token && token.type === 'punct' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(token.value)) {
      const op = c.next().value;
      const right = parseOperand();
      return (row) => compareValues(left(row), op, right(row));
    }
    return (row) => Boolean(left(row));
  };
  return parseOr();
}

function sortValue(value: unknown): unknown {
  return typeof value === 'bigint' ? Number(value) : value;
}

function compareForSort(a: unknown, b: unknown): number {
  const left = sortValue(a);
  const right = sortValue(b);
  if (left == null && right == null) return 0;
  if (left == null) return -1;
  if (right == null) return 1;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  const ls = String(left);
  const rs = String(right);
  return ls < rs ? -1 : ls > rs ? 1 : 0;
}

export class MemoryDriver implements DataDriver {
  readonly kind = 'memory' as const;
  private tables = new Map<string, MemoryTable>();
  private readonly queue = new SerialQueue();
  private manualSnapshot: Map<string, MemoryTable> | null = null;

  async execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult> {
    return this.queue.run(() => this.exec(sql, normalizeParams(params)));
  }

  async query<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    const rows = await this.queue.run(() => this.exec(sql, normalizeParams(params)).rows);
    return rows as T[];
  }

  async transaction<T>(fn: (tx: DataDriver) => T | Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      const snapshot = cloneTables(this.tables);
      const tx: DataDriver = {
        kind: 'memory',
        execute: async (sql, params) => this.exec(sql, normalizeParams(params)),
        query: async <T>(sql: string, params?: readonly unknown[]): Promise<T[]> => this.exec(sql, normalizeParams(params)).rows as T[],
        transaction: async () => { throw new Error('data: nested transactions are not supported by the memory driver'); },
        close: async () => {},
      };
      try {
        return await fn(tx);
      } catch (err) {
        this.tables = snapshot;
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    this.tables.clear();
  }

  /** Test/inspection seam: the rows of a table, without SQL. */
  snapshot(name: string): Row[] {
    return (this.tables.get(name.toLowerCase())?.rows ?? []).map((row) => ({ ...row }));
  }

  private exec(sql: string, params: unknown[]): StatementResult {
    const out: StatementResult = { changes: 0, lastInsertRowid: null, rows: [] };
    for (const statement of splitStatements(sql)) {
      const result = this.runOne(statement, params);
      out.changes += result.changes;
      if (result.lastInsertRowid !== null) out.lastInsertRowid = result.lastInsertRowid;
      if (result.rows.length) out.rows = result.rows;
    }
    return out;
  }

  private table(name: string): MemoryTable {
    const table = this.tables.get(name.toLowerCase());
    if (!table) throw new Error(`data: no such table: ${name}`);
    return table;
  }

  private runOne(sql: string, params: unknown[]): StatementResult {
    const c = new Cursor(tokenize(sql), params);
    const head = c.peekWord();
    switch (head) {
      case 'CREATE': return this.create(c);
      case 'DROP': return this.drop(c);
      case 'ALTER': return this.alter(c);
      case 'INSERT': return this.insert(c);
      case 'SELECT': return this.select(c);
      case 'UPDATE': return this.update(c);
      case 'DELETE': return this.delete(c);
      case 'PRAGMA': return this.pragma(c);
      case 'BEGIN': this.manualSnapshot = cloneTables(this.tables); return { changes: 0, lastInsertRowid: null, rows: [] };
      case 'COMMIT': this.manualSnapshot = null; return { changes: 0, lastInsertRowid: null, rows: [] };
      case 'ROLLBACK':
        if (this.manualSnapshot) this.tables = this.manualSnapshot;
        this.manualSnapshot = null;
        return { changes: 0, lastInsertRowid: null, rows: [] };
      default:
        throw new Error(`data: memory driver does not support '${sql.slice(0, 60)}'`);
    }
  }

  private create(c: Cursor): StatementResult {
    c.expectWord('CREATE');
    const unique = c.matchWord('UNIQUE');
    if (c.matchWord('INDEX')) return this.createIndex(c, unique);
    c.expectWord('TABLE');
    let ifNotExists = false;
    if (c.matchWord('IF')) { c.expectWord('NOT'); c.expectWord('EXISTS'); ifNotExists = true; }
    const name = c.identifier();
    c.expectPunct('(');
    const columns: MemoryColumn[] = [];
    const tableUniques: string[][] = [];
    let compositePk: string[] = [];
    while (!c.matchPunct(')')) {
      const word = c.peekWord();
      if (word === 'PRIMARY') {
        c.next(); c.expectWord('KEY'); c.expectPunct('(');
        compositePk = c.identifierList();
        c.expectPunct(')');
      } else if (word === 'UNIQUE') {
        c.next(); c.expectPunct('(');
        tableUniques.push(c.identifierList());
        c.expectPunct(')');
      } else if (word === 'FOREIGN' || word === 'CONSTRAINT' || word === 'CHECK') {
        let depth = 0;
        while (!c.atEnd()) {
          const token = c.peek()!;
          if (token.type === 'punct' && token.value === '(') depth++;
          if (token.type === 'punct' && token.value === ')') {
            if (depth === 0) break;
            depth--;
          }
          if (token.type === 'punct' && token.value === ',' && depth === 0) break;
          c.next();
        }
      } else {
        columns.push(this.parseColumn(c));
      }
      c.matchPunct(',');
    }
    for (const pk of compositePk) {
      const column = columns.find((col) => col.name === pk);
      if (column) { column.pk = true; column.notNull = true; }
    }
    if (this.tables.has(name.toLowerCase())) {
      if (ifNotExists) return { changes: 0, lastInsertRowid: null, rows: [] };
      throw new Error(`data: table ${name} already exists`);
    }
    const table: MemoryTable = { name, columns, rows: [], indexes: [], sql: '' };
    for (const cols of tableUniques) table.indexes.push({ name: `sqlite_autoindex_${name}_${table.indexes.length + 1}`, columns: cols });
    this.tables.set(name.toLowerCase(), table);
    return { changes: 0, lastInsertRowid: null, rows: [] };
  }

  private parseColumn(c: Cursor): MemoryColumn {
    const name = c.identifier();
    const column: MemoryColumn = { name, type: 'TEXT', pk: false, notNull: false, unique: false, autoIncrement: false };
    const constraintWords = new Set(['PRIMARY', 'NOT', 'UNIQUE', 'DEFAULT', 'REFERENCES', 'CHECK', 'COLLATE', 'CONSTRAINT', 'GENERATED']);
    const type = c.peek();
    if (type && type.type === 'word' && !constraintWords.has(type.value.toUpperCase())) {
      column.type = c.next().value.toUpperCase();
      // Multi-word types (DOUBLE PRECISION, ...) - keep the first, skip the rest.
      while (c.peek()?.type === 'word' && !constraintWords.has(c.peek()!.value.toUpperCase())) c.next();
    }
    while (!c.atEnd()) {
      const token = c.peek()!;
      if (token.type === 'punct' && (token.value === ',' || token.value === ')')) break;
      if (c.matchWord('PRIMARY')) {
        c.expectWord('KEY');
        column.pk = true;
        column.notNull = true;
        if (c.matchWord('AUTOINCREMENT')) column.autoIncrement = true;
      } else if (c.matchWord('NOT')) {
        c.expectWord('NULL');
        column.notNull = true;
      } else if (c.matchWord('UNIQUE')) {
        column.unique = true;
      } else if (c.matchWord('DEFAULT')) {
        const values: string[] = [];
        let depth = 0;
        while (!c.atEnd()) {
          const next = c.peek()!;
          if (next.type === 'punct' && next.value === '(') depth++;
          if (next.type === 'punct' && next.value === ')') {
            if (depth === 0) break;
            depth--;
          }
          if (next.type === 'punct' && next.value === ',' && depth === 0) break;
          const consumed = c.next();
          values.push(consumed.type === 'string' ? `'${consumed.value.replace(/'/g, "''")}'` : consumed.value);
        }
        column.defaultSql = values.join(' ');
      } else if (c.matchWord('REFERENCES')) {
        c.identifier();
        if (c.matchPunct('(')) { c.identifier(); c.expectPunct(')'); }
      } else if (c.matchWord('CHECK')) {
        if (c.matchPunct('(')) { let depth = 1; while (depth > 0 && !c.atEnd()) { const t = c.next(); if (t.value === '(') depth++; if (t.value === ')') depth--; } }
      } else if (c.matchWord('COLLATE')) {
        c.identifier();
      } else if (c.matchWord('CONSTRAINT')) {
        c.identifier();
      } else if (c.matchWord('GENERATED')) {
        c.matchWord('ALWAYS');
        c.matchWord('AS');
        if (c.matchPunct('(')) { let depth = 1; while (depth > 0 && !c.atEnd()) { const t = c.next(); if (t.value === '(') depth++; if (t.value === ')') depth--; } }
        c.matchWord('STORED');
        c.matchWord('VIRTUAL');
      } else {
        c.next();
      }
    }
    return column;
  }

  private createIndex(c: Cursor, unique: boolean): StatementResult {
    let ifNotExists = false;
    if (c.matchWord('IF')) { c.expectWord('NOT'); c.expectWord('EXISTS'); ifNotExists = true; }
    const name = c.identifier();
    c.expectWord('ON');
    const table = this.table(c.identifier());
    c.expectPunct('(');
    const columns = c.identifierList().map((col) => columnKey(table, col) ?? col);
    c.expectPunct(')');
    if (!unique) return { changes: 0, lastInsertRowid: null, rows: [] };
    if (table.indexes.some((i) => i.name === name)) {
      if (ifNotExists) return { changes: 0, lastInsertRowid: null, rows: [] };
      throw new Error(`data: index ${name} already exists`);
    }
    table.indexes.push({ name, columns });
    return { changes: 0, lastInsertRowid: null, rows: [] };
  }

  private drop(c: Cursor): StatementResult {
    c.expectWord('DROP');
    c.expectWord('TABLE');
    let ifExists = false;
    if (c.matchWord('IF')) { c.expectWord('EXISTS'); ifExists = true; }
    const name = c.identifier();
    if (!this.tables.delete(name.toLowerCase()) && !ifExists) throw new Error(`data: no such table: ${name}`);
    return { changes: 0, lastInsertRowid: null, rows: [] };
  }

  private alter(c: Cursor): StatementResult {
    c.expectWord('ALTER');
    c.expectWord('TABLE');
    const table = this.table(c.identifier());
    if (!c.matchWord('ADD')) throw new Error('data: only ALTER TABLE ... ADD COLUMN is supported');
    c.matchWord('COLUMN');
    const column = this.parseColumn(c);
    if (table.columns.some((col) => col.name.toLowerCase() === column.name.toLowerCase())) throw new Error(`data: column ${column.name} already exists`);
    table.columns.push(column);
    for (const row of table.rows) row[column.name] = evalDefault(column.defaultSql);
    return { changes: 0, lastInsertRowid: null, rows: [] };
  }

  private insert(c: Cursor): StatementResult {
    c.expectWord('INSERT');
    let mode = 'ABORT';
    if (c.matchWord('OR')) mode = c.next().value.toUpperCase();
    c.expectWord('INTO');
    const table = this.table(c.identifier());
    let columns: string[] | null = null;
    if (c.matchPunct('(')) {
      columns = c.identifierList().map((name) => columnKey(table, name) ?? name);
      c.expectPunct(')');
    }
    c.expectWord('VALUES');
    const groups: unknown[][] = [];
    do {
      c.expectPunct('(');
      const values: unknown[] = [];
      while (!c.matchPunct(')')) {
        values.push(c.value());
        if (!c.matchPunct(',')) { c.expectPunct(')'); break; }
      }
      groups.push(values);
    } while (c.matchPunct(','));

    let changes = 0;
    let lastInsertRowid: number | null = null;
    const names = columns ?? table.columns.map((col) => col.name);
    const sets = uniqueSets(table);
    for (const values of groups) {
      const row: Row = {};
      for (const column of table.columns) {
        row[column.name] = column.pk && column.type === 'INTEGER' ? null : evalDefault(column.defaultSql);
      }
      for (let i = 0; i < names.length; i++) row[names[i]] = values[i] ?? null;
      const pk = table.columns.find((col) => col.pk);
      if (pk && row[pk.name] == null) {
        const max = table.rows.reduce((top, existing) => Math.max(top, Number(existing[pk.name]) || 0), 0);
        row[pk.name] = max + 1;
      }
      for (const column of table.columns) {
        if (column.notNull && row[column.name] == null) throw new Error(`data: NOT NULL constraint failed: ${table.name}.${column.name}`);
      }
      let conflict: Row | undefined;
      let conflictName = '';
      for (const set of sets) {
        const key = uniqueKey(row, set.columns);
        conflict = table.rows.find((existing) => uniqueKey(existing, set.columns) === key);
        if (conflict) { conflictName = set.columns.join(', '); break; }
      }
      if (conflict) {
        if (mode === 'IGNORE') continue;
        if (mode === 'REPLACE') table.rows.splice(table.rows.indexOf(conflict), 1);
        else throw new Error(`data: UNIQUE constraint failed: ${table.name}.${conflictName}`);
      }
      table.rows.push(row);
      changes++;
      if (pk && typeof row[pk.name] === 'number') lastInsertRowid = row[pk.name] as number;
    }
    return { changes, lastInsertRowid, rows: [] };
  }

  private select(c: Cursor): StatementResult {
    c.expectWord('SELECT');
    let count = false;
    let countAlias = 'count';
    let star = false;
    const projections: Array<{ column: string; alias: string }> = [];
    if (c.matchPunct('*')) {
      star = true;
    } else {
      do {
        if (c.matchWord('COUNT')) {
          c.expectPunct('(');
          c.expectPunct('*');
          c.expectPunct(')');
          count = true;
          if (c.matchWord('AS')) countAlias = c.identifier();
        } else {
          const column = c.identifier();
          let alias = column;
          if (c.matchWord('AS')) alias = c.identifier();
          projections.push({ column, alias });
        }
      } while (c.matchPunct(','));
    }
    c.expectWord('FROM');
    const tableName = c.identifier();
    const table = tableName.toLowerCase() === 'sqlite_master' || tableName.toLowerCase() === 'sqlite_schema'
      ? this.masterTable()
      : this.table(tableName);

    let predicate: Predicate = () => true;
    if (c.matchWord('WHERE')) predicate = parseExpression(c, table);

    const order: Array<{ column: string; desc: boolean }> = [];
    if (c.matchWord('ORDER')) {
      c.expectWord('BY');
      do {
        const raw = c.identifier();
        const column = columnKey(table, raw) ?? raw;
        let desc = false;
        if (c.matchWord('DESC')) desc = true;
        else c.matchWord('ASC');
        order.push({ column, desc });
      } while (c.matchPunct(','));
    }

    let limit: number | undefined;
    let offset: number | undefined;
    if (c.matchWord('LIMIT')) {
      limit = Number(c.value());
      if (c.matchWord('OFFSET')) offset = Number(c.value());
    } else if (c.matchWord('OFFSET')) {
      offset = Number(c.value());
    }

    let rows = table.rows.filter((row) => predicate(row));
    if (order.length) {
      rows = [...rows].sort((a, b) => {
        for (const item of order) {
          const cmp = compareForSort(a[item.column], b[item.column]);
          if (cmp !== 0) return item.desc ? -cmp : cmp;
        }
        return 0;
      });
    }
    if (offset !== undefined) rows = rows.slice(offset);
    if (limit !== undefined && limit >= 0) rows = rows.slice(0, limit);

    let out: Row[];
    if (count) out = [{ [countAlias]: rows.length }];
    else if (star) out = rows.map((row) => ({ ...row }));
    else out = rows.map((row) => {
      const projected: Row = {};
      for (const item of projections) projected[item.alias] = row[columnKey(table, item.column) ?? item.column];
      return projected;
    });
    return { changes: 0, lastInsertRowid: null, rows: out };
  }

  private masterTable(): MemoryTable {
    const rows: Row[] = [];
    for (const table of this.tables.values()) {
      rows.push({ type: 'table', name: table.name, tbl_name: table.name, rootpage: 0, sql: table.sql });
      for (const index of table.indexes) rows.push({ type: 'index', name: index.name, tbl_name: table.name, rootpage: 0, sql: `CREATE UNIQUE INDEX ${index.name} ON ${table.name} (${index.columns.join(', ')})` });
    }
    const columns: MemoryColumn[] = ['type', 'name', 'tbl_name', 'rootpage', 'sql'].map((name) => ({
      name, type: 'TEXT', pk: false, notNull: false, unique: false, autoIncrement: false,
    }));
    return { name: 'sqlite_master', columns, rows, indexes: [], sql: '' };
  }

  private update(c: Cursor): StatementResult {
    c.expectWord('UPDATE');
    const table = this.table(c.identifier());
    c.expectWord('SET');
    const assignments: Array<{ column: string; value: unknown }> = [];
    do {
      const column = columnKey(table, c.identifier()) ?? c.identifier();
      c.expectPunct('=');
      assignments.push({ column, value: c.value() });
    } while (c.matchPunct(','));
    const predicate = c.matchWord('WHERE') ? parseExpression(c, table) : () => true;
    let changes = 0;
    for (const row of table.rows) {
      if (!predicate(row)) continue;
      const next = { ...row };
      for (const assignment of assignments) next[assignment.column] = assignment.value;
      for (const set of uniqueSets(table)) {
        const key = uniqueKey(next, set.columns);
        if (table.rows.some((other) => other !== row && uniqueKey(other, set.columns) === key)) {
          throw new Error(`data: UNIQUE constraint failed: ${table.name}.${set.columns.join(', ')}`);
        }
      }
      Object.assign(row, next);
      changes++;
    }
    return { changes, lastInsertRowid: null, rows: [] };
  }

  private delete(c: Cursor): StatementResult {
    c.expectWord('DELETE');
    c.expectWord('FROM');
    const table = this.table(c.identifier());
    const predicate = c.matchWord('WHERE') ? parseExpression(c, table) : () => true;
    const before = table.rows.length;
    table.rows = table.rows.filter((row) => !predicate(row));
    return { changes: before - table.rows.length, lastInsertRowid: null, rows: [] };
  }

  private pragma(c: Cursor): StatementResult {
    c.expectWord('PRAGMA');
    const name = c.identifier().toLowerCase();
    let target = '';
    if (c.matchPunct('(')) { target = c.identifier(); c.expectPunct(')'); }
    else if (!c.atEnd()) target = c.identifier();
    if (name === 'index_info') {
      for (const candidate of this.tables.values()) {
        const set = uniqueSets(candidate).find((item) => item.name === target);
        if (set) {
          return {
            changes: 0, lastInsertRowid: null,
            rows: set.columns.map((column, index) => ({ seqno: index, cid: index, name: column })),
          };
        }
      }
      return { changes: 0, lastInsertRowid: null, rows: [] };
    }
    const table = this.tables.get(target.toLowerCase());
    if (!table) return { changes: 0, lastInsertRowid: null, rows: [] };
    if (name === 'table_info') {
      return {
        changes: 0, lastInsertRowid: null,
        rows: table.columns.map((column, index) => ({
          cid: index,
          name: column.name,
          type: column.type,
          notnull: column.notNull ? 1 : 0,
          dflt_value: column.defaultSql ?? null,
          pk: column.pk ? 1 : 0,
        })),
      };
    }
    if (name === 'index_list') {
      return {
        changes: 0, lastInsertRowid: null,
        rows: uniqueSets(table).map((set, index) => ({ seq: index, name: set.name, unique: 1, origin: 'c', partial: 0 })),
      };
    }
    return { changes: 0, lastInsertRowid: null, rows: [] };
  }
}
