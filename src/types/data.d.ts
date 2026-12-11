/// <reference types="node" />
/**
 * Types for `rosetack/data` - the built-in data layer: table definitions
 * (defineTable/integer/text/...), the SQLite and memory drivers, the query
 * builder behind `$db`, migrations and the `$schema` validation DSL.
 *
 * The implementation ships as TypeScript source beside this declaration (see
 * "files" in package.json), so the surface is re-exported from it rather than
 * duplicated here.
 */
/// <reference path="./rosetack.d.ts" />
export * from '../data/index.js';
