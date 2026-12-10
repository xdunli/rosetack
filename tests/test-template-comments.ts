/**
 * Template expressions and block heads match braces comment- and literal-aware.
 *
 * The brace scan used to stop at the first `}` that balanced, even when it sat
 * inside a JS block comment: `{#key show /* } (comment) ? 'a' : 'b'}` emitted
 * `eachMark(__c, () => ([show() /*]), __b0_0)` - invalid code, because the
 * comment opened in the expression was never closed and swallowed the rest of
 * the line. The same scan must skip quoted strings, template literals (their
 * ${} holes included), comments and regex literals.
 *
 * Run: npx tsx tests/test-template-comments.ts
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

const root = mkdtempSync(join(tmpdir(), 'rosetack-template-comments-'));
let seq = 0;
async function compile(template: string, script = ''): Promise<string> {
  const file = join(root, `p${seq++}.rose`);
  writeFileSync(file, `<script>\n${script}\n</script>\n${template}\n`);
  const out = await compileComponent(file, '', 'template-comments');
  return `${out.ssr}\n${out.client}`;
}

/** true when `code` holds a block comment that never closes */
function hasUnclosedBlockComment(code: string): boolean {
  // Strings first: a `/*` inside one is data, not a comment opener.
  const bare = code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  let i = 0;
  while ((i = bare.indexOf('/*', i)) !== -1) {
    const close = bare.indexOf('*/', i + 2);
    if (close === -1) return true;
    i = close + 2;
  }
  return false;
}

try {
  // a) {#key ...}: a `}` inside a block comment must not end the head
  {
    const out = await compile(`{#key show /* } */ ? 'a' : 'b'}<p>k</p>{/key}`, `let show = $state(true);`);
    assert(out.includes(`? 'a' : 'b'`), "a) {#key} keeps the expression after a comment holding '}'");
    assert(out.includes('eachMark('), 'a) {#key} still expands to a keyed each');
    assert(!out.includes('/*'), 'a) the key head is emitted whole, with no dangling comment');
    assert(!hasUnclosedBlockComment(out), 'a) no unterminated block comment in the output');
    assert(out.includes('<p>k</p>'), 'a) the key body still compiles');
  }

  // b) {#if ...}
  {
    const out = await compile(`{#if show /* } */ ? 1 : 2}<p>a</p>{/if}`, `let show = $state(true);`);
    assert(out.includes('ifMark('), 'b) {#if} still compiles to ifMark');
    assert(out.includes(`? 1 : 2`), "b) {#if} keeps the expression after a comment holding '}'");
    assert(!hasUnclosedBlockComment(out), 'b) no unterminated block comment in the output');
  }

  // c) {#each ...} with a trailing comment in the head
  {
    const out = await compile(`{#each [1,2] as n /* } */}<p>{n}</p>{/each}`);
    assert(out.includes('eachMark('), 'c) {#each} compiles to eachMark');
    assert(out.includes('[1,2]'), 'c) the each source survives a trailing comment');
    assert(!hasUnclosedBlockComment(out), 'c) no unterminated block comment in the output');
  }

  // d) `}` inside a string or a template literal is data, not a delimiter
  {
    const quoted = await compile(`<p>{show ? '}' : "}"} after</p>`, `let show = $state(true);`);
    assert(quoted.includes('after'), 'd) a } inside quotes does not end the expression');
    assert(!hasUnclosedBlockComment(quoted), 'd) no unterminated block comment for the quoted case');

    const tpl = await compile("<p>{`a${show ? '}' : ''}b`} after</p>", `let show = $state(true);`);
    assert(tpl.includes('after'), 'd) a } inside a template literal (with ${} nesting) does not end the expression');
    assert(!hasUnclosedBlockComment(tpl), 'd) no unterminated block comment for the template case');
  }

  // e) a regex literal holding `}` does not end a block head
  {
    const out = await compile(`{#if /}/.test(name)}<p>r</p>{/if}`, `let name = $state('a');`);
    assert(out.includes(`/}/.test(`), "e) a regex literal holding '}' stays inside the {#if} head");
    assert(out.includes('<p>r</p>'), 'e) the if body still compiles');
  }

  console.log(`\n${checks} checks passed`);
} finally {
  cleanupTmp(root, 'rosetack-template-comments');
}
