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
 *   8. review regressions, run per driver: primary keys, AUTOINCREMENT,
 *      json binding, update constraints, atomic batches, tx scoping, close
 *   9. review regressions, driver-independent: generate safety, trigger
 *      splitting, concurrent migrate, runtime lifecycle
 *
 * Run: npx tsx tests/test-data.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp } from './cleanup.mjs';
import {
  MemoryDriver,
  SqliteDriver,
  boolean,
  closeData,
  dataDriver,
  defineTable,
  defineRelations,
  generateMigration,
  integer,
  json,
  makeDbClient,
  migrate,
  migrationStatus,
  resetData,
  resolveRuntimeDataConfig,
  setDataDriver,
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

/** Reject `promise`, or report it: resolves to the error message, '' when it did not throw. */
async function failure(run: Promise<unknown> | (() => Promise<unknown>)): Promise<string> {
  try { await (typeof run === 'function' ? run() : run); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
}

/**
 * The review regressions both drivers must agree on: primary keys (single,
 * composite, NULL), AUTOINCREMENT vs a reused rowid, json binding, UPDATE's
 * NOT NULL/UNIQUE checks, an atomic insert batch, the transaction handle's
 * lifetime and close().
 */
async function constraintsSuite(driver: DataDriver, label: string): Promise<void> {
  const items = defineTable('items', {
    id: integer().primaryKey(),
    sku: text().unique(),
    name: text().notNull(),
  });
  const pairs = defineTable('pairs', { a: text().primaryKey(), b: integer().primaryKey(), note: text() });
  const plain = defineTable('plain', { id: integer().primaryKey(), v: text() });
  const auto = defineTable('auto', { id: integer().primaryKey().autoIncrement(), v: text() });
  const docs = defineTable('docs', { id: integer().primaryKey(), payload: json(), note: text() });
  for (const definition of [items, pairs, plain, auto, docs]) await driver.execute(tableSql(definition));
  const db = makeDbClient(async () => driver);

  // 1. A single primary key is unique and NOT NULL.
  await db.items.insert({ id: 1, sku: 'one', name: 'one' });
  const dupPk = await failure(db.items.insert({ id: 1, sku: 'dup-pk', name: 'dup' }));
  assert(/UNIQUE constraint failed: items\.id/.test(dupPk), `${label}: a duplicate integer primary key is rejected (${dupPk || 'accepted'})`);
  await db.items.insert({ sku: 'auto', name: 'auto id' });
  assert(((await db.items.findOne({ where: { name: 'auto id' } })) as any).id === 2, `${label}: an omitted integer primary key is assigned`);

  // A unique column allows several NULLs (SQLite's semantics), a primary key none.
  await db.items.insert({ sku: null as any, name: 'null sku 1' });
  await db.items.insert({ sku: null as any, name: 'null sku 2' });
  assert((await db.items.count({ sku: { isNull: true } })) === 2, `${label}: several NULLs in a UNIQUE column are allowed`);
  const dupSku = await failure(async () => { await db.items.insert({ sku: 'dup', name: 'x' }); await db.items.insert({ sku: 'dup', name: 'y' }); });
  assert(/UNIQUE constraint failed: items\.sku/.test(dupSku), `${label}: a duplicate UNIQUE value is rejected`);

  // 2. A composite primary key is unique, and never auto-assigned.
  await db.pairs.insert({ a: 'x', b: 1, note: 'first' });
  const dupPair = await failure(db.pairs.insert({ a: 'x', b: 1, note: 'second' }));
  assert(/UNIQUE constraint failed: pairs\.a/.test(dupPair), `${label}: a duplicate composite primary key is rejected (${dupPair || 'accepted'})`);
  const second = await db.pairs.insert({ a: 'x', b: 2, note: 'second' }) as any;
  assert(second.note === 'second', `${label}: insertOne reads back a composite-key row by its whole key`);
  const nullPair = await failure(db.pairs.insert({ a: null, b: null } as any));
  assert(/NOT NULL constraint failed: pairs\./.test(nullPair), `${label}: a composite primary key column is NOT NULL (${nullPair || 'accepted'})`);

  // insertOne returns the stored row for a table without a primary key.
  const noteOnly = defineTable('notes', { body: text().notNull(), active: boolean().default(true) });
  await driver.execute(tableSql(noteOnly));
  const saved = await makeDbClient(async () => driver).notes.insert({ body: 'hello' }) as any;
  assert(saved.active === true && saved.body === 'hello', `${label}: insertOne without a primary key returns the stored defaults`);

  // 4. AUTOINCREMENT decides whether a deleted id is reused.
  await db.plain.insert({ v: 'a' });
  await db.plain.insert({ v: 'b' });
  await db.plain.delete({ id: 2 });
  const reused = await db.plain.insert({ v: 'c' }) as any;
  assert(reused.id === 2, `${label}: INTEGER PRIMARY KEY reuses a deleted max id (${reused.id})`);
  await db.auto.insert({ v: 'a' });
  await db.auto.insert({ v: 'b' });
  await db.auto.delete({ id: 2 });
  const monotonic = await db.auto.insert({ v: 'c' }) as any;
  assert(monotonic.id === 3, `${label}: AUTOINCREMENT never reuses an id (${monotonic.id})`);

  // 11. json: a string is stored as a JSON string, not as pre-encoded JSON.
  await db.docs.insert({ payload: '123' as any });
  await db.docs.insert({ payload: { n: 1 } });
  const stringDoc = await db.docs.findOne({ where: { id: 1 } }) as any;
  assert(stringDoc.payload === '123', `${label}: json stores a string as a string ('123', not 123)`);
  assert((await db.docs.findOne({ where: { id: 2 } }) as any).payload.n === 1, `${label}: json round-trips an object`);
  const bigint = await failure(db.docs.insert({ payload: 10n as any }));
  assert(/json column/.test(bigint), `${label}: json refuses a BigInt (${bigint || 'accepted'})`);
  const cyclic: any = {};
  cyclic.self = cyclic;
  const cycle = await failure(db.docs.insert({ payload: cyclic }));
  assert(/json column/.test(cycle), `${label}: json refuses a cyclic value (${cycle || 'accepted'})`);

  // 12. UPDATE enforces NOT NULL and treats NULL unique keys as distinct.
  const nullName = await failure(db.items.update({ id: 1 }, { name: null as any }));
  assert(/NOT NULL constraint failed: items\.name/.test(nullName), `${label}: update refuses NULL in a NOT NULL column (${nullName || 'accepted'})`);
  const one = await db.items.findOne({ where: { id: 1 } }) as any;
  assert(one.name === 'one', `${label}: the failed update changed nothing`);
  await db.items.update({ id: 1 }, { sku: null as any });
  const secondNull = await failure(db.items.update({ id: 2 }, { sku: null as any }));
  assert(secondNull === '', `${label}: two NULL unique keys coexist after update (${secondNull || 'ok'})`);

  // 9. An insert(array) is atomic.
  const batch = defineTable('batch', { id: integer().primaryKey(), email: text().unique().notNull() });
  await driver.execute(tableSql(batch));
  const batchDb = makeDbClient(async () => driver);
  const half = await failure(batchDb.batch.insert([{ email: 'ok@x' }, { email: 'ok@x' }]));
  assert(/UNIQUE/.test(half) && (await batchDb.batch.count()) === 0, `${label}: a failed insert(array) keeps no row (${await batchDb.batch.count()} left)`);
  const rows = await batchDb.batch.insert([{ email: 'a@x' }, { email: 'b@x' }]) as any[];
  assert(rows.length === 2 && (await batchDb.batch.count()) === 2, `${label}: a clean insert(array) keeps the whole batch`);

  // 10. The transaction handle dies with its transaction.
  let leaked: DataDriver | null = null;
  await driver.transaction(async (tx) => { leaked = tx; await tx.execute("INSERT INTO plain (v) VALUES ('in')"); });
  const afterCommit = await failure(leaked!.execute("INSERT INTO plain (v) VALUES ('after')"));
  assert(/no longer active/.test(afterCommit), `${label}: a transaction handle is refused after commit (${afterCommit || 'accepted'})`);
  try {
    await driver.transaction(async (tx) => { leaked = tx; throw new Error('rollback'); });
  } catch { /* expected */ }
  const afterRollback = await failure(leaked!.query('SELECT * FROM plain'));
  assert(/no longer active/.test(afterRollback), `${label}: a transaction handle is refused after rollback`);

  // 13. A semicolon inside a string is not a second statement.
  const semicolon = await driver.execute("INSERT INTO plain (v) VALUES ('a;b')");
  assert(semicolon.changes === 1 && semicolon.lastInsertRowid !== null, `${label}: a semicolon inside a string reports one statement's changes`);
  const semicolonRows = await driver.query<{ v: string }>("SELECT v FROM plain WHERE v = 'a;b'");
  assert(semicolonRows.length === 1, `${label}: the value with a semicolon was stored whole`);

  // 7. A transaction still open when close() is called: it finishes first
  // (the driver's queue), then close wins and nothing new starts.
  const draining = label === 'memory' ? new MemoryDriver() : await SqliteDriver.open(join(tempDir('draining'), 'drain.db'));
  await draining.execute(tableSql(plain));
  let insideTx = true;
  const openTx = draining.transaction(async (tx) => {
    await tx.execute("INSERT INTO plain (v) VALUES ('pending')");
    await new Promise((resolve) => setTimeout(resolve, 20));
    insideTx = false;
    return 'committed';
  });
  const closing = draining.close();
  const outcome = await openTx;
  await closing;
  assert(outcome === 'committed' && !insideTx, `${label}: close waits for an in-flight transaction`);
  assert((await failure(draining.query('SELECT * FROM plain'))).length > 0, `${label}: the connection is closed afterwards`);

  // 7. close() is idempotent and refuses new work.
  const closedDriver = label === 'memory' ? new MemoryDriver() : await SqliteDriver.open(join(tempDir('closing'), 'close.db'));
  await closedDriver.execute(tableSql(plain));
  await closedDriver.close();
  await closedDriver.close();
  const closed = await failure(closedDriver.query('SELECT * FROM plain'));
  assert(/not open|closed/.test(closed), `${label}: a query after close is refused (${closed || 'answered'})`);
  const closedTx = await failure(closedDriver.transaction(async () => 1));
  assert(/not open|closed/.test(closedTx), `${label}: a transaction after close is refused`);
}

// --- 1. memory driver CRUD -------------------------------------------------
console.log('== memory driver ==');
await crudSuite(new MemoryDriver(), 'memory');
await constraintsSuite(new MemoryDriver(), 'memory');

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

  // 14. A global/sticky regex must not leak lastIndex between parses.
  const globalRegex = $schema.string().regex(/^a+$/g);
  assert(globalRegex.parse('aa').ok && globalRegex.parse('aa').ok, 'schema: a global regex validator is stateless across parses');

  // 15. positive() means > 0, not >= 1.
  assert($schema.number().positive().parse(0.5).ok, 'schema: positive accepts 0.5 (it means > 0)');
  assert(!$schema.number().positive().parse(0).ok, 'schema: positive rejects 0');
  assert(!$schema.number().positive().parse(-1).ok, 'schema: positive rejects a negative number');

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
    await constraintsSuite(driver, 'sqlite');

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

    // A trigger migration is one statement (split SQLite-aware) and fires.
    const triggerDir = tempDir('sqlite-trigger');
    writeFileSync(join(triggerDir, '001_trigger.sql'), "CREATE TABLE log (v TEXT);\nCREATE TRIGGER tr AFTER INSERT ON log BEGIN\n  INSERT INTO log (v) VALUES ('inner;1');\n  INSERT INTO log (v) VALUES ('inner;2');\nEND;");
    await migrate({ driver, dir: triggerDir });
    await driver.execute("INSERT INTO log (v) VALUES ('outer')");
    const logged = await driver.query<{ v: string }>('SELECT v FROM log');
    assert(logged.length === 3 && logged[1].v === 'inner;1', 'sqlite: a trigger migration applies as one statement and fires');

    const genDir = tempDir('sqlite-generate');
    const diff = await generateMigration({ driver, dir: genDir, name: 'noop', tables: { users, posts } });
    assert(diff.file === null && diff.statements.length === 0, 'sqlite: generate finds no diff for tables created from their definitions');
  } finally {
    await driver.close();
  }
} else {
  console.log('skip - node:sqlite is not available on this Node; the SQLite driver section is skipped');
}

