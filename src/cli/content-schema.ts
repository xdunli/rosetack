/**
 * Content collection schemas - the chainable validator a collection opts into
 * with `src/content/<collection>/_schema.ts` (or `<collection>.schema.ts`).
 *
 *   import { s } from 'rosetack/content';
 *   export default s.object({
 *     title: s.string(),
 *     date: s.string().optional(),
 *     tags: s.array(s.string()).default([]),
 *     author: s.object({ name: s.string() }).optional(),
 *   });
 *
 * The same Schema object is the runtime validator and the type source: the
 * build validates every entry and writes `.rosetack/content.ts` with the
 * inferred collection types, so a page sees `__rosetackContent.list('posts')`
 * typed without a second declaration.
 */

export type SchemaResult<T> = { ok: true; value: T } | { ok: false; error: string };

type Kind = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'slug';

interface SchemaDef<T> {
  kind: Kind;
  optional: boolean;
  hasDefault: boolean;
  defaultValue?: T;
  item?: Schema<unknown>;
  shape?: Record<string, Schema<unknown>>;
  checks: Array<(v: unknown) => string | null>;
}

const baseType: Record<Kind, string> = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  array: 'unknown[]',
  object: 'Record<string, unknown>',
  slug: 'string',
};

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

export class Schema<T = unknown> {
  readonly def: SchemaDef<T>;

  constructor(def: SchemaDef<T>) {
    this.def = def;
  }

  /** The field may be absent: its property becomes optional and its type gains undefined. */
  optional(): Schema<T | undefined> {
    return new Schema<T | undefined>({ ...this.def, optional: true } as unknown as SchemaDef<T | undefined>);
  }

  /** Absent means this value - the property stays required in the inferred type. */
  default(v: T): Schema<Exclude<T, undefined>> {
    return new Schema<Exclude<T, undefined>>({
      ...this.def,
      optional: false,
      hasDefault: true,
      defaultValue: v,
    } as unknown as SchemaDef<Exclude<T, undefined>>);
  }

  /** Minimum length for a string/array, or minimum value for a number. */
  min(n: number): Schema<T> {
    return this.withCheck((v) => (
      typeof v === 'number' ? (v < n ? `expected >= ${n}` : null)
        : (typeof v === 'string' || Array.isArray(v)) ? (v.length < n ? `expected at least ${n} items` : null)
          : null
    ));
  }

  /** Maximum length for a string/array, or maximum value for a number. */
  max(n: number): Schema<T> {
    return this.withCheck((v) => (
      typeof v === 'number' ? (v > n ? `expected <= ${n}` : null)
        : (typeof v === 'string' || Array.isArray(v)) ? (v.length > n ? `expected at most ${n} items` : null)
          : null
    ));
  }

  regex(re: RegExp): Schema<T> {
    return this.withCheck((v) => (typeof v === 'string' && !re.test(v) ? `expected to match ${re}` : null));
  }

  oneOf(values: readonly T[]): Schema<T> {
    return this.withCheck((v) => (values.includes(v as T) ? null : `expected one of ${values.map((x) => JSON.stringify(x)).join(', ')}`));
  }

  private withCheck(check: (v: unknown) => string | null): Schema<T> {
    return new Schema<T>({ ...this.def, checks: [...this.def.checks, check] });
  }

  /** The TypeScript type of a validated value (defaults applied). */
  tsType(): string {
    let t: string;
    switch (this.def.kind) {
      case 'array': t = `${this.def.item!.tsType()}[]`; break;
      case 'object': {
        const fields = Object.entries(this.def.shape!).map(([k, v]) => `${JSON.stringify(k)}${v.tsOptional() ? '?' : ''}: ${v.tsType()}`);
        t = fields.length ? `{ ${fields.join('; ')} }` : 'Record<string, never>';
        break;
      }
      default: t = baseType[this.def.kind];
    }
    if (this.def.optional && !this.def.hasDefault) t = `${t} | undefined`;
    return t;
  }

