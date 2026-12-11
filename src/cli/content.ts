
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { isContentSchema, s, Schema } from "./content-schema.js";

export interface ContentEntry {
  slug: string;
  frontmatter: Record<string, unknown>;
  /** markdown source, unrendered (the page renders it, highlight applies) */
  body: string;
  /** rendered html with heading anchors (T20-free: ids for TOC deep links) */
  html: string;
  readingTime: number;
  wordCount: number;
  toc: { level: number; text: string; id: string }[];
  excerpt: string;
}

/** Parse `---`-delimited frontmatter: `key: value` lines, `[a, b]` arrays. */
export function parseFrontmatter(raw: string): {
  frontmatter: Record<string, string | string[]>;
  body: string;
} {
  raw = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!raw.startsWith("---")) return { frontmatter: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end < 0) return { frontmatter: {}, body: raw };
  const head = raw.slice(4, end);
  const body = raw.slice(raw.indexOf("\n", end + 1) + 1).replace(/^\s*\n/, "");
  const frontmatter: Record<string, string | string[]> = {};
  for (const line of head.split("\n")) {
    const m = /^(\w[\w-]*):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, k, v] = m;
    const arr = /^\[(.+)\]$/.exec(v.trim());
    frontmatter[k] = arr
      ? arr[1].split(",").map((x) => x.trim().replace(/^["']|["']$/g, ""))
      : v.trim().replace(/^["']|["']$/g, "");
  }
  return { frontmatter, body };
}

/** Mini-markdown → HTML: headings, fenced code, lists, bold/italic/code,
 *  links, paragraphs. Zero dependencies; ~100 lines cover the blog 90%. */
function interpolate(md: string, vars: Record<string, unknown>): string {
  return md.replace(/{{(\w[\w.]*)}}/g, (_m, k) => {
    const v = k.split(".").reduce((o: any, p: string) => (o == null ? o : o[p]), vars as any);
    return v === undefined || v === null ? "" : String(v);
  });
}

/** Escape a value for HTML text or a quoted attribute (& first, then the rest). */
function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** Keep relative links plus http/https/mailto; drop script-like schemes. */
function safeLinkUrl(url: string): string | null {
  const normalized = url.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:/.test(normalized) && !/^(https?:|mailto:)/.test(normalized)) return null;
  return url;
}

export function renderMarkdown(md: string, vars?: Record<string, unknown>): string {
  if (vars) md = interpolate(md, vars);
  md = md.replace(/\r\n?/g, "\n");
  const blocks: string[] = [];
  // fenced code blocks first: stash them, placeholder back in later
  let src = md.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    blocks.push(
      `<pre data-lang="${esc(lang)}"><code>${code
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</code></pre>`,
    );
    return `\u0000CODE${blocks.length - 1}\u0000`;
  });

  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
        const safe = safeLinkUrl(url);
        return safe ? `<a href="${safe}" rel="noopener">${label}</a>` : label;
      });

  const out: string[] = [];
  let listOpen: "ul" | "ol" | null = null;
  const closeList = () => {
    if (listOpen) { out.push(`</${listOpen}>`); listOpen = null; }
  };
  for (const line of src.split("\n")) {
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    const oli = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (h) { closeList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
    else if (li) {
      if (listOpen !== "ul") { closeList(); out.push("<ul>"); listOpen = "ul"; }
      out.push(`<li>${inline(li[1])}</li>`);
    } else if (oli) {
      if (listOpen !== "ol") { closeList(); out.push("<ol>"); listOpen = "ol"; }
      out.push(`<li>${inline(oli[1])}</li>`);
    } else if (line.trim() === "") { closeList(); }
    else if (line.startsWith("\u0000CODE")) { closeList(); out.push(line); }
    else { closeList(); out.push(`<p>${inline(line)}</p>`); }
  }
  closeList();
  return out
    .join("\n")
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => blocks[Number(i)]);
}

