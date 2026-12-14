// `rosetack db ...` - migrate, status and generate, sharing the same config,
// drivers and migration runner the app runtime uses.

import * as path from 'node:path';
import { loadDataConfig, openConfiguredDriver, type ResolvedDataConfig } from './config.js';
import { migrate, migrationStatus } from './migrate.js';
import { generateMigration } from './generate.js';

const USAGE = 'Usage: rosetack db <migrate|status|generate|tables|query> [name|sql] [dir] [--json]';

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
  const positional = args.filter((arg) => !arg.startsWith('-'));
  const sub = positional[0] ?? 'status';

  let name = '';
  let dir = '.';
  if (sub === 'generate') {
    name = positional[1] ?? '';
    dir = positional[2] ?? '.';
    if (!name) throw new Error(`${USAGE}\n  db generate needs a name, e.g. rosetack db generate add-posts`);
  } else if (sub === 'migrate' || sub === 'status' || sub === 'tables') {
    dir = positional[1] ?? '.';
  } else if (sub === 'query') {
    // The SQL is the second positional; the project dir the third.
    const sql = positional[1] ?? '';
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
    if (!json) console.log(`rosetack db ${sub} (${describe(config)}, migrations in ${config.migrationsPath})`);
    if (config.driver === 'memory' && !json) {
      console.error('  note: the memory driver starts empty and keeps nothing after this process - use it for tests, not for real migrations');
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