  /** Whether an object property carrying this schema is optional. */
  tsOptional(): boolean {
    return this.def.optional && !this.def.hasDefault;
  }

  parse(value: unknown, path: string): SchemaResult<T> {
    if (value === undefined || value === null || value === '') {
      if (this.def.hasDefault) return { ok: true, value: clone(this.def.defaultValue as T) };
      if (this.def.optional) return { ok: true, value: undefined as T };
      return { ok: false, error: `${path}: required` };
    }
    switch (this.def.kind) {
      case 'string':
      case 'slug': {
        if (typeof value !== 'string') return { ok: false, error: `${path}: expected string, got ${typeof value}` };
        break;
      }
      case 'number': {
        const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
        if (!Number.isFinite(n)) return { ok: false, error: `${path}: expected number, got ${JSON.stringify(value)}` };
        value = n;
        break;
      }
      case 'boolean': {
        if (typeof value === 'boolean') break;
        if (value === 'true' || value === 'false') { value = value === 'true'; break; }
        return { ok: false, error: `${path}: expected boolean, got ${JSON.stringify(value)}` };
      }
      case 'array': {
        if (!Array.isArray(value)) return { ok: false, error: `${path}: expected array, got ${typeof value}` };
        const out: unknown[] = [];
        const errors: string[] = [];
        value.forEach((item, i) => {
          const r = this.def.item!.parse(item, `${path}[${i}]`);
          if (r.ok) out.push(r.value); else errors.push(r.error);
        });
        if (errors.length) return { ok: false, error: errors.join('; ') };
        value = out;
        break;
      }
      case 'object': {
        let obj = value;
        if (typeof obj === 'string' && obj.trim().startsWith('{')) {
          try { obj = JSON.parse(obj); } catch { return { ok: false, error: `${path}: expected object, got a non-JSON string` }; }
        }
        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
          return { ok: false, error: `${path}: expected object, got ${Array.isArray(obj) ? 'array' : typeof obj}` };
        }
        const source = obj as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        const errors: string[] = [];
        for (const [k, schema] of Object.entries(this.def.shape!)) {
          const r = schema.parse(source[k], `${path}.${k}`);
          if (r.ok) {
            if (r.value !== undefined) out[k] = r.value;
          } else errors.push(r.error);
        }
        if (errors.length) return { ok: false, error: errors.join('; ') };
        value = out;
        break;
      }
    }
    for (const check of this.def.checks) {
      const err = check(value);
      if (err) return { ok: false, error: `${path}: ${err}` };
    }
    return { ok: true, value: value as T };
  }
}

/** The chainable schema builders a `_schema.ts` imports. */
export const s = {
  string: (): Schema<string> => new Schema({ kind: 'string', optional: false, hasDefault: false, checks: [] }),
  number: (): Schema<number> => new Schema({ kind: 'number', optional: false, hasDefault: false, checks: [] }),
  boolean: (): Schema<boolean> => new Schema({ kind: 'boolean', optional: false, hasDefault: false, checks: [] }),
  array: <T>(item: Schema<T>): Schema<T[]> => new Schema({ kind: 'array', optional: false, hasDefault: false, item: item as Schema<unknown>, checks: [] }),
  object: <S extends Record<string, Schema<unknown>>>(shape: S): Schema<{ [K in keyof S]: S[K] extends Schema<infer V> ? V : never }> =>
    new Schema({ kind: 'object', optional: false, hasDefault: false, shape, checks: [] }),
  /** The reserved filename-derived slug, validated when a schema declares it. */
  slug: (): Schema<string> => new Schema({ kind: 'slug', optional: false, hasDefault: false, checks: [] }),
};

export type ContentSchemaLike = Schema<unknown>;

/** True when `v` is a schema a collection file exported. */
export function isContentSchema(v: unknown): v is Schema<unknown> {
  return v instanceof Schema;
}
