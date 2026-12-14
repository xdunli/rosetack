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

  // ---- 7. Implicit scope: call-site props, layout injection, and the warn tier ----
  // The BUG report of 2026-12-14: a component reading a prop its CALLER passes
  // (`export let` never written) and a layout reading an injected `route()` were
  // both `E-TMPL … nothing declares it`, which failed check on correct markup.
  const implicit = project('implicit', {
    'package.json': '{ "name": "implicit", "type": "module" }\n',
    'src/components/StatCard.rose': '<div class="card"><b>{value}</b><span>{label}</span></div>\n',
    'src/pages/_layout.rose': '<main>{route()}<slot /></main>\n',
    'src/pages/index.rose': `<script>
  import StatCard from '../components/StatCard.rose';
  let views = $state(3);
</script>
<StatCard value={views()} label="views" />
<p>{views()}</p>
`,
  });
  const implicitCheck = run(['check', '--no-check'], implicit);
  assert.equal(implicitCheck.code, 0, `call-site props and layout injections are not errors (stderr: ${implicitCheck.err.slice(0, 700)})`);
  assert.doesNotMatch(implicitCheck.err, /E-TMPL/, 'no correct markup is reported as an error');
  assert.doesNotMatch(implicitCheck.err, /'value'|'label'/, 'the call-site props are not reported at all');

  // A spread call site names no attributes: the component's scope is open, and
  // the pass reports nothing rather than guessing.
  const spread = project('spread-props', {
    'package.json': '{ "name": "spread", "type": "module" }\n',
    'src/components/Card.rose': '<div>{whatever}</div>\n',
    'src/pages/index.rose': `<script>
  import Card from '../components/Card.rose';
  const bag = $state({ whatever: 1 });
</script>
<Card {...bag()} />
`,
  });
  assert.equal(run(['check', '--no-check'], spread).code, 0, 'a spread call site leaves the component scope open');

  // An unknown name that is neither a typo nor a handler WARNS (exit 0); the
  // two cases above stay errors, so check still blocks on real mistakes.
  const unknownOnly = project('unknown-name', {
    'package.json': '{ "name": "unknown", "type": "module" }\n',
    'src/pages/index.rose': '<p>{mystery}</p>\n',
  });
  const unknownCheck = run(['check', '--no-check'], unknownOnly);
  assert.equal(unknownCheck.code, 0, `an unprovable name only warns (stderr: ${unknownCheck.err.slice(0, 400)})`);
  assert.match(unknownCheck.err, /W-TMPL/, 'the code is W-TMPL');
  assert.match(unknownCheck.out, /no errors, 1 warning/, 'the summary counts the warning instead of claiming a clean sheet');
  const unknownJson = JSON.parse(run(['check', '--no-check', '--json'], unknownOnly).out.trim());
  assert.equal(unknownJson.ok, true, 'a warning-only run still passes');
  assert.equal(unknownJson.warnings, 1, 'the envelope carries the warning count');

  // ---- 7b. `--strict`: a warning is a failure ----
  // The tier exists so a check never invents an error; a project that wants the
  // unproven names gone opts into failing on them, or they rot silently.
  const strictRun = run(['check', '--no-check', '--strict'], unknownOnly);
  assert.equal(strictRun.code, 1, `--strict fails on a warning (stderr: ${strictRun.err.slice(0, 300)})`);
  assert.match(strictRun.err, /fail the run - --strict/, 'the failure names the flag');
  assert.match(strictRun.out, /no errors, 1 warning/, 'the summary still reports what it found');
  const strictJson = JSON.parse(run(['check', '--no-check', '--json', '--strict'], unknownOnly).out.trim());
  assert.equal(strictJson.ok, false, '--strict flips ok in the JSON envelope');
  assert.equal(strictJson.strict, true, 'the envelope says the run was strict');
  const strictClean = project('strict-clean', {
    'package.json': '{ "name": "strictclean", "type": "module" }\n',
    'src/pages/index.rose': '<script>\n  let n = $state(1);\n</script>\n<p>{n()}</p>\n',
  });
  assert.equal(run(['check', '--no-check', '--strict'], strictClean).code, 0, 'a clean project still passes --strict');

  // ---- 7c. An astral character does not shift the mask ----
  // The blanking pass used to spread the source into code points, so one emoji
  // above a script block moved every offset below it by one character and the
  // columns a type error reports were off by that much. The emoji and the code
  // share a line here, which is where the shift is visible.
  const emojiPage = project('emoji-page', {
    'package.json': '{ "name": "emoji", "type": "module" }\n',
    'src/pages/index.rose': '<p>😀</p><script>let x: number = "s";</script>\n<p>{x()}</p>\n',
  });
  const emojiRun = run(['check'], emojiPage);
  assert.equal(emojiRun.code, 1, 'the fixture has the type error it was built for');
  assert.match(emojiRun.err, /index\.rose\(1,22\)/, `the column is the source's own (stderr: ${emojiRun.err.slice(0, 400)})`);

  // ---- 8. A 30k-line page: the template scan must stay linear ----
  // 0.2.7-0.2.9 read the `/` in `{/if}` as a regex start, swallowed the tag's
  // own `}`, never balanced and rescanned to EOF per tag: one `{/if}` per line
  // meant a check that ran for hours. 4000 blocks finish in single-digit
  // seconds now; the bound below is loose enough for a slow CI box and still
  // fails loudly if the quadratic ever comes back.
  const blocks: string[] = ['<script>\n  let open = $state(true);\n</script>'];
  for (let i = 0; i < 4000; i++) blocks.push(`{#if open()}<div class="row">row ${i}</div>{:else}<span>none</span>{/if}`);
  const big = project('big-page', {
    'package.json': '{ "name": "big", "type": "module" }\n',
    'src/pages/index.rose': blocks.join('\n') + '\n',
  });
  const started = Date.now();
  const bigCheck = run(['check', '--no-check'], big);
  const elapsed = Date.now() - started;
  assert.equal(bigCheck.code, 0, `a 4000-block page checks clean (stderr: ${bigCheck.err.slice(0, 400)})`);
  assert.ok(elapsed < 90000, `the template scan is linear, not quadratic (${elapsed}ms for 4000 blocks)`);

  console.log(`test-check: ${tmp}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}