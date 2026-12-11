/**
 * tests/test-check.ts - `rosetack check` end to end: tsconfig reuse, the
 * template-identifier pass, the shared diagnostic shape, and the build hook.
 *
 * Every fixture is a real project in a temp dir with the repo's typescript and
 * @types/node linked in (no npm install), so `check` resolves the same
 * TypeScript a user's project would.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI = path.join(REPO, 'src', 'cli', 'index.ts');
const TS_DIR = path.join(REPO, 'node_modules', 'typescript');
const TYPES_NODE_DIR = path.join(REPO, 'node_modules', '@types', 'node');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-check-'));

interface CliResult { code: number | null; out: string; err: string }

function run(args: string[], cwd: string): CliResult {
  const r = spawnSync(process.execPath, [TSX, CLI, ...args], { cwd, encoding: 'utf8', shell: false });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A project with the repo's TypeScript linked in; files are relative paths. */
function project(name: string, files: Record<string, string>): string {
  const dir = path.join(tmp, name);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', '@types'), { recursive: true });
  if (!fs.existsSync(path.join(dir, 'node_modules', 'typescript'))) {
    fs.symlinkSync(TS_DIR, path.join(dir, 'node_modules', 'typescript'), 'junction');
  }
  if (!fs.existsSync(path.join(dir, 'node_modules', '@types', 'node'))) {
    fs.symlinkSync(TYPES_NODE_DIR, path.join(dir, 'node_modules', '@types', 'node'), 'junction');
  }
  return dir;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
    strict: true, noEmit: true, skipLibCheck: true,
    lib: ['ES2022', 'DOM', 'DOM.Iterable'],
  },
  include: ['rosetack-env.d.ts', 'src/**/*.ts'],
}, null, 2) + '\n';
const ENV_DTS = '/// <reference types="rosetack" />\n';

