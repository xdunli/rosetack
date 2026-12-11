/**
 * Compile-time assertions for the data layer's types (never executed).
 *
 * `text()` is nullable, so a row says `string | null`; `notNull()`/`primaryKey()`
 * are not. Inserts take null only where the column allows it, a where filter
 * always does. `$schema`'s `.optional()`/`.nullable()`/`.default()` change the
 * parsed type, and an optional object key may be missing.
 *
 * Checked by `tsc -p tsconfig.data-types.json`, which `npm run test:data` runs.
 */
import {
  $schema,
  boolean,
  defineTable,
  integer,
  json,
  text,
  type InsertOf,
  type RowOf,
  type Where,
} from '../src/data/index.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

const users = defineTable('type_users', {
  id: integer().primaryKey(),
  email: text().notNull(),
  nickname: text(),
  age: integer(),
  active: boolean().default(true),
  meta: json<{ tags: string[] }>(),
});

// --- RowOf: nullable columns carry null, NOT NULL / primary key ones do not.
type Row = RowOf<typeof users>;
export type RowCases = [
  Expect<Equal<Row['id'], number>>,
  Expect<Equal<Row['email'], string>>,
  Expect<Equal<Row['nickname'], string | null>>,
  Expect<Equal<Row['age'], number | null>>,
  Expect<Equal<Row['meta'], { tags: string[] } | null>>,
];

// --- InsertOf: null is accepted only for a nullable column.
const insertNullable: InsertOf<typeof users> = { nickname: null };
const insertPartial: InsertOf<typeof users> = { email: 'a@example.com' };
// @ts-expect-error a NOT NULL column takes no null
const insertNotNull: InsertOf<typeof users> = { email: null };
// @ts-expect-error a primary key column takes no null
const insertPrimaryKeyNull: InsertOf<typeof users> = { id: null };

// --- Where: a null filter (IS NULL) is accepted for any column.
const whereNull: Where<typeof users> = { nickname: null };
const whereNullOnNotNull: Where<typeof users> = { email: null };
const whereIsNull: Where<typeof users> = { nickname: { isNull: true } };
const whereOperator: Where<typeof users> = { age: { gte: 1, in: [1, 2] } };
// @ts-expect-error the operator value keeps the column type
const whereWrongOperatorValue: Where<typeof users> = { age: { gte: 'old' } };

// --- $schema: the wrapper methods change the parsed type.
const plain = $schema.string().parse('x');
if (plain.ok) {
  const value: string = plain.value;
  void value;
}

const optional = $schema.string().optional().parse(undefined);
if (optional.ok) {
  const value: string | undefined = optional.value;
  // @ts-expect-error optional output may be undefined
  const narrow: string = optional.value;
  void value;
  void narrow;
}

const nullable = $schema.string().nullable().parse(null);
if (nullable.ok) {
  const value: string | null = nullable.value;
  // @ts-expect-error nullable output may be null
  const narrow: string = nullable.value;
  void value;
  void narrow;
}

const defaulted = $schema.string().default('d').parse(undefined);
if (defaulted.ok) {
  const value: string = defaulted.value;
  void value;
}

// --- An optional object key may be missing from the parsed object.
const object = $schema.object({ req: $schema.string(), opt: $schema.string().optional() }).parse({ req: 'x' });
if (object.ok) {
  const required: string = object.value.req;
  const maybe: string | undefined = object.value.opt;
  // @ts-expect-error opt is optional: string | undefined
  const optNarrow: string = object.value.opt;
  void required;
  void maybe;
  void optNarrow;
}

// --- An array of optional items keeps undefined in its element type.
const list = $schema.array($schema.string().optional()).parse(['a', undefined]);
if (list.ok) {
  const items: (string | undefined)[] = list.value;
  void items;
}

export type AllCases = [RowCases, typeof insertNullable, typeof insertPartial, typeof whereNull, typeof whereNullOnNotNull, typeof whereIsNull, typeof whereOperator];
