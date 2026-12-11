// Migrations: plain .sql files applied in filename order, one transaction
// each, recorded in `_migrations` so a second run is a no-op. A failing
// migration rolls back and stops the run - later files are never applied on
// top of a broken schema.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { DataDriver } from './types.js';
import { splitStatements } from './sql.js';

export const MIGRATIONS_TABLE = '_migrations';

export interface AppliedMigration {
  name: string;
  appliedAt: string;
  checksum: string;
}

export interface MigrateOptions {
  driver: DataDriver;
  dir: string;
  log?: (line: string) => void;
  /** Keep going (with a warning) when an already-applied file changed. */
  allowModified?: boolean;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
  modified: string[];
}

export interface MigrationStatus {
  applied: AppliedMigration[];
  pending: string[];
  /** Applied, but the file changed since. */
  modified: string[];
  /** Recorded as applied, but the file is gone. */
  missing: string[];
}

export function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql).digest('hex').slice(0, 16);
}

/** .sql files in filename order (the order they are applied in). */
export function migrationFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.sql') && fs.statSync(path.join(dir, name)).isFile())
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function ensureTable(driver: DataDriver): Promise<void> {
  await driver.execute(
    `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" ("name" TEXT PRIMARY KEY, "applied_at" TEXT NOT NULL, "checksum" TEXT NOT NULL)`,
  );
}

async function appliedRows(driver: DataDriver): Promise<Map<string, AppliedMigration>> {
  const rows = await driver.query<{ name: string; applied_at: string; checksum: string }>(
    `SELECT "name", "applied_at", "checksum" FROM "${MIGRATIONS_TABLE}" ORDER BY "name"`,
  );
  return new Map(rows.map((row) => [row.name, { name: row.name, appliedAt: row.applied_at, checksum: row.checksum }]));
}

/** Run `fn`, retrying while the database is locked by another connection.
 *  BEGIN IMMEDIATE plus the driver's busy_timeout already wait; this covers a
 *  holder that outlasts the timeout. */
const BUSY_RETRIES = 5;

function isBusy(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ''}` : String(err);
  return /database is locked|SQLITE_BUSY/i.test(text);
}

async function retryBusy<T>(fn: () => Promise<T>, label: string, log: (line: string) => void): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isBusy(err) || attempt >= BUSY_RETRIES) throw err;
      log(`waiting for the database lock (${label}, attempt ${attempt + 1}/${BUSY_RETRIES})`);
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** Run one migration in its own transaction. BEGIN IMMEDIATE serializes
 *  concurrent migrators; inside the lock the applied set is read again, so a
 *  file another connection just applied is skipped instead of re-run. */
async function applyOne(
  driver: DataDriver,
  name: string,
  sql: string,
  checksum: string,
  log: (line: string) => void,
): Promise<'applied' | 'skipped'> {
  try {
    return await retryBusy(() => driver.transaction(async (tx) => {
      const rows = await tx.query<{ name: string }>(`SELECT "name" FROM "${MIGRATIONS_TABLE}" WHERE "name" = ?`, [name]);
      if (rows.length) return 'skipped' as const;
      for (const statement of splitStatements(sql)) await tx.execute(statement);
      await tx.execute(
        `INSERT INTO "${MIGRATIONS_TABLE}" ("name", "applied_at", "checksum") VALUES (?, ?, ?)`,
        [name, new Date().toISOString(), checksum],
      );
      return 'applied' as const;
    }), name, log);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`migration ${name} failed and was rolled back: ${detail}`, { cause: err });
  }
}

/** Apply every pending migration. Throws on the first failure, after its
 *  transaction rolled back; nothing after it runs. */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const { driver, dir } = options;
  const log = options.log ?? (() => {});
  await retryBusy(() => ensureTable(driver), 'migration bookkeeping', log);
  const applied = await appliedRows(driver);
  const result: MigrateResult = { applied: [], skipped: [], modified: [] };

  for (const name of migrationFiles(dir)) {
    const sql = fs.readFileSync(path.join(dir, name), 'utf8');
    const checksum = migrationChecksum(sql);
    const previous = applied.get(name);
    if (previous) {
      result.skipped.push(name);
      if (previous.checksum !== checksum) {
        result.modified.push(name);
        if (!options.allowModified) {
          throw new Error(`migration ${name} changed after it was applied (checksum ${previous.checksum} -> ${checksum}); add a new migration instead`);
        }
        log(`warning: ${name} changed after it was applied`);
      }
      continue;
    }
    const outcome = await applyOne(driver, name, sql, checksum, log);
    if (outcome === 'skipped') {
      // Another connection applied it while this one waited for the lock.
      result.skipped.push(name);
      continue;
    }
    result.applied.push(name);
    log(`applied ${name}`);
  }
  return result;
}

/** What is applied, what waits, what drifted - no writes beyond creating the
 *  bookkeeping table when it is missing. */
export async function migrationStatus(options: { driver: DataDriver; dir: string }): Promise<MigrationStatus> {
  const { driver, dir } = options;
  await ensureTable(driver);
  const appliedMap = await appliedRows(driver);
  const files = migrationFiles(dir);
  const fileSet = new Set(files);
  const pending: string[] = [];
  const modified: string[] = [];
  for (const name of files) {
    const previous = appliedMap.get(name);
    if (!previous) { pending.push(name); continue; }
    const sql = fs.readFileSync(path.join(dir, name), 'utf8');
    if (previous.checksum !== migrationChecksum(sql)) modified.push(name);
  }
  const missing = [...appliedMap.keys()].filter((name) => !fileSet.has(name));
  return { applied: [...appliedMap.values()], pending, modified, missing };
}
