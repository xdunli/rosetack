// `rosetack db ...` - migrate, status and generate, sharing the same config,
// drivers and migration runner the app runtime uses.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { loadDataConfig, openConfiguredDriver, type ResolvedDataConfig } from './config.js';
import { migrate, migrationStatus } from './migrate.js';
import { generateMigration } from './generate.js';

const USAGE = 'Usage: rosetack db <migrate|status|generate|tables|query> [name|sql] [dir] [--json]';

/** A JS value as a SQL literal for the dump (null, number, quoted string, blob). */
function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Uint8Array) return "X'" + Buffer.from(value).toString('hex') + "'";
  if (value instanceof Date) return String(value.getTime());
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function describe(config: ResolvedDataConfig): string {
  return config.driver === 'memory' ? 'memory driver' : `sqlite ${config.filePath}`;
}

/** Print rows as an aligned, header-first table (truncating wide cells). */
function printRows(rows: Array<Record<string, unknown>>): void {
  if (!rows.length) { console.log('  (no rows)'); return; }
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown): string => {
    const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return text.length > 60 ? text.slice(0, 57) + '...' : text;
  };
  const width = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (cells: string[]): string => '  ' + cells.map((v, i) => v.padEnd(width[i])).join('  ').trimEnd();
  console.log(line(columns));
  console.log('  ' + width.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(line(columns.map((c) => cell(row[c]))));
}