/** The schema file a collection opts into: _schema.ts inside it, or a sibling <collection>.schema.ts. */
function schemaFileFor(contentDir: string, coll: string, dir: string): string | null {
  const candidates = [
    path.join(dir, "_schema.ts"),
    path.join(dir, "_schema.mts"),
    path.join(dir, "_schema.js"),
    path.join(dir, "_schema.mjs"),
    path.join(contentDir, `${coll}.schema.ts`),
    path.join(contentDir, `${coll}.schema.js`),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

const schemaCache = new Map<string, Schema<unknown>>();

/**
 * Load one collection's schema. It is a real TS module, so esbuild bundles it
 * (relative imports included) to CommonJS and the bundle is evaluated with a
 * require that answers `rosetack/content` with this framework's own builder -
 * the same module instance, so `instanceof Schema` holds.
 */
function loadContentSchema(file: string): Schema<unknown> {
  // The mtime is part of the key: a dev rebuild after editing _schema.ts must
  // see the edit, not the first evaluation of the process.
  const cacheKey = `${file}:${fs.statSync(file).mtimeMs}`;
  const cached = schemaCache.get(cacheKey);
  if (cached) return cached;
  let schema: Schema<unknown> | null = null;
  try {
    // esbuild is a build-time dependency only: load it lazily so the edge
    // runtime bundle (which ships renderMarkdown from this module) never sees
    // it, nor a node:module import. This path runs on Node at build time.
    // process.getBuiltinModule (Node 22.3+) is the primary route; the static
    // createRequire import is the Bun/older-Node fallback, not a second copy
    // of the module.
    const builtin = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => { createRequire: (url: string) => (id: string) => unknown } }).getBuiltinModule;
    const requireFor = builtin
      ? builtin("module").createRequire
      : createRequire;
    const req = requireFor(import.meta.url);
    const esbuild = req("esbuild") as { buildSync: (o: Record<string, unknown>) => { outputFiles?: Array<{ text: string }> } };
    const built = esbuild.buildSync({
      entryPoints: [file],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
      target: "node22",
      external: ["rosetack/content", "rosetack"],
      logLevel: "silent",
    });
    const code = built.outputFiles![0]!.text;
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    const schemaRequire = requireFor(file);
    new Function("module", "exports", "require", code)(mod, mod.exports, (id: string) => {
      if (id === "rosetack/content" || id === "rosetack") return { s, Schema, default: s };
      return schemaRequire(id);
    });
    const exported = (mod.exports as { default?: unknown }).default ?? mod.exports;
    if (!isContentSchema(exported)) {
      throw new Error("the default export must be a schema (export default s.object({ ... }))");
    }
    schema = exported;
  } catch (e) {
    throw new Error(`${file}: content schema failed to load - ${(e as Error).message}`);
  }
  schemaCache.set(cacheKey, schema);
  return schema;
}

/** Forget loaded schemas (a dev rebuild after editing _schema.ts must see the new file). */
export function clearContentSchemaCache(): void {
  schemaCache.clear();
}

export interface ScanContentOptions {
  /** What a schema failure does: fail the build (default) or warn and keep the entry as parsed. */
  schemaErrors?: "throw" | "warn";
}

