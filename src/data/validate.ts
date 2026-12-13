// `$schema`: the zero-dependency validation DSL. It parses a handler's body,
// query and params and answers a 422 with one message per field - the same
// shape the example API already returns ({ ok, errors }).

export type ValidationErrors = Record<string, string>;

export type ValidationResult<T> =
  | { ok: true; value: T; errors: ValidationErrors }
  | { ok: false; value?: undefined; errors: ValidationErrors };

type Check = (value: unknown, path: string, errors: ValidationErrors) => unknown;

function label(path: string): string {
  return path || 'value';
}

function fail(errors: ValidationErrors, path: string, message: string): void {
  const key = path || '$';
  if (!(key in errors)) errors[key] = message;
}

/** The base every validator shares: optional/nullable/default wrappers and
 *  chainable checks. Each chain method returns a NEW validator.
 *
 *  The wrappers also change the parsed type: `.optional()` adds `undefined`,
 *  `.nullable()` adds `null`, `.default(v)` removes `undefined` again. They are
 *  encoded as phantom literal fields (the intersection `this & {...}`), so a
 *  later chain method keeps them; `ValidatorOutput` reads them back. */
export abstract class Validator<T> {
  /** Phantom flags, type-level only: never present at runtime. */
  declare readonly __optional?: boolean;
  declare readonly __nullable?: boolean;
  declare readonly __defaulted?: boolean;
  protected checks: Check[] = [];
  protected optionalFlag = false;
  protected nullableFlag = false;
  protected hasDefault = false;
  protected defaultValue: unknown = undefined;

  protected clone<U extends Validator<T>>(this: U): U {
    const next = Object.create(Object.getPrototypeOf(this)) as U;
    Object.assign(next, this);
    next.checks = [...this.checks];
    return next;
  }

  protected add(check: Check): this {
    const next = this.clone();
    next.checks.push(check);
    return next;
  }

  optional(): this & { readonly __optional: true } {
    const next = this.clone() as this & { readonly __optional: true };
    next.optionalFlag = true;
    return next;
  }

  nullable(): this & { readonly __nullable: true } {
    const next = this.clone() as this & { readonly __nullable: true };
    next.nullableFlag = true;
    return next;
  }

  default(value: T): this & { readonly __defaulted: true } {
    const next = this.clone() as this & { readonly __defaulted: true };
    next.hasDefault = true;
    next.defaultValue = value;
    return next;
  }

  protected abstract coerce(input: unknown, path: string, errors: ValidationErrors): T | undefined;

  /** Parse one value, collecting nested errors under dotted paths. */
  parseAt(input: unknown, path: string, errors: ValidationErrors): unknown {
    if (input === undefined || input === null) {
      if (input === null && this.nullableFlag) return null;
      if (this.hasDefault) input = this.defaultValue;
      else if (this.optionalFlag) return undefined;
      else {
        fail(errors, path, `${label(path)} is required`);
        return undefined;
      }
    }
    let value: unknown = this.coerce(input, path, errors);
    for (const check of this.checks) value = check(value, path, errors) ?? value;
    return value;
  }

  parse<Self extends Validator<T>>(this: Self, input: unknown): ValidationResult<ValidatorOutput<Self>> {
    const errors: ValidationErrors = {};
    const value = this.parseAt(input, '', errors);
    if (Object.keys(errors).length > 0) return { ok: false, errors };
    return { ok: true, value: value as ValidatorOutput<Self>, errors };
  }
}

/** The type `parse` returns for a validator chain: the base type with the
 *  wrapper flags applied. A default wins over optional (parseAt fills it in). */
export type ValidatorOutput<V> = V extends Validator<infer T>
  ? V extends { readonly __nullable: true }
    ? (V extends { readonly __defaulted: true } ? T : V extends { readonly __optional: true } ? T | undefined : T) | null
    : V extends { readonly __defaulted: true } ? T : V extends { readonly __optional: true } ? T | undefined : T
  : never;