try {
  // ---- 1. A legal project: tsconfig reused, props/slots/each/await clean ----
  const good = project('good', {
    'package.json': '{ "name": "good", "type": "module" }\n',
    'tsconfig.json': TSCONFIG,
    'rosetack-env.d.ts': ENV_DTS,
    'src/components/Card.rose': `<script>
  export let title = 'untitled';
  export let tone = 'calm';
  let likes = $state(0);
</script>
<div class="card">
  <h3>{title}</h3>
  <p>{tone} - likes {likes()}</p>
  <slot name="foot" note={tone} />
</div>
`,
    'src/pages/index.rose': `<script>
  import Card from '../components/Card.rose';
  interface Row { id: number; label: string }
  let rows = $state<Row[]>([{ id: 1, label: 'one' }]);
  let title = $state('hello');
  function bump(): void { $setState('likes', 1); }
  // The write form of reactive state: the .rose compiler turns it into the
  // generated setter before TypeScript could see a statement, so it must not be
  // reported as "not assignable to Getter<T>".
  function rename(): void { title = 'renamed'; }
  function grow(): void { rows = rows.slice(1); }
</script>
<h1>{title}</h1>
{#each rows() as row}
  <Card title={row.label}>
    <strong slot="foot">note {note}</strong>
  </Card>
{/each}
<button on:click={bump}>bump</button>
<button on:click={rename}>r</button>
<button on:click={grow}>g</button>
`,
  });
  const goodCheck = run(['check'], good);
  assert.equal(goodCheck.code, 0, `a legal project passes (stderr: ${goodCheck.err.slice(0, 600)})`);
  assert.match(goodCheck.out, /no errors/i, 'the check says it passed out loud');
  assert.match(goodCheck.out, /type-checked against tsconfig\.json/, 'the project tsconfig is the one used');
  assert.match(goodCheck.out, /2 templates checked/, 'both .rose templates were scanned');

  // The same project without a tsconfig falls back to the built-in strict
  // config and still passes.
  const noConfig = project('no-config', {
    'package.json': '{ "name": "no-config", "type": "module" }\n',
    'src/pages/index.rose': `<script>\n  let n = $state(1);\n</script>\n<p>{n}</p>\n`,
  });
  const noConfigCheck = run(['check'], noConfig);
  assert.equal(noConfigCheck.code, 0, `a project without a tsconfig passes with the built-in config (stderr: ${noConfigCheck.err.slice(0, 400)})`);
  assert.match(noConfigCheck.out, /built-in strict config/, 'the fallback is stated');

  // ---- 2. A real type error: shared shape, .rose location, exit 1 ----
  const typed = project('typed', {
    'package.json': '{ "name": "typed", "type": "module" }\n',
    'src/pages/index.rose': `<script>
  let count: number = 0;
  const wrong: string = count;
</script>
<p>{count}</p>
`,
  });
  const typedCheck = run(['check'], typed);
  assert.notEqual(typedCheck.code, 0, 'a type error exits 1');
  assert.match(typedCheck.err, /E-TS2322/, 'the diagnostic code is the real TypeScript one');
  assert.match(typedCheck.err, /index\.rose\(\d+,\d+\)/, 'it names the .rose file and line/column');
  assert.match(typedCheck.err, /\n\s+3 \|/, 'it prints a numbered code frame');
  assert.match(typedCheck.err, /\^/, 'the caret points at the column');
  assert.match(typedCheck.err, /type error/, 'the summary counts type errors');
  const typedJson = run(['check', '--json'], typed);
  assert.notEqual(typedJson.code, 0, '--json keeps exit 1');
  const envelope = JSON.parse(typedJson.out.trim());
  assert.equal(envelope.ok, false, '--json prints the failure envelope');
  assert.equal(envelope.errors[0].code, 'E-TS2322', 'the envelope carries the shared code');
  assert.match(envelope.errors[0].file, /index\.rose$/, 'the envelope names the .rose file');
  assert.equal(typeof envelope.errors[0].line, 'number', 'the envelope carries the line');
  assert.equal(typeof envelope.errors[0].column, 'number', 'the envelope carries the column');

  // ---- 3. Unknown template identifiers: E-TMPL with file/line/column ----
  const unbound = project('unbound', {
    'package.json': '{ "name": "unbound", "type": "module" }\n',
    'src/pages/index.rose': `<script>
  let title = $state('ok');
</script>
<h1>{title}</h1>
<p>{titel}</p>
<button on:click={bump}>go</button>
`,
  });
  const unboundCheck = run(['check'], unbound);
  assert.notEqual(unboundCheck.code, 0, 'an unknown template variable exits 1');
  assert.match(unboundCheck.err, /E-TMPL/, 'the code is E-TMPL');
  assert.match(unboundCheck.err, /index\.rose\(5,5\)[^\n]*'titel'/, 'the typo is named at its line and column');
  assert.match(unboundCheck.err, /index\.rose\(6,19\)[^\n]*'bump'/, 'the unknown handler is named too');
  assert.match(unboundCheck.err, /nothing declares it/, 'the message says what is wrong');

  // A valid project must not invent one: builtins, block bindings, JS globals
  // and handler locals are all in scope.
  const scopes = project('scopes', {
    'package.json': '{ "name": "scopes", "type": "module" }\n',
    'src/pages/index.rose': `<script>
  let items = $state([1, 2]);
  let ok = $data(async () => true);
</script>
{#each items() as item, i (item)}
  <p>{item} {i}</p>
{/each}
{#await ok() then value}
  <p>{value ? String(value) : 'no'}</p>
{:catch error}
  <p>{error.message}</p>
{/await}
<input value={Math.max(1, 2)} on:input={(e) => e.preventDefault()} />
<p>{$query().q} {JSON.stringify({ a: 1 })}</p>
`,
  });
  const scopesCheck = run(['check'], scopes);
  assert.equal(scopesCheck.code, 0, `builtins, each/await bindings and handler locals are not reported (stderr: ${scopesCheck.err.slice(0, 600)})`);

  // ---- 4. A broken tsconfig is a hard, located failure ----
  const badConfig = project('bad-config', {
    'package.json': '{ "name": "bad", "type": "module" }\n',
    'tsconfig.json': '{ not json\n',
    'src/pages/index.rose': '<p>hi</p>\n',
  });
  const badCheck = run(['check'], badConfig);
  assert.notEqual(badCheck.code, 0, 'a broken tsconfig exits 1');
  assert.match(badCheck.err, /E-TSCONFIG/, 'the code is E-TSCONFIG');
  assert.match(badCheck.err, /tsconfig\.json\(1,\d+\)/, 'it names the tsconfig at the bad token');
  assert.match(badCheck.err, /fix the JSON/, 'the hint says how to recover');

  // ---- 5. --no-check skips TypeScript, keeps the template pass ----
  const noCheckTyped = run(['check', '--no-check'], typed);
  assert.equal(noCheckTyped.code, 0, '--no-check skips the type program on a typed project');
  assert.doesNotMatch(noCheckTyped.err, /E-TS2322/, 'no TypeScript diagnostic is printed');
  const noCheckUnbound = run(['check', '--no-check'], unbound);
  assert.notEqual(noCheckUnbound.code, 0, '--no-check still reports template errors');
  assert.match(noCheckUnbound.err, /E-TMPL/, 'the template pass still runs under --no-check');

  // ---- 6. The build hook: on by default with a tsconfig, off by flag/config ----
  const typedBuild = project('typed-build', {
    'package.json': '{ "name": "typed-build", "type": "module" }\n',
    'tsconfig.json': TSCONFIG,
    'rosetack-env.d.ts': ENV_DTS,
    'src/pages/index.rose': `<script>
  let count: number = 0;
  const wrong: string = count;
</script>
<p>{count}</p>
`,
  });
  const refused = run(['build'], typedBuild);
  assert.notEqual(refused.code, 0, 'build refuses to ship a type error');
  assert.match(refused.err, /E-TS2322/, 'the build failure is the real diagnostic');
  assert.match(refused.err, /build stopped before writing dist/, 'the message says the build stopped');
  assert.equal(fs.existsSync(path.join(typedBuild, 'dist', 'server.js')), false, 'no bundle was written');

  const forced = run(['build', '--no-check'], typedBuild);
  assert.equal(forced.code, 0, `build --no-check skips the check (stderr: ${forced.err.slice(0, 400)})`);
  assert.equal(fs.existsSync(path.join(typedBuild, 'dist', 'server.js')), true, 'the flag builds the bundle');

  fs.writeFileSync(path.join(typedBuild, 'rosetack.config.js'), "export const typecheck = 'off';\nexport default [];\n");
  const offBuild = run(['build'], typedBuild);
  assert.equal(offBuild.code, 0, `typecheck: 'off' skips the check (stderr: ${offBuild.err.slice(0, 400)})`);

  // A clean project with a tsconfig builds through the hook untouched.
  const cleanBuild = project('clean-build', {
    'package.json': '{ "name": "clean", "type": "module" }\n',
    'tsconfig.json': TSCONFIG,
    'rosetack-env.d.ts': ENV_DTS,
    'src/pages/index.rose': `<script>
  let count = $state(0);
  function bump(): void { $setState('count', count() + 1); }
</script>
<h1>{count}</h1>
<button on:click={bump}>bump</button>
`,
  });
  const built = run(['build'], cleanBuild);
  assert.equal(built.code, 0, `a clean project builds through the hook (stderr: ${built.err.slice(0, 600)})`);
  assert.equal(fs.existsSync(path.join(cleanBuild, 'dist', 'server.js')), true, 'the clean build wrote its bundle');

  // A project without a tsconfig is never checked by build - the hook must not
  // slow down existing builds, even when a type error exists.
  const noConfigBuild = project('no-config-build', {
    'package.json': '{ "name": "no-config-build", "type": "module" }\n',
    'src/pages/index.rose': `<script>
  const broken: number = 'shipped anyway';
</script>
<p>{broken}</p>
`,
  });
  const noConfigBuilt = run(['build'], noConfigBuild);
  assert.equal(noConfigBuilt.code, 0, 'a project without a tsconfig builds without the check');

  console.log(`test-check: ${tmp}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}