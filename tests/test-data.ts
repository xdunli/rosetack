/**
 * The built-in data layer.
 *
 * One suite for both drivers: the memory driver runs the same SQL the query
 * builder emits (so parameter binding is exercised, not bypassed), and the
 * SQLite driver runs everything again on node:sqlite when the Node version
 * has it. Sections:
 *   1. table DSL + CRUD (find/findOne/insert/update/delete/count)
 *   2. transactions (commit and rollback)
 *   3. migrations (order, idempotency, failure rollback + abort)
 *   4. $schema validation (chainable rules, nested paths, the 422 response)
 *   5. SQL injection attempts stay data
 *   6. db generate (diff, apply, no-op second diff)
 *   7. the SQLite driver (skipped on a Node without node:sqlite)
 *
 * Run: npx tsx tests/test-data.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp } from './cleanup.mjs';
import {
  MemoryDriver,
  SqliteDriver,
  boolean,
  defineTable,
  generateMigration,
  integer,
  json,
  makeDbClient,
  migrate,
  migrationStatus,
  splitStatements,
  tableSql,
  text,
  timestamp,
  $schema,
  type DataDriver,
} from '../src/data/index.js';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

const users = defineTable('users', {
  id: integer().primaryKey(),
  email: text().unique().notNull(),
  name: text().notNull(),
  age: integer(),
  active: boolean().default(true),
  meta: json<{ tags: string[] }>(),
  createdAt: timestamp(),
});

const posts = defineTable('posts', {
  id: integer().primaryKey(),
  userId: integer().references('users', 'id'),
  title: text().notNull(),
});

const tmpDirs: string[] = [];
function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rosetack-data-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}

async function sqliteAvailable(): Promise<boolean> {
  const specifier = ['node', 'sqlite'].join(':');
  try { await import(specifier); return true; } catch { return false; }
}

/** The shared CRUD matrix - run once per driver. */
async function crudSuite(driver: DataDriver, label: string): Promise<void> {
  await driver.execute(tableSql(users));
  await driver.execute(tableSql(posts));
  const db = makeDbClient(async () => driver);

  const first = await db.users.insert({
    email: 'u1@example.com', name: 'u1', age: 36, active: true,
    meta: { tags: ['math', 'engine'] }, createdAt: new Date(1700000000000),
  }) as any;
  assert(first.id === 1, `${label}: insert returns the autoincrement id`);
  assert(first.active === true, `${label}: boolean round-trips as a boolean`);
  assert(first.meta.tags[1] === 'engine', `${label}: JSON column round-trips as a value`);
  assert(first.createdAt instanceof Date && first.createdAt.getTime() === 1700000000000, `${label}: timestamp round-trips as a Date`);

  await db.users.insert([
    { email: 'u2@example.com', name: 'u2', age: 45 },
    { email: 'u3@example.com', name: 'u3', age: 17 },
    { email: 'u4@example.com', name: 'u4', age: 52 },
  ]);

  const adults = await db.users.find({ where: { age: { gte: 18 } }, orderBy: { column: 'age', direction: 'desc' }, limit: 2 }) as any[];
  assert(adults.length === 2 && adults[0].name === 'u4' && adults[1].name === 'u2', `${label}: where operator + orderBy + limit`);

  const offset = await db.users.find({ orderBy: 'id', limit: 2, offset: 2 }) as any[];
  assert(offset.length === 2 && offset[0].name === 'u3', `${label}: offset pages through the ordered rows`);

  const one = await db.users.findOne({ where: { email: 'u2@example.com' } }) as any;
  assert(one?.name === 'u2', `${label}: findOne matches one row`);
  assert((await db.users.findOne({ where: { email: 'nobody@example.com' } })) === null, `${label}: findOne misses with null`);

  const named = await db.users.find({ where: { OR: [{ name: 'u1' }, { name: { like: 'u4%' } }] } }) as any[];
  assert(named.length === 2, `${label}: OR and LIKE`);

  const inList = await db.users.find({ where: { id: { in: [2, 4] } } }) as any[];
  assert(inList.length === 2, `${label}: IN`);

  assert((await db.users.count()) === 4, `${label}: count all`);
  assert((await db.users.count({ age: { lt: 18 } })) === 1, `${label}: count filtered`);

  const changed = await db.users.update({ email: 'u3@example.com' }, { age: 18, name: 'u3b' });
  assert(changed === 1, `${label}: update reports one changed row`);
  assert(((await db.users.findOne({ where: { email: 'u3@example.com' } })) as any).age === 18, `${label}: update wrote the value`);

  const removed = await db.users.delete({ email: 'u4@example.com' });
  assert(removed === 1 && (await db.users.count()) === 3, `${label}: delete removes the row`);

  const selected = await db.users.find({ where: { email: 'u1@example.com' }, select: ['id', 'email'] }) as any[];
  assert(selected[0].id === 1 && selected[0].name === undefined, `${label}: select narrows the columns`);
}

// --- 1. memory driver CRUD -------------------------------------------------
console.log('== memory driver ==');
await crudSuite(new MemoryDriver(), 'memory');