// --- 9. review regressions, driver-independent -----------------------------
{
  console.log('== review regressions ==');

  // 3. generate: an ALTER keeps a safe NOT NULL DEFAULT, or refuses.
  {
    const dir = tempDir('generate-alter');
    const driver = new MemoryDriver();
    await driver.execute('CREATE TABLE alterable (id INTEGER PRIMARY KEY)');
    await driver.execute('INSERT INTO alterable (id) VALUES (1)');
    const withDefault = defineTable('alterable', { id: integer().primaryKey(), extra: text().notNull().default('x') });
    const generated = await generateMigration({ driver, dir, name: 'alter-default', tables: { alterable: withDefault } });
    const add = generated.statements.find((s) => s.includes('ADD COLUMN'));
    assert(!!add && add.includes("NOT NULL DEFAULT 'x'"), `generate: an added NOT NULL column keeps its DEFAULT (${add})`);
    for (const statement of generated.statements) await driver.execute(statement);
    assert((await driver.query('SELECT extra FROM alterable'))[0]?.extra === 'x', 'generate: the ALTER applies and backfills the default');

    const noDefault = defineTable('alterable', { id: integer().primaryKey(), extra: text().notNull().default('x'), required: text().notNull() });
    const refused = await generateMigration({ driver, dir, name: 'alter-nodefault', tables: { alterable: noDefault } });
    assert(!refused.statements.some((s) => s.includes('"required"')), 'generate: an added NOT NULL column without a default is not emitted');
    assert(refused.warnings.some((w) => w.includes('required') && w.includes('NOT NULL')), 'generate: it is a warning instead');

    // 6. A changed default is reported, not silently ignored.
    const changed = defineTable('alterable', { id: integer().primaryKey(), extra: text().notNull().default('y'), required: text().notNull().default('r') });
    const drift = await generateMigration({ driver, dir, name: 'alter-drift', tables: { alterable: changed } });
    assert(drift.warnings.some((w) => w.includes('extra') && /default drifted/.test(w)), `generate: a changed default is reported (${drift.warnings.join(' | ')})`);
  }

  // 6. A UNIQUE index is not generated over existing duplicates.
  {
    const dir = tempDir('generate-unique');
    const driver = new MemoryDriver();
    await driver.execute('CREATE TABLE dupes (id INTEGER PRIMARY KEY, code TEXT)');
    await driver.execute("INSERT INTO dupes (code) VALUES ('a'), ('a'), (NULL), (NULL)");
    const definition = defineTable('dupes', { id: integer().primaryKey(), code: text().unique() });
    const generated = await generateMigration({ driver, dir, name: 'unique-dupes', tables: { dupes: definition } });
    assert(!generated.statements.some((s) => s.includes('CREATE UNIQUE INDEX')), 'generate: no UNIQUE index over duplicate values');
    assert(generated.warnings.some((w) => w.includes('code') && w.includes('repeat')), 'generate: the duplicates are a warning');

    await driver.execute('DELETE FROM dupes WHERE id = 2');
    const clean = await generateMigration({ driver, dir, name: 'unique-clean', tables: { dupes: definition } });
    assert(clean.statements.some((s) => s.includes('CREATE UNIQUE INDEX')), 'generate: once the duplicates are gone the index is generated');

    // A NEW unique column: its default would repeat across the existing rows.
    await driver.execute('CREATE TABLE growing (id INTEGER PRIMARY KEY)');
    await driver.execute('INSERT INTO growing (id) VALUES (1), (2)');
    const repeating = defineTable('growing', { id: integer().primaryKey(), code: text().unique().default('same') });
    const grow = await generateMigration({ driver, dir, name: 'grow', tables: { growing: repeating } });
    assert(grow.statements.some((s) => s.includes('ADD COLUMN')), 'generate: the new column is added');
    assert(!grow.statements.some((s) => s.includes('CREATE UNIQUE INDEX')), 'generate: no UNIQUE index when the new default repeats');
    assert(grow.warnings.some((w) => w.includes('code') && w.includes('repeat')), 'generate: the repeating default is a warning');
    for (const statement of grow.statements) await driver.execute(statement);
    const nullUnique = defineTable('growing', { id: integer().primaryKey(), code: text().unique(), later: text().unique() });
    const growNull = await generateMigration({ driver, dir, name: 'grow-null', tables: { growing: nullUnique } });
    assert(growNull.statements.some((s) => s.includes('CREATE UNIQUE INDEX') && s.includes('later')), 'generate: a new unique column without a default can get its index (NULLs are distinct)');
    for (const statement of growNull.statements) await driver.execute(statement);
  }

  // 5. splitStatements keeps a trigger body whole.
  {
    const trigger = "CREATE TABLE log (v TEXT);\nCREATE TRIGGER tr AFTER INSERT ON log BEGIN\n  INSERT INTO log (v) VALUES ('a;b');\n  UPDATE log SET v = CASE WHEN v = 'a' THEN 'b' ELSE v END;\nEND;\nINSERT INTO log (v) VALUES ('after');";
    const parts = splitStatements(trigger);
    assert(parts.length === 3, `migrations: a trigger is not split at its body semicolons (${parts.length} parts)`);
    assert(/^CREATE TRIGGER/.test(parts[1]) && parts[1].trimEnd().endsWith('END'), 'migrations: the trigger keeps BEGIN ... END');

    // The memory driver refuses a trigger with a clear message (documented).
    const memory = new MemoryDriver();
    const refused = await failure(memory.execute(parts[1]));
    assert(/does not support triggers/.test(refused), `migrations: the memory driver refuses a trigger clearly (${refused || 'accepted'})`);
  }

  // 8. Concurrent migrate on two connections never runs a file twice or fails.
  if (await sqliteAvailable()) {
    const dir = tempDir('concurrent-migrate');
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations, { recursive: true });
    for (let i = 1; i <= 10; i++) writeFileSync(join(migrations, `${String(i).padStart(3, '0')}_m.sql`), `CREATE TABLE concurrent_${i} (id INTEGER PRIMARY KEY);`);
    const first = await SqliteDriver.open(join(dir, 'shared.db'));
    const second = await SqliteDriver.open(join(dir, 'shared.db'));
    try {
      const results = await Promise.all([migrate({ driver: first, dir: migrations }), migrate({ driver: second, dir: migrations })]);
      const applied = results.reduce((total, result) => total + result.applied.length, 0);
      assert(applied === 10, `migrations: two connections apply each file exactly once (${applied})`);
      const status = await migrationStatus({ driver: first, dir: migrations });
      assert(status.applied.length === 10 && status.pending.length === 0, 'migrations: the shared database records all ten');
    } finally {
      await first.close();
      await second.close();
    }
  }

  // 16. Invalid defaults are refused at definition time.
  {
    const refusedDefault = (build: () => unknown): string => {
      try { build(); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const nan = refusedDefault(() => defineTable('bad_nan', { id: integer().primaryKey(), n: integer().default(NaN) }));
    assert(/finite number/.test(nan), `defaults: NaN is refused (${nan || 'accepted'})`);
    const infinite = refusedDefault(() => defineTable('bad_inf', { id: integer().primaryKey(), n: integer().default(Infinity) }));
    assert(/finite number/.test(infinite), `defaults: Infinity is refused (${infinite || 'accepted'})`);
    const big = refusedDefault(() => defineTable('bad_big', { id: integer().primaryKey(), n: integer().default(10n as any) }));
    assert(/BigInt/.test(big), `defaults: a BigInt is refused (${big || 'accepted'})`);
    const fn = refusedDefault(() => defineTable('bad_fn', { id: integer().primaryKey(), at: timestamp().default(Date.now as any) }));
    assert(/not a function/.test(fn), `defaults: a function is refused (${fn || 'accepted'})`);
    const ok = defineTable('good_default', { id: integer().primaryKey(), at: timestamp().default(1700000000000) });
    assert(ok.columns.at.defaultValue === 1700000000000, 'defaults: a plain value is accepted');
  }

  // 17. A relative data file resolves against the app root, not the cwd.
  if (await sqliteAvailable()) {
    const appRoot = tempDir('app-root');
    const otherCwd = tempDir('other-cwd');
    const cwd = process.cwd();
    const savedDb = process.env.ROSETACK_DB;
    delete process.env.ROSETACK_DB;
    const globals = globalThis as { __rosetackDataConfig?: unknown };
    const savedConfig = globals.__rosetackDataConfig;
    resetData();
    try {
      globals.__rosetackDataConfig = { driver: 'sqlite', file: 'app.db', root: appRoot };
      process.chdir(otherCwd);
      assert(resolveRuntimeDataConfig().file === join(appRoot, 'app.db'), 'runtime: a relative file resolves against the app root, not the cwd');
      // End to end: the connection opened from another cwd is the app-root file.
      await (await dataDriver()).execute("CREATE TABLE probe (v TEXT)");
      await (await dataDriver()).execute("INSERT INTO probe (v) VALUES ('from-other-cwd')");
      await closeData();
      process.chdir(cwd);
      const check = await SqliteDriver.open(join(appRoot, 'app.db'));
      try {
        assert((await check.query('SELECT * FROM probe')).length === 1, 'runtime: the server from another cwd wrote the app-root database');
      } finally {
        await check.close();
      }
      globals.__rosetackDataConfig = { driver: 'sqlite', file: join(appRoot, 'abs.db'), root: otherCwd };
      assert(resolveRuntimeDataConfig().file === join(appRoot, 'abs.db'), 'runtime: an absolute file is not re-rooted');
    } finally {
      process.chdir(cwd);
      if (savedDb === undefined) delete process.env.ROSETACK_DB; else process.env.ROSETACK_DB = savedDb;
      if (savedConfig === undefined) delete globals.__rosetackDataConfig; else globals.__rosetackDataConfig = savedConfig;
      resetData();
    }
  }

  // 7. Runtime lifecycle: closeData is final, idempotent, and a query after it fails.
  {
    const driver = new MemoryDriver();
    await driver.execute(tableSql(users));
    setDataDriver(driver);
    await (await dataDriver()).execute(`INSERT INTO users (email, name) VALUES ('a@x', 'a')`);
    assert((await (await dataDriver()).query('SELECT * FROM users')).length === 1, 'runtime: the injected driver is used');
    await closeData();
    await closeData(); // idempotent
    const reopened = await failure(dataDriver());
    assert(/closeData/.test(reopened), `runtime: no query reopens the connection after closeData (${reopened || 'reopened'})`);
    resetData();
    const fresh = new MemoryDriver();
    setDataDriver(fresh);
    assert((await dataDriver()) === fresh, 'runtime: resetData + setDataDriver restores a fresh driver');
    resetData();
  }
}

// --- relation include: batch loading, no N+1 -------------------------------
{
  const authors = defineTable('rel_authors', {
    id: integer().primaryKey(),
    name: text().notNull(),
  });
  const posts = defineTable('rel_posts', {
    id: integer().primaryKey(),
    title: text().notNull(),
    author_id: integer().references('rel_authors', 'id'),
  });
  defineRelations('rel_posts', {
    author: { kind: 'belongsTo', to: 'rel_authors', local: 'author_id', foreign: 'id' },
  });
  defineRelations('rel_authors', {
    posts: { kind: 'hasMany', to: 'rel_posts', local: 'id', foreign: 'author_id' },
  });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(authors));
  await driver.execute(tableSql(posts));
  const ada = await db.rel_authors.insert({ name: 'Ada' });
  const grace = await db.rel_authors.insert({ name: 'Grace' });
  await db.rel_posts.insert([
    { title: 'p1', author_id: ada.id },
    { title: 'p2', author_id: ada.id },
    { title: 'p3', author_id: grace.id },
  ]);
  const withAuthor = await db.rel_posts.find({ include: { author: true } });
  assert(withAuthor.length === 3 && withAuthor.every((p: any) => p.author?.id === p.author_id),
    'include:belongsTo attaches the related row to every child');
  const withPosts = await db.rel_authors.find({ include: { posts: true } });
  const adaRow = withPosts.find((a: any) => a.id === ada.id) as any;
  assert(adaRow?.posts?.length === 2 && adaRow.posts.every((p: any) => p.author_id === ada.id),
    'include:hasMany attaches all children for each parent');
  // Only two queries for the parents + one for the children: no per-row query.
  let queries = 0;
  const counting = Object.create(driver) as DataDriver;
  counting.query = async (sql: string, params?: readonly unknown[]) => { queries++; return driver.query(sql, params); };
  const countedDb = makeDbClient(async () => counting);
  await countedDb.rel_posts.find({ include: { author: true } });
  assert(queries === 2, `include loads the relation in ONE extra query, not N (got ${queries})`);
  await driver.close();
}