export async function dbCmd(args: string[]): Promise<void> {
  const json = args.includes('--json');
  // A lone '-' is stdin (db query -), not a flag, so it stays positional.
  const positional = args.filter((arg) => arg === '-' || !arg.startsWith('-'));
  const sub = positional[0] ?? 'status';

  let name = '';
  let dir = '.';
  if (sub === 'generate') {
    name = positional[1] ?? '';
    dir = positional[2] ?? '.';
    if (!name) throw new Error(`${USAGE}\n  db generate needs a name, e.g. rosetack db generate add-posts`);
  } else if (sub === 'restore') {
    // `db restore <file> [dir]`: replay a dump (or any multi-statement SQL).
    const file = positional[1] ?? '';
    dir = positional[2] ?? '.';
    if (!file) throw new Error(`${USAGE}
  db restore needs a file, e.g. rosetack db restore backup.sql`);
    const sql = fs.readFileSync(path.resolve(file), 'utf8');
    const root = path.resolve(dir);
    const config = await loadDataConfig(root);
    const driver = await openConfiguredDriver(config);
    try {
      // A replay creates the tables, so a non-empty database would abort on the
      // first CREATE. Refuse by default rather than half-failing; --force drops
      // the existing user tables first (a deliberate, destructive opt-in).
      const existing = await driver.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      ).catch(() => [] as Array<{ name: string }>);
      const force = args.includes('--force');
      if (existing.length && !force) {
        console.error(`  ${describe(config)} already has ${existing.length} table(s) - restore expects an empty database. Use --force to drop them first.`);
        process.exitCode = 1;
        return;
      }
      if (existing.length && force) {
        await driver.execute('PRAGMA foreign_keys=OFF');
        for (const row of existing) await driver.execute(`DROP TABLE IF EXISTS "${row.name.replace(/"/g, '""')}"`);
      }
      const result = await driver.execute(sql);
      if (json) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(`  restored ${describe(config)} (${result.changes} row(s) changed)`);
    } finally {
      await driver.close();
    }
    return;
  } else if (sub === 'migrate' || sub === 'status' || sub === 'tables' || sub === 'dump') {
    dir = positional[1] ?? '.';
  } else if (sub === 'schema') {
    // `db schema [table] [dir]`: the CREATE statements, or one table's columns.
    // Disambiguate: a lone argument that is an existing directory is the
    // project dir, anything else is a table name (an optional second arg is
    // always the dir).
    let which = '';
    let d = '.';
    const arg1 = positional[1];
    if (arg1) { if (fs.existsSync(arg1) && fs.statSync(arg1).isDirectory()) d = arg1; else which = arg1; }
    if (positional[2]) d = positional[2];
    const root2 = path.resolve(d);
    const config2 = await loadDataConfig(root2);
    const driver2 = await openConfiguredDriver(config2);
    try {
      const q = which;
      const rows = await driver2.query<{ name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND (? = '' OR name = ?) ORDER BY name", [q, q]);
      if (json) { console.log(JSON.stringify(rows, null, 2)); return; }
      if (!rows.length) { console.log(q ? `  no table '${q}'` : '  no tables'); return; }
      for (const row of rows) console.log((row.sql ?? row.name) + ';');
    } finally { await driver2.close(); }
    return;
  } else if (sub === 'query') {
    // The SQL is the second positional; the project dir the third.
    // `-` reads the SQL from stdin, so a file or a heredoc pipes straight in.
    const sql = (positional[1] ?? '') === '-' ? fs.readFileSync(0, 'utf8') : positional[1] ?? '';
    dir = positional[2] ?? '.';
    if (!sql) throw new Error(`${USAGE}
  db query needs SQL, e.g. rosetack db query "SELECT * FROM posts LIMIT 5"`);
    const root = path.resolve(dir);
    const config = await loadDataConfig(root);
    const driver = await openConfiguredDriver(config);
    try {
      const read = /^\s*(?:SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql);
      if (read) {
        const rows = await driver.query<Record<string, unknown>>(sql);
        if (json) { console.log(JSON.stringify(rows, null, 2)); return; }
        printRows(rows);
      } else {
        const result = await driver.execute(sql);
        if (json) { console.log(JSON.stringify(result, null, 2)); return; }
        console.log(`  ${result.changes} row(s) changed${result.lastInsertRowid !== null ? `, last id ${result.lastInsertRowid}` : ''}`);
      }
    } finally {
      await driver.close();
    }
    return;
  } else {
    throw new Error(`rosetack db: unknown command '${sub}'\n${USAGE}`);
  }

  const root = path.resolve(dir);
  const config = await loadDataConfig(root);
  const driver = await openConfiguredDriver(config);
  try {
    // dump writes SQL to stdout, so its banner must go to stderr to keep the
    // output pipeable straight into a restore.
    if (!json) (sub === 'dump' ? console.error : console.log)(`rosetack db ${sub} (${describe(config)}, migrations in ${config.migrationsPath})`);
    if (config.driver === 'memory' && !json) {
      console.error('  note: the memory driver starts empty and keeps nothing after this process - use it for tests, not for real migrations');
    }

    if (sub === 'dump') {
      // A portable backup: the schema and every row as SQL (sqlite3 .dump
      // without the tool). Restore with `rosetack db query` per statement or
      // a plain sqlite3 < dump.sql.
      const schemaOnly = args.includes('--schema-only');
      const dataOnly = args.includes('--data-only');
      const objects = await driver.query<{ name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_rosetack%' ORDER BY name",
      );
      const out: string[] = [];
      if (!dataOnly) out.push('PRAGMA foreign_keys=OFF;', 'BEGIN TRANSACTION;');
      for (const obj of objects) {
        if (!dataOnly && obj.sql) out.push(`${obj.sql};`);
        if (schemaOnly) continue;
        const rows = await driver.query<Record<string, unknown>>(`SELECT * FROM "${obj.name.replace(/"/g, '""')}"`);
        for (const row of rows) {
          const cols = Object.keys(row);
          const vals = cols.map((c) => sqlLiteral(row[c]));
          const q = (n: string): string => `"${n.replace(/"/g, '""')}"`;
          out.push(`INSERT INTO ${q(obj.name)} (${cols.map(q).join(', ')}) VALUES (${vals.join(', ')});`);
        }
      }
      if (!dataOnly) out.push('COMMIT;');
      if (json) { console.log(JSON.stringify({ database: describe(config), statements: out.length })); return; }
      console.log(out.join(String.fromCharCode(10)));
      return;
    }
    if (sub === 'tables') {
      const rows = await driver.query<{ name: string; sql: string | null }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_rosetack%' AND name NOT LIKE '_migrations' ORDER BY name",
      ).catch(async () => {
        // The memory driver has no sqlite_master: fall back to the definitions.
        return Object.keys(config.tables).map((name) => ({ name, sql: null }));
      });
      if (json) { console.log(JSON.stringify(rows, null, 2)); return; }
      console.log(`  ${rows.length} table(s):`);
      for (const row of rows) console.log(`    ${row.name}`);
      return;
    }
    if (sub === 'status') {
      const status = await migrationStatus({ driver, dir: config.migrationsPath });
      if (json) {
        console.log(JSON.stringify({ database: describe(config), ...status }, null, 2));
        return;
      }
      console.log(`  applied ${status.applied.length}`);
      for (const migration of status.applied) console.log(`    ${migration.name}  ${migration.appliedAt}`);
      console.log(`  pending ${status.pending.length}`);
      for (const pending of status.pending) console.log(`    ${pending}`);
      if (status.modified.length) {
        console.log(`  modified ${status.modified.length}`);
        for (const modified of status.modified) console.log(`    ${modified}  (changed after it was applied)`);
      }
      if (status.missing.length) {
        console.log(`  missing ${status.missing.length}`);
        for (const missing of status.missing) console.log(`    ${missing}  (applied, but the file is gone)`);
      }
      return;
    }

    if (sub === 'migrate') {
      const result = await migrate({
        driver,
        dir: config.migrationsPath,
        log: json ? undefined : (line) => console.log(`  ${line}`),
      });
      if (json) {
        console.log(JSON.stringify({ database: describe(config), ...result }, null, 2));
        return;
      }
      if (result.applied.length === 0) console.log('  already up to date');
      else console.log(`  ${result.applied.length} migration(s) applied`);
      for (const modified of result.modified) console.log(`  warning: ${modified} changed after it was applied`);
      return;
    }

    if (Object.keys(config.tables).length === 0) {
      throw new Error(
        'rosetack db generate: no table definitions - export `tables` from data.config.js ' +
        '(or `data.tables` from rosetack.config.js), e.g. `export const tables = { users }`',
      );
    }
    const result = await generateMigration({
      driver,
      dir: config.migrationsPath,
      name,
      tables: config.tables,
    });
    if (json) {
      console.log(JSON.stringify({ database: describe(config), ...result }, null, 2));
      return;
    }
    for (const warning of result.warnings) console.log(`  warning: ${warning}`);
    if (!result.file) {
      console.log('  schema already matches the definitions - no migration written');
      return;
    }
    console.log(`  wrote ${result.file} (${result.statements.length} statement(s))`);
  } finally {
    await driver.close();
  }
}
