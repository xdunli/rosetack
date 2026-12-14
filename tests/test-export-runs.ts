/**
 * Does the exported app actually RUN?
 *
 * Every other gate reads emitted text. This one starts the app. The Python target
 * is the only one this machine can execute without a vendor SDK, so it is the
 * canary: export the whole example project, import every module, then bring up the
 * real Tk application and render each route. A page that reaches the file but
 * raises at render fails here and nowhere else - which is exactly how the
 * `{@const}` drop (case 'const': return; - no binding emitted, reads became
 * NameError) was found while all text gates were green.
 *
 * Skips cleanly when no `python` is on PATH (CI without it, or a Windows box that
 * only has the py launcher), so it never blocks a machine that cannot run it.
 *
 * Run: npx tsx tests/test-export-runs.ts
 */
import { exportProject } from '../src/export/index.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string, detail = ''): void {
  checks++;
  if (!cond) { console.error(`FAIL: ${what}${detail ? `\n  ${detail}` : ''}`); process.exit(1); }
  console.log(`ok - ${what}`);
}

function pythonOk(): boolean {
  // The exported Tk app imports tkinter and then creates a real root. A machine
  // can have python on PATH and an importable tkinter yet no usable Tcl/Tk
  // runtime (`_tkinter.TclError: Can't find a usable init.tcl`) - importing
  // alone passes and the first `Tk()` fails, which used to show up as a
  // NameError-shaped FAIL blamed on the export. Gate on the same call the
  // exported app makes so the Python half skips cleanly when Tk cannot start.
  try {
    execFileSync('python', ['-c', 'import tkinter; r = tkinter.Tk(); r.withdraw(); r.destroy()'], { stdio: 'pipe', timeout: 20000 });
    return true;
  } catch { return false; }
}

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-runs-'));

// 0. Electron: the second target this machine can actually run (it needs only
//    node). The export writes electron/dist/server.js - the SSR server the
//    desktop shell serves - so import it and render every route. This is where
//    the earlier pass bug lived: a page-level `const docs = () => ...` was treated as a
//    plain value, {#each docs as d} passed the FUNCTION to eachMark, and the
//    page died with "list.map is not a function" on every target - invisible to
//    the text gates, fatal to the app.
{
  const out = join(scratch, 'el');
  const r = await exportProject('electron', 'example', { apiBase: '', outRoot: out });
  const serverPath = join(r.outDir, 'dist', 'server.js');
  const probe = join(scratch, 'el_probe.mjs');
  writeFileSync(probe, `
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[2]).href);
const routes = ${JSON.stringify([
    '/', '/about', '/admin', '/await-demo', '/bare', '/bind-demo', '/broken', '/buffered',
    '/const-demo', '/content-demo', '/defer-demo', '/deftest', '/docs', '/else-demo', '/feed',
    '/fresh', '/garden', '/goto', '/guarded', '/island-demo', '/key-demo', '/kvdemo',
    '/mediaprobe', '/mirror404', '/nest-demo', '/persist-demo', '/search', '/sign',
    '/styledemo', '/thorn', '/vault', '/en/about', '/blog/7',
  ])};
// Pages that fail their render ON PURPOSE (a throw that proves a boundary or a
// fallback contains it) or need a live origin (/feed fetches a relative URL).
const expectedFail = new Set(['/broken', '/feed']);
let ok = 0;
const bad = [];
for (const p of routes) {
  try {
    const res = await mod.renderPage(p, undefined);
    if (res && typeof res === 'object' && res.redirect) { ok++; continue; }
    const html = typeof res === 'string' ? res : res && res.html;
    const status = (res && typeof res === 'object' && res.status) || 200;
    if (typeof html !== 'string' || !html.length) throw new Error('empty html');
    if (status >= 500 && !expectedFail.has(p)) throw new Error('status ' + status);
    ok++;
  } catch (e) {
    if (expectedFail.has(p)) { ok++; continue; }
    bad.push(p + ' -> ' + (e && e.message));
  }
}
console.log('OK ' + ok + ' TOTAL ' + routes.length);
for (const b of bad) console.log(b);
`);
  let text = '';
  try { text = execFileSync('node', [probe, serverPath], { encoding: 'utf8', stdio: 'pipe', timeout: 180000 }); }
  catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    text = String(err.stdout ?? '') + String(err.stderr ?? '');
  }
  const m = /OK (\d+) TOTAL (\d+)/.exec(text);
  assert(m !== null, 'the Electron export starts and reports its route tally', text.trim().slice(-600));
  // All 33. The example app is the framework's own showcase - one route
  // that throws is a user-visible blank page in the shipped desktop app.
  if (m) assert(Number(m[1]) === Number(m[2]), `every example route renders in the Electron export (${m[1]}/${m[2]})`, text.split('\n').slice(1).join('\n').slice(-700));
}