// --- aggregate: groupBy + sum/avg/min/max/count ---------------------------
{
  const t = defineTable('agg_items', {
    id: integer().primaryKey(),
    team: text().notNull(),
    score: integer().notNull(),
  });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  await db.agg_items.insert([
    { team: 'a', score: 10 }, { team: 'a', score: 20 },
    { team: 'b', score: 5 },
  ]);
  const grouped = await db.agg_items.aggregate({
    groupBy: ['team'], _count: true, _sum: ['score'], _avg: ['score'], _min: ['score'], _max: ['score'],
  });
  const a = grouped.find((r: any) => r.team === 'a') as any;
  assert(a?.count === 2 && a.sum_score === 30 && a.avg_score === 15 && a.min_score === 10 && a.max_score === 20,
    'aggregate: groupBy with all five functions returns correct values');
  assert(grouped.length === 2, 'aggregate: one row per group');
  const filtered = await db.agg_items.aggregate({ where: { team: { eq: 'b' } }, _count: true, _sum: ['score'] });
  assert((filtered[0] as any).count === 1 && (filtered[0] as any).sum_score === 5, 'aggregate: where filters before grouping');
  let threw = false;
  try { await db.agg_items.aggregate({ groupBy: ['no_such_column' as any] }); } catch { threw = true; }
  assert(threw, 'aggregate: an unknown groupBy column is refused');
  await driver.close();
}

