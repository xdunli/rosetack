/**
 * Bundle size budgets.
 *
 * A performance budget that only lives in a wiki page is a wish. `budget` in
 * rosetack.config.js makes it a build gate: a bundle that grows past its
 * allowance fails the build, so a regression cannot ship silently.
 *
 * This suite proves:
 *   1. a build with no budget is unaffected;
 *   2. an impossibly small budget fails the build with a named overrun;
 *   3. a generous budget passes;
 *   4. `enforce: false` downgrades an overrun to a warning and the build
 *      succeeds;
 *   5. a per-route budget overrun is reported by route.
 *
 * Run: npx tsx tests/test-budget.ts  (from the repo root)
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp } from './cleanup.mjs';
import { parseByteSize } from '../src/compiler/index.ts';

const REPO = process.cwd();
const TSX = [join(REPO, 'node_modules/tsx/dist/cli.mjs'), join(REPO, 'src/cli/index.ts')];

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

function run(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
}

/** A tiny project with an optional budget in its config. */
function project(configBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-budget-'));
  mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'budget-app', private: true }));
  // Config options are NAMED exports; `default` is the plugin list.
  writeFileSync(join(dir, 'rosetack.config.js'), `export default [];\nexport const budget = ${configBody};\n`);
  writeFileSync(join(dir, 'src', 'pages', 'index.rose'), `<script>
    let n = $state(0);
  </script>
  <button on:click={() => n++}>clicked {n}</button>
  `);
  return dir;
}

const dirs: string[] = [];
{
  // Size parsing: units are binary, a plain number is bytes, and a malformed
  // figure is an error (a NaN budget would silently disable the gate).
  assert(parseByteSize(900) === 900, 'a number is bytes');
  assert(parseByteSize('900') === 900, 'a bare string is bytes');
  assert(parseByteSize('1kb') === 1024, 'kb is 1024');
  assert(parseByteSize('1.5mb') === 1572864, 'a fractional mb parses');
  assert(parseByteSize('2 gb') === 2 * 1024 ** 3, 'gb parses with a space');
  let bad = false;
  try { parseByteSize('1.2.3kb'); } catch { bad = true; }
  assert(bad, 'a malformed size is an error, not NaN');
}
try {
  // 1. no budget: a normal build.
  const plain = project('false');
  dirs.push(plain);
  const ok = await run([...TSX, 'build', '.'], plain);
  assert(ok.code === 0, 'a build with no budget succeeds');

  // 2. an impossible budget fails.
  const tiny = project("{ js: '1kb' }");
  dirs.push(tiny);
  const failed = await run([...TSX, 'build', '.'], tiny);
  assert(failed.code !== 0, 'an over-budget build exits non-zero');
  assert(/budget exceeded - client JS/.test(failed.err), `the overrun names the metric (${failed.err.split('\n').find((l) => l.includes('budget')) ?? ''})`);

  // 3. a generous budget passes.
  const roomy = project("{ js: '50mb', total: '50mb' }");
  dirs.push(roomy);
  const passesNow = await run([...TSX, 'build', '.'], roomy);
  assert(passesNow.code === 0, 'a generous budget passes');

  // 4. enforce:false warns but succeeds.
  const warnOnly = project("{ js: '1kb', enforce: false }");
  dirs.push(warnOnly);
  const warned = await run([...TSX, 'build', '.'], warnOnly);
  assert(warned.code === 0, 'enforce:false keeps the build green');
  assert(/warning: budget exceeded/.test(warned.err), 'enforce:false still reports the overrun as a warning');

  // 5. a per-route budget fails by route.
  const perRoute = project("{ perRoute: '1kb' }");
  dirs.push(perRoute);
  const routeFail = await run([...TSX, 'build', '.'], perRoute);
  assert(routeFail.code !== 0, 'a per-route overrun fails the build');
  assert(/route \//.test(routeFail.err), 'the per-route overrun names the route');
} finally {
  for (const d of dirs) cleanupTmp(d, 'rosetack-budget');
}

console.log(`\nAll budget checks passed - ${checks} assertions.`);
