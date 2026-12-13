/**
 * Declarative relation loading for `$db` - Prisma-style `include` without an
 * ORM's code generation, and without the N+1 queries that make naive relation
 * helpers useless on a real page.
 *
 * A relation is derived from a column's `references(...)` declaration, or
 * written explicitly for the cases a foreign key cannot express (a `hasMany`
 * on the other table, a composite key). Loading is two queries per level:
 * fetch the parents, collect their key values, fetch ALL children whose
 * foreign key is in that set, then group by key in memory.
 */
import type { DataDriver } from './types.js';
import { getTable } from './table.js';
import { compileWhere, quoteIdent } from './sql.js';

export interface Relation {
  /** 'belongsTo': this table's `local` column points at `to`'s `foreign`. */
  kind: 'belongsTo' | 'hasMany';
  to: string;
  local: string;
  foreign: string;
  /** Result key on each parent row (defaults to the relation name). */
  as?: string;
}

export type RelationMap = Record<string, Relation>;

/** Relations are registered by table name, from server-only schema code. */
const registry = new Map<string, RelationMap>();

export function defineRelations(table: string, relations: RelationMap): RelationMap {
  if (!table || typeof table !== 'string') throw new Error('defineRelations: a table name is required');
  const merged: RelationMap = { ...(registry.get(table) ?? {}) };
  for (const [name, rel] of Object.entries(relations)) {
    if (!rel || (rel.kind !== 'belongsTo' && rel.kind !== 'hasMany')) {
      throw new Error(`defineRelations(${table}.${name}): kind must be 'belongsTo' or 'hasMany'`);
    }
    if (!rel.to || !rel.local || !rel.foreign) {
      throw new Error(`defineRelations(${table}.${name}): to, local and foreign are all required`);
    }
    merged[name] = rel;
  }
  registry.set(table, Object.freeze(merged));
  return merged;
}

export function relationsFor(table: string): RelationMap {
  return registry.get(table) ?? {};
}

/** Derive belongsTo relations from every column with `references(...)`. */
export function inferRelations(tableName: string): RelationMap {
  const table = getTable(tableName);
  if (!table) throw new Error(`inferRelations: '${tableName}' is not a defined table`);
  const out: RelationMap = {};
  for (const column of Object.values(table.columns)) {
    if (!column.references) continue;
    const target = column.references;
    out[column.name.replace(/_id$/i, '') || column.name] = {
      kind: 'belongsTo', to: target.table, local: column.name, foreign: target.column,
    };
  }
  return out;
}

export function relationOf(table: string, name: string): Relation | undefined {
  return relationsFor(table)[name] ?? inferRelations(table)[name];
}

/** `include: { author: true, comments: true }` - the relation names and an
 *  optional nested include for a child. */
export type IncludeMap = Record<string, boolean | { include?: IncludeMap; where?: Record<string, unknown> }>;

/** Attach related rows to each parent in place; one query per relation. */
export async function loadRelations(
  driver: DataDriver,
  tableName: string,
  rows: Array<Record<string, unknown>>,
  include: IncludeMap,
): Promise<void> {
  if (!rows.length) return;
  for (const [name, spec] of Object.entries(include)) {
    if (!spec) continue;
    const rel = relationOf(tableName, name);
    if (!rel) {
      throw new Error(`include: '${name}' is not a relation of '${tableName}' - declare it with defineRelations or column.references(...)`);
    }
    const nested = typeof spec === 'object' ? spec : {};
    const localValues = [...new Set(rows.map((r) => r[rel.local]).filter((v) => v !== null && v !== undefined))];
    if (!localValues.length) {
      for (const row of rows) row[rel.as ?? name] = rel.kind === 'hasMany' ? [] : null;
      continue;
    }
    // Both directions collect target rows whose `foreign` value is in the
    // parents' `local` values - the same predicate, different reading.
    const where = { [rel.foreign]: { in: localValues }, ...(nested.where ?? {}) };
    // compileWhere validates every identifier against the target table, so a
    // relation name can never turn into SQL text.
    const target = getTable(rel.to);
    if (!target) throw new Error(`include: '${rel.to}' is not a defined table`);
    const compiled = compileWhere(where as never, target.columns);
    const children = await driver.query<Record<string, unknown>>(
      `SELECT * FROM ${quoteIdent(rel.to)}${compiled.sql}`,
      compiled.params,
    );
    if (nested.include) await loadRelations(driver, rel.to, children, nested.include);
    const byKey = new Map<unknown, Record<string, unknown>[]>();
    // The child's join column is always `foreign` (the target's key for
    // belongsTo, the child's FK for hasMany).
    const childKey = rel.foreign;
    for (const child of children) {
      const key = child[childKey];
      const bucket = byKey.get(key) ?? [];
      bucket.push(child);
      byKey.set(key, bucket);
    }
    for (const row of rows) {
      const bucket = byKey.get(row[rel.local]);
      row[rel.as ?? name] = rel.kind === 'hasMany' ? (bucket ?? []) : (bucket?.[0] ?? null);
    }
  }
}
