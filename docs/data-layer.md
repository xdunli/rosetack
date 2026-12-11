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

The build inlines the JSON-safe part of the config (driver and file) into the
server bundle, so a built app does not need the config file at runtime.
`ROSETACK_DB` always wins at runtime.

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
escape it, and queries outside it wait for the transaction to finish.

### Lifecycle

The connection opens on first use and is registered with the server's shutdown
hooks (`onShutdown`), so `rosetack serve` / `dev` close it while draining. A
standalone entry without the CLI hooks releases it on `beforeExit`. In tests,
`setDataDriver(driver)` / `closeData()` / `resetData()` are the seams.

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
```

A failing migration rolls back its own statements and aborts the run - later
files are not applied on top of a broken schema. `db generate` reads
`tables` from `data.config.js` (or `data.tables` in `rosetack.config.js`):

```js
import { users, posts } from './src/data/tables.js';
export default { driver: 'sqlite', file: 'app.db', tables: { users, posts } };
```

It emits additive changes only (`CREATE TABLE`, `ALTER TABLE ... ADD COLUMN`,
`CREATE UNIQUE INDEX`); a dropped column or a changed type is a warning for a
human to migrate, never an automatic `DROP`.

## Validation

`$schema` is chainable and zero-dependency:

```ts
$schema.string().trim().min(2).max(80).email();
$schema.number().int().min(1).max(120);
$schema.boolean();
$schema.array($schema.string()).min(1).max(10);
$schema.object({ email: $schema.string().email(), age: $schema.number().int().optional() });
$schema.any();
$schema.literal('admin');
```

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
  $db, $schema, makeDbClient, setDataDriver, closeData,
  // migrations
  migrate, migrationStatus, generateMigration,
} from 'rosetack/data';
```

`$db` and `$schema` are also available as globals inside `.rose` server code -
the compiler imports them for you.
