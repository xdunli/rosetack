/**
 * Island directives and content collection schemas.
 *
 *   A. {#island} modes: client:media loads the island's JS only when the query
 *      matches, client:only has no SSR body (a noscript fallback instead), and
 *      the directive combinations are explicit (only wins) or a clear error.
 *   B. Content schemas: src/content/<coll>/_schema.ts validates every entry
 *      (file + field + reason on failure), applies defaults and coerces
 *      frontmatter, and its types are generated into src/.rosetack/content.ts.
 *   C. The same island page exports to three targets (mini-program, Flutter,
 *      Python) without losing the island bodies.
 *
 * Run: npx tsx tests/test-island-content.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { exportProject } from '../src/export/index.js';
import { buildProject } from '../src/compiler/index.js';
import { test } from '../src/cli/test.js';
import { scanContentDir, contentTypeDeclarations } from '../src/cli/content.js';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-island-content-'));
const write = (root: string, rel: string, text: string): void => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

async function expectReject(fn: () => Promise<unknown>, needle: string, label: string): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const msg = String((e as Error).message);
    assert(msg.includes(needle), `${label} (message names ${JSON.stringify(needle)})`);
    return;
  }
  assert(false, `${label} (expected a rejection)`);
}

// --- A. island directive validation ----------------------------------------
{
  const root = join(scratch, 'island-bad');
  write(root, 'src/pages/index.rose', `<h1>bad</h1>\n{#island name="x" hydrate="media"}<p>body</p>{/island}`);
  await expectReject(() => buildProject(root, join(scratch, 'island-bad-out')), 'needs a media query', 'island: hydrate="media" without a query is a compile error');
}
{
  const root = join(scratch, 'island-unknown');
  write(root, 'src/pages/index.rose', `<h1>bad</h1>\n{#island name="x" hydrate="eventually"}<p>body</p>{/island}`);
  await expectReject(() => buildProject(root, join(scratch, 'island-unknown-out')), 'is not an island mode', 'island: an unknown hydrate mode is a compile error');
}
{
  // only + visible together: only wins (documented precedence), and the SSR
  // document carries the wrapper with no body.
  const root = join(scratch, 'island-combo');
  write(root, 'src/pages/index.rose', `<script>let n = $state(0);</script>
<h1>combo</h1>
{#island name="combo" hydrate="visible" client:only fallback="no js"}<p class="combo-body">COMBO_BODY {n()}</p>{/island}
{#island name="m" client:media="(max-width: 600px)"}<p class="m-body">M_BODY</p>{/island}`);
  const combo = await test(join(root, 'src/pages/index.rose'));
  const html = (await combo.get()).html;
  assert(/data-rv-island="combo" data-rv-island-hydrate="only"/.test(html), 'island: client:only wins over client:visible');
  assert(!html.includes('COMBO_BODY'), 'island: an only island leaves its body out of the SSR document');
  assert(html.includes('<noscript>no js</noscript>'), 'island: the only fallback is a noscript element');
  assert(html.includes('data-rv-island-media="(max-width: 600px)"') && html.includes('M_BODY'), 'island: client:media carries the query and keeps its SSR body');
}

// --- B. content schemas ----------------------------------------------------
const schemaOk = `
import { s } from 'rosetack/content';
export default s.object({
  title: s.string(),
  views: s.number().default(0),
  tags: s.array(s.string()).default([]),
  author: s.object({ name: s.string(), email: s.string().optional() }).optional(),
  draft: s.boolean().default(false),
  slug: s.slug(),
});
`;
{
  const root = join(scratch, 'content-ok');
  write(root, 'src/pages/index.rose', '<p>content</p>');
  write(root, 'src/content/posts/_schema.ts', schemaOk);
  write(root, 'src/content/posts/a.md', `---\ntitle: A\ntags: [x, y]\nauthor: {"name":"Ada"}\n---\nbody a`);
  write(root, 'src/content/posts/b.md', `---\ntitle: B\ndraft: true\n---\nbody b`);

  const collections = scanContentDir(join(root, 'src', 'content'));
  assert(collections.posts.length === 1, 'content: a draft entry is skipped (the existing convention)');
  const entry = collections.posts[0]!;
  assert(entry.frontmatter.views === 0, 'content: a missing field takes its schema default');
  assert(Array.isArray(entry.frontmatter.tags) && (entry.frontmatter.tags as string[]).join(',') === 'x,y', 'content: an array field validates item by item');
  assert((entry.frontmatter.author as { name: string }).name === 'Ada', 'content: a nested object field validates its shape');
  assert(entry.frontmatter.slug === 'a', 'content: the reserved slug is the filename and validates through s.slug()');

  const decl = contentTypeDeclarations(join(root, 'src', 'content'));
  assert(decl.includes('"posts"') && decl.includes('"views": number') && decl.includes('"tags": string[]'), 'content: the generated declaration carries the inferred fields');
  assert(decl.includes('"author"?:') && decl.includes('"email"?:'), 'content: optional() becomes an optional property');

  const out = join(scratch, 'content-ok-out');
  await buildProject(root, out);
  const generated = join(root, 'src', '.rosetack', 'content.ts');
  assert(existsSync(generated) && readFileSync(generated, 'utf8').includes('RosetackContentCollections'), 'content: the build writes src/.rosetack/content.ts');
}
{
  const root = join(scratch, 'content-bad');
  write(root, 'src/pages/index.rose', '<p>content</p>');
  write(root, 'src/content/posts/_schema.ts', `
import { s } from 'rosetack/content';
export default s.object({ title: s.string(), views: s.number() });
`);
  write(root, 'src/content/posts/bad.md', `---\nviews: not-a-number\n---\nbody`);

  let msg = '';
  try { scanContentDir(join(root, 'src', 'content')); } catch (e) { msg = String((e as Error).message); }
  assert(msg.includes('bad.md'), 'content: a schema failure names the file');
  assert(msg.includes('title: required'), 'content: a schema failure names the field and the reason (missing)');
  assert(msg.includes('views: expected number'), 'content: a schema failure names the field and the reason (wrong type)');

  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => warnings.push(String(m));
  try { scanContentDir(join(root, 'src', 'content'), { schemaErrors: 'warn' }); } finally { console.warn = warn; }
  assert(warnings.some((w) => w.includes('bad.md') && w.includes('title: required')), 'content: schemaErrors "warn" downgrades to a warning');

  await expectReject(() => buildProject(root, join(scratch, 'content-bad-out')), 'title: required', 'content: the build fails on an invalid entry');
}

// --- C. islands survive three export targets -------------------------------
// The export lock is machine-wide: a dev run can skip this family while another
// session exports (the default run executes it).
if (process.env.ROSETACK_TEST_SKIP_EXPORT !== '1') {
  const root = join(scratch, 'export-app');
  write(root, 'src/pages/index.rose', `<h1>Island export</h1>
{#island name="media" hydrate="media" media="(max-width: 600px)"}
  <p>MEDIA_ISLAND_BODY</p>
{/island}
{#island name="only" hydrate="only" fallback="ONLY_FALLBACK"}
  <p>ONLY_ISLAND_BODY</p>
{/island}`);
  const TEXT = new Set(['.wxml', '.js', '.json', '.dart', '.py', '.html', '.ts', '.vue', '.xml', '.yaml', '.css', '.wxss']);
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  for (const target of ['weapp', 'flutter', 'python'] as const) {
    const r = await exportProject(target, root, { apiBase: 'https://api.example.com', outRoot: join(scratch, `export-${target}`) });
    const text = walk(r.outDir).filter((f) => TEXT.has(extname(f))).map((f) => readFileSync(f, 'utf8')).join('\n');
    assert(text.includes('MEDIA_ISLAND_BODY'), `${target}: the media island body is exported`);
    assert(text.includes('ONLY_ISLAND_BODY'), `${target}: the only island body is exported`);
  }
}

cleanupTmp(scratch);
console.log(`\n${checks} checks passed`);