/** Scan src/content/<collection>/*.md into entries (slug = filename). */
export function scanContentDir(contentDir: string, opts: ScanContentOptions = {}): Record<string, ContentEntry[]> {
  const collections: Record<string, ContentEntry[]> = {};
  if (!fs.existsSync(contentDir)) return collections;
  const onError = opts.schemaErrors ?? (process.env.rosetack_CONTENT_SCHEMA === "warn" ? "warn" : "throw");
  const schemaErrors: string[] = [];
  for (const coll of fs.readdirSync(contentDir, { withFileTypes: true })) {
    if (!coll.isDirectory()) continue;
    const entries: ContentEntry[] = [];
    const dir = path.join(contentDir, coll.name);
    const schemaFile = schemaFileFor(contentDir, coll.name, dir);
    const schema = schemaFile ? loadContentSchema(schemaFile) : null;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      const file = path.join(dir, f);
      const raw = fs.readFileSync(file, "utf-8");
      const { frontmatter, body } = parseFrontmatter(raw);
      if (String(frontmatter.draft ?? "").toLowerCase() === "true") continue;
      const slug = f.replace(/\.md$/, "");
      let meta: Record<string, unknown> = frontmatter;
      if (schema) {
        const r = schema.parse({ ...frontmatter, slug }, slug);
        if (r.ok) {
          const parsed = r.value as Record<string, unknown>;
          meta = { ...frontmatter, ...parsed };
        } else {
          const where = `${path.relative(process.cwd(), file) || file}`;
          const msg = `${where}: ${r.error}`;
          if (onError === "throw") schemaErrors.push(msg);
          else console.warn(`rosetack content schema: ${msg}`);
        }
      }
      const html = renderMarkdown(body);
      const words = body.replace(/[#*`\[\]()>-]/g, " ").split(/\s+/).filter(Boolean).length;
      const headings: { level: number; text: string; id: string }[] = [];
      const tocHtml = html.replace(/<h([1-4])>([^<]+)<\/h\1>/g, (_m, lvl: string, txt: string) => {
        const id = txt.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
        headings.push({ level: Number(lvl), text: txt, id });
        return `<h${lvl} id="${id}">${txt}</h${lvl}>`;
      });
      entries.push({
        slug, frontmatter: meta,
        body, html: tocHtml,
        readingTime: Math.max(1, Math.round(words / 200)),
        wordCount: words,
        toc: headings,
        excerpt: String(meta.summary ?? "") || (html.match(/<p>([\s\S]*?)<\/p>/)?.[1] ?? "").replace(/<[^>]+>/g, "").slice(0, 160),
      });
    }
    entries.sort((a, b) =>
      String(b.frontmatter.date ?? "").localeCompare(String(a.frontmatter.date ?? "")),
    );
    collections[coll.name] = entries;
  }
  if (schemaErrors.length) {
    throw new Error(`rosetack content schema:\n  ${schemaErrors.join("\n  ")}`);
  }
  return collections;
}

/**
 * The generated TS declarations for every collection schema - a `declare
 * global` augmentation the compiler writes to src/.rosetack/content.ts. An
 * empty string when no collection has a schema.
 */
export function contentTypeDeclarations(contentDir: string): string {
  if (!fs.existsSync(contentDir)) return "";
  const lines: string[] = [];
  for (const coll of fs.readdirSync(contentDir, { withFileTypes: true })) {
    if (!coll.isDirectory()) continue;
    const dir = path.join(contentDir, coll.name);
    const schemaFile = schemaFileFor(contentDir, coll.name, dir);
    // A collection WITHOUT a schema is still a collection: the type surface must
    // name it, or every globalThis.__rosetackContent.get('that-collection', ...)
    // is a type error in `rosetack check` while the runtime happily serves it.
    if (!schemaFile) {
      lines.push(`    ${JSON.stringify(coll.name)}: Record<string, unknown>;`);
      continue;
    }
    const schema = loadContentSchema(schemaFile);
    lines.push(`    ${JSON.stringify(coll.name)}: ${schema.tsType()};`);
  }
  if (!lines.length) return "";
  return "// GENERATED by rosetack build - do not edit.\n" +
    "declare global {\n  interface RosetackContentCollections {\n" +
    lines.join("\n") + "\n  }\n}\nexport {};\n";
}

/** Prev/next navigation within a collection (date-descending order). */
export function prevNext(
  entries: ContentEntry[],
  slug: string,
): { prev: ContentEntry | null; next: ContentEntry | null } {
  const i = entries.findIndex((e) => e.slug === slug);
  return { prev: i > 0 ? entries[i - 1] : null, next: i >= 0 && i < entries.length - 1 ? entries[i + 1] : null };
}

/** Group a collection by a frontmatter array field (tags/categories). */
export function byTag(
  entries: ContentEntry[],
  field: string,
): Record<string, ContentEntry[]> {
  const out: Record<string, ContentEntry[]> = {};
  for (const e of entries) {
    const raw = e.frontmatter[field];
    const tags = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
    for (const t of tags) {
      (out[t] ??= []).push(e);
    }
  }
  return out;
}

(globalThis as { __rosetackContentMk?: unknown }).__rosetackContentMk = renderMarkdown;

/** RSS 2.0 feed from a collection - wire to /feed.xml or /api/feed. */
export function buildRss(
  entries: ContentEntry[],
  opts: { title: string; origin: string; description?: string; pathPrefix?: string },
): string {
  const esc = (v: unknown) =>
    String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const prefix = opts.pathPrefix ?? "/";
  const items = entries
    .map((e) => {
      const url = `${opts.origin}${prefix}${e.slug}`;
      const pub = e.frontmatter.date ? new Date(String(e.frontmatter.date)).toUTCString() : "";
      const excerpt = e.excerpt ? `<description>${esc(e.excerpt)}</description>` : "";
      return `    <item>\n      <title>${esc(e.frontmatter.title)}</title>\n      <link>${esc(url)}</link>\n      <guid isPermaLink="true">${esc(url)}</guid>\n      ${pub ? `<pubDate>${pub}</pubDate>\n      ` : ""}${excerpt}\n    </item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>\n<title>${esc(opts.title)}</title>\n<link>${esc(opts.origin)}${prefix}</link>\n<description>${esc(opts.description ?? "")}</description>\n${items}\n</channel></rss>`;
}
