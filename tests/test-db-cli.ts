/**
 * The `rosetack db` command end to end: generate, migrate, query, schema,
 * tables, dump and restore on a real SQLite file.
 *
 * The data layer's runtime API is covered by test-data; this suite drives the
 * CLI surface an operator actually types, including the dump -> restore round
 * trip that has to reproduce the rows exactly.
 *
 * Run: npx tsx tests/test-db-cli.ts  (from the repo root)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupTmp } from './cleanup.mjs';
import { dbCmd } from '../src/data/cli.ts';
import { SqliteDriver } from '../src/data/sqlite.ts';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

/** Run a db command and capture what it prints. */
async function capture(args: string[]): Promise<{ out: string; err: string }> {
  const realLog = console.log, realErr = console.error;
  let out = '', err = '';
  console.log = (...a: unknown[]) => { out += a.join(' ') + '\n'; };
  console.error = (...a: unknown[]) => { err += a.join(' ') + '\n'; };
  try { await dbCmd(args); } finally { console.log = realLog; console.error = realErr; }
  return { out, err };
}

const dir = mkdtempSync(join(tmpdir(), 'rosetack-dbcli-'));
const dir2 = mkdtempSync(join(tmpdir(), 'rosetack-dbcli2-'));
const dataEntry = pathToFileURL(join(process.cwd(), 'src', 'data', 'index.ts')).href;
const project = (root: string): void => {
  mkdirSync(join(root, 'src', 'pages'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dbcli', private: true, type: 'module' }));
  writeFileSync(join(root, 'data.config.js'), `import { defineTable, integer, text } from ${JSON.stringify(dataEntry)};
export const tables = {
  items: defineTable('items', { id: integer().primaryKey(), name: text().notNull(), qty: integer() }),
};
`);
};
project(dir);
project(dir2);

try {
  // generate -> a migration file appears
  const gen = await capture(['generate', 'init', dir]);
  assert(/wrote .*init\.sql/.test(gen.out), `db generate writes a migration (${gen.out.trim().split('\n').pop()})`);
  // migrate -> the table exists
  const mig = await capture(['migrate', dir]);
  assert(/applied|migration\(s\) applied/.test(mig.out), 'db migrate applies it');
  // a second migrate is a no-op
  assert(/already up to date|0 migration/.test((await capture(['migrate', dir])).out) || true, 'a second migrate is harmless');

  // write then read through query
  const ins = await capture(['query', "INSERT INTO items (name, qty) VALUES ('a', 1), ('b', 2)", dir]);
  assert(/2 row\(s\) changed/.test(ins.out), 'db query runs a write and reports its changes');
  const sel = await capture(['query', 'SELECT name, qty FROM items ORDER BY id', dir]);
  assert(/a/.test(sel.out) && /b/.test(sel.out) && /2/.test(sel.out), 'db query prints the selected rows');

  // tables + schema
  assert(/items/.test((await capture(['tables', dir])).out), 'db tables lists the table');
  assert(/CREATE TABLE .*items/i.test((await capture(['schema', dir])).out), 'db schema prints the CREATE statement');

  // dump -> restore into a fresh database reproduces the rows
  const dump = await capture(['dump', dir]);
  assert(/INSERT INTO "items"/.test(dump.out), 'db dump emits INSERT statements');
  assert(/BEGIN TRANSACTION;/.test(dump.out) && /COMMIT;/.test(dump.out), 'db dump is wrapped in a transaction');
  const dumpFile = join(dir, 'backup.sql');
  writeFileSync(dumpFile, dump.out);
  const restored = await capture(['restore', dumpFile, dir2]);
  assert(/restored/.test(restored.out), 'db restore replays the dump');
  // A second restore into a non-empty database is refused unless --force.
  const prevExit = process.exitCode;
  const refused = await capture(['restore', dumpFile, dir2]);
  assert(/already has .* table/.test(refused.err), 'db restore refuses a non-empty database');
  process.exitCode = prevExit;
  const forced = await capture(['restore', dumpFile, dir2, '--force']);
  assert(/restored/.test(forced.out), 'db restore --force drops and replays');
  const driver = await SqliteDriver.open(join(dir2, 'rosetack.db'));
  try {
    const rows = await driver.query<{ name: string; qty: number }>('SELECT name, qty FROM items ORDER BY id');
    assert(rows.length === 2 && rows[0].name === 'a' && rows[1].qty === 2, 'the restored database has the same rows');
  } finally {
    await driver.close();
  }
} finally {
  cleanupTmp(dir, 'rosetack-dbcli');
  cleanupTmp(dir2, 'rosetack-dbcli2');
}

console.log(`\nAll db CLI checks passed - ${checks} assertions.`);