// --- raw query escape hatch -----------------------------------------------
{
  const t = defineTable('raw_items', { id: integer().primaryKey(), name: text().notNull() });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  await db.raw_items.insert([{ name: 'a' }, { name: 'b' }]);
  const rows = await db.query<{ name: string }>('SELECT name FROM raw_items WHERE name = ?', ['b']);
  assert(rows.length === 1 && rows[0].name === 'b', '$db.query runs parameterized raw SQL');
  const result = await db.execute('UPDATE raw_items SET name = ? WHERE name = ?', ['z', 'a']);
  assert(result.changes === 1, '$db.execute reports the changed rows');
  const after = await db.raw_items.find({ where: { name: { eq: 'z' } } });
  assert(after.length === 1, 'the raw update is visible to the typed client');
  await driver.close();
}

// --- upsert: insert-or-update on the primary key --------------------------
{
  const t = defineTable('upsert_items', { id: integer().primaryKey(), name: text().notNull(), score: integer() });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  const first = await db.upsert_items.upsert({ id: 1, name: 'a', score: 1 });
  assert(first.id === 1 && first.name === 'a', 'upsert inserts when the row is absent');
  const second = await db.upsert_items.upsert({ id: 1, name: 'b', score: 2 });
  assert(second.id === 1 && second.name === 'b' && second.score === 2, 'upsert updates when the row exists');
  const all = await db.upsert_items.find();
  assert(all.length === 1, 'upsert never creates a duplicate');
  // A no-op upsert (only the pk) still returns the row.
  const third = await db.upsert_items.upsert({ id: 1 });
  assert(third.name === 'b', 'an upsert with no new columns returns the existing row');
  await driver.close();
}

