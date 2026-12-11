// Connection configuration for the CLI (and the value the compiler injects
// into a build): data.config.js (or .ts under tsx), the `data` export of
// rosetack.config.js, and the ROSETACK_DB environment override.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DataDriver } from './types.js';
import type { TableDefinition } from './table.js';
import { MemoryDriver } from './memory.js';
import { SqliteDriver } from './sqlite.js';

export interface DataConfig {
  /** 'sqlite' (default) or 'memory'. */
  driver?: 'sqlite' | 'memory';
  /** SQLite file, relative to the app root; ':memory:' is accepted. */
  file?: string;
  /** Migrations directory, relative to the app root (default 'migrations'). */
  migrations?: string;
  /** Table definitions `rosetack db generate` diffs against. */
  tables?: Record<string, TableDefinition>;
  /** Alias for tables. */
  schema?: Record<string, TableDefinition>;
}

export interface ResolvedDataConfig {
  driver: 'sqlite' | 'memory';
  /** File as configured (relative paths stay relative for the runtime). */
  file: string;
  /** Absolute path the CLI opens. */
  filePath: string;
  /** The app root a relative `file` resolves against, at runtime too. */
  root: string;
  migrations: string;
  migrationsPath: string;
  tables: Record<string, TableDefinition>;
  /** Which input decided the connection: a filename or ROSETACK_DB. */
  source: string;
}

const CONFIG_FILES = ['data.config.ts', 'data.config.mts', 'data.config.js', 'data.config.mjs'];

async function importConfigModule(file: string): Promise<unknown> {
  const url = pathToFileURL(file).href + `?t=${Date.now()}`;
  const isTs = file.endsWith('.ts') || file.endsWith('.mts');
  if (!isTs) return import(url);

  // Node can't read TypeScript config; esbuild (already a framework
  // dependency) bundles it to a sibling temp file. `rosetack` imports stay
  // external so defineTable() runs against the one installed copy, and app
  // imports resolve relative to the config's own directory.
  const esbuild = await import('esbuild');
  const tmp = `${file}.rosetack-${process.pid}-${Date.now()}.mjs`;
  await esbuild.build({
    entryPoints: [file],
    outfile: tmp,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['rosetack', 'rosetack/*'],
    logLevel: 'silent',
  });
  try {
    return await import(pathToFileURL(tmp).href);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* a scanner holding it is not worth failing */ }
  }
}

export async function loadDataConfig(root: string): Promise<ResolvedDataConfig> {
  let config: DataConfig = {};
  let source = 'defaults';

  for (const name of CONFIG_FILES) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    try {
      const mod = (await importConfigModule(file)) as DataConfig & { default?: DataConfig };
      config = { ...mod, ...(mod.default && typeof mod.default === 'object' ? mod.default : {}) };
      source = name;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`rosetack data: could not load ${name}: ${detail}`);
    }
    break;
  }

  if (source === 'defaults') {
    const rc = path.join(root, 'rosetack.config.js');
    if (fs.existsSync(rc)) {
      try {
        const mod = (await import(pathToFileURL(rc).href + `?t=${Date.now()}`)) as { data?: DataConfig };
        if (mod.data && typeof mod.data === 'object') {
          config = mod.data;
          source = 'rosetack.config.js';
        }
      } catch {
        // rosetack.config.js may import app dependencies; the build reports its own errors.
      }
    }
  }

  let driver = config.driver ?? 'sqlite';
  let file = config.file ?? 'rosetack.db';
  const env = process.env.ROSETACK_DB;
  if (env) {
    source = 'ROSETACK_DB';
    if (env === ':memory:' || env === 'memory') {
      driver = 'memory';
    } else {
      driver = 'sqlite';
      file = env;
    }
  }

  const migrations = config.migrations ?? 'migrations';
  const memory = driver === 'memory' || file === ':memory:';
  return {
    driver: memory ? 'memory' : 'sqlite',
    file,
    filePath: memory ? ':memory:' : path.resolve(root, file),
    root: path.resolve(root),
    migrations,
    migrationsPath: path.resolve(root, migrations),
    tables: config.tables ?? config.schema ?? {},
    source,
  };
}

/** The JSON-safe value a server bundle needs at runtime: the driver, the file
 *  as configured, and the app root it is relative to. The runtime resolves
 *  the file against the root, so a server started from another directory still
 *  opens the same database the CLI migrated. */
export function runtimeDataConfig(config: ResolvedDataConfig): { driver: 'sqlite' | 'memory'; file: string; root: string } {
  return { driver: config.driver, file: config.file, root: config.root };
}

export async function openConfiguredDriver(config: ResolvedDataConfig): Promise<DataDriver> {
  if (config.driver === 'memory') return new MemoryDriver();
  return SqliteDriver.open(config.filePath);
}
