# The built-in data layer

RoseTack ships a small data layer so a medium project does not have to bring an
ORM: table definitions in TypeScript, SQLite (Node's own `node:sqlite`) or an
in-memory driver, a parameterized query builder behind `$db`, ordered SQL
migrations, and a chainable validation DSL behind `$schema`.

Everything is zero-dependency. The SQLite driver is Node's built-in
`node:sqlite` (Node 22.5+); the memory driver is pure JavaScript. Both are
server-only: the client bundle's fixed import list never names `$db`, so it is
tree-shaken out of every page.

## Quick start

```js
// data.config.js
export default {
  driver: 'sqlite',       // or 'memory'
  file: 'app.db',         // SQLite file, relative to the app root
  migrations: 'migrations',
};
```

```ts
// src/data/tables.ts
import { defineTable, integer, text, boolean, timestamp } from 'rosetack/data';

export const users = defineTable('users', {
  id: integer().primaryKey(),
  email: text().unique().notNull(),
  name: text().notNull(),
  active: boolean().default(true),
  createdAt: timestamp(),
});
```

```rose
// src/pages/api/users.rose
<script>
  import { users } from '../../data/tables.js';

  export async function GET(request: Request) {
    return { users: await $db.users.find({ orderBy: 'id', limit: 50 }) };
  }

  export async function POST(request: Request) {
    const parsed = await $schema.request(request, {
      body: $schema.object({
        email: $schema.string().trim().email(),
        name: $schema.string().min(2),
      }),
    });
    if (!parsed.ok) return parsed.response; // 422 + { ok: false, errors }
    const row = await $db.users.insert(parsed.body as any);
    return new Response(JSON.stringify(row), { status: 201, headers: { 'content-type': 'application/json' } });
  }
</script>
```

`defineTable` also registers the definition, so `$db.users` knows its columns,
types and defaults. Import the table definitions somewhere the server loads
(the route that uses them is enough).

## Connection configuration

Resolution order:

1. `ROSETACK_DB` - a SQLite path, or `:memory:` / `memory` for the memory driver.
2. `data.config.ts` (`.mts`, `.js`, `.mjs`), or the
   `data` export of `rosetack.config.js`:
   ```js
   export default { driver: 'sqlite', file: 'app.db', migrations: 'migrations' };
   ```
3. The default: SQLite at `rosetack.db`.

The build inlines the JSON-safe part of the config (driver, file and the app
root a relative file resolves against) into the server bundle, so a built app
does not need the config file at runtime. `ROSETACK_DB` always wins at runtime
and is taken as the operator wrote it (relative to the process's directory).

## Prepared statements

The SQLite driver caches prepared statements by SQL text (bounded, LRU), so a
bulk insert or a per-row query prepares once. A schema-changing statement
(`CREATE`/`ALTER`/`DROP`/`PRAGMA`/...) clears the cache, because a cached plan
can go stale after DDL.

## Drivers

| Driver | Use | Notes |
|--------|-----|-------|
| `sqlite` | real apps, tests | `node:sqlite` (`DatabaseSync`); no native module |
| `memory` | tests, development | starts empty, keeps nothing after the process |

```ts
import { SqliteDriver, MemoryDriver } from 'rosetack/data';

const db = await SqliteDriver.open('app.db'); // or ':memory:'
const mem = new MemoryDriver();
```

The driver contract is four methods:

```ts
interface DataDriver {
  kind: 'sqlite' | 'memory';
  execute(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid: number | bigint | null }>;
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
  transaction<T>(fn: (tx: DataDriver) => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}
```

Both drivers enforce the same constraints: PRIMARY KEY (single, composite,
NOT NULL), UNIQUE (NULLs distinct, as in SQLite), NOT NULL on INSERT and
UPDATE, and atomic statements. A few documented differences:

| | `sqlite` | `memory` |
|---|---|---|
| `INTEGER PRIMARY KEY` id | rowid alias; max + 1, reuses a deleted id | same |
| `.autoIncrement()` | `AUTOINCREMENT`: monotonic, never reuses | same (a sequence counter) |
| `REFERENCES` | enforced | parsed, **not** enforced |
| `CHECK`, `COLLATE` | enforced | parsed, **not** enforced |
| `json` column | JSON text | JSON text (same encoding) |

An `INTEGER PRIMARY KEY` is only auto-assigned when the value is omitted or
NULL, and only the rowid alias behaves that way: a duplicate explicit value is
rejected, and a text/composite primary key is never auto-assigned. A json column
stores `JSON.stringify(value)` - a string `'123'` reads back as the string
`'123'`, not the number 123 - and a BigInt, a cycle or `undefined` is refused.

The transaction callback's handle only lives inside the transaction: using it
after the callback returned or threw is refused (on SQLite a stray statement
would otherwise commit outside it or run in the next transaction).

`close()` is idempotent and refuses new statements afterwards ("database is
not open", as SQLite says). Statements already queued finish first.
```

On a Node without `node:sqlite`, opening the SQLite driver fails with a message
naming the Node version requirement and the memory-driver alternative - it
never pulls in a native dependency.

## Queries

`$db.<table>` is a typed table client (`rosetack/data`'s `TableClient`):

```ts
const rows = await $db.users.find({
  where: { active: true, age: { gte: 18 } },
  orderBy: [{ column: 'age', direction: 'desc' }],
  limit: 20,
  offset: 0,
  select: ['id', 'email'],
});

const one = await $db.users.findOne({ where: { email: 'a@example.com' } });
const row = await $db.users.insert({ email: 'a@example.com', name: 'A' });
await $db.users.update({ id: row.id }, { name: 'B' });
await $db.users.delete({ id: row.id });
const total = await $db.users.count({ active: true });
```

Where values support `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `notIn`,
`like`, `notLike`, `isNull` and `between`, plus `AND`/`OR` arrays:

```ts
await $db.users.find({ where: { OR: [{ name: 'A' }, { name: { like: 'B%' } }] } });
```

Every value is a bound `?` parameter and every column name is checked against
the table definition (or at least a plain-identifier regex), so a hostile
value or key cannot become SQL. Unknown columns and operators throw.

### Transactions

```ts
await $db.transaction(async (tx) => {
  const user = await tx.users.insert({ email: 'a@example.com', name: 'A' });
  await tx.posts.insert({ userId: user.id, title: 'first' });
  // a throw here rolls both writes back
});
```

The callback's `tx` is bound to the transaction; queries made through it cannot
escape it, and queries outside it wait for the transaction to finish. Using the
handle after the callback returned is refused.

`insert` with an array is one transaction: if any row fails, none is kept.
Either way it returns the stored row - with defaults, assigned ids and every
primary key column - so a table without a primary key or with a composite one
reads back correctly.

### Lifecycle

The connection opens on first use and is registered with the server's shutdown
hooks (`onShutdown`), so `rosetack serve` / `dev` close it while draining. A
standalone entry without the CLI hooks releases it on `beforeExit`. In tests,
`setDataDriver(driver)` / `closeData()` / `resetData()` are the seams.

After `closeData()` resolves, no new query may run: `$db`/`dataDriver()` reject
instead of reopening the database (the same answer SQLite gives: "database is
not open"). In-flight queries finish first, `closeData()` is idempotent, and an
injected test driver is not closed by it - the test owns it.

## Search operators

`where` supports `eq, ne, gt, gte, lt, lte, in, notIn, like, notLike, contains,
isNull, between`, plus `AND`/`OR`. `contains` is a literal, case-insensitive
substring - `%` and `_` in the term match themselves:

```ts
await $db.posts.find({ where: { title: { contains: '50%' } } }); // not a wildcard
```

`$db.<table>.exists(where?)` answers whether any row matches with a single
`LIMIT 1` query - cheaper than `count(where) > 0` when you only need the boolean:

```ts
if (await $db.users.exists({ email: { eq: addr } })) { ... }
```

`$db.<table>.findById(id)` is the single-column primary-key lookup (it
refuses a composite key):

```ts
const user = await $db.users.findById(7); // the row, or null
```

## Upsert

`upsert(values, { conflict })` inserts, or updates the row that conflicts on
`conflict` (default: the primary key), in one transaction:

```ts
await $db.users.upsert({ id: 7, email: 'a@b.c', name: 'Ada' });
await $db.metrics.upsert({ day: '2026-12-13', views: 10 }, { conflict: ['day'] });
```

It returns the stored row. The conflict columns must be present in `values`;
a table with no primary key needs an explicit `conflict`.

## Raw SQL

`$db.query` and `$db.execute` are the escape hatch for SQL the builder cannot
express. Values are still bound parameters:

```ts
const rows = await $db.query<{ n: number }>('SELECT COUNT(*) AS n FROM posts WHERE draft = ?', [0]);
await $db.execute('UPDATE posts SET views = views + 1 WHERE id = ?', [id]);
```

Both run inside `$db.transaction` like any other call.

## Aggregates

`$db.<table>.aggregate()` covers `groupBy` with `COUNT`, `SUM`, `AVG`, `MIN`
and `MAX` - the reporting queries an app otherwise bolts a second ORM onto:

```ts
const byTeam = await $db.scores.aggregate({
  groupBy: ['team'],
  _count: true,
  _sum: ['score'],
  _avg: ['score'],
});
// [{ team: 'a', count: 3, sum_score: 42, avg_score: 14 }, ...]

const total = await $db.scores.aggregate({
  where: { published: { eq: true } },
  _count: true,
});
```

Columns are validated against the table definition before they reach SQL, and
numeric results are returned as numbers by both drivers.

## File fields

`s.file()` validates an uploaded `File` from a multipart form, alongside the
other fields:

```ts
const parsed = await s.request(request, {
  body: s.object({
    avatar: s.file().type(['image/*']).maxSize(2 * 1024 * 1024),
  }),
});
```

`type(['image/*'])` matches any image subtype; a mismatch or an oversized file
is a 422 like any other field error.

## Relations and `include`

`$db` loads related rows without an N+1 query loop. A column's
`.references(table, column)` declares a `belongsTo` automatically; declare the
reverse (`hasMany`) or rename a relation with `defineRelations`:

```ts
import { defineRelations } from 'rosetack/data';

defineRelations('posts', {
  author: { kind: 'belongsTo', to: 'users', local: 'author_id', foreign: 'id' },
});
defineRelations('users', {
  posts: { kind: 'hasMany', to: 'posts', local: 'id', foreign: 'author_id' },
});

const posts = await $db.posts.find({
  include: { author: true },
});
const users = await $db.users.find({
  include: { posts: { where: { published: true } } },
});
```

Each `include` adds ONE query per level regardless of the number of parent
rows: collect the parents' key values, load every child with `IN (...)`, group
by key in memory. Nested `include` stacks the same way. The result rows carry
the related value under the relation name (`null` for a missing `belongsTo`,
`[]` for an empty `hasMany`). An unknown relation is an error naming the table
and relation, never a silent empty join.

## Migrations

`migrations/*.sql` are applied in filename order, each inside its own
transaction. Applied files are recorded in `_migrations` (name, applied_at,
checksum), so a second run is a no-op and an edited applied file is reported.

```sql
-- migrations/001_init.sql
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE
);
```

```bash
rosetack db status                 # applied / pending / modified / missing
rosetack db migrate                # apply what is pending
rosetack db generate add-posts      # diff definitions vs. the database, write a file
rosetack db tables                 # list the tables in the database
rosetack db query "SELECT * FROM posts LIMIT 5"   # ad-hoc SQL (SELECT prints rows; writes report changes)
```

`db query` runs a read-only result as an aligned table (or `--json`), and a
write statement reports the rows changed - a `sqlite3`-free way to inspect a
deployment's database.

`db dump [dir]` writes the schema and every row as SQL (a portable backup;
`--schema-only` / `--data-only` narrow it), and `db restore <file> [dir]`
replays it into a database (it refuses a non-empty one unless `--force`, which
drops the existing tables first) - the whole `sqlite3 .dump` / `.restore`
workflow without the sqlite3 binary.

A failing migration rolls back its own statements and aborts the run - later
files are not applied on top of a broken schema. `db generate` reads
`tables` from `data.config.js` (or `data.tables` in `rosetack.config.js`):

```js
import { users, posts } from './src/data/tables.js';
export default { driver: 'sqlite', file: 'app.db', tables: { users, posts } };
```

It emits additive changes only (`CREATE TABLE`, `ALTER TABLE ... ADD COLUMN`,
`CREATE UNIQUE INDEX`); a dropped column or a changed type is a warning for a
human to migrate, never an automatic `DROP`. The other cases are warnings too,
because SQLite would refuse the statement: a new NOT NULL column without a
default, a new PRIMARY KEY, a UNIQUE index over values that already repeat
(NULLs excluded), and a default that drifted from the definition. A default
that changed is reported, not silently ignored.

Migration files are split SQLite-aware: a `CREATE TRIGGER ... BEGIN ... END;`
is one statement, semicolons in its body included, and semicolons inside
strings, quoted identifiers and comments never split. The memory driver has no
triggers - it refuses `CREATE TRIGGER` with a clear error; the SQLite driver
applies them.

Several processes may migrate the same database: `migrate` takes the write lock
up front (`BEGIN IMMEDIATE`, with a 5s `busy_timeout`), re-reads the applied
set under the lock, and retries briefly on `SQLITE_BUSY`, so two connections
never apply the same file twice and never fail with `database is locked`.

## Validation

`$schema` is chainable and zero-dependency:

```ts
$schema.string().trim().min(2).max(80).email();
$schema.number().int().min(1).max(120);
$schema.number().positive(); // > 0 (0.5 passes; add .int() for integers)
$schema.boolean();
$schema.array($schema.string()).min(1).max(10);
$schema.object({ email: $schema.string().email(), age: $schema.number().int().optional() });
$schema.any();
$schema.literal('admin');
```

A validator's wrapper methods also change its parsed type: `.optional()` adds
`undefined`, `.nullable()` adds `null`, `.default(value)` removes `undefined`
again (TS infers it). `.default()` takes a value, not a function: write
`.default(Date.now())`, not `.default(Date.now)`.

`parse(value)` returns `{ ok: true, value }` or `{ ok: false, errors }`, where
errors is a flat field map with dotted paths for nested values
(`address.city`, `tags.0`).

For a handler, `$schema.request(request, shape, params?)` reads the body
(JSON, form data or text), the query string and (optionally) route params:

```ts
const parsed = await $schema.request(request, {
  body: $schema.object({ email: $schema.string().email() }),
  query: $schema.object({ page: $schema.number().int().min(1).optional() }),
}, getContext().params);

if (!parsed.ok) return parsed.response;
// parsed.body / parsed.query / parsed.params are typed and coerced
```

On failure the response is `422` with
`{ ok: false, error: 'validation failed', errors: { 'body.email': '...' } }` -
the same `{ ok, errors }` contract the example API uses. With one section the
fields are unprefixed; with several they are prefixed by section.

## Package surface

```ts
import {
  // schema
  defineTable, integer, text, real, boolean, timestamp, json, blob,
  // drivers
  SqliteDriver, MemoryDriver,
  // runtime
  $db, $schema, defineRelations, makeDbClient, setDataDriver, closeData,
  // migrations
  migrate, migrationStatus, generateMigration,
} from 'rosetack/data';
```

`$db` and `$schema` are also available as globals inside `.rose` server code -
the compiler imports them for you.