// --- prepared-statement cache: DDL invalidates it -------------------------
{
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-stmt-'));
  tmpDirs.push(dir);
  const driver = await SqliteDriver.open(join(dir, 'stmt.db'));
  try {
    await driver.execute('CREATE TABLE sc (id INTEGER PRIMARY KEY, name TEXT)');
    await driver.execute('INSERT INTO sc (name) VALUES (?)', ['a']);
    const before = await driver.query<Record<string, unknown>>('SELECT * FROM sc');
    assert(before.length === 1 && !('extra' in before[0]), 'the first SELECT runs and caches its plan');
    // A schema change must invalidate the cached plan: SELECT * would otherwise
    // keep returning the old column set.
    await driver.execute('ALTER TABLE sc ADD COLUMN extra TEXT');
    const after = await driver.query<Record<string, unknown>>('SELECT * FROM sc');
    assert('extra' in after[0], 'a cached plan is dropped after DDL');
  } finally {
    await driver.close();
  }
}

// --- contains: literal substring, wildcards in the term are literal --------
{
  const t = defineTable('search_items', { id: integer().primaryKey(), name: text().notNull() });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  await db.search_items.insert([{ name: 'discount 50%' }, { name: 'discount 500' }, { name: 'a_b' }, { name: 'axb' }]);
  const pct = await db.search_items.find({ where: { name: { contains: '50%' } } });
  assert(pct.length === 1 && pct[0].name === 'discount 50%', 'contains treats % in the term literally');
  const under = await db.search_items.find({ where: { name: { contains: 'a_b' } } });
  assert(under.length === 1 && under[0].name === 'a_b', 'contains treats _ in the term literally');
  const ci = await db.search_items.find({ where: { name: { contains: 'DISCOUNT' } } });
  assert(ci.length === 2, 'contains is case-insensitive');
  await driver.close();

  // The same operator on real SQLite: LIKE ... ESCAPE '!' must be valid SQL.
  const lite = await SqliteDriver.open(':memory:');
  const ldb = makeDbClient(async () => lite);
  await lite.execute(tableSql(t));
  await ldb.search_items.insert([{ name: 'x 10%' }, { name: 'x 100' }]);
  const litePct = await ldb.search_items.find({ where: { name: { contains: '10%' } } });
  assert(litePct.length === 1 && litePct[0].name === 'x 10%', 'contains works on SQLite (LIKE ESCAPE)');
  await lite.close();
}