// --- 2. transactions -------------------------------------------------------
{
  const driver = new MemoryDriver();
  await driver.execute(tableSql(users));
  const db = makeDbClient(async () => driver);
  await db.users.insert({ email: 'tx@example.com', name: 'tx' });

  let threw = false;
  try {
    await db.transaction(async (tx) => {
      await tx.users.insert({ email: 'rolled@example.com', name: 'rolled' });
      await tx.users.update({ email: 'tx@example.com' }, { name: 'changed' });
      throw new Error('boom');
    });
  } catch (err) {
    threw = err instanceof Error && err.message === 'boom';
  }
  assert(threw, 'transaction: the error reaches the caller');
  assert((await db.users.count()) === 1, 'transaction: every write rolled back');
  assert(((await db.users.findOne({ where: { email: 'tx@example.com' } })) as any).name === 'tx', 'transaction: the update rolled back too');

  await db.transaction(async (tx) => {
    await tx.users.insert({ email: 'committed@example.com', name: 'committed' });
  });
  assert((await db.users.count()) === 2, 'transaction: a clean callback commits');
}

// --- 3. migrations ---------------------------------------------------------
{
  const dir = tempDir('migrations');
  writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\nINSERT INTO things (name) VALUES (\'one\');\n');
  writeFileSync(join(dir, '002_note.sql'), 'ALTER TABLE things ADD COLUMN note TEXT;\nUPDATE things SET note = \'second\';\n');

  const driver = new MemoryDriver();
  const first = await migrate({ driver, dir });
  assert(first.applied.length === 2 && first.skipped.length === 0, 'migrations: both files applied');
  const rows = await driver.query<{ name: string; note: string }>('SELECT name, note FROM things');
  assert(rows.length === 1 && rows[0].note === 'second', 'migrations: ran in filename order (002 saw 001\'s table)');

  const second = await migrate({ driver, dir });
  assert(second.applied.length === 0 && second.skipped.length === 2, 'migrations: a second run is a no-op');

  const status = await migrationStatus({ driver, dir });
  assert(status.applied.length === 2 && status.pending.length === 0, 'migrations: status reports both applied');

  // A failing migration rolls back its own statements and aborts the rest.
  const broken = tempDir('migrations-broken');
  writeFileSync(join(broken, '001_ok.sql'), 'CREATE TABLE guarded (id INTEGER PRIMARY KEY, v TEXT);');
  writeFileSync(join(broken, '002_bad.sql'), 'INSERT INTO guarded (v) VALUES (\'kept?\');\nINSERT INTO missing_table (v) VALUES (\'boom\');');
  writeFileSync(join(broken, '003_later.sql'), 'CREATE TABLE later (id INTEGER PRIMARY KEY);');
  const brokenDriver = new MemoryDriver();
  let message = '';
  try { await migrate({ driver: brokenDriver, dir: broken }); } catch (err) { message = err instanceof Error ? err.message : String(err); }
  assert(message.includes('002_bad.sql') && message.includes('rolled back'), 'migrations: a failure names the file and says it rolled back');
  const guarded = await brokenDriver.query('SELECT * FROM guarded');
  assert(guarded.length === 0, 'migrations: the failed file\'s earlier statements rolled back');
  const brokenStatus = await migrationStatus({ driver: brokenDriver, dir: broken });
  assert(brokenStatus.applied.length === 1 && brokenStatus.pending.join(',') === '002_bad.sql,003_later.sql', 'migrations: the run stopped, later files stay pending');

  // Statement splitting never splits inside a string or comment.
  const parts = splitStatements("INSERT INTO t VALUES ('a;b'); -- a; comment\nSELECT 1;");
  assert(parts.length === 2 && parts[0].includes("'a;b'"), 'migrations: statement splitting respects strings and comments');
}

// --- 4. $schema validation ------------------------------------------------
{
  const shape = $schema.object({
    email: $schema.string().trim().email(),
    age: $schema.number().int().min(1).max(120),
    tags: $schema.array($schema.string().min(2)).max(3),
    address: $schema.object({ city: $schema.string().min(2) }).optional(),
  });

  const bad = shape.parse({ email: 'not-an-email', age: 1.5, tags: ['a'], address: { city: 'x' } });
  assert(!bad.ok, 'schema: invalid input fails');
  if (!bad.ok) {
    assert(!!bad.errors.email, 'schema: email error keyed by field');
    assert(!!bad.errors.age, 'schema: int/min error');
    assert(!!bad.errors['tags.0'], 'schema: array item errors use an indexed path');
    assert(!!bad.errors['address.city'], 'schema: nested object errors use a dotted path');
  }

  const good = shape.parse({ email: '  u1@example.com ', age: 30, tags: ['ok'] });
  assert(good.ok && good.value.email === 'u1@example.com', 'schema: trim transforms before the next rule');
  assert(!$schema.object({ x: $schema.string() }).parse({ y: 'kept?' }).ok, 'schema: required fields are reported');

  const request = new Request('http://localhost/api/users?page=0', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'nope' }),
  });
  const parsed = await $schema.request(request, {
    body: $schema.object({ email: $schema.string().email() }),
    query: $schema.object({ page: $schema.number().int().min(1) }),
  });
  assert(!parsed.ok && parsed.status === 422, 'schema: request failure is a 422');
  if (!parsed.ok) {
    const payload = await parsed.response.clone().json() as any;
    assert(payload.ok === false && payload.errors['body.email'] && payload.errors['query.page'], 'schema: 422 body carries per-section field errors');
  }

  const okRequest = new Request('http://localhost/api/users?page=2', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'u1@example.com' }),
  });
  const okParsed = await $schema.request(okRequest, {
    body: $schema.object({ email: $schema.string().email() }),
    query: $schema.object({ page: $schema.number().int() }),
  });
  assert(okParsed.ok && (okParsed.query as any).page === 2, 'schema: request success returns parsed values');
}