export class StringValidator extends Validator<string> {
  protected coerce(input: unknown, path: string, errors: ValidationErrors): string | undefined {
    if (typeof input !== 'string') {
      fail(errors, path, `${label(path)} must be a string`);
      return undefined;
    }
    return input;
  }

  min(length: number): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'string' && value.length < length) fail(errors, path, `${label(path)} must be at least ${length} characters`);
      return value;
    });
  }

  max(length: number): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'string' && value.length > length) fail(errors, path, `${label(path)} must be at most ${length} characters`);
      return value;
    });
  }

  email(): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'string' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail(errors, path, `${label(path)} must be a valid email`);
      return value;
    });
  }

  url(): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'string') {
        try { new URL(value); } catch { fail(errors, path, `${label(path)} must be a valid URL`); }
      }
      return value;
    });
  }

  regex(pattern: RegExp, message?: string): this {
    // A global/sticky RegExp advances lastIndex on test(): clone it stateless
    // so parsing the same input twice always gives the same answer (one
    // validator is shared across requests).
    const stateless = pattern.global || pattern.sticky
      ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
      : pattern;
    return this.add((value, path, errors) => {
      if (typeof value === 'string' && !stateless.test(value)) fail(errors, path, message ?? `${label(path)} has an invalid format`);
      return value;
    });
  }

  oneOf(values: readonly string[]): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'string' && !values.includes(value)) fail(errors, path, `${label(path)} must be one of: ${values.join(', ')}`);
      return value;
    });
  }

  trim(): this {
    return this.add((value) => (typeof value === 'string' ? value.trim() : value));
  }
}

export class NumberValidator extends Validator<number> {
  protected coerce(input: unknown, path: string, errors: ValidationErrors): number | undefined {
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (typeof input === 'string' && input.trim() !== '' && Number.isFinite(Number(input))) return Number(input);
    fail(errors, path, `${label(path)} must be a number`);
    return undefined;
  }

  int(): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'number' && !Number.isInteger(value)) fail(errors, path, `${label(path)} must be an integer`);
      return value;
    });
  }

  min(minimum: number): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'number' && value < minimum) fail(errors, path, `${label(path)} must be at least ${minimum}`);
      return value;
    });
  }

  max(maximum: number): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'number' && value > maximum) fail(errors, path, `${label(path)} must be at most ${maximum}`);
      return value;
    });
  }

  /** Strictly greater than zero (0.5 is positive; use `.int()` to require an
   *  integer on top). */
  positive(): this {
    return this.add((value, path, errors) => {
      if (typeof value === 'number' && !(value > 0)) fail(errors, path, `${label(path)} must be greater than 0`);
      return value;
    });
  }
}

export class BooleanValidator extends Validator<boolean> {
  protected coerce(input: unknown, path: string, errors: ValidationErrors): boolean | undefined {
    if (typeof input === 'boolean') return input;
    if (input === 1 || input === '1' || input === 'true') return true;
    if (input === 0 || input === '0' || input === 'false') return false;
    fail(errors, path, `${label(path)} must be a boolean`);
    return undefined;
  }
}

export class ArrayValidator<I extends Validator<any> = Validator<unknown>> extends Validator<ValidatorOutput<I>[]> {
  private readonly items?: I;

  constructor(items?: I) {
    super();
    this.items = items;
  }

  protected coerce(input: unknown, path: string, errors: ValidationErrors): ValidatorOutput<I>[] | undefined {
    if (!Array.isArray(input)) {
      fail(errors, path, `${label(path)} must be an array`);
      return undefined;
    }
    if (!this.items) return input as ValidatorOutput<I>[];
    return input.map((item, index) => this.items!.parseAt(item, `${path || 'value'}.${index}`, errors) as ValidatorOutput<I>);
  }

  min(length: number): this {
    return this.add((value, path, errors) => {
      if (Array.isArray(value) && value.length < length) fail(errors, path, `${label(path)} must have at least ${length} items`);
      return value;
    });
  }

