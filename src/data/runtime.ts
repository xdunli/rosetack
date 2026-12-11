// `$db` at runtime: one lazily-opened connection per process, a table proxy
// over it, and a shutdown hook so the file handle is released with the server.
// Imported by the framework runtime, so it stays browser-safe: Node builtins
// are reached only inside the SQLite driver, through a computed dynamic import.

import type { DataDriver } from './types.js';
import { MemoryDriver } from './memory.js';
import { SqliteDriver } from './sqlite.js';
import { makeDbClient, type DbClient } from './query.js';

export { $schema } from './validate.js';

export interface RuntimeDataConfig {
  driver?: 'sqlite' | 'memory';
  file?: string;
  /** The app root a relative `file` is resolved against (the build injects it). */
  root?: string;
}

interface ResolvedDataConfig {
  driver: 'sqlite' | 'memory';
  file: string;
}

/** Join without node:path (this module is bundled for the browser too). */
function resolveAgainst(root: string, file: string): string {
  if (file === ':memory:' || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(file)) return file;
  const separator = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${separator}${file}`;
}

/**
 * Where the connection comes from, in order: ROSETACK_DB (a path, or
 * `:memory:`), the config the build injected from data.config.js /
 * rosetack.config.js, then a `rosetack.db` SQLite file next to the app.
 *
 * A relative configured file resolves against the injected app root - the
 * same base the CLI's migrations use - never the process's current directory,
 * so a server started from elsewhere reads the database that was migrated.
 * ROSETACK_DB is an explicit path from the operator and keeps its own base.
 */
export function resolveRuntimeDataConfig(): ResolvedDataConfig {
  const injected = (globalThis as { __rosetackDataConfig?: RuntimeDataConfig }).__rosetackDataConfig;
  let driver: 'sqlite' | 'memory' = injected?.driver ?? 'sqlite';
  let file = injected?.file ?? 'rosetack.db';
  const env = typeof process !== 'undefined' ? process.env?.ROSETACK_DB : undefined;
  if (env) {
    if (env === ':memory:' || env === 'memory') driver = 'memory';
    else { driver = 'sqlite'; file = env; }
  } else if (injected?.root) {
    file = resolveAgainst(injected.root, file);
  }
  return { driver, file };
}

let openPromise: Promise<DataDriver> | null = null;
let active: DataDriver | null = null;
let injected: DataDriver | null = null;
let shutdownRegistered = false;
/** Set by closeData: the process's connection is finished for good; a later
 *  query refuses instead of silently opening a second database. */
let closed = false;

function registerShutdown(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  const hook = (): Promise<void> => closeData();
  const g = globalThis as { __rosetackOnShutdown?: (name: string, fn: () => void | Promise<void>) => unknown };
  if (typeof g.__rosetackOnShutdown === 'function') {
    g.__rosetackOnShutdown('data', hook);
  } else if (typeof process !== 'undefined' && typeof process.once === 'function') {
    // A serverless/standalone entry has no CLI shutdown hooks: release on exit.
    process.once('beforeExit', () => { void hook(); });
  }
}

/** Open (once) and return this process's connection. */
export function dataDriver(): Promise<DataDriver> {
  if (closed) return Promise.reject(new Error('data: closeData() already closed this process\'s connection; no new query may run after it (call setDataDriver or resetData only in tests that own their driver)'));
  if (injected) return Promise.resolve(injected);
  if (!openPromise) {
    const config = resolveRuntimeDataConfig();
    const opening = config.driver === 'memory'
      ? Promise.resolve<DataDriver>(new MemoryDriver())
      : SqliteDriver.open(config.file);
    openPromise = opening
      .then(async (driver) => {
        // closeData() may have run while the open was in flight: the
        // connection must not come back to life.
        if (closed) {
          await driver.close();
          throw new Error('data: closeData() already closed this process\'s connection; no new query may run after it');
        }
        active = driver;
        registerShutdown();
        return driver;
      })
      .catch((err: unknown) => {
        openPromise = null;
        throw err;
      });
  }
  return openPromise;
}

/** Test seam: use this driver instead of the configured one. `null` restores
 *  the normal lazy open. */
export function setDataDriver(driver: DataDriver | null): void {
  injected = driver;
  openPromise = null;
  active = null;
  closed = false;
}

/**
 * Close the connection this module opened (a no-op when none is open).
 *
 * The contract: after closeData resolves, no new query may run through
 * `$db`/`dataDriver()` - they reject, exactly like SQLite's "database is not
 * open". Queries already in flight finish first (the driver serializes them).
 * closeData is idempotent, and an injected test driver (`setDataDriver`) is
 * left alone: the test owns and closes it.
 */
export async function closeData(): Promise<void> {
  const driver = active;
  active = null;
  openPromise = null;
  closed = true;
  if (driver) await driver.close();
}

/** Forget the connection without closing it (a test's own driver). */
export function resetData(): void {
  injected = null;
  active = null;
  openPromise = null;
  closed = false;
}

/**
 * The typed table proxy: `$db.users.find({ where: { id: 1 } })`,
 * `$db.transaction(async (tx) => ...)`. Server-only - the client bundle never
 * imports it, and the runtime tree-shakes it out of zero-JS routes.
 */
export const $db: DbClient = makeDbClient(dataDriver);