if (!pythonOk()) {
  console.log('skip - no `python` with a usable Tk (`tkinter.Tk()` cannot open), so the exported Tk app cannot be started here');
  console.log(`\n${checks} export-run checks passed; the Python half was skipped.`);
  cleanupTmp(scratch, 'rosetack-runs');
  process.exit(0);
}

// 1. The whole example project: every page module must import.
{
  const out = join(scratch, 'ex');
  const r = await exportProject('python', 'example', { apiBase: '', outRoot: out });
  const probe = join(scratch, 'import_all.py');
  writeFileSync(probe, [
    'import sys, os',
    `sys.path.insert(0, ${JSON.stringify(r.outDir)})`,
    'bad = []',
    'import app, rosetack, styles',
    'd = os.path.join(sys.argv[1], "pages")',
    'for f in sorted(os.listdir(d)):',
    '    if f.endswith(".py") and f != "__init__.py":',
    '        try: __import__("pages." + f[:-3])',
    '        except Exception as e: bad.append(f + ": " + type(e).__name__ + ": " + str(e))',
    'print(len(bad))',
    'for b in bad: print(b)',
  ].join('\n'));
  let imported = '';
  try { imported = execFileSync('python', [probe, r.outDir], { encoding: 'utf8', stdio: 'pipe', timeout: 120000 }); }
  catch (e) { imported = `ERR ${String((e as { stderr?: string }).stderr ?? '').slice(-400)}`; }
  const failCount = Number(imported.trim().split('\n')[0]);
  assert(failCount === 0, `every exported Python page module imports (${r.pages.length} pages)`, imported.trim().slice(0, 500));
}

// 2. A page whose `{@const}` is read by an element and an {#if}: the exact shape
//    that used to emit an unbound name.
{
  const proj = join(scratch, 'constproj');
  mkdirSync(join(proj, 'src/pages'), { recursive: true });
  writeFileSync(join(proj, 'src/pages/index.rose'), `<script>
  let price = $state(10);
  let qty = $state(2);
</script>
{@const total = price() * qty()}
{@const label = 'total: ' + total}
<p>{label}</p>
{#if total > 100}<p>big</p>{:else}<p>small</p>{/if}
`);
  const r = await exportProject('python', proj, { apiBase: '', outRoot: join(scratch, 'constout') });
  const run = join(scratch, 'const_run.py');
  writeFileSync(run, [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(r.outDir)})`,
    'import app as A',
    'k = A.RoseApp()',
    'k.show("/")',
    'print("RENDERED")',
    'k.destroy()',
  ].join('\n'));
  let outText = '';
  try { outText = execFileSync('python', [run], { encoding: 'utf8', stdio: 'pipe', timeout: 60000 }); }
  catch (e) { outText = `ERR ${String((e as { stderr?: string }).stderr ?? '').slice(-400)}`; }
  assert(outText.includes('RENDERED'), 'a page whose {@const} feeds an element and an {#if} renders without a NameError', outText.trim().slice(0, 400));
}

// 3. Every route of the real example app renders. Some pages in the example are
//    known-broken at render time today (recorded in the project notes); this asserts
//    the count does not REGRESS rather than demanding zero, so a fix is rewarded
//    and a new break is caught.
{
  const out = join(scratch, 'routes');
  const r = await exportProject('python', 'example', { apiBase: '', outRoot: out });
  const run = join(scratch, 'routes_run.py');
  writeFileSync(run, [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(r.outDir)})`,
    'import app as A',
    'k = A.RoseApp()',
    'ok = 0',
    'bad = []',
    'for route, _m in A.PAGES:',
    '    probe = route.replace(":id", "1").replace("[...rest]", "x").replace("[[...rest]]", "")',
    '    if probe.endswith("/"): probe = probe[:-1] or "/"',
    '    try: k.show(probe); ok += 1',
    '    except Exception as e: bad.append(probe + " -> " + type(e).__name__)',
    'print("OK", ok, "TOTAL", len(A.PAGES))',
    'for b in bad: print(b)',
    'k.destroy()',
  ].join('\n'));
  let text = '';
  try { text = execFileSync('python', [run], { encoding: 'utf8', stdio: 'pipe', timeout: 180000 }); }
  catch (e) { text = String((e as { stdout?: string }).stdout ?? ''); }
  const m = /OK (\d+) TOTAL (\d+)/.exec(text);
  assert(m !== null, 'the exported app starts and reports its route tally', text.trim().slice(0, 400));
  // raised the baseline to the full 33: every route of the example app
  // renders. Never lower it without saying why.
  const BASELINE = 33;
  if (m) assert(Number(m[1]) >= BASELINE, `at least ${BASELINE} of ${m[2]} example routes render (got ${m[1]})`, text.split('\n').slice(1).join('\n').slice(0, 600));
}

cleanupTmp(scratch, 'rosetack-runs');
console.log(`\nAll export-run checks passed - ${checks} assertions.`);
