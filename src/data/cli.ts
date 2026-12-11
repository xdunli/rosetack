// `rosetack db ...` - migrate, status and generate, sharing the same config,
// drivers and migration runner the app runtime uses.

import * as path from 'node:path';
import { loadDataConfig, openConfiguredDriver, type ResolvedDataConfig } from './config.js';
import { migrate, migrationStatus } from './migrate.js';
import { generateMigration } from './generate.js';

const USAGE = 'Usage: rosetack db <migrate|status|generate> [name] [dir] [--json]';

function describe(config: ResolvedDataConfig): string {
  return config.driver === 'memory' ? 'memory driver' : `sqlite ${config.filePath}`;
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
  } else if (sub === 'migrate' || sub === 'status') {
    dir = positional[1] ?? '.';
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