// --- 5. SQL injection stays data -----------------------------------------
{
  const driver = new MemoryDriver();
  await driver.execute(tableSql(users));
  const db = makeDbClient(async () => driver);
  const hostile = "x' OR '1'='1";
  await db.users.insert({ email: hostile, name: "x'); DROP TABLE users; --" });

  const exact = await db.users.find({ where: { email: hostile } }) as any[];
  assert(exact.length === 1 && exact[0].email === hostile, 'injection: a hostile value round-trips as data');
  const attempt = await db.users.find({ where: { email: "' OR 1=1 --" } });
  assert(attempt.length === 0, 'injection: a hostile value does not widen the WHERE');
  assert((await db.users.count()) === 1, 'injection: the table is intact');

  let refused = false;
  try { await db.users.find({ where: { 'email; DROP TABLE users': 'x' } as any }); } catch { refused = true; }
  assert(refused, 'injection: a hostile column name is refused');
  let orderRefused = false;
  try { await db.users.find({ orderBy: 'id; DROP TABLE users' as any }); } catch { orderRefused = true; }
  assert(orderRefused, 'injection: a hostile ORDER BY column is refused');
}

// --- 6. db generate -------------------------------------------------------
{
  const dir = tempDir('generate');
  const driver = new MemoryDriver();
  await driver.execute(tableSql(users));
  const result = await generateMigration({ driver, dir, name: 'add posts', tables: { users, posts } });
  assert(!!result.file && existsSync(result.file), 'generate: writes a migration file');
  assert(result.statements.some((s) => s.includes('CREATE TABLE "posts"')), 'generate: emits the missing table');
  assert(!result.statements.some((s) => s.startsWith('CREATE TABLE "users"')), 'generate: does not re-create an existing table');
  assert(readFileSync(result.file!, 'utf8').includes('CREATE TABLE "posts"'), 'generate: the file holds the SQL');

  const applied = await migrate({ driver, dir });
  assert(applied.applied.length === 1, 'generate: the generated file applies cleanly');
  const again = await generateMigration({ driver, dir, name: 'noop', tables: { users, posts } });
  assert(again.file === null && again.statements.length === 0, 'generate: a second diff finds nothing');
}

// --- 7. SQLite driver (node:sqlite) --------------------------------------
if (await sqliteAvailable()) {
  console.log('== sqlite driver (node:sqlite) ==');
  const file = join(tempDir('sqlite'), 'app.db');
  const driver = await SqliteDriver.open(file);
  try {
    await crudSuite(driver, 'sqlite');

    const db = makeDbClient(async () => driver);
    await db.users.insert({ email: 'tx@example.com', name: 'tx' });
    try {
      await db.transaction(async (tx) => {
        await tx.users.insert({ email: 'rolled@example.com', name: 'rolled' });
        throw new Error('rollback me');
      });
    } catch { /* expected */ }
    assert((await db.users.findOne({ where: { email: 'rolled@example.com' } })) === null, 'sqlite: transaction rollback');

    const dir = tempDir('sqlite-migrations');
    writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE mig (id INTEGER PRIMARY KEY, v TEXT);\nINSERT INTO mig (v) VALUES (\'ok\');');
    const result = await migrate({ driver, dir });
    assert(result.applied.length === 1, 'sqlite: migrations apply');
    const rows = await driver.query<{ v: string }>('SELECT v FROM mig');
    assert(rows[0]?.v === 'ok', 'sqlite: migrated rows are readable');

    const hostile = "x' OR '1'='1";
    const found = await driver.query('SELECT * FROM mig WHERE v = ?', [hostile]);
    assert(found.length === 0, 'sqlite: bound parameters do not widen the WHERE');

    const genDir = tempDir('sqlite-generate');
    const diff = await generateMigration({ driver, dir: genDir, name: 'noop', tables: { users, posts } });
    assert(diff.file === null && diff.statements.length === 0, 'sqlite: generate finds no diff for tables created from their definitions');
  } finally {
    await driver.close();
  }
} else {
  console.log('skip - node:sqlite is not available on this Node; the SQLite driver section is skipped');
}

for (const dir of tmpDirs) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { await cleanupTmp(dir); }
}
console.log(`\n${checks} checks passed`);