  max(length: number): this {
    return this.add((value, path, errors) => {
      if (Array.isArray(value) && value.length > length) fail(errors, path, `${label(path)} must have at most ${length} items`);
      return value;
    });
  }
}

type Shape = Record<string, Validator<any>>;
/** A shape entry's parsed type (optional/nullable/default applied). */
type ShapeValue<S extends Shape> = { [K in keyof S]: ValidatorOutput<S[K]> };
/** Keys that may be missing from the parsed object: optional, and not
 *  rescued by a default (parseAt fills a default in). */
type OptionalShapeKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends { readonly __optional: true }
    ? S[K] extends { readonly __defaulted: true } ? never : K
    : never;
}[keyof S];
/** The object `parse` returns: optional keys stay optional, the rest required. */
type ShapeOutput<S extends Shape> =
  { [K in Exclude<keyof S, OptionalShapeKeys<S>>]: ShapeValue<S>[K] } &
  { [K in OptionalShapeKeys<S>]?: ShapeValue<S>[K] };

export class ObjectValidator<S extends Shape> extends Validator<ShapeOutput<S>> {
  private readonly shape: S;
  private passthroughFlag = false;

  constructor(shape: S) {
    super();
    this.shape = shape;
  }

  /** Keep keys the shape does not name (they are stripped by default). */
  passthrough(): this {
    const next = this.clone() as this;
    next.passthroughFlag = true;
    return next;
  }

  protected coerce(input: unknown, path: string, errors: ValidationErrors): ShapeOutput<S> | undefined {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail(errors, path, `${label(path)} must be an object`);
      return undefined;
    }
    const source = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, validator] of Object.entries(this.shape)) {
      const value = validator.parseAt(source[key], path ? `${path}.${key}` : key, errors);
      if (value !== undefined) out[key] = value;
    }
    if (this.passthroughFlag) {
      for (const key of Object.keys(source)) if (!(key in this.shape)) out[key] = source[key];
    }
    return out as ShapeOutput<S>;
  }
}

export class AnyValidator extends Validator<unknown> {
  protected coerce(input: unknown): unknown {
    return input;
  }
}

export class LiteralValidator<T extends string | number | boolean> extends Validator<T> {
  private readonly expected: T;

  constructor(expected: T) {
    super();
    this.expected = expected;
  }

  protected coerce(input: unknown, path: string, errors: ValidationErrors): T | undefined {
    if (input !== this.expected) {
      fail(errors, path, `${label(path)} must be ${JSON.stringify(this.expected)}`);
      return undefined;
    }
    return input as T;
  }
}

/**
 * A File from a multipart form (`await request.formData()`). Checks the size
 * and media type so an upload handler validates its input like any other field:
 *
 *   $schema({ body: { avatar: s.file().type(['image/*']).maxSize(2 * 1024 * 1024) } })
 */
export class FileValidator extends Validator<File> {
  protected coerce(input: unknown, path: string, errors: ValidationErrors): File | undefined {
    if (typeof File === 'undefined' || !(input instanceof File)) {
      fail(errors, path, `${label(path)} must be a file`);
      return undefined;
    }
    return input;
  }

  /** Reject a file larger than `bytes`. */
  maxSize(bytes: number): this {
    return this.add((value, path, errors) => {
      if (value instanceof File && value.size > bytes) fail(errors, path, `${label(path)} must be at most ${bytes} bytes (got ${value.size})`);
      return value;
    });
  }

  /** Accept only these media types; `image/*` matches any image subtype. */
  type(types: readonly string[]): this {
    return this.add((value, path, errors) => {
      if (value instanceof File) {
        const actual = value.type || '';
        const ok = types.some((want) => want.endsWith('/*') ? actual.startsWith(want.slice(0, -1)) : actual === want);
        if (!ok) fail(errors, path, `${label(path)} must be one of ${types.join(', ')} (got ${actual || 'unknown'})`);
      }
      return value;
    });
  }
}

