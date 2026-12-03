/**
 * rosetack - shared HTML traversal / bridge-tag injection for the WebView
 * shells.
 *
 * One place now decides three things the shell bridges used to each decide
 * for themselves (and disagree on):
 *
 *   - which directories are build state and never part of the staged site
 *     (target / node_modules / .git / dist),
 *   - how a bridge tag is placed relative to </head> - case-insensitively, so
 *     a document written as </HEAD> does not get the tag spliced before <html>,
 *   - how a bridge is tagged idempotently: a document already carrying the
 *     bridge's marker is left untouched.
 *
 * A shell export can wrap ALL of its injectors in one batch (withHtmlBatch),
 * so every document is read once and written once instead of once per bridge.
 * Outside a batch an injector keeps the old standalone behaviour (walk, read,
 * transform, write each file) - index.ts and desktop-shell.ts rely on it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Vendored deps and build output are never part of the staged site. */
const EXCLUDED_DIRS = new Set(['target', 'node_modules', '.git', 'dist']);

/** A batch of HTML held in memory for one shell export. */
interface HtmlBatch {
  files: Map<string, string>;
  changed: Set<string>;
}

const batches = new Map<string, HtmlBatch>();

function batchKey(site: string): string {
  return path.resolve(site);
}

/** Every .html file under `site`, skipping build/vendor state. */
async function listHtmlFiles(site: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(p); continue; }
      if (entry.name.endsWith('.html')) out.push(p);
    }
  };
  if (fs.existsSync(site)) await walk(site);
  return out;
}

/** Insert `tag` immediately before the first case-insensitive </head>, or
 *  prepend it when the document has no head close. The matched text is kept
 *  verbatim (no case folding of the document's own characters). */
export function insertBeforeHeadClose(html: string, tag: string): string {
  return /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, (m) => `${tag}${m}`)
    : tag + html;
}

/** Insert `tag` immediately after the first case-insensitive <head ...>, or
 *  prepend it. Used by the first-frame collector, which must start as early
 *  as possible. */
export function insertAfterHeadOpen(html: string, tag: string): string {
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (m) => `${m}${tag}`)
    : tag + html;
}

/** Insert `tail` immediately after the first case-insensitive <body ...>, or
 *  prepend it when there is no body. Used by the cold-boot splash plate. */
export function insertAfterBodyOpen(html: string, tail: string): string {
  return /<body[^>]*>/i.test(html)
    ? html.replace(/<body[^>]*>/i, (m) => `${m}${tail}`)
    : tail + html;
}

/** Load every HTML document of `site` into memory for the duration of
 *  `fn`. Injectors called inside `fn` mutate the in-memory copy; each
 *  document is written back at most once when `fn` finishes. Nested calls
 *  reuse the outer batch. Outside a batch an injector reads and writes its
 *  own file (standalone exporters keep working unchanged). */
export async function beginHtmlBatch(site: string): Promise<void> {
  const key = batchKey(site);
  if (batches.has(key)) return; // an outer batch already owns this site
  const files = new Map<string, string>();
  for (const p of await listHtmlFiles(site)) {
    files.set(p, await fs.promises.readFile(p, 'utf8'));
  }
  batches.set(key, { files, changed: new Set() });
}

/** Write back every document changed since beginHtmlBatch, once per file,
 *  and release the batch. Call this before any step that reads the HTML back
 *  from disk (e.g. the native-bridge tagger / doc gate). */
export async function endHtmlBatch(site: string): Promise<void> {
  const key = batchKey(site);
  const batch = batches.get(key);
  if (!batch) return;
  batches.delete(key);
  // Sequential to match the previous per-file write order and keep the
  // emitted bytes deterministic.
  for (const p of batch.changed) {
    await fs.promises.writeFile(p, batch.files.get(p)!, 'utf8');
  }
}

export async function withHtmlBatch<T>(site: string, fn: () => Promise<T>): Promise<T> {
  const key = batchKey(site);
  if (batches.has(key)) return fn(); // an outer batch already owns this site
  await beginHtmlBatch(site);
  try {
    return await fn();
  } finally {
    await endHtmlBatch(site);
  }
}

/** All HTML documents currently in scope for `site`: the in-memory batch
 *  when one is active, otherwise a fresh read of every document. Used by
 *  injectors that must scan the documents before deciding to ship (upload). */
export async function readHtmlDocuments(site: string): Promise<Map<string, string>> {
  const batch = batches.get(batchKey(site));
  if (batch) return batch.files;
  const docs = new Map<string, string>();
  for (const p of await listHtmlFiles(site)) {
    docs.set(p, await fs.promises.readFile(p, 'utf8'));
  }
  return docs;
}

/** Apply one idempotent bridge tag to every HTML document of `site`.
 *  `marker` is the bridge's own marker string: a document already carrying
 *  it is skipped. `transform` produces the tagged HTML. Returns the number
 *  of documents actually tagged. */
export async function injectBridgeHtml(
  site: string,
  marker: string,
  transform: (html: string) => string,
): Promise<number> {
  const batch = batches.get(batchKey(site));
  if (batch) {
    let tagged = 0;
    for (const [p, html] of batch.files) {
      if (html.includes(marker)) continue;
      batch.files.set(p, transform(html));
      batch.changed.add(p);
      tagged++;
    }
    return tagged;
  }
  // Standalone: walk, read, transform, write - one file at a time, exactly
  // as the bridges did before the shared helper existed.
  let tagged = 0;
  for (const p of await listHtmlFiles(site)) {
    const html = await fs.promises.readFile(p, 'utf8');
    if (html.includes(marker)) continue;
    await fs.promises.writeFile(p, transform(html), 'utf8');
    tagged++;
  }
  return tagged;
}
