/**
 * roseui entry source resolver - reads the ONE true entry (browserEntry.ts)
 * and rewrites its imports to absolute paths, so the bundled CLI (which has
 * no checkout to resolve './browser.js' from) can still bundle the engine.
 * The old hand-copied ENTRY_BODY lived here and drifted from the real entry;
 * reading the file makes that drift impossible.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Locate browserEntry.ts + browser.ts for both layouts (tsx tree, package). */
function entryPaths(): { entry: string; engine: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates: Array<{ entry: string; engine: string }> = [
    // Under tsx: browser.ts sits beside this module.
    { entry: path.resolve(here, 'browserEntry.ts'), engine: path.resolve(here, 'browser.ts') },
    // Bundled CLI: the engine sources ship at ../src/roseui in the package.
    { entry: path.resolve(here, '../src/roseui/browserEntry.ts'), engine: path.resolve(here, '../src/roseui/browser.ts') },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.entry) && fs.existsSync(c.engine)) return c;
  }
  throw new Error(`roseui: engine sources not found (tried ${candidates.map((c) => c.entry).join(', ')})`);
}

/** The entry source with imports rewritten to absolute paths. */
export function browserEntrySource(): string {
  const { entry, engine } = entryPaths();
  return fs.readFileSync(entry, 'utf8').replaceAll("'./browser.js'", JSON.stringify(engine));
}
