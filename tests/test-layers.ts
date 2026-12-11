/**
 * test-layers.ts - project layers (one project extends base layers).
 *
 * Covers: a single layer and the string shorthand, multi-layer priority
 * (later entry wins, the project wins over all), _layout.rose inheritance,
 * content collection merging by collection and entry filename, public asset
 * override, rosetack.config.js shallow merge + plugin concat/dedupe, cycle
 * detection, `only` filtering, a missing layer directory, provenance in
 * RouteInfo/routes.json, and an error that names the layer it came from.
 *
 * Run: npx tsx tests/test-layers.ts   (from the repo root)   |   npm run test:layers
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject, loadConfig, resolveProjectLayers } from '../src/compiler/index.ts';
import { mergeLayerConfigs } from '../src/compiler/layers.ts';
import { scanContentDir } from '../src/cli/content.ts';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const check = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'rosetack-layers-'));
const write = (root: string, rel: string, text: string): void => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const project = (name: string): string => {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  write(dir, 'package.json', '{"type":"module"}\n');
  return dir;
};
const page = (marker: string): string => `<div data-page="${marker}">${marker}</div>\n`;

try {
  // ------------------------------------------------------------------ fixture
  const base = project('shared-base');
  write(base, 'rosetack.config.js', [
    "export default [{ name: 'shared' }, { name: 'dup', from: 'base' }];",
    "export const site = 'https://shared.example';",
    "export const i18n = { preload: ['en'] };",
    "export const headers = { 'x-shared': '1' };",
    '',
  ].join('\n'));
  write(base, 'src/pages/_layout.rose', '<html><body data-layout="base"><main><slot /></main></body></html>\n');
  write(base, 'src/pages/index.rose', page('base-home'));
  write(base, 'src/pages/about.rose', page('base-about'));
  write(base, 'src/pages/blog/index.rose', page('base-blog'));
  write(base, 'src/pages/uses-badge.rose', [
    '<script>',
    "  import Badge from '../components/Badge.rose';",
    '</script>',
    '<div data-page="uses-badge"><Badge /></div>',
    '',
  ].join('\n'));
  write(base, 'src/components/Badge.rose', '<span data-component="base">base</span>\n');
  write(base, 'src/content/posts/base.md', '---\ntitle: Base\norigin: base\n---\nbase body\n');
  write(base, 'src/content/posts/shared.md', '---\ntitle: Shared\ndate: 2024-01-01\norigin: base\n---\nbase shared\n');
  write(base, 'src/locales/en.json', '{"hello":"base"}');
  write(base, 'public/logo.svg', '<svg>base</svg>');
  write(base, 'public/shared.txt', 'shared');
  write(base, 'dist/old.js', 'never inherited');
  write(base, '.rosetack/cache/old.json', 'never inherited');

  const brand = project('brand');
  write(brand, 'rosetack.config.js', [
    "export default [{ name: 'brand' }, { name: 'dup', from: 'brand' }];",
    "export const site = 'https://brand.example';",
    "export const headers = { 'x-brand': '2' };",
    '',
  ].join('\n'));
  write(brand, 'src/pages/index.rose', page('brand-home'));
  write(brand, 'src/pages/blog/index.rose', page('brand-blog'));
  write(brand, 'src/components/Badge.rose', '<span data-component="brand">brand</span>\n');
  write(brand, 'src/content/posts/brand.md', '---\ntitle: Brand\norigin: brand\n---\nbrand body\n');
  write(brand, 'src/content/posts/shared.md', '---\ntitle: Shared\ndate: 2025-01-01\norigin: brand\n---\nbrand shared\n');
  write(brand, 'public/logo.svg', '<svg>brand</svg>');

  const app = project('app');
  write(app, 'rosetack.config.js', [
    "export default [{ name: 'app' }];",
    "export const layers = ['../shared-base', '../brand'];",
    'export const stream = { shellDelayMs: 0 };',
    '',
  ].join('\n'));
  write(app, 'src/pages/index.rose', page('app-home'));
  write(app, 'src/pages/contact.rose', [
    '<script>',
    "  import Badge from '../components/Badge.rose';",
    '</script>',
    '<div data-page="app-contact"><Badge /></div>',
    '',
  ].join('\n'));

  // ------------------------------------------------------------ resolution
  const layers = await resolveProjectLayers(app);
  assert.deepEqual(layers.roots.map((r) => r.label), ['.', '../brand', '../shared-base'],
    'priority order: project, then layers in reverse declaration order');
  assert.equal(layers.resolve('src/pages/index.rose'), join(app, 'src/pages/index.rose'), 'the project page wins');
  assert.equal(layers.resolve('src/pages/about.rose'), join(base, 'src/pages/about.rose'), 'a page only the base has is inherited');
  assert.equal(layers.resolve('src/pages/_layout.rose'), join(base, 'src/pages/_layout.rose'), 'the layout is inherited when the project has none');
  assert.equal(layers.resolve('src/components/Badge.rose'), join(brand, 'src/components/Badge.rose'), 'the later layer overrides the earlier one');
  assert.equal(layers.resolve('dist/old.js'), null, 'dist is not inherited');
  assert.equal(layers.resolve('.rosetack/cache/old.json'), null, '.rosetack cache is not inherited');
  check(true, 'multi-layer resolution, override priority and non-inherited trees');

  // A single layer and the string shorthand.
  const single = project('single');
  write(single, 'rosetack.config.js', "export const layers = '../shared-base';\n");
  write(single, 'src/pages/index.rose', page('single-home'));
  const singleLayers = await resolveProjectLayers(single);
  assert.deepEqual(singleLayers.roots.map((r) => r.label), ['.', '../shared-base']);
  assert.ok(readFileSync(singleLayers.resolve('src/pages/about.rose')!, 'utf8').includes('base-about'));
  check(true, "a single layer works, and a bare string is accepted");

  // --------------------------------------------------------------- config
  const merged = mergeLayerConfigs(layers.configs);
  assert.equal(merged.site, 'https://brand.example', 'the highest layer that sets a config key wins');
  assert.deepEqual(merged.headers, { 'x-brand': '2' }, 'named exports merge shallowly (a higher object replaces the lower one)');
  assert.deepEqual(merged.i18n, { preload: ['en'] }, 'a key only the base sets is inherited');
  assert.deepEqual((merged.stream as { shellDelayMs: number }), { shellDelayMs: 0 }, 'the project config wins over every layer');
  assert.deepEqual((merged.plugins as Array<{ name: string }>).map((p) => p.name), ['shared', 'brand', 'dup', 'app'], 'plugins concatenate (base first, project last)');
  assert.equal((merged.plugins as Array<{ name: string; from?: string }>).find((p) => p.name === 'dup')?.from, 'brand', 'a same-named plugin is deduped, the higher layer winning');
  const appConfig = await loadConfig(app);
  assert.equal(appConfig.site, 'https://brand.example', 'loadConfig sees the merged site');
  assert.deepEqual(appConfig.plugins.map((p) => p.name), ['shared', 'brand', 'dup', 'app'], 'loadConfig sees the merged plugin list');
  check(true, 'config shallow merge, plugin concat/dedupe');

  // --------------------------------------------------------------- content
  const contentDir = layers.contentDir();
  assert.ok(contentDir, 'the merged content directory exists');
  const collections = scanContentDir(contentDir!);
  assert.deepEqual(collections.posts.map((e) => e.slug).sort(), ['base', 'brand', 'shared'], 'content collections merge by collection and entry filename');
  assert.equal(collections.posts.find((e) => e.slug === 'shared')?.frontmatter.origin, 'brand', 'a same-named content entry is overridden');
  check(true, 'content collection merging');

  // ---------------------------------------------------------------- public
  const publicDir = layers.publicDir();
  assert.ok(publicDir, 'the merged public directory exists');
  assert.equal(readFileSync(join(publicDir!, 'logo.svg'), 'utf8'), '<svg>brand</svg>', 'a same-path public asset is overridden');
  assert.equal(readFileSync(join(publicDir!, 'shared.txt'), 'utf8'), 'shared', 'a public asset only the base has is inherited');
  check(true, 'public asset override');

  // ------------------------------------------------------------ only filter
  const filtered = project('filtered');
  write(filtered, 'rosetack.config.js', "export default [{ name: 'filtered' }];\nexport const site = 'https://filtered.example';\n");
  write(filtered, 'src/pages/extra.rose', page('filtered-extra'));
  write(filtered, 'public/only.txt', 'x');
  write(filtered, 'src/content/posts/filtered.md', '---\ntitle: Filtered\n---\nx\n');
  const onlyApp = project('only-app');
  write(onlyApp, 'rosetack.config.js', "export const layers = [{ path: '../filtered', only: ['pages'] }];\n");
  write(onlyApp, 'src/pages/index.rose', page('only-home'));
  const onlyLayers = await resolveProjectLayers(onlyApp);
  assert.ok(onlyLayers.resolve('src/pages/extra.rose'), 'only pages: the page is inherited');
  assert.equal(onlyLayers.resolve('public/only.txt'), null, 'only pages: public is filtered out');
  assert.equal(onlyLayers.resolve('src/content/posts/filtered.md'), null, 'only pages: content is filtered out');
  assert.equal((await loadConfig(onlyApp)).site, undefined, 'only pages: the layer config is filtered out');
  const assetsApp = project('assets-app');
  write(assetsApp, 'rosetack.config.js', "export const layers = [{ path: '../filtered', only: ['assets'] }];\n");
  write(assetsApp, 'src/pages/index.rose', page('assets-home'));
  const assetsLayers = await resolveProjectLayers(assetsApp);
  assert.equal(assetsLayers.resolve('public/only.txt'), join(filtered, 'public/only.txt'), 'only assets: public is inherited');
  assert.equal(assetsLayers.resolve('src/pages/extra.rose'), null, 'only assets: pages are filtered out');
  check(true, 'only filtering by category');

  // ------------------------------------------------------- missing / cycle
  const missingApp = project('missing-app');
  write(missingApp, 'rosetack.config.js', "export const layers = ['../does-not-exist'];\n");
  await assert.rejects(() => resolveProjectLayers(missingApp), (err: unknown) => {
    const e = err as { code?: string; message?: string };
    return e.code === 'E-LAYERS-MISSING' && !!e.message?.includes('../does-not-exist') && !!e.message?.includes('missing-app');
  });
  check(true, 'a missing layer directory fails with E-LAYERS-MISSING naming the layer');

  const cycleA = project('cycle-a');
  const cycleB = project('cycle-b');
  write(cycleA, 'rosetack.config.js', "export const layers = ['../cycle-b'];\n");
  write(cycleB, 'rosetack.config.js', "export const layers = ['../cycle-a'];\n");
  await assert.rejects(() => resolveProjectLayers(cycleA), (err: unknown) => {
    const e = err as { code?: string; message?: string };
    return e.code === 'E-LAYERS-CYCLE' && !!e.message?.includes('cycle-a') && !!e.message?.includes('cycle-b');
  });
  const selfCycle = project('self-cycle');
  write(selfCycle, 'rosetack.config.js', "export const layers = ['.'];\n");
  await assert.rejects(() => resolveProjectLayers(selfCycle), (err: unknown) => (err as { code?: string }).code === 'E-LAYERS-CYCLE');
  check(true, 'cycles (a -> b -> a, self) fail with E-LAYERS-CYCLE naming the chain');

  // -------------------------------------------------------- build: provenance
  const dist = join(app, 'dist');
  const built = await buildProject(app, dist, { quiet: true, minify: false, cache: false });
  const byRoute = new Map(built.routes.map((r) => [r.routePath, r]));
  assert.equal(byRoute.get('/')?.layer, '.', 'the project page is labelled .');
  assert.equal(byRoute.get('/about')?.layer, '../shared-base', 'an inherited page is labelled with its layer');
  assert.equal(byRoute.get('/blog')?.layer, '../brand', 'the overriding layer is named');
  assert.equal(byRoute.get('/contact')?.layer, '.', 'a project-only page is labelled .');
  const report = JSON.parse(readFileSync(join(app, '.rosetack-build', 'routes.json'), 'utf8')) as { routes: Array<{ pattern: string; file: string; layer?: string }> };
  const aboutReport = report.routes.find((r) => r.pattern === '/about');
  assert.equal(aboutReport?.layer, '../shared-base', 'routes.json carries the layer');
  assert.equal(aboutReport?.file, 'src/pages/about.rose', 'routes.json carries the merged path, not the layer path');
  check(true, 'provenance in RouteInfo and routes.json');

  // The build really used the merged tree: public override copied, base layout
  // wrapped the project page, and the merged content is in the server bundle.
  assert.equal(readFileSync(join(dist, 'public', 'logo.svg'), 'utf8'), '<svg>brand</svg>', 'dist/public carries the overridden asset');
  assert.ok(existsSync(join(dist, 'public', 'shared.txt')), 'dist/public carries the inherited asset');
  const server = await import(pathToFileURL(join(dist, 'server.js')).href) as { renderPage(route: string): Promise<{ html: string }> };
  const home = await server.renderPage('/');
  assert.ok(home.html.includes('data-layout="base"'), 'the inherited _layout.rose wraps the project page');
  assert.ok(home.html.includes('app-home'), 'the project page body is used');
  const contact = await server.renderPage('/contact');
  assert.ok(contact.html.includes('data-component="brand"'), 'a project page imports a layer component through the merged path');
  const inheritedPage = await server.renderPage('/uses-badge');
  assert.ok(inheritedPage.html.includes('data-component="brand"'), 'a base page import resolves to the higher layer override');
  const content = (globalThis as unknown as { __rosetackContent: { list(coll: string): Array<{ slug: string; origin?: string }> } }).__rosetackContent;
  const posts = content.list('posts');
  assert.deepEqual(posts.map((p) => p.slug).sort(), ['base', 'brand', 'shared'], 'the server bundle carries the merged content');
  assert.equal(posts.find((p) => p.slug === 'shared')?.origin, 'brand', 'the overridden content entry is in the server bundle');
  check(true, 'build uses the merged layout, public and content');

  // ------------------------------------------------- build: error names layer
  const brokenBase = project('broken-base');
  write(brokenBase, 'src/pages/index.rose', page('broken-base-home'));
  write(brokenBase, 'src/pages/bad.rose', '<div>\n{#if x}\n<p>unclosed</p>\n</div>\n');
  const brokenApp = project('broken-app');
  write(brokenApp, 'rosetack.config.js', "export const layers = ['../broken-base'];\n");
  write(brokenApp, 'src/pages/index.rose', page('broken-app-home'));
  await assert.rejects(
    () => buildProject(brokenApp, join(brokenApp, 'dist'), { quiet: true, cache: false }),
    (err: unknown) => {
      const e = err as { file?: string; message?: string };
      const text = `${e.file ?? ''}\n${e.message ?? String(err)}`;
      return text.includes('broken-base') && text.includes('bad.rose');
    },
  );
  check(true, 'a compile error names the layer path and file');

  console.log(`layers tests passed (${checks} groups)`);
} finally {
  cleanupTmp(tmp);
}