export interface RequestSchemaShape {
  body?: Validator<unknown>;
  query?: Validator<unknown>;
  params?: Validator<unknown>;
}

export type RequestParseResult =
  | { ok: true; body?: unknown; query?: unknown; params?: unknown }
  | { ok: false; status: 422; errors: ValidationErrors; response: Response };

async function readBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  const type = (request.headers.get('content-type') || '').toLowerCase();
  if (type.includes('application/json') || type.includes('+json')) {
    try { return { ok: true, value: await request.json() }; }
    catch { return { ok: false, message: 'body must be valid JSON' }; }
  }
  if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
    const form = await request.formData();
    const value: Record<string, unknown> = {};
    for (const [key, entry] of form.entries()) {
      const existing = value[key];
      if (existing === undefined) value[key] = entry;
      else if (Array.isArray(existing)) existing.push(entry);
      else value[key] = [existing, entry];
    }
    return { ok: true, value };
  }
  return { ok: true, value: await request.text() };
}

export function validationResponse(errors: ValidationErrors): Response {
  return new Response(JSON.stringify({ ok: false, error: 'validation failed', errors }), {
    status: 422,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function parseRequest(request: Request, shape: RequestSchemaShape, params?: Record<string, unknown>): Promise<RequestParseResult> {
  const sections = (['body', 'query', 'params'] as const).filter((section) => shape[section]);
  const errors: ValidationErrors = {};
  const out: { body?: unknown; query?: unknown; params?: unknown } = {};
  const prefix = (section: string, path: string): string => (sections.length > 1 ? `${section}.${path || 'value'}` : path);

  for (const section of sections) {
    let raw: unknown;
    if (section === 'body') {
      const body = await readBody(request);
      if (!body.ok) { fail(errors, 'body', body.message); continue; }
      raw = body.value;
    } else if (section === 'query') {
      raw = Object.fromEntries(new URL(request.url).searchParams);
    } else {
      raw = params ?? {};
    }
    const validator = shape[section]!;
    const result = validator.parse(raw);
    // Re-key the section's errors under the section prefix (when there is more
    // than one section, so a body.email and a query.email cannot collide).
    if (!result.ok) {
      for (const [key, message] of Object.entries(result.errors)) {
        errors[prefix(section, key === '$' ? '' : key)] = message;
      }
    } else {
      out[section] = result.value;
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, status: 422, errors, response: validationResponse(errors) };
  return { ok: true, ...out };
}

export interface SchemaApi {
  string(): StringValidator;
  number(): NumberValidator;
  boolean(): BooleanValidator;
  array<I extends Validator<any> = Validator<unknown>>(items?: I): ArrayValidator<I>;
  object<S extends Shape>(shape: S): ObjectValidator<S>;
  any(): AnyValidator;
  literal<T extends string | number | boolean>(value: T): LiteralValidator<T>;
  file(): FileValidator;
  parse<V extends Validator<any>>(validator: V, value: unknown): ValidationResult<ValidatorOutput<V>>;
  /** Parse a handler's inputs; on failure the returned `response` is the 422. */
  request(request: Request, shape: RequestSchemaShape, params?: Record<string, unknown>): Promise<RequestParseResult>;
}

export const $schema: SchemaApi = {
  string: () => new StringValidator(),
  number: () => new NumberValidator(),
  boolean: () => new BooleanValidator(),
  array: <I extends Validator<any> = Validator<unknown>>(items?: I) => new ArrayValidator<I>(items),
  object: <S extends Shape>(shape: S) => new ObjectValidator<S>(shape),
  any: () => new AnyValidator(),
  literal: <T extends string | number | boolean>(value: T) => new LiteralValidator<T>(value),
  file: () => new FileValidator(),
  parse: <V extends Validator<any>>(validator: V, value: unknown) => validator.parse(value),
  request: parseRequest,
};
