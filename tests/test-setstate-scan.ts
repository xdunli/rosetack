/**
 * The `$setState(name, value)` rewrite scans balanced delimiters.
 *
 * The rewrite used to be a regex - `\$setState\(([^,]+),\s*([^)]+)\)` - that
 * knew nothing about quoting or nesting: a `)` inside a string or a nested
 * call ended the match early and the rest of the expression was dropped from
 * the emitted setter call. Each case below compiles a page and asserts the
 * rewritten handler still carries the WHOLE expression.
 *
 * Run: npx tsx tests/test-setstate-scan.ts
 */
import { compileComponent } from '../src/compiler/index.js';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

const root = mkdtempSync(join(tmpdir(), 'rosetack-setstate-'));
let seq = 0;
async function compile(script: string, template = ''): Promise<string> {
  const file = join(root, `p${seq++}.rose`);
  writeFileSync(file, `<script>\n${script}\n</script>\n${template}\n<p>hi</p>\n`);
  const out = await compileComponent(file, '', 'setstate');
  return `${out.ssr}\n${out.client}`;
}

try {
  // a) a `)` inside a string is data, not the end of the call
  {
    const out = await compile(`
let label = $state('x');
function set() { $setState('label', 'a)b' + label()); }
`);
    assert(out.includes(`setLabel('a)b' + label())`), "a) a ')' inside a string stays in the expression");
    assert(!out.includes(`setLabel('a)b') + label())`) || out.includes(`setLabel('a)b' + label())`), 'a) the rewrite did not split at the string');
  }

  // b) nested calls, arrays and objects: only the call's own ')' closes it
  {
    const out = await compile(`
let items = $state([]);
function add() { $setState('items', [...items(), { id: items().length, tags: f('a', 'b') }]); }
`);
    assert(
      out.includes(`setItems([...items(), { id: items().length, tags: f('a', 'b') }])`),
      'b) a nested call/object/array keeps its closing parens',
    );
  }

  // c) a `)` inside a comment is not a delimiter either
  {
    const out = await compile(`
let n = $state(0);
function bump() { $setState('n', /* keep ) this */ n() + 1); }
`);
    assert(out.includes(`setN(/* keep ) this */ n() + 1)`), 'c) a comment holding a paren does not cut the expression');
  }

  // d) the plain form keeps working, and the call after it is rewritten too
  {
    const out = await compile(`
let n = $state(0);
function bump() { $setState('n', n() + 1); }
`);
    assert(out.includes('setN(n() + 1)'), 'd) the plain $setState call rewrites as before');

    const two = await compile(`
let a = $state(0);
let b = $state(0);
function both() { $setState('a', a() + 1); $setState('b', 'x)y'); }
`);
    assert(two.includes('setA(a() + 1)') && two.includes(`setB('x)y')`), 'd) every call in the script is rewritten');
  }

  // template handler: same scanner on the inline handler source
  {
    const out = await compile(
      `let mode = $state('grid');`,
      `<button on:click={() => $setState('mode', 'a)b')}>grid</button>`,
    );
    assert(out.includes(`setMode('a)b')`), 'template: a string holding a paren stays whole');
  }

  console.log(`\n${checks} checks passed`);
} finally {
  cleanupTmp(root, 'rosetack-setstate');
}
