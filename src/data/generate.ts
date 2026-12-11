// `rosetack db generate <name>`: diff the declared tables against the live
// database and write the migration that closes the gap. It only emits
// additive, safe statements; a destructive or in-place change (dropped column,
// changed type) is a warning for a human to write by hand, never an automatic
// DROP.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DataDriver } from './types.js';
import type { TableDefinition } from './table.js';
import { columnSql, columnSqlType, quoteIdent, tableSql } from './sql.js';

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
        if (column.primaryKey) {
          warnings.push(`${name}.${column.name} is a primary key and cannot be added with ALTER TABLE - recreate the table by hand`);
        } else if (column.unique) {
          statements.push(`ALTER TABLE ${quoteIdent(name)} ADD COLUMN ${columnSql(column, { forAlter: true })};`);
          statements.push(`CREATE UNIQUE INDEX ${quoteIdent(`${name}_${column.name}_unique`)} ON ${quoteIdent(name)} (${quoteIdent(column.name)});`);
        } else {
          statements.push(`ALTER TABLE ${quoteIdent(name)} ADD COLUMN ${columnSql(column, { forAlter: true })};`);
        }
        continue;
      }
      live.delete(column.name);
      const wantType = columnSqlType(column.kind);
      if (dbColumn.type.toUpperCase() !== wantType && dbColumn.type.toUpperCase() !== '') {
        warnings.push(`${name}.${column.name}: database type ${dbColumn.type}, definition wants ${wantType} - write the migration by hand`);
      }
      if (column.unique && !uniqueColumns.has(column.name) && !dbColumn.pk) {
        statements.push(`CREATE UNIQUE INDEX ${quoteIdent(`${name}_${column.name}_unique`)} ON ${quoteIdent(name)} (${quoteIdent(column.name)});`);
      }
      if (column.defaultValue !== undefined && dbColumn.dflt_value === null) {
        warnings.push(`${name}.${column.name}: a default on an existing column needs a table rebuild - write the migration by hand`);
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
