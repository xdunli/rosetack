// The `rosetack/data` entry: table definitions, drivers, the query builder,
// migrations, validation and the CLI. The runtime imports the narrow files it
// needs (runtime.ts), never this barrel - the barrel is Node-only.

export * from './types.js';
export * from './table.js';
export * from './sql.js';
export * from './memory.js';
export * from './sqlite.js';
export * from './query.js';
export * from './relations.js';
export * from './validate.js';
export * from './migrate.js';
export * from './generate.js';
export * from './config.js';
export { $db, dataDriver, setDataDriver, closeData, resetData, resolveRuntimeDataConfig } from './runtime.js';
export type { RuntimeDataConfig } from './runtime.js';
export * from './cli.js';
