/**
 * The content schema API a collection's `_schema.ts` imports:
 *
 *   import { s } from 'rosetack/content';
 *   export default s.object({ title: s.string(), tags: s.array(s.string()).default([]) });
 *
 * The build validates every entry against it and infers the collection's type
 * into src/.rosetack/content.ts.
 */

export type SchemaResult<T> = { ok: true; value: T } | { ok: false; error: string };

export class Schema<T = unknown> {
  /** The field may be absent: optional property, type gains undefined. */
  optional(): Schema<T | undefined>;
  /** Absent means this value: the property stays required. */
  default(v: T): Schema<Exclude<T, undefined>>;
  /** Minimum length (string/array) or value (number). */
  min(n: number): Schema<T>;
  /** Maximum length (string/array) or value (number). */
  max(n: number): Schema<T>;
  regex(re: RegExp): Schema<T>;
  oneOf(values: readonly T[]): Schema<T>;
  parse(value: unknown, path: string): SchemaResult<T>;
  /** The inferred TypeScript type. */
  tsType(): string;
  /** Whether an object property carrying this schema is optional. */
  tsOptional(): boolean;
}

export declare const s: {
  string(): Schema<string>;
  number(): Schema<number>;
  boolean(): Schema<boolean>;
  array<T>(item: Schema<T>): Schema<T[]>;
  object<S extends Record<string, Schema<any>>>(shape: S): Schema<{ [K in keyof S]: S[K] extends Schema<infer V> ? V : never }>;
  /** The reserved filename-derived slug, validated when a schema declares it. */
  slug(): Schema<string>;
};
