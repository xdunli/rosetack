/**
 * test-conditional.ts - conditional compilation (`#if` / `#elif` / `#else` /
 * `#endif`, and the template `{#ifdef}` form).
 *
 * Three layers:
 *
 *   1. the resolver itself: nesting, else, elif, ifndef, target families,
 *      unknown names, malformed directives, unclosed blocks, file:line errors;
 *   2. every export target in the registry (plus `web`) evaluates the same
 *      chain exactly once, and every family matches exactly its registry
 *      members;
 *   3. a real project is built for the web and exported to six targets -
 *      weapp, java, dotnet, python, arkts and flutter - with conditions in
 *      template text, a `<script lang="ts">` block, and `{#ifdef}`/`{#ifndef}`
 *      template blocks. Each target must keep its own tokens and no others.
 *
 * Run: npx tsx tests/test-conditional.ts   (from the repo root)
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportProject, TARGETS } from '../src/export/index.ts';
import { buildProject } from '../src/compiler/index.ts';
import { RoseError } from '../src/compiler/errors.ts';
import {
  platformSatisfies,
  platformTermIsKnown,
  resolveBraceBlocks,
  resolveCommentBlocks,
} from '../src/platform-blocks.ts';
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

/** A RoseError with the expected code, file, line and message. */
function expectError(fn: () => unknown, want: { line: number; match: RegExp; file?: string }): void {
  const file = want.file ?? 'x.rose';
  try {
    fn();
  } catch (err) {
    assert(err instanceof RoseError, 'the failure is a RoseError');
    const rose = err as RoseError;
    assert(rose.code === 'E-CONDITIONAL', `code is E-CONDITIONAL (got ${rose.code})`);
    assert(rose.file === file, `file is ${file} (got ${String(rose.file)})`);
    assert(rose.line === want.line, `line is ${want.line} (got ${String(rose.line)})`);
    assert(want.match.test(rose.message), `message matches ${want.match}: ${rose.message}`);
    return;
  }
  assert(false, `expected a RoseError matching ${want.match}`);
}

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-conditional-'));
try {
  // ---------------------------------------------------------------- targets

  {
    const names = ['web', ...Object.keys(TARGETS)];
    const unknown = names.filter((name) => !platformTermIsKnown(name));
    assert(unknown.length === 0, `every export target and web is a known platform (unknown: ${unknown.join(', ') || 'none'})`);
    const self = names.filter((name) => !platformSatisfies(name, name));
    assert(self.length === 0, `every platform matches its own name (failed: ${self.join(', ') || 'none'})`);
  }
  {
    const wrong = Object.entries(TARGETS)
      .filter(([name, info]) => !platformSatisfies(info.family, name))
      .map(([name, info]) => `${name}/${info.family}`);
    assert(wrong.length === 0, `every target belongs to its registry family (failed: ${wrong.join(', ') || 'none'})`);
    assert(['mini-program', 'native', 'desktop', 'server'].every((family) => platformTermIsKnown(family)), 'all four families are known');
  }

  // ----------------------------------------------------- resolver: comments

  {
    const chain = ['// #if web', 'W', '// #elif weapp', 'M', '// #else', 'O', '// #endif'].join('\n');
    for (const platform of ['web', ...Object.keys(TARGETS)]) {
      const notes: string[] = [];
      const out = resolveCommentBlocks(chain, platform, notes);
      const want = platform === 'web' ? 'W' : platform === 'weapp' ? 'M' : 'O';
      assert(out.trim() === want, `${platform}: the if/elif/else chain keeps exactly "${want}"`);
      assert(notes.length === 0, `${platform}: no unknown-target warning`);
    }
  }
  {
    const nested = ['// #if web', 'A', '// #if desktop', 'B', '// #else', 'C', '// #endif', '// #endif'].join('\n');
    assert(resolveCommentBlocks(nested, 'web').trim() === 'A\nC', 'nested: the inner else is reached when the inner if is false');
    assert(resolveCommentBlocks(nested, 'java').trim() === '', 'nested: a child can never re-enable a dropped parent branch');
  }
  {
    const expr = ['// #if target:web,desktop && !electron', 'HIT', '// #else', 'MISS', '// #endif'].join('\n');
    assert(resolveCommentBlocks(expr, 'web').trim() === 'HIT', 'target: prefix + comma OR + && + ! : web hits');
    assert(resolveCommentBlocks(expr, 'java').trim() === 'HIT', 'target: prefix + comma OR + && + ! : java (desktop, not electron) hits');
    assert(resolveCommentBlocks(expr, 'electron').trim() === 'MISS', '!electron excludes the electron target');
    assert(resolveCommentBlocks(expr, 'weapp').trim() === 'MISS', 'a target outside the list misses');
  }
  {
    const src = ['// #ifndef weapp', 'X', '// #endif'].join('\n');
    assert(resolveCommentBlocks(src, 'weapp') === '', '#ifndef drops the branch on weapp');
    assert(resolveCommentBlocks(src, 'web') === 'X', '#ifndef keeps the branch elsewhere');
  }
  {
    const notes: string[] = [];
    const out = resolveCommentBlocks(['// #if nonsense', 'X', '// #else', 'Y', '// #endif'].join('\n'), 'web', notes);
    assert(out.trim() === 'Y', 'an unknown target is false, so the else branch wins');
    assert(notes.some((note) => note.startsWith('#if nonsense names an unknown target or family')), `an unknown target is named: ${notes.join(' | ')}`);
    assert(resolveCommentBlocks(['// #ifndef nonsense', 'X', '// #endif'].join('\n'), 'web') === 'X', '#ifndef of an unknown target is the complement (true)');
  }

  // ------------------------------------------------------- resolver: errors

  expectError(() => resolveCommentBlocks('// #if web\nA', 'web', [], 'x.rose'), { line: 1, match: /#if web has no #endif/ });
  expectError(() => resolveCommentBlocks('// #endif', 'web', [], 'x.rose'), { line: 1, match: /#endif has no matching #if/ });
  expectError(() => resolveCommentBlocks('// #else', 'web', [], 'x.rose'), { line: 1, match: /#else has no matching #if/ });
  expectError(() => resolveCommentBlocks('// #elif web', 'web', [], 'x.rose'), { line: 1, match: /#elif has no matching #if/ });
  expectError(() => resolveCommentBlocks('// #if web\n// #else\n// #else\n// #endif', 'web', [], 'x.rose'), { line: 3, match: /#else after #else/ });
  expectError(() => resolveCommentBlocks('// #if web\n// #else\n// #elif desktop\n// #endif', 'web', [], 'x.rose'), { line: 3, match: /#elif after #else/ });
  expectError(() => resolveCommentBlocks('// #if\n// #endif', 'web', [], 'x.rose'), { line: 1, match: /#if needs a condition/ });
  expectError(() => resolveCommentBlocks('// #if web &&\n// #endif', 'web', [], 'x.rose'), { line: 1, match: /expected a target name/ });
  expectError(() => resolveCommentBlocks('// #iff web\n// #endif', 'web', [], 'x.rose'), { line: 1, match: /unknown conditional directive #iff/ });
  expectError(() => resolveCommentBlocks('// #if web\n// #endif\n// #endif', 'web', [], 'x.rose'), { line: 3, match: /#endif has no matching #if/ });

  // -------------------------------------------------------- resolver: brace

  {
    assert(resolveBraceBlocks('{#ifdef web}W{:elif desktop}D{:else}O{/ifdef}', 'web') === 'W', 'brace: web takes the first branch');
    assert(resolveBraceBlocks('{#ifdef web}W{:elif desktop}D{:else}O{/ifdef}', 'java') === 'D', 'brace: java takes the desktop elif');
    assert(resolveBraceBlocks('{#ifdef web}W{:elif desktop}D{:else}O{/ifdef}', 'weapp') === 'O', 'brace: weapp takes the else');
    assert(resolveBraceBlocks('{#ifdef web}A{#ifdef desktop}B{:else}C{/ifdef}{/ifdef}', 'web') === 'AC', 'brace: nested blocks resolve inside-out');
    assert(resolveBraceBlocks('{#ifdef web}A{#ifdef desktop}B{:else}C{/ifdef}{/ifdef}', 'java') === '', 'brace: nested blocks stay dropped under a false parent');
    assert(resolveBraceBlocks('{#ifdef web}W{/ifndef}', 'web') === 'W', 'brace: legacy closer spelling is consumed in full');
    assert(resolveBraceBlocks('{#ifdef web}W{:else}N{/ifdef}', 'weapp') === 'N', 'brace: legacy ifdef/else still works');
    const notes: string[] = [];
    assert(resolveBraceBlocks('{#ifdef nonsense}X{/ifdef}', 'web', notes) === '', 'brace: an unknown legacy target drops its branch');
    assert(notes.some((note) => note.startsWith('{#ifdef nonsense} names an unknown target or family')), 'brace: the unknown legacy target is named');
    // An ordinary runtime `{#if}` (and an each's `{:else}`) is not a
    // conditional directive: it must survive untouched, even when it sits
    // inside a conditional block.
    assert(resolveBraceBlocks('{#if total > 100}big{:else}small{/if}', 'web') === '{#if total > 100}big{:else}small{/if}', 'brace: a normal if/else is left exactly as written');
    assert(resolveBraceBlocks('{#ifdef web}{#if a}A{:else}B{/if}{:else}C{/ifdef}', 'web') === '{#if a}A{:else}B{/if}', 'brace: a normal if inside a conditional keeps its own else (the conditional else is not reached)');
    assert(resolveBraceBlocks('{#ifdef web}{#each xs as x}{x}{:else}empty{/each}{/ifdef}', 'web') === '{#each xs as x}{x}{:else}empty{/each}', 'brace: an each else belongs to the each, not the conditional');
  }
  expectError(() => resolveBraceBlocks('{#ifdef web}\nX', 'web', [], 'x.rose'), { line: 1, match: /#ifdef web\} has no closing \{\/ifdef\}/ });
  expectError(() => resolveBraceBlocks('{/ifdef}', 'web', [], 'x.rose'), { line: 1, match: /\/ifdef\} has no matching/ });
  expectError(() => resolveBraceBlocks('{#ifdef web}{:else}{:else}{/ifdef}', 'web', [], 'x.rose'), { line: 1, match: /:else\} after \{:else\}/ });
  expectError(() => resolveBraceBlocks('{#ifdef web}{:else}{:elif desktop}{/ifdef}', 'web', [], 'x.rose'), { line: 1, match: /:elif\} after \{:else\}/ });

  // ------------------------------------------------- integration: a project

  const project = join(scratch, 'project');
  mkdirSync(join(project, 'src/pages'), { recursive: true });
  writeFileSync(join(project, 'src/pages/index.rose'), `<script lang="ts">
  let hits = $state(0);
  function ccScript() {
    // #if web
    return 'CC_WEB_SCRIPT';
    // #elif weapp
    return 'CC_WEAPP_SCRIPT';
    // #else
    return 'CC_OTHER_SCRIPT';
    // #endif
  }
  function ccPair() {
    // #if java,python
    return 'CC_JAVA_OR_PYTHON';
    // #else
    return 'CC_PAIR_ELSEWHERE';
    // #endif
  }
  function ccNotWeapp() {
    // #ifndef weapp
    return 'CC_NOT_WEAPP_SCRIPT';
    // #else
    return 'CC_IS_WEAPP_SCRIPT';
    // #endif
  }
  function bump() { hits = hits + 1; }
</script>
<!-- #if web -->
<p>CC_WEB_TEMPLATE</p>
<!-- #elif weapp -->
<p>CC_WEAPP_TEMPLATE</p>
<!-- #else -->
<p>CC_OTHER_TEMPLATE</p>
<!-- #endif -->
{#ifdef flutter}
<p>CC_FLUTTER_BRACE</p>
{:elif arkts}
<p>CC_ARKTS_BRACE</p>
{:else}
<p>CC_REST_BRACE</p>
{/ifdef}
{#ifndef mini-program}
<p>CC_NOT_MINI_BRACE</p>
{/ifndef}
{#if hits > 0}
<p>CC_NORMAL_IF</p>
{:else}
<p>CC_NORMAL_ELSE</p>
{/if}
{#ifdef weapp}
{#if hits > 0}
<p>CC_WAPP_INNER_IF</p>
{:else}
<p>CC_WAPP_INNER_ELSE</p>
{/if}
{/ifdef}
<p>{ccScript()} {ccPair()} {ccNotWeapp()} {hits}</p>
<button on:click={bump}>bump</button>
`, 'utf8');

  const ALL_TOKENS = [
    'CC_WEB_SCRIPT', 'CC_WEAPP_SCRIPT', 'CC_OTHER_SCRIPT',
    'CC_WEB_TEMPLATE', 'CC_WEAPP_TEMPLATE', 'CC_OTHER_TEMPLATE',
    'CC_FLUTTER_BRACE', 'CC_ARKTS_BRACE', 'CC_REST_BRACE', 'CC_NOT_MINI_BRACE',
    'CC_JAVA_OR_PYTHON', 'CC_PAIR_ELSEWHERE', 'CC_NOT_WEAPP_SCRIPT', 'CC_IS_WEAPP_SCRIPT',
    'CC_WAPP_INNER_IF', 'CC_WAPP_INNER_ELSE',
  ];
  // An ordinary runtime `{#if}` keeps both arms on every target - the
  // conditional resolver must not eat it.
  const ALWAYS = ['CC_NORMAL_IF', 'CC_NORMAL_ELSE'];
  const EXPECTED: Record<string, string[]> = {
    web: ['CC_WEB_SCRIPT', 'CC_WEB_TEMPLATE', 'CC_REST_BRACE', 'CC_NOT_MINI_BRACE', 'CC_PAIR_ELSEWHERE', 'CC_NOT_WEAPP_SCRIPT'],
    weapp: ['CC_WEAPP_SCRIPT', 'CC_WEAPP_TEMPLATE', 'CC_REST_BRACE', 'CC_PAIR_ELSEWHERE', 'CC_IS_WEAPP_SCRIPT', 'CC_WAPP_INNER_IF', 'CC_WAPP_INNER_ELSE'],
    java: ['CC_OTHER_SCRIPT', 'CC_OTHER_TEMPLATE', 'CC_REST_BRACE', 'CC_NOT_MINI_BRACE', 'CC_JAVA_OR_PYTHON', 'CC_NOT_WEAPP_SCRIPT'],
    python: ['CC_OTHER_SCRIPT', 'CC_OTHER_TEMPLATE', 'CC_REST_BRACE', 'CC_NOT_MINI_BRACE', 'CC_JAVA_OR_PYTHON', 'CC_NOT_WEAPP_SCRIPT'],
    dotnet: ['CC_OTHER_SCRIPT', 'CC_OTHER_TEMPLATE', 'CC_REST_BRACE', 'CC_NOT_MINI_BRACE', 'CC_PAIR_ELSEWHERE', 'CC_NOT_WEAPP_SCRIPT'],
    flutter: ['CC_OTHER_SCRIPT', 'CC_OTHER_TEMPLATE', 'CC_FLUTTER_BRACE', 'CC_NOT_MINI_BRACE', 'CC_PAIR_ELSEWHERE', 'CC_NOT_WEAPP_SCRIPT'],
    arkts: ['CC_OTHER_SCRIPT', 'CC_OTHER_TEMPLATE', 'CC_ARKTS_BRACE', 'CC_NOT_MINI_BRACE', 'CC_PAIR_ELSEWHERE', 'CC_NOT_WEAPP_SCRIPT'],
  };
  const check = (label: string, body: string): void => {
    const expected = [...(EXPECTED[label] ?? []), ...ALWAYS];
    const missing = expected.filter((token) => !body.includes(token));
    assert(missing.length === 0, `${label}: kept ${missing.length ? 'nothing for ' + missing.join(', ') : 'every expected branch'}`);
    const leaked = ALL_TOKENS.filter((token) => !expected.includes(token) && body.includes(token));
    assert(leaked.length === 0, `${label}: pruned every losing branch (leaked: ${leaked.join(', ') || 'none'})`);
    assert(!body.includes('#elif') && !body.includes('{#if'), `${label}: no conditional marker survives`);
  };

  // 1. The web build (the real compiler, not the exporter).
  {
    const dist = join(scratch, 'web-dist');
    await buildProject(project, dist, { quiet: true });
    let body = '';
    for (const file of ['server.js', 'client.js']) {
      try { body += readFileSync(join(dist, file), 'utf8'); } catch { /* a mode may only ship one */ }
    }
    check('web', body);
  }

  // 2. Six export targets, each through its own emitter.
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  for (const target of ['weapp', 'java', 'dotnet', 'python', 'arkts', 'flutter'] as const) {
    const result = await exportProject(target, project, { apiBase: 'x', outRoot: join(scratch, `export-${target}`) });
    const body = walk(result.outDir).map((file) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } }).join('\n');
    check(target, body);
  }
} finally {
  cleanupTmp(scratch);
}

console.log(`\nall ${checks} conditional-compilation checks passed`);
