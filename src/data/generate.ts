// `rosetack db generate <name>`: diff the declared tables against the live
// database and write the migration that closes the gap. It only emits
// additive, safe statements; a destructive or in-place change (dropped column,
// changed type) is a warning for a human to write by hand, never an automatic
// DROP.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DataDriver } from './types.js';
import type { ColumnDefinition, TableDefinition } from './table.js';
import { columnSql, columnSqlType, defaultSqlOf, quoteIdent, tableSql } from './sql.js';

export interface GenerateOptions {
  driver: DataDriver;
  dir: string;
  name: string;
  tables: Record<string, TableDefinition>;
}

export interface GenerateResult {
  /** The written file, or null when the schema already matches. */
  file: string | null;
  sql: string;
  statements: string[];
  warnings: string[];
}

interface DbColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

async function tableNames(driver: DataDriver): Promise<Set<string>> {
  const rows = await driver.query<{ name: string }>(
    `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" <> '_migrations'`,
  );
  return new Set(rows.map((row) => row.name));
}

async function uniqueIndexColumns(driver: DataDriver, table: string): Promise<Set<string>> {
  const out = new Set<string>();
  const indexes = await driver.query<{ name: string; unique: number }>(`PRAGMA index_list(${quoteIdent(table)})`);
  for (const index of indexes) {
    if (!Number(index.unique)) continue;
    const columns = await driver.query<{ name: string }>(`PRAGMA index_info(${quoteIdent(index.name)})`);
    for (const column of columns) out.add(column.name);
  }
  return out;
}

/** Rows that would break a UNIQUE index on `columns` (ignoring NULLs, which
 *  SQLite treats as distinct): `{ count, values }` per duplicated key. */
async function duplicateKeys(driver: DataDriver, table: string, columns: string[]): Promise<Array<Record<string, unknown>>> {
  const list = columns.map(quoteIdent).join(', ');
  const nonNull = columns.map((column) => `${quoteIdent(column)} IS NOT NULL`).join(' AND ');
  return driver.query(
    `SELECT ${list}, COUNT(*) AS "count" FROM ${quoteIdent(table)} WHERE ${nonNull} GROUP BY ${list} HAVING COUNT(*) > 1`,
  );
}

/** The default a definition wants, in the text PRAGMA table_info reports, or
 *  null when the definition has none. */
function wantedDefault(column: ColumnDefinition): string | null {
  return defaultSqlOf(column);
}

/** Compare two default expressions as SQLite stores them: a literal is equal
 *  after trimming quotes and outer whitespace; a parenthesized or computed
 *  default only matches its exact text. */
function sameDefault(live: string | null, wanted: string | null): boolean {
  if (live === null || wanted === null) return live === wanted;
  const canon = (value: string): string => value.trim().replace(/^\((.*)\)$/s, '$1').trim();
  const a = canon(live);
  const b = canon(wanted);
  if (a === b) return true;
  // SQLite stores a text default quoted and a numeric one bare; a definition's
  // DEFAULT ok (a plain text literal) may come back as 'ok'. Comparing the
  // unquoted text is only right when neither side is a bare SQL keyword
  // (true, NULL, 1, CURRENT_TIMESTAMP...), which must match exactly.
  const keyword = /^(true|false|null|current_timestamp|current_date|current_time)$/i;
  if (keyword.test(a) || keyword.test(b)) return false;
  const unquote = (value: string): string => /^'.*'$/s.test(value) ? value.slice(1, -1).replace(/''/g, "'") : value;
  return unquote(a) === unquote(b);
}

