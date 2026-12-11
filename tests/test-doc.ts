import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocManifest, docHelp, renderDocMarkdown } from '../src/cli/doc.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI = path.join(REPO, 'src', 'cli', 'index.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-doc-'));

interface CliResult { status: number | null; stdout: string; stderr: string }

function write(file: string, content: string): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
function walk(dir: string): string[] {
  const out: string[] = [];
  const visit = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) visit(full); else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  visit(dir);
  return out;
}
function cli(args: string[], cwd = REPO): CliResult {
  const result = spawnSync(process.execPath, [TSX, CLI, 'doc', ...args], { cwd, encoding: 'utf8', shell: false });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

try {
  // --- fixture: pages, components, a broken file, the type surface and the runtime ---
  const project = path.join(tmp, 'project');
  write(path.join(project, 'src/pages/index.rose'), `<script>
  export let title: string = 'home';
  export let count = 0;
  export const revalidate = 60;
  export function helper(x: number): number { return x + 1; }
  export async function action(form: FormData) { return form; }
</script>
<h1>{title}</h1>
<slot name="head" note={title} />
<button on:click={helper}>go</button>
`);
  write(path.join(project, 'src/components/Card.rose'), `<script>
  export let title = 'card';
  export let tone: 'neutral' | 'warm' = 'neutral';
</script>
<section><slot /><slot name="foot" note={tone} /></section>
`);
  write(path.join(project, 'src/components/Weird.rose'), `<script>export let weird: (a: string = 'x';</script>`);
  write(path.join(project, 'src/components/Broken.rose'), `<script>export let x = 1;`);
  write(path.join(project, 'src/types/rosetack.d.ts'), `/** Declare reactive state. */
declare function $state<T>(initial: T): Getter<T>;

/** The database client. */
declare var $db: import('../data/query.js').DbClient;

declare var $schema: SchemaApi;
`);
  write(path.join(project, 'src/types/data.d.ts'), `export interface DbClient {
  find(): void;
}
`);
  write(path.join(project, 'src/runtime/index.ts'), `/** Run an effect. */
export function $effect(fn: () => void): () => void {
  return fn;
}

export const $auth: {
  user(): void;
} = { user() {} };
`);

  const manifest = await buildDocManifest(project);

  // A broken file is reported, and every other file is still documented.
  assert.deepEqual(manifest.errors.map((error) => error.file), ['src/components/Broken.rose']);
  assert.equal(manifest.errors[0].message, 'unclosed <script> block');
  assert.deepEqual(manifest.files.map((file) => file.file), [
    'src/components/Card.rose',
    'src/components/Weird.rose',
    'src/pages/index.rose',
  ]);

  // Props: names, type annotations and defaults.
  const page = manifest.files.find((file) => file.file === 'src/pages/index.rose');
  assert.ok(page);
  assert.deepEqual(page.props.map((prop) => [prop.name, prop.type, prop.default]), [
    ['title', 'string', "'home'"],
    ['count', null, '0'],
  ]);
  // Events and slots come from the template.
  assert.deepEqual(page.events.map((event) => [event.name, event.element, event.handler]), [['on:click', 'button', 'helper']]);
  assert.deepEqual(page.slots.map((slot) => [slot.name, slot.props.map((prop) => [prop.name, prop.value])]), [['head', [['note', 'title']]]]);
  // Exported constants, functions and actions.
  assert.deepEqual(page.exports.map((item) => [item.name, item.kind]), [
    ['action', 'action'],
    ['revalidate', 'const'],
    ['helper', 'function'],
  ]);

  const card = manifest.files.find((file) => file.file === 'src/components/Card.rose');
  assert.ok(card);
  assert.deepEqual(card.props.map((prop) => [prop.name, prop.type, prop.default]), [
    ['title', null, "'card'"],
    ['tone', "'neutral' | 'warm'", "'neutral'"],
  ]);
  assert.deepEqual(card.slots.map((slot) => slot.name), ['default', 'foot']);

  // An unparseable type is kept verbatim and marked, never dropped or guessed.
  const weird = manifest.files.find((file) => file.file === 'src/components/Weird.rose');
  assert.ok(weird);
  assert.equal(weird.props[0].type, "(a: string = 'x';");
  assert.equal(weird.props[0].unparsed, true);

  // Runtime API: grouped by source module, with declarations and JSDoc.
  const groups = new Map(manifest.api.map((group) => [group.module, group.entries]));
  assert.ok(groups.has('src/types/rosetack.d.ts'));
  assert.ok(groups.has('src/types/data.d.ts'));
  assert.ok(groups.has('src/runtime/index.ts'));
  const state = groups.get('src/types/rosetack.d.ts')?.find((entry) => entry.name === '$state');
  assert.ok(state);
  assert.equal(state.doc, 'Declare reactive state.');
  assert.match(state.signature, /^declare function \$state/);
  assert.ok(groups.get('src/types/rosetack.d.ts')?.some((entry) => entry.name === '$db'));
  assert.ok(groups.get('src/types/rosetack.d.ts')?.some((entry) => entry.name === '$schema'));
  assert.ok(groups.get('src/types/data.d.ts')?.some((entry) => entry.name === 'DbClient' && entry.kind === 'interface'));
  const effect = groups.get('src/runtime/index.ts')?.find((entry) => entry.name === '$effect');
  assert.ok(effect);
  assert.equal(effect.doc, 'Run an effect.');
  assert.match(effect.signature, /^export function \$effect\(fn: \(\) => void\): \(\) => void$/);
  assert.ok(groups.get('src/runtime/index.ts')?.some((entry) => entry.name === '$auth' && entry.kind === 'const'));

  // Stable output: rendering twice is byte-identical.
  const markdownA = renderDocMarkdown(manifest);
  const markdownB = renderDocMarkdown(manifest);
  assert.deepEqual([...markdownA.entries()], [...markdownB.entries()]);
  assert.ok(markdownA.get('index.md')?.includes('src/types/rosetack.d.ts'));
  assert.ok(markdownA.get('pages.md')?.includes("| `title` | `string` | `'home'` |"));
  assert.ok(markdownA.get('components.md')?.includes('(unparsed)'));
  assert.ok([...markdownA.keys()].some((file) => file.startsWith('runtime/') && file.endsWith('.md')));

  // A project WITHOUT its own src/types: the runtime API comes from the
  // framework's declarations, so the doc is not empty for an ordinary app.
  const bare = path.join(tmp, 'bare');
  write(path.join(bare, 'src/pages/index.rose'), '<h1>{title}</h1>');
  const bareRun = cli([bare, '--json']);
  const bareDoc = JSON.parse(bareRun.stdout);
  const bareApi = bareDoc.api.reduce((n: number, g: { entries: unknown[] }) => n + g.entries.length, 0);
  assert.ok(bareApi > 50, `a project without its own types documents the framework API (${bareApi} entries)`);
  assert.ok(
    bareDoc.api.some((g: { module: string; entries: Array<{ name: string }> }) =>
      g.module === 'rosetack:types/rosetack.d.ts' && g.entries.some((e) => e.name === '$state')),
    'the fallback groups the runtime API by its framework module',
  );

  // --json: the manifest structure, and a non-zero exit while a file fails.
  const jsonRun = cli([project, '--json']);
  assert.equal(jsonRun.status, 1);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.format, 1);
  assert.equal(parsed.generator, 'rosetack doc');
  assert.ok(Array.isArray(parsed.files) && Array.isArray(parsed.api) && Array.isArray(parsed.errors));
  assert.deepEqual(parsed.errors.map((error: { file: string }) => error.file), ['src/components/Broken.rose']);
  const jsonPage = parsed.files.find((file: { file: string }) => file.file === 'src/pages/index.rose');
  assert.deepEqual(Object.keys(jsonPage).sort(), ['events', 'exports', 'file', 'kind', 'props', 'slots']);
  assert.equal(jsonPage.kind, 'page');
  assert.ok(parsed.api.find((group: { module: string }) => group.module === 'src/runtime/index.ts').entries.every((entry: Record<string, unknown>) => typeof entry.name === 'string' && typeof entry.kind === 'string' && typeof entry.signature === 'string'));

  // Two CLI runs produce byte-identical trees.
  const clean = path.join(tmp, 'clean');
  write(path.join(clean, 'src/pages/index.rose'), `<script>export let name = 'clean';</script>\n<p>{name}</p>\n`);
  write(path.join(clean, 'src/types/rosetack.d.ts'), `declare function $state<T>(initial: T): Getter<T>;\n`);
  const outA = path.join(tmp, 'out-a');
  const outB = path.join(tmp, 'out-b');
  const runA = cli([clean, '--out', outA]);
  assert.equal(runA.status, 0, runA.stderr);
  const runB = cli([clean, `--out=${outB}`]);
  assert.equal(runB.status, 0, runB.stderr);
  const filesA = walk(outA).sort();
  assert.deepEqual(filesA, walk(outB).sort());
  assert.deepEqual(filesA, ['components.md', 'index.md', 'pages.md', 'runtime/types-rosetack.md']);
  for (const rel of filesA) assert.equal(fs.readFileSync(path.join(outA, rel), 'utf8'), fs.readFileSync(path.join(outB, rel), 'utf8'), rel);

  // Default output directory is docs/api under the project.
  const defaultProject = path.join(tmp, 'default-project');
  write(path.join(defaultProject, 'src/components/Only.rose'), `<script>export let x = 1;</script>\n<div>{x}</div>\n`);
  const defaultRun = cli([], defaultProject);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.ok(fs.existsSync(path.join(defaultProject, 'docs/api/index.md')));
  assert.ok(fs.existsSync(path.join(defaultProject, 'docs/api/components.md')));

  // Help and option errors.
  assert.ok(docHelp().includes('rosetack doc [dir]'));
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('--json'));
  assert.ok(help.stdout.includes('--out'));
  const unknown = cli(['--nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown option: --nope/);
  const missing = cli([path.join(tmp, 'does-not-exist')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no such directory/);

  console.log('doc tests passed');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