// --- include inside a transaction sees uncommitted rows, rolled back whole --
{
  const t1 = defineTable('tx_users', { id: integer().primaryKey(), name: text().notNull() });
  const t2 = defineTable('tx_posts', { id: integer().primaryKey(), user_id: integer().references('tx_users', 'id'), title: text() });
  defineRelations('tx_users', { posts: { kind: 'hasMany', to: 'tx_posts', local: 'id', foreign: 'user_id' } });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t1));
  await driver.execute(tableSql(t2));
  let thrown = false;
  try {
    await db.transaction(async (tx) => {
      const u = await tx.tx_users.insert({ name: 'Ada' });
      await tx.tx_posts.insert({ user_id: u.id, title: 'hello' });
      const seen = await tx.tx_users.find({ include: { posts: true } });
      assert((seen[0] as any)?.posts?.length === 1, 'include inside a transaction sees uncommitted rows');
      throw new Error('rollback');
    });
  } catch { thrown = true; }
  assert(thrown, 'the transaction threw');
  const users = await db.tx_users.find();
  const posts = await db.tx_posts.find();
  assert(users.length === 0 && posts.length === 0, 'a throw rolls back the parent AND the child rows');
  await driver.close();
}

// --- select + include: the join key is added and then removed --------------
{
  const u = defineTable('si_users', { id: integer().primaryKey(), name: text().notNull() });
  const po = defineTable('si_posts', { id: integer().primaryKey(), user_id: integer().references('si_users', 'id'), title: text() });
  defineRelations('si_posts', { author: { kind: 'belongsTo', to: 'si_users', local: 'user_id', foreign: 'id' } });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(u));
  await driver.execute(tableSql(po));
  const author = await db.si_users.insert({ name: 'Ada' });
  await db.si_posts.insert({ user_id: author.id, title: 'hello' });
  const rows = await db.si_posts.find({ select: ['title'], include: { author: true } });
  assert((rows[0] as any).author?.name === 'Ada', 'include works even when select omits the join key');
  assert(!('user_id' in rows[0]), 'the join key added for the include is removed from the result');
  assert((rows[0] as any).title === 'hello', 'the requested column is still returned');
  await driver.close();
}