function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'migration';
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** Compare and write. Returns the statements (and the file) that were produced. */
export async function generateMigration(options: GenerateOptions): Promise<GenerateResult> {
  const { driver, tables } = options;
  const statements: string[] = [];
  const warnings: string[] = [];
  const existing = await tableNames(driver);

  for (const [name, definition] of Object.entries(tables)) {
    if (!existing.has(name)) {
      statements.push(`${tableSql(definition)};`);
      continue;
    }
    const info = await driver.query<DbColumn>(`PRAGMA table_info(${quoteIdent(name)})`);
    const live = new Map(info.map((column) => [column.name, column]));
    const uniqueColumns = await uniqueIndexColumns(driver, name);

    for (const column of Object.values(definition.columns)) {
      const dbColumn = live.get(column.name);
      if (!dbColumn) {
        // ALTER TABLE ADD COLUMN, with SQLite's own limits: no PRIMARY KEY, no
        // UNIQUE inline (add the column, then CREATE UNIQUE INDEX), and a NOT
        // NULL column needs a non-NULL default when the table may have rows.
        if (column.primaryKey) {
          warnings.push(`${name}.${column.name} is a primary key and cannot be added with ALTER TABLE - recreate the table by hand`);
          continue;
        }
        if (column.notNull && column.defaultValue === undefined) {
          warnings.push(`${name}.${column.name} is NOT NULL without a default and cannot be added with ALTER TABLE - give it .default(value) or write the migration by hand`);
          continue;
        }
        statements.push(`ALTER TABLE ${quoteIdent(name)} ADD COLUMN ${columnSql(column, { forAlter: true })};`);
        if (column.unique) {
          // The ALTER has not run yet, so check the current rows: after it they
          // all hold the default (NULL when there is none, and NULLs never
          // conflict).
          let futureDuplicates = 0;
          if (column.defaultValue !== undefined && column.defaultValue !== null) {
            const counts = await driver.query<{ n: number }>(`SELECT COUNT(*) AS "n" FROM ${quoteIdent(name)}`);
            const total = Number(counts[0]?.n ?? 0);
            if (total > 1) futureDuplicates = total;
          }
          if (futureDuplicates) {
            warnings.push(`${name}.${column.name} is UNIQUE but the new column's default ${JSON.stringify(column.defaultValue)} would repeat across ${futureDuplicates} existing row(s) - the unique index was not generated; clean the data and add it by hand`);
          } else {
            statements.push(`CREATE UNIQUE INDEX ${quoteIdent(`${name}_${column.name}_unique`)} ON ${quoteIdent(name)} (${quoteIdent(column.name)});`);
          }
        }
        continue;
      }
      live.delete(column.name);
      const wantType = columnSqlType(column.kind);
      if (dbColumn.type.toUpperCase() !== wantType && dbColumn.type.toUpperCase() !== '') {
        warnings.push(`${name}.${column.name}: database type ${dbColumn.type}, definition wants ${wantType} - write the migration by hand`);
      }
      if (column.unique && !uniqueColumns.has(column.name) && !dbColumn.pk) {
        const duplicates = await duplicateKeys(driver, name, [column.name]);
        if (duplicates.length) {
          warnings.push(`${name}.${column.name} is UNIQUE but ${duplicates.length} existing value(s) repeat (NULLs excluded) - the unique index was not generated; clean the data and add it by hand`);
        } else {
          statements.push(`CREATE UNIQUE INDEX ${quoteIdent(`${name}_${column.name}_unique`)} ON ${quoteIdent(name)} (${quoteIdent(column.name)});`);
        }
      }
      if (column.defaultValue !== undefined) {
        const wanted = wantedDefault(column);
        if (dbColumn.dflt_value === null) {
          warnings.push(`${name}.${column.name}: a default on an existing column needs a table rebuild - write the migration by hand`);
        } else if (!sameDefault(dbColumn.dflt_value, wanted)) {
          warnings.push(`${name}.${column.name}: the default drifted (database ${dbColumn.dflt_value}, definition ${wanted}) - changing it needs a table rebuild; write the migration by hand`);
        }
      } else if (dbColumn.dflt_value !== null) {
        warnings.push(`${name}.${column.name}: the database has a default (${dbColumn.dflt_value}) the definition does not - removing it needs a table rebuild; write the migration by hand`);
      }
    }
    for (const leftover of live.values()) {
      warnings.push(`${name}.${leftover.name} exists in the database but not in the definitions - not dropped automatically`);
    }
  }
  for (const name of existing) {
    if (!tables[name]) warnings.push(`table ${name} exists in the database but not in the definitions - not dropped automatically`);
  }

  if (statements.length === 0) return { file: null, sql: '', statements, warnings };

  fs.mkdirSync(options.dir, { recursive: true });
  const base = `${timestamp()}_${slugOf(options.name)}`;
  let file = path.join(options.dir, `${base}.sql`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(options.dir, `${base}-${n}.sql`);
  const sql = [
    `-- ${options.name}`,
    `-- generated ${new Date().toISOString()} by rosetack db generate`,
    '',
    statements.join('\n\n'),
    '',
  ].join('\n');
  fs.writeFileSync(file, sql);
  return { file, sql, statements, warnings };
}