// --- file field validation ------------------------------------------------
{
  const okFile = new File(['hello'], 'a.txt', { type: 'text/plain' });
  const big = new File([new Uint8Array(2048)], 'big.png', { type: 'image/png' });
  const v = $schema.file().maxSize(1024).type(['text/*']);
  const pass = v.parse(okFile);
  assert(pass.ok && pass.value === okFile, 'file: a valid File passes');
  const tooBig = $schema.file().maxSize(1024).parse(big);
  assert(!tooBig.ok && Object.values(tooBig.errors)[0].includes('at most 1024'), 'file: maxSize rejects an oversized file');
  const wrongType = $schema.file().type(['image/*']).parse(okFile);
  assert(!wrongType.ok && Object.values(wrongType.errors)[0].includes('must be one of'), 'file: type rejects a mismatched media type');
  const wildcard = $schema.file().type(['image/*']).parse(big);
  assert(wildcard.ok, 'file: a wildcard type accepts any matching subtype');
  const notFile = $schema.file().parse('nope');
  assert(!notFile.ok && Object.values(notFile.errors)[0].includes('must be a file'), 'file: a non-file value is rejected');
}

// --- exists: a cheap presence check ---------------------------------------
{
  const t = defineTable('exists_items', { id: integer().primaryKey(), name: text().notNull() });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  assert((await db.exists_items.exists()) === false, 'exists is false on an empty table');
  await db.exists_items.insert({ name: 'x' });
  assert((await db.exists_items.exists()) === true, 'exists is true once a row matches');
  assert((await db.exists_items.exists({ name: { eq: 'nope' } })) === false, 'exists respects the where clause');
  await driver.close();
}

// --- findById: single-column primary key lookup ---------------------------
{
  const t = defineTable('byid_items', { id: integer().primaryKey(), name: text().notNull() });
  const composite = defineTable('byid_pairs', { a: integer().primaryKey(), b: integer().primaryKey() });
  const driver = new MemoryDriver();
  const db = makeDbClient(async () => driver);
  await driver.execute(tableSql(t));
  await driver.execute(tableSql(composite));
  const row = await db.byid_items.insert({ name: 'one' });
  assert((await db.byid_items.findById(row.id))?.name === 'one', 'findById returns the row by primary key');
  assert((await db.byid_items.findById(999)) === null, 'findById returns null when absent');
  let threw = false;
  try { await (db.byid_pairs as any).findById(1); } catch { threw = true; }
  assert(threw, 'findById refuses a composite primary key');
  await driver.close();
}

for (const dir of tmpDirs) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { await cleanupTmp(dir); }
}
console.log(`\n${checks} checks passed`);
