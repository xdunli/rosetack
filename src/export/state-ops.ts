/**
 * state-ops.ts - the handler-body rewrites every target needs but no target
 * should re-implement.
 *
 * Two JS constructs show up constantly in handlers and have no single-symbol
 * translation: a state write whose value is an array literal with a spread
 * (`[...items(), x]`), and `throw new Error(x)`. Left alone they leak raw JS
 * into generated source - four targets used to emit `[...list, x]` into
 * languages where that is a syntax error, so the exported app did not even
 * compile. Both are rewritten here into a shape each target spells in its own
 * idiom through a callback.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { scanContentDir } from '../cli/content.js';
import { matchArrow } from './expr-ir.js';

/**
 * Rewrite JS `a ?? b` into the target's spelling of "a if it is not null".
 *
 * Swift, C# and Dart all have `??` natively; Kotlin (`?:`), Java (a ternary) and
 * C++ (a ternary) do not, and ArkTS rejects it outright. Both sides are captured,
 * so the target gets a complete, balanced expression rather than a fragment it
 * has to close itself. The left side is the shortest balanced run before `??`.
 */
export function rewriteNullish(code: string, spell: (left: string, right: string) => string): string {
  // The right side is the shortest operand, so a chain `a ?? b ?? c` must be rewritten one
  // link at a time: the first pass turns it into `(a ?: b) ?? c` and the second finishes …
  let out = code;
  for (let guard = 0; guard < 32; guard++) {
    let changed = false;
    let result = '';
    let i = 0;
    while (i < out.length) {
      const op = out.indexOf('??', i);
      if (op < 0) { result += out.slice(i); break; }
      // Walk back over the operand that ends at `op`.
      let j = op;
      while (j > i && /\s/.test(out[j - 1])) j--;
      let start = j;
      let depth = 0;
      while (start > i) {
        const ch = out[start - 1];
        // A subscript operand (`params["q"]`) ends with `]` — walk its balanced group the
        // same way as `)` …
        if (ch === ')' || ch === ']') depth++;
        else if (ch === '(' || ch === '[') { if (depth === 0) break; depth--; }
        else if (depth === 0 && !/[A-Za-z0-9_$.]/.test(ch)) break;
        start--;
      }
      const left = out.slice(start, j).trim();
      // Walk forward over the operand that follows `??`.
      let k = op + 2;
      while (k < out.length && /\s/.test(out[k])) k++;
      let end = k;
      if (out[k] === '(' || out[k] === '[' || out[k] === '{') {
        const close = matchDelim(out, k);
        end = close < 0 ? out.length : close + 1;
      } else if (out[k] === "'" || out[k] === '"') {
        const q = out[k];
        end = k + 1;
        while (end < out.length && out[end] !== q) { if (out[end] === '\\') end++; end++; }
        end = Math.min(end + 1, out.length);
      } else {
        while (end < out.length && /[A-Za-z0-9_$.]/.test(out[end])) end++;
      }
      const right = out.slice(k, end).trim();
      if (!left || !right) { result += out.slice(i, end); i = end; continue; }
      result += out.slice(i, start) + spell(left, right);
      changed = true;
      i = end;
    }
    if (!changed) return out;
    out = result;
  }
  return out;
}

/** The index of the delimiter closing the one at `open`, or -1. */
function matchDelim(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const close = pairs[src[open]];
  if (!close) return -1;
  let depth = 0;
  let quote = '';
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === src[open]) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  return -1;
}

/**
 * The `{#defer}` blocks a page declares, with the hold each one asks for.
 *
 * `{#defer}` is a *streaming* primitive: the server flushes a placeholder and
 * the content arrives later. A client target has no stream to defer into, so the
 * content renders immediately - which is a silent semantic difference unless the
 * export says so. A target that CAN implement it (the mini program has
 * setTimeout) uses the hold; the rest warn.
 */
export function deferBlocks(nodes: Array<Record<string, any>>): Array<{ hold: number }> {
  const out: Array<{ hold: number }> = [];
  const walk = (list: Array<Record<string, any>>): void => {
    for (const n of list) {
      if (n.kind === 'block' && n.name === 'defer') {
        const hold = Number(/hold\s*=\s*(\d+)/.exec(String(n.head ?? ''))?.[1] ?? '0');
        out.push({ hold: Number.isFinite(hold) ? hold : 0 });
      }
      if (n.children) walk(n.children);
      if (n.fallback) walk(n.fallback);
      if (n.branches) for (const b of n.branches) walk(b.children ?? []);
      if (n.pending) walk(n.pending);
      if (n.then) walk(n.then);
      if (n.catch) walk(n.catch);
    }
  };
  walk(nodes);
  return out;
}

/** `throw new Error(X)` -> `roseThrow(X)`; every kit ships that helper. Any
 *  `*Error` class counts - an app's own ActionError is the common case. */
export function rewriteThrowNew(body: string): string {
  return body.replace(/\bthrow\s+new\s+(?:[A-Za-z_$][\w$]*)?Error\s*\(/g, 'roseThrow(');
}

/** A promise constructor has no native spelling. `{#await}` heads were
 *  already normalized; a `Promise.resolve(v)` sitting in a HANDLER was not, and
 *  it leaked verbatim into Dart/Kotlin/C++ - three languages with no Promise.
 *  A resolved promise is just its value, so it collapses to that value. */
export function rewritePromiseExprs(body: string): string {
  return body.replace(/\bPromise\s*\.\s*(resolve|reject)\s*\(/g, '(');
}

/** How one target spells an append/prepend of one item onto a list state. */
export type SpreadSpell = (kind: 'append' | 'prepend', key: string, list: string, item: string) => string;

/** The matching `)` for the `(` at `open`, or -1. */
function matchParen(src: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The text between a balanced `(`/`[`/`{` at `open` and its match, or null. */
function sliceBalanced(src: string, open: number): string | null {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const close = pairs[src[open]];
  if (!close) return null;
  let depth = 0;
  let quote = '';
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return i === open ? '' : src.slice(open + 1, i);
    }
  }
  return null;
}

/** Split on commas that are not nested inside brackets or strings. */
function splitTopLevel(src: string): string[] {  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(src.slice(start).trim());
  return out;
}

const IDENT = /[A-Za-z0-9_$]/;

/** Start index of the string literal whose closing quote sits at `close`. */
function strStart(s: string, close: number): number {
  const q = s[close];
  for (let k = close - 1; k >= 0; k--) {
    if (s[k] === '\\') { k--; continue; }
    if (s[k] === q) return k;
  }
  return 0;
}

/** Walk back over a leading identifier chain (`st.get`, `a.b`) ending at `at`. */
function chainStart(s: string, at: number): number {
  let m = at;
  for (;;) {
    while (m > 0 && IDENT.test(s[m - 1])) m--;
    if (m >= 2 && s[m - 1] === '.' && IDENT.test(s[m - 2])) { m -= 1; continue; }
    return m;
  }
}

/** Start index of the receiver expression that ends at the end of `s`, or -1.
 * The receiver is a balanced call/index (`st.get('x')`, `["a","b"]`), a bare
 * identifier/member chain (`arr`, `cfg.size`) or a string literal. Strings are
 * skipped so a bracket inside a literal never miscounts the balance. */
export function receiverStart(s: string): number {
  let j = s.length;
  while (j > 0 && s[j - 1] === ' ') j--;
  if (j === 0) return -1;
  const last = s[j - 1];
  if (last === ')' || last === ']') {
    const open = last === ')' ? '(' : '[';
    let depth = 0;
    for (let k = j - 1; k >= 0; k--) {
      const c = s[k];
      if (c === '"' || c === "'") { k = strStart(s, k); continue; }
      if (c === last) depth++;
      else if (c === open) { if (--depth === 0) return chainStart(s, k); }
    }
    return -1;
  }
  if (IDENT.test(last)) return chainStart(s, j);
  // A literal receiver (`' ab '.trim()`) is a receiver too: the old fallback handed the
  // *method name* to the kit call, which produced `" ab ".roseLower(trim())` …
  if (last === '"' || last === "'" || last === '`') return chainStart(s, strStart(s, j - 1));
  return -1;
}

/**
 * `.length` has a target spelling through `spell(<receiver>)` - `len(x)` in
 * Python, `rose_count(x)` in C++. The receiver is whatever the state pass left:
 * a dict/list lookup, a kit call, a literal, or a bare identifier chain.
 * String-aware, so a `.length` inside a string literal is left alone and a
 * bracket inside a literal never miscounts. A `.length` with no recoverable
 * receiver is left verbatim so the target's own refusal can still catch it.
 */
export function rewriteLength(src: string, spell: (receiver: string) => string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = src.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      const end = src.indexOf(q, i + q.length);
      const stop = end < 0 ? src.length : end + q.length;
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (src.startsWith('.length', i) && !IDENT.test(src[i + 7] ?? '')) {
      const start = receiverStart(out);
      out = start >= 0 ? out.slice(0, start) + spell(out.slice(start)) : out + '.length';
      i += 7;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * JS `list.join(sep)` in the target's own join.
 *
 * Only Dart and ArkTS give a list a `join` method. Python puts the separator
 * FIRST (`sep.join(list)`), Java and C# take `(sep, iterable)`, and Swing, WPF,
 * Compose and Qt have nothing that joins a dynamically typed collection at all.
 * Left as written the call is a method nobody declares: some targets refuse to
 * compile, others raise when the label is read - and a Tk or Qt label swallows
 * the exception into its "failed to render" fallback, so the value simply goes
 * blank with no warning anywhere.
 *
 * Callers run this at the END of their expression pipeline, so both halves
 * arrive already translated; the callback only spells the join. A separator that
 * is missing becomes the JS default (a double-quoted comma, which every target
 * accepts), and a call with more than one argument is left verbatim so the
 * target's own refusal still fires. Receivers are found with the same balanced
 * scan `.length` uses, so `a.b().join(x)` and `list().join('|')` both work while
 * a `.join` inside a string literal is never touched.
 */
export function rewriteJoinCalls(code: string, spell: (list: string, sep: string) => string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStr(code, i);
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '.' && code.startsWith('.join(', i)) {
      const open = i + '.join'.length;
      const close = matchParen(code, open);
      const args = close < 0 ? null : splitTopLevel(code.slice(open + 1, close));
      const start = close === null ? -1 : receiverStart(out);
      if (close !== null && args && args.length <= 1 && start >= 0) {
        out = out.slice(0, start) + spell(out.slice(start), (args[0] ?? '').trim() || '","');
        i = close + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * The string methods every web page writes, in the names JavaScript gives them.
 *
 * `.trim()` looks harmless - it is the one method most of these languages also
 * have - but the family around it is not portable at all: C# has `Trim`/`ToLower`
 * /`Contains` and no `charAt`; Dart and Kotlin have `contains` and no `includes`
 * (Kotlin also spells the case flips `lowercase`/`uppercase`); Python has
 * `strip`/`lower`/`startswith` and no `includes`; and C++'s `std::string` has
 * none of them. Left untranslated the exported app does not compile (C++/Swift/
 * C#), or the label renders its failure fallback (Dart/Kotlin runtime traps),
 * which is the same class of silent break `.join` was.
 *
 * The callback decides everything - the spelling, whether the receiver needs a
 * stringifying wrapper, and what to do in a boolean position - because only the
 * target knows whether `x` is a `String`, an `object?` or a `RoseValue`, and
 * only it knows whether `trim()` returns a string (so `if (x.trim())` is an
 * emptiness test there) while `startsWith()` already returns a bool. Return the
 * complete replacement, or `null` to leave the call exactly as it is, which is
 * what the targets that DO have the method want - and what keeps a target's own
 * refusal from being papered over.
 *
 * `boolPos` is true when the call is the whole operand of `if (`, `while (`, `!`,
 * `?`, `&&`, `||` or `return`, i.e. the places where JS truthiness, not
 * comparison, is what the page meant.
 */
export type StringMethodSpell = (
  recv: string,
  method: 'trim' | 'trimStart' | 'trimEnd' | 'toLowerCase' | 'toUpperCase' | 'startsWith' | 'endsWith' | 'includes' | 'charAt' | 'at' | 'repeat' | 'map' | 'filter' | 'reduce' | 'padStart' | 'padEnd',
  args: string[],
  boolPos: boolean,
) => string | null;

/** Does the text built so far put the operand that follows it in boolean position? */
function isBoolPosition(out: string): boolean {
  const tail = out.replace(/\s+$/, '');
  return /(?:^|[^A-Za-z0-9_$])(?:if|while)\s*\($|[!?:]$|&&$|\|\|$|return$/.test(tail);
}

export function rewriteStringMethods(code: string, spell: StringMethodSpell): string {
  const METHODS = ['trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'startsWith', 'endsWith', 'includes', 'charAt', 'at', 'repeat', 'map', 'filter', 'reduce'] as const;
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStr(code, i);
      out += code.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '.') {
      const name = METHODS.find((m) => code.startsWith(`.${m}(`, i));
      if (name) {
        const open = i + name.length + 1;
        let close = matchParen(code, open);
        // An arrow's param parens double as the call's first paren: `xs.map((r) => r.id)`
        // closes after `r` for a depth scan …
        for (let guard = 0; guard < 8; guard++) {
          if (/=>/.test(code.slice(open + 1, close)) || !/^\s*=>/.test(code.slice(close + 1))) break;
          let d = 0;
          let next = -1;
          for (let k = close + 1; k < code.length; k++) {
            if (code[k] === '(') d++;
            else if (code[k] === ')') { d--; if (d === 0) { next = k; break; } }
          }
          if (next < 0) break;
          close = next;
        }
        const inner = close < 0 ? null : sliceBalanced(code, open);
        const start = close === null ? -1 : receiverStart(out);
        if (inner !== null && start >= 0) {
          // Arguments are already through the target's other passes, but a nested `.trim()`
          // inside them has not been seen by this scan …
          const args = splitTopLevel(inner).map((a) => rewriteStringMethods(a, spell));
          const recv = out.slice(start);
          const replacement = spell(recv, name, args, isBoolPosition(out));
          out = replacement === null ? out + code.slice(i, close + 1) : out.slice(0, start) + replacement;
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** End index (exclusive) of the string/backtick literal starting at `i`. */
function skipStr(s: string, i: number): number {
  const q = s[i];
  let j = i + 1;
  while (j < s.length && s[j] !== q) { if (s[j] === '\\') j++; j++; }
  return Math.min(j + 1, s.length);
}

/** Does `s` contain one of `chars` at bracket-depth 0 (a real top-level hit)? */
function hasTopLevel(s: string, chars: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') { if (depth === 0 && chars.includes(ch)) return true; i = skipStr(s, i) - 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && chars.includes(ch)) return true;
  }
  return false;
}

/** Does `s` contain one of `chars` at depth 0, or inside a group opened but
 *  never closed within `s` (a comprehension body after the clause cut - its
 *  brackets close in the clause the caller kept)? A closed group counts
 *  normally: quotes inside it are nested, not top-level. */
function hasTopLevelOpen(s: string, chars: string): boolean {
  let depth = 0;
  let quote = '';
  let unclosed = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { if ((depth === 0 || unclosed) && chars.includes(ch)) return true; quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; if (depth > 0 && !balancedAt(s, i)) unclosed = true; }
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && chars.includes(ch)) return true;
  }
  return false;
}

/** Whether the bracket at `open` closes within `s` (string-aware). */
function balancedAt(s: string, open: number): boolean {
  return matchParen(s, open) >= 0;
}

function isStringLiteral(t: string): boolean {
  return /^(['"`])[^'"`]*\1$/.test(t.trim());
}

/** Recurse the coercion into every bracketed group of `src` (top level is the caller's). */
function coerceInside(src: string, wrap: (e: string) => string): string {
  const close: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') { const e = skipStr(src, i); out += src.slice(i, e); i = e; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      const end = matchParen(src, i);
      if (end < 0) { out += src.slice(i); break; }
      out += ch + coerceStringConcat(src.slice(i + 1, end), wrap) + close[ch];
      i = end + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * The same recursion for a text whose outer bracket is deliberately not closed
 * in it - the body of a comprehension after 's clause cut. `coerceInside`
 * needs a balanced group; here the group closes in the clause the caller kept,
 * so an unclosed opener recurses into the REST of the text instead of failing.
 */
function coerceBelow(src: string, wrap: (e: string) => string): string {
  const close: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') { const e = skipStr(src, i); out += src.slice(i, e); i = e; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      const end = matchParen(src, i);
      if (end < 0) {
        out += ch + coerceStringConcat(src.slice(i + 1), wrap);
        return out;
      }
      out += ch + coerceStringConcat(src.slice(i + 1, end), wrap) + close[ch];
      i = end + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Whether the `?`/`:` of a ternary sit at bracket-depth 0 in `src` (outside
 * strings). the top-level split below treats a `?`-chain as plain
 * operands, so `user() ? 'Hello, ' + user().name + ' - x' : 'y'` wrapped only
 * the then-branch's pieces and left the `:` dangling - a SyntaxError in every
 * bracketed target. A chain with a top-level ternary is coerced per ARM
 * instead of per operand. A lone top-level `:` is an object entry, not a
 * ternary - the dict-value recursion (`'items': [...]`) must not stop there.
 */
function hasTopLevelTernary(src: string): boolean {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '?') return true;
  }
  return false;
}

/**
 * Coerce a chain whose top level carries a ternary: split at the top-level
 * `?` and its matching `:` (both may be nested - a nested ternary recurses),
 * coerce each arm as its own expression, and reassemble. Per arm the same
 * "wrap the non-literal operand" rule as the plain chain applies, so the
 * `? :` pairing survives intact -
 * `user() ? 'Hello, ' + wrap(user().name) + ' - x' : 'y'`.
 */
function coerceTernaryChain(src: string, wrap: (expr: string) => string): string {
  let depth = 0;
  let quote = '';
  let q = -1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '?') { q = i; break; }
  }
  if (q < 0) return src;
  // Only the TAIL of the condition is trimmed. The head may be the space that follows an
  // opening brace - Swift's own closure `roseMapIdx(groups) { g, i in ...
  const cond = src.slice(0, q).trimEnd();
  const rest = src.slice(q + 1);
  // The arm's `:` is the first one at depth 0 that no nested `?` is waiting on.
  depth = 0;
  quote = '';
  let nested = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '?') nested++;
    else if (depth === 0 && ch === ':') {
      if (nested === 0) {
        // The then arm is trimmed on both ends: the template supplies the space around `?`
        // and `:`, and a trailing space would double up (`this.name : 'stranger'`).
        const then = rest.slice(0, i).trim();
        const els = rest.slice(i + 1).trim();
        return `${coerceStringConcat(cond, wrap)} ? ${coerceStringConcat(then, wrap)} : ${els ? coerceTernaryChain(els, wrap) : els}`;
      }
      nested--;
    }
  }
  return src;
}

/**
 * String-concat coercion that never touches an assignment's LEFT side.
 *
 * `coerceStringConcat` walks a line as one expression, which is right for a
 * template value and wrong for a statement: `const label = 'x' + text()`
 * reached it as `label = "x" + text()` and came back as
 * `str(label = "x") + str(st.get('text')` - the `=` was inside an operand, the
 * `str(` wrapper swallowed the assignment, and the closing paren vanished. That
 * is not a bad value, it is a page that does not parse.
 *
 * So a statement whose top level has a single `=` is split there exactly once:
 * the `name = ` prefix is emitted verbatim, the right-hand side goes through the
 * shared pass (which is what makes `'Item ' + n + 1` coerce correctly). A line
 * with no top-level `=` - a bare call, a `return`, an augmented `+=` (not an
 * assignment we may split) - goes through unchanged.
 *
 * The statement's own `;` is held back for the same reason: an operand is cut at
 * a top-level `+`, so the last one would carry the terminator into the wrapper -
 * `tag = "n=" + n();` came out as `tag = "n=" + String(describing: n;)`, which
 * does not compile.
 */
export function coerceStringConcatInAssignments(src: string, wrap: (e: string) => string): string {
  return src.split('\n').map((raw) => {
    const tail = raw.match(/[\s;]+$/)?.[0] ?? '';
    const line = tail.includes(';') ? raw.slice(0, raw.length - tail.length) : raw;
    const semi = tail.includes(';') ? ';' : '';
    const indent = (line.match(/^\s*/) ?? [''])[0];
    let stmt = line.slice(indent.length);
    // `return a + b` is a STATEMENT with an expression behind it. Without the strip, the
    // prefix became the first operand: `str(return "x")` …
    let prefix = '';
    const rm = /^(return\s+)([\s\S]+)$/.exec(stmt);
    if (rm) {
      prefix = rm[1];
      stmt = rm[2];
    }
    const eq = topLevelAssign(stmt);
    if (eq < 0) return indent + prefix + coerceStringConcat(stmt, wrap) + semi;
    const rhs = stmt.slice(eq + 1);
    const lead = rhs.match(/^\s*/)?.[0] ?? '';
    return indent + prefix + stmt.slice(0, eq + 1) + lead + coerceStringConcat(rhs.slice(lead.length), wrap) + semi;
  }).join('\n');
}

/** Index of a single top-level `=` that is a plain assignment, or -1.
 *  `==`, `!=`, `<=`, `>=`, `+=`, `-=`, `=>` and a `=` inside brackets or a
 *  string are NOT assignment operators, so they never split a line. */
export function topLevelAssign(src: string): number {
  let depth = 0;
  let quote = '';
  let found = -1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (c !== '=' || depth !== 0) continue;
    const prev = src[i - 1] ?? '';
    const next = src[i + 1] ?? '';
    if (next === '=' || next === '>') { i++; continue; }
    if ('=!<>+-*/%&|^'.includes(prev)) continue;
    // A second top-level `=` means this is not a plain `name = expr` statement.
    if (found >= 0) return -1;
    found = i;
  }
  return found;
}

/** One assignment operator a write can carry. `++`/`--` are writes too. */
export type WriteOp =
  | '=' | '+=' | '-=' | '*=' | '/=' | '%=' | '**='
  | '<<=' | '>>=' | '>>>=' | '&=' | '|=' | '^='
  | '||=' | '&&=' | '??=' | '++' | '--';

/** One write found by the shared scanner: the whole span is
 *  `[start, end)`, the left value `[lhsStart, lhsEnd)`, the operator
 *  `[opStart, opEnd)` and the value `[rhsStart, rhsEnd)` (empty for ++/--). */
export type WriteInfo = {
  lhs: string;
  op: WriteOp;
  rhs: string;
  /** prefix/postfix for ++/--, null for an assignment. */
  fix: 'prefix' | 'postfix' | null;
  start: number;
  end: number;
  lhsStart: number;
  lhsEnd: number;
  opStart: number;
  opEnd: number;
  rhsStart: number;
  rhsEnd: number;
  /** The write sits inside a destructuring pattern or a parameter default -
   *  it binds a name, it does not write a state slot. */
  inPattern: boolean;
  /** The left value is a declaration's binding (`let n = 0`), not a write. */
  declaration: boolean;
  /** The write's value is discarded (`n = 1;`, a block tail): a setter can
   *  replace it whole. False for a write nested in an expression, whose value
   *  the surrounding code still uses. */
  statement: boolean;
  /** The write sits where a BOOLEAN is wanted (`x && (n = 1)`, `if (n = 1)`):
   *  a value-returning setter also needs the target's truth conversion. */
  boolPosition: boolean;
};

const IDENT_CH = /[A-Za-z0-9_$]/;

/** End index (exclusive) of the quoted literal starting at `i`; a backtick
 *  literal keeps its `${...}` substitutions as text (the export passes that
 *  need them run before this scanner). */
function skipQuoted(src: string, i: number): number {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === '\\') { j += 2; continue; }
    if (q === '`' && src[j] === '$' && src[j + 1] === '{') {
      let depth = 1;
      j += 2;
      while (j < src.length && depth > 0) {
        if (src[j] === "'" || src[j] === '"' || src[j] === '`') { j = skipQuoted(src, j); continue; }
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        j++;
      }
      continue;
    }
    if (src[j] === q) return j + 1;
    j++;
  }
  return src.length;
}

/** Does the `/` at `i` start a regex literal rather than a division? */
function regexStart(src: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return true;
  const prev = src[j];
  if ('(,=:[!&|?{};+-*%~^<>'.includes(prev)) return true;
  const word = /([A-Za-z_$][\w$]*)$/.exec(src.slice(0, j + 1));
  return !!word && /^(?:return|typeof|case|in|of|delete|void|instanceof|new)$/.test(word[1]);
}

/** End index (exclusive) of the regex literal starting at `i`. */
function skipRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      j++;
      while (j < src.length && /[a-z]/.test(src[j])) j++;
      return j;
    } else if (ch === '\n') return j;
    j++;
  }
  return src.length;
}

/** The matching bracket index for every balanced pair in `code`, in one
 *  string/comment/regex aware pass. */
function bracketPairs(code: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: Array<{ ch: string; at: number }> = [];
  const opens = '([{';
  const closes = ')]}';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(code, i); continue; }
    if (ch === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i); i = e < 0 ? code.length : e; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 2; continue; }
    if (ch === '/' && regexStart(code, i)) { i = skipRegex(code, i); continue; }
    if (opens.includes(ch)) stack.push({ ch, at: i });
    else if (closes.includes(ch)) {
      const want = opens[closes.indexOf(ch)];
      const top = stack.pop();
      if (top && top.ch === want) pairs.set(top.at, i);
    }
    i++;
  }
  return pairs;
}

/** Is the token before `at` (ignoring spaces) one of `words`? */
function wordBefore(code: string, at: number, words: RegExp): boolean {
  return words.test(code.slice(0, at));
}

/** The start of the postfix expression ending just before `at`. Spaces are
 *  skipped only before the operand and around a `.` link: a space between two
 *  tokens is where a statement head (`if (x) n = 1`) ends and the left value
 *  begins. */
function lhsStart(code: string, at: number, rev: Map<number, number>): number {
  let j = at;
  const skip = (): void => { while (j > 0 && /[ \t]/.test(code[j - 1])) j--; };
  skip();
  for (;;) {
    if (j <= 0) break;
    const prev = code[j - 1];
    if (prev === ')' || prev === ']' || prev === '}') {
      const open = rev.get(j - 1);
      if (open === undefined) break;
      j = open;
      continue;
    }
    if (IDENT_CH.test(prev)) {
      while (j > 0 && IDENT_CH.test(code[j - 1])) j--;
      continue;
    }
    if (prev === '.') { j--; skip(); continue; }
    if (prev === '?' && code[j] === '.') { j--; skip(); continue; }
    break;
  }
  return j;
}

/** The end of the postfix expression starting at `at`. */
function postfixEnd(code: string, at: number, pairs: Map<number, number>): number {
  let j = at;
  while (j < code.length && /[ \t]/.test(code[j])) j++;
  if (j >= code.length) return j;
  if (code[j] === '(' || code[j] === '[') {
    const close = pairs.get(j);
    if (close === undefined) return j;
    j = close + 1;
  } else if (IDENT_CH.test(code[j])) {
    while (j < code.length && IDENT_CH.test(code[j])) j++;
  } else {
    return j;
  }
  for (;;) {
    if (code[j] === '.') {
      let k = j + 1;
      while (k < code.length && /[ \t]/.test(code[k])) k++;
      if (!IDENT_CH.test(code[k] ?? '')) return j;
      j = k;
      while (j < code.length && IDENT_CH.test(code[j])) j++;
      continue;
    }
    if (code[j] === '?' && code[j + 1] === '.') {
      let k = j + 2;
      while (k < code.length && /[ \t]/.test(code[k])) k++;
      if (!IDENT_CH.test(code[k] ?? '')) return j;
      j = k;
      while (j < code.length && IDENT_CH.test(code[j])) j++;
      continue;
    }
    if (code[j] === '(' || code[j] === '[') {
      const close = pairs.get(j);
      if (close === undefined) return j;
      j = close + 1;
      continue;
    }
    return j;
  }
}

/** End of the value that starts at `from`: the statement terminator, a
 *  top-level comma/colon, or the bracket that closes an enclosing group. */
function valueEnd(code: string, from: number): number {
  let depth = 0;
  let ternary = 0;
  let i = from;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(code, i); continue; }
    if (ch === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i); i = e < 0 ? code.length : e; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 2; continue; }
    if (ch === '/' && regexStart(code, i)) { i = skipRegex(code, i); continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; i++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    if (depth === 0) {
      if (ch === ';' || ch === ',') return i;
      if (ch === ':') {
        if (ternary === 0) return i;
        ternary--;
      } else if (ch === '?' && code[i + 1] !== '.' && code[i + 1] !== '?') ternary++;
      else if (ch === '\n') {
        const soFar = code.slice(from, i).replace(/\s+$/, '');
        const rest = code.slice(i).replace(/^\s+/, '');
        const continues = /[([,.<>=!&|+\-*/%?:]$/.test(soFar) || /(?:&&|\|\||=>|\.\.)$/.test(soFar) || /^[)\].,?:]/.test(rest) || /^(?:&&|\|\||\?[^?]|:|\+|-|\*|\/|%)/.test(rest);
        if (!continues) return i;
      }
    }
    i++;
  }
  return i;
}

/** The assignment operator ending at the `=` at `i`, or null. */
function assignOpAt(code: string, i: number): { op: WriteOp; start: number } | null {
  const next = code[i + 1] ?? '';
  if (next === '=' || next === '>') return null;
  const prev = code[i - 1] ?? '';
  if (prev === '=' || prev === '!') return null;
  if (prev === '<') {
    if (code[i - 2] === '<') return { op: '<<=', start: i - 2 };
    return null;
  }
  if (prev === '>') {
    if (code[i - 2] === '>' && code[i - 3] === '>') return { op: '>>>=', start: i - 3 };
    if (code[i - 2] === '>') return { op: '>>=', start: i - 2 };
    return null;
  }
  if (prev === '?') {
    if (code[i - 2] === '?') return { op: '??=', start: i - 2 };
    return { op: '=', start: i };
  }
  if (prev === '|' || prev === '&') {
    if (code[i - 2] === prev) return { op: prev === '|' ? '||=' : '&&=', start: i - 2 };
    return { op: prev === '|' ? '|=' : '&=', start: i - 1 };
  }
  if (prev === '+' || prev === '-' || prev === '*' || prev === '/' || prev === '%' || prev === '^') {
    // `x++ =` / `x-- =` is not an assignment; the ++ scan owns it.
    if ((prev === '+' || prev === '-') && code[i - 2] === prev) return null;
    if (prev === '*' && code[i - 2] === '*') return { op: '**=', start: i - 2 };
    return { op: `${prev}=` as WriteOp, start: i - 1 };
  }
  return { op: '=', start: i };
}

/** Every write in `code`, left to right. Strings, comments, regex literals and
 *  destructuring/parameter defaults are understood; `==`, `===`, `!=`, `<=`,
 *  `>=`, `=>` are not writes. */
export function scanWrites(code: string): WriteInfo[] {
  const pairs = bracketPairs(code);
  const rev = new Map<number, number>();
  for (const [open, close] of pairs) rev.set(close, open);
  const writes: WriteInfo[] = [];
  // Bracket stack entries: is this bracket a destructuring pattern or a
  // parameter list (so an `=` directly inside it binds a name)?
  const stack: Array<{ ch: string; at: number; pattern: boolean }> = [];
  const patternAt = (): boolean => stack.length > 0 && stack[stack.length - 1].pattern;
  const opensPattern = (at: number, ch: string): boolean => {
    if (ch === '{' || ch === '[') {
      if (wordBefore(code, at, /(?:^|[^\w$])(?:const|let|var)\s*$/)) return true;
      const top = stack[stack.length - 1];
      if (top && top.pattern) return true;
      // A pattern nested in an assignment: `({ a } = o)`.
      if (ch === '{' && code[at - 1] === '(') return true;
    }
    if (ch === '(') {
      const close = pairs.get(at);
      if (close !== undefined) {
        if (/^\s*=>/.test(code.slice(close + 1))) return true;
        if (/(?:^|[^\w$])function\s*[\w$]*\s*$/.test(code.slice(0, at))) return true;
      }
    }
    return false;
  };
  /** Is the left value at `at` a declaration binding rather than a write? */
  const declAt = (at: number): boolean => {
    let start = 0;
    for (let k = at - 1; k >= 0; k--) {
      if (';{}\n'.includes(code[k])) { start = k + 1; break; }
    }
    return /(?:^|[^\w$])(?:let|const|var|function|class|import|export|interface|type|enum)\s+/.test(code.slice(start, at));
  };
  const record = (w: Omit<WriteInfo, 'declaration' | 'statement' | 'boolPosition'>): void => {
    const next = code.slice(w.end).replace(/^\s+/, '')[0] ?? '';
    const head = code.slice(0, w.start).replace(/[\s(]+$/, '');
    writes.push({
      ...w,
      declaration: declAt(w.lhsEnd),
      statement: next === '' || next === ';' || next === '}' || next === '\n',
      boolPosition: /(?:&&|\|\||!)$/.test(head) || /\b(?:if|while)$/.test(head),
    });
  };
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(code, i); continue; }
    if (ch === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i); i = e < 0 ? code.length : e; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 2; continue; }
    if (ch === '/' && regexStart(code, i)) { i = skipRegex(code, i); continue; }
    if (ch === '(' || ch === '[' || ch === '{') { stack.push({ ch, at: i, pattern: opensPattern(i, ch) }); i++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { stack.pop(); i++; continue; }
    if (ch === '+' && code[i + 1] === '+' && code[i - 1] !== '+') {
      const prefix = !IDENT_CH.test(code[i - 1] ?? '') && code[i - 1] !== ')' && code[i - 1] !== ']';
      if (prefix) {
        const s = postfixEnd(code, i + 2, pairs);
        const operand = code.slice(i + 2, s).trim();
        if (operand) record({ lhs: operand, op: '++', rhs: '', fix: 'prefix', start: i, end: s, lhsStart: i + 2 + code.slice(i + 2, s).indexOf(operand), lhsEnd: s, opStart: i, opEnd: i + 2, rhsStart: s, rhsEnd: s, inPattern: patternAt() });
      } else {
        const st = lhsStart(code, i, rev);
        const operand = code.slice(st, i).trim();
        if (operand) record({ lhs: operand, op: '++', rhs: '', fix: 'postfix', start: st, end: i + 2, lhsStart: st, lhsEnd: i, opStart: i, opEnd: i + 2, rhsStart: i + 2, rhsEnd: i + 2, inPattern: patternAt() });
      }
      i += 2;
      continue;
    }
    if (ch === '-' && code[i + 1] === '-' && code[i - 1] !== '-') {
      const prefix = !IDENT_CH.test(code[i - 1] ?? '') && code[i - 1] !== ')' && code[i - 1] !== ']';
      if (prefix) {
        const s = postfixEnd(code, i + 2, pairs);
        const operand = code.slice(i + 2, s).trim();
        if (operand) record({ lhs: operand, op: '--', rhs: '', fix: 'prefix', start: i, end: s, lhsStart: i + 2 + code.slice(i + 2, s).indexOf(operand), lhsEnd: s, opStart: i, opEnd: i + 2, rhsStart: s, rhsEnd: s, inPattern: patternAt() });
      } else {
        const st = lhsStart(code, i, rev);
        const operand = code.slice(st, i).trim();
        if (operand) record({ lhs: operand, op: '--', rhs: '', fix: 'postfix', start: st, end: i + 2, lhsStart: st, lhsEnd: i, opStart: i, opEnd: i + 2, rhsStart: i + 2, rhsEnd: i + 2, inPattern: patternAt() });
      }
      i += 2;
      continue;
    }
    if (ch === '=') {
      const found = assignOpAt(code, i);
      if (!found) { i++; continue; }
      const st = lhsStart(code, found.start, rev);
      const lhs = code.slice(st, found.start).trim();
      let rhsStart = i + 1;
      while (rhsStart < code.length && /[ \t]/.test(code[rhsStart])) rhsStart++;
      let rhsEnd = valueEnd(code, rhsStart);
      while (rhsEnd > rhsStart && /[ \t]/.test(code[rhsEnd - 1])) rhsEnd--;
      const rhs = code.slice(rhsStart, rhsEnd);
      if (lhs) {
        record({
          lhs, op: found.op, rhs, fix: null,
          start: st, end: rhsEnd,
          lhsStart: st, lhsEnd: found.start,
          opStart: found.start, opEnd: i + 1,
          rhsStart, rhsEnd,
          inPattern: patternAt(),
        });
      }
      i++;
      continue;
    }
    i++;
  }
  return writes;
}

/** Rewrite writes, one at a time, through `rewrite`: it receives the scanned
 *  write and returns the replacement for the whole span, or null to keep it.
 *  Inner writes are offered before the write that contains them. */
export function rewriteWriteTargets(code: string, rewrite: (w: WriteInfo) => string | null): string {
  let out = code;
  for (let guard = 0; guard < 4096; guard++) {
    const writes = scanWrites(out);
    let changed = false;
    let lastStart = Number.POSITIVE_INFINITY;
    for (let k = writes.length - 1; k >= 0; k--) {
      const w = writes[k];
      if (w.end > lastStart) continue;
      const replacement = rewrite(w);
      if (replacement === null || replacement === out.slice(w.start, w.end)) continue;
      out = out.slice(0, w.start) + replacement + out.slice(w.end);
      changed = true;
      break;
    }
    if (!changed) return out;
  }
  return out;
}

/** What a write target becomes: `head` replaces the left value and operator,
 *  `tail` is appended after the (still untranslated) right value. A setter
 *  call that takes the value is `{ head: 'app.set("k", ', tail: ')' }`; a
 *  plain subscript is `{ head: "st['k'] = " }`. */
export type WriteProtection = { head: string; tail?: string };

/** Mask the left values of writes the target claims, run the read passes over
 *  the rest, then restore the target spellings. The returned `code` still
 *  contains the right values, so every read pass sees them as usual; the
 *  placeholder is opaque, so no pass can turn a left value into a read call. */
export function protectWriteTargets(
  code: string,
  protect: (w: WriteInfo) => WriteProtection | string | null,
): { code: string; restore: (text: string) => string } {
  const writes = scanWrites(code);
  const specs: WriteProtection[] = [];
  type Event = { at: number; removeTo: number; text: string; id: number };
  const events: Event[] = [];
  for (const w of writes) {
    const raw = protect(w);
    if (raw === null) continue;
    // A plain string is the WHOLE replacement (left value, operator and right
    // value); an object keeps the right value, which the read passes translate.
    const whole = typeof raw === 'string';
    const p: WriteProtection = whole ? { head: raw } : raw;
    const id = specs.length;
    specs.push(p);
    events.push({ at: w.start, removeTo: whole || w.fix ? w.end : w.rhsStart, text: `\u0001W${id}\u0001`, id });
    if (p.tail) events.push({ at: w.rhsEnd, removeTo: w.rhsEnd, text: `\u0001T${id}\u0001`, id });
  }
  events.sort((a, b) => a.at - b.at || b.id - a.id);
  let out = '';
  let pos = 0;
  for (const ev of events) {
    if (ev.at < pos) continue;
    out += code.slice(pos, ev.at) + ev.text;
    pos = ev.removeTo;
  }
  out += code.slice(pos);
  const restore = (text: string): string =>
    text.replace(/\u0001([WT])(\d+)\u0001/g, (_m, kind: string, n: string) => {
      const spec = specs[Number(n)];
      if (!spec) return '';
      return kind === 'W' ? spec.head : (spec.tail ?? '');
    });
  return { code: out, restore };
}

/** One link after the base of a write path: `a.b` is a member, `a[0]` an
 *  index, `a(x)` a call. */
export type WritePathStep =
  | { kind: 'member'; key: string }
  | { kind: 'index'; index: string }
  | { kind: 'call'; args: string };

/** A left value split into the state base and the path walked from it:
 *  `obj()` + `.a`, `items()` + `[0]`, `st.get('s')` (base with `key`). */
export type WritePath = { base: string; key: string | null; steps: WritePathStep[] };

/** Parse the path links after a base expression, or null when the text is not
 *  a plain postfix chain. */
function parseWriteSteps(src: string): WritePathStep[] | null {
  const steps: WritePathStep[] = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /[ \t]/.test(src[i])) i++;
    if (i >= src.length) break;
    if (src.startsWith('?.', i)) i++;
    if (src[i] === '.') {
      i++;
      while (i < src.length && /[ \t]/.test(src[i])) i++;
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
      if (!m) return null;
      steps.push({ kind: 'member', key: m[0] });
      i += m[0].length;
      continue;
    }
    if (src[i] === '[') {
      const close = matchDelim(src, i);
      if (close < 0) return null;
      steps.push({ kind: 'index', index: src.slice(i + 1, close).trim() });
      i = close + 1;
      continue;
    }
    if (src[i] === '(') {
      const close = matchDelim(src, i);
      if (close < 0) return null;
      steps.push({ kind: 'call', args: src.slice(i + 1, close) });
      i = close + 1;
      continue;
    }
    return null;
  }
  return steps;
}

/** Positions inside a string/comment, so a backward scan can skip them. */
function opaqueMask(code: string): Uint8Array {
  const mask = new Uint8Array(code.length);
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipQuoted(code, i);
      for (let k = i; k < end; k++) mask[k] = 1;
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const e = code.indexOf('\n', i);
      const end = e < 0 ? code.length : e;
      for (let k = i; k < end; k++) mask[k] = 1;
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const e = code.indexOf('*/', i + 2);
      const end = e < 0 ? code.length : e + 2;
      for (let k = i; k < end; k++) mask[k] = 1;
      i = end;
      continue;
    }
    i++;
  }
  return mask;
}

/** Strip one pair of outer parentheses when they wrap the whole text. */
function unwrapParens(text: string): string {
  let t = text.trim();
  for (let guard = 0; guard < 8; guard++) {
    if (!t.startsWith('(') || !t.endsWith(')')) return t;
    if (matchDelim(t, 0) !== t.length - 1) return t;
    t = t.slice(1, -1).trim();
  }
  return t;
}

/**
 * Lower a STATEMENT-level ternary whose arms are writes into an if/else:
 * `flag ? (n = 1) : (n = 2);` -> `if (flag) { n = 1; } else { n = 2; }`.
 *
 * Imperative targets have no conditional expression whose arms are setters
 * (Java and C# reject `cond ? voidCall() : voidCall()` outright), and Python's
 * conditional expression cannot carry an assignment at all. The lowering is
 * only done when the ternary's value is discarded, the condition is a plain
 * expression (no write of its own), and both arms really write - a value
 * ternary, an argument, or an `x = flag ? ...` stays untouched.
 */
export function lowerTernaryWrites(code: string): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 256; guard++) {
    const mask = opaqueMask(out);
    const pairs = bracketPairs(out);
    const rev = new Map<number, number>();
    for (const [open, close] of pairs) rev.set(close, open);
    // The first `?` at or after `scan`.
    let q = -1;
    for (let i = scan; i < out.length; i++) {
      if (mask[i]) continue;
      if (out[i] === '?' && out[i + 1] !== '.' && out[i + 1] !== '?') { q = i; break; }
    }
    if (q < 0) return out;
    // Its matching `:` at the same bracket depth.
    let depth = 0;
    let nested = 0;
    let colon = -1;
    for (let j = q + 1; j < out.length; j++) {
      if (mask[j]) continue;
      const ch = out[j];
      if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
      if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) break; depth--; continue; }
      if (depth) continue;
      if (ch === '?' && out[j + 1] !== '.' && out[j + 1] !== '?') nested++;
      else if (ch === ':') { if (nested === 0) { colon = j; break; } nested--; }
    }
    if (colon < 0) { scan = q + 1; continue; }
    // The condition's start: walk the operand back to a statement boundary.
    let j = q;
    let boundary = '';
    let groupEnd = q;
    while (j > 0) {
      let k = j;
      while (k > 0 && /[ \t]/.test(out[k - 1])) k--;
      if (k === 0) { j = 0; break; }
      const c = out[k - 1];
      if (mask[k - 1]) { j = k - 1; continue; }
      if (c === '\n' || c === ';' || c === '{' || c === '}') { j = k; boundary = c; break; }
      if (c === ')' || c === ']') {
        const open = rev.get(k - 1);
        if (open === undefined) { j = k; boundary = c; break; }
        groupEnd = k;
        j = open;
        continue;
      }
      if (IDENT_CH.test(c)) {
        let e = k;
        while (e > 0 && IDENT_CH.test(out[e - 1])) e--;
        const word = out.slice(e, k);
        j = e;
        if (/^(?:return|throw|yield)$/.test(word)) { boundary = word; break; }
        // A control head is a statement prefix, not part of the condition.
        if (/^(?:while|if|for|switch|catch)$/.test(word)) { j = groupEnd; boundary = ';'; break; }
        continue;
      }
      if (c === '=' || c === ',' || c === '?' || c === ':' || c === '(' || c === '[') { j = k; boundary = c; break; }
      if ('!&|^~+-*/%<>.'.includes(c)) { j = k - 1; continue; }
      j = k;
      boundary = c;
      break;
    }
    if (!(j === 0 && boundary === '') && !['\n', ';', '{', '}'].includes(boundary)) { scan = q + 1; continue; }
    // The statement's end: the else arm stops at the statement terminator,
    // which the if/else replacement consumes (the arms carry their own).
    let end = valueEnd(out, colon + 1);
    const after = out.slice(end).replace(/^\s+/, '')[0] ?? '';
    if (!(after === '' || after === ';' || after === '}' || after === '\n')) { scan = q + 1; continue; }
    if (out[end] === ';') end++;
    const cond = out.slice(j, q).trim();
    const thenArm = out.slice(q + 1, colon);
    const elseArm = out.slice(colon + 1, end);
    const writes = (arm: string): boolean => scanWrites(arm).some((w) => !w.inPattern && !w.declaration);
    if (!cond || !writes(thenArm) || !writes(elseArm)) { scan = q + 1; continue; }
    if (scanWrites(cond).length) { scan = q + 1; continue; }
    const strip = (arm: string): string => unwrapParens(arm.replace(/;\s*$/, '').trim());
    const lead = out.slice(j, q).match(/^\s*/)?.[0] ?? '';
    out = out.slice(0, j) + lead + `if (${cond}) { ${strip(thenArm)}; } else { ${strip(elseArm)}; }` + out.slice(end);
    scan = 0;
  }
  return out;
}

/**
 * Lower a destructuring DECLARATION with defaults into plain declarations:
 * `const { a = 1, b: bb = 2 } = obj();` ->
 * `const a = obj().a == null ? 1 : obj().a; const bb = ...;`
 *
 * No target has an assignable spelling for a pattern default, and a naive
 * write-target pass would take `a = 1` for a write. The right value is only
 * repeated when it is side-effect free (a name, a read call or a member
 * chain); anything else is left for the target. Patterns without a default
 * keep their existing per-target handling.
 */
export function lowerDestructuringDefaults(code: string): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 128; guard++) {
    const m = /\b(const|let|var)\s*\{\s*([^{}]+?)\s*\}\s*=\s*/.exec(out.slice(scan));
    if (!m) return out;
    const at = scan + m.index;
    const rhsStart = at + m[0].length;
    const rhsEnd = valueEnd(out, rhsStart);
    const rhs = out.slice(rhsStart, rhsEnd).trim();
    const fields = splitTopLevel(m[2]);
    const repeatable = /^[A-Za-z_$][\w$]*(?:\s*\(\s*\))?(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(rhs);
    const parsed: Array<{ key: string; name: string; def: string }> = [];
    let hasDefault = false;
    for (const f of fields) {
      const part = f.trim();
      const eq = topLevelAssign(part);
      const head = eq >= 0 ? part.slice(0, eq).trim() : part;
      const def = eq >= 0 ? part.slice(eq + 1).trim() : '';
      const hm = /^([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?$/.exec(head);
      if (!hm || !def) { if (!hm) { parsed.length = 0; break; } }
      if (!hm) break;
      if (def) hasDefault = true;
      parsed.push({ key: hm[1], name: hm[2] ?? hm[1], def });
    }
    if (!repeatable || !hasDefault || !parsed.length) { scan = at + 1; continue; }
    const indent = out.slice(0, at).match(/[ \t]*$/)?.[0] ?? '';
    const semi = out[rhsEnd] === ';' ? ';' : '';
    const end = rhsEnd + semi.length;
    const lines = parsed.map((p) => (p.def
      ? `${m[1]} ${p.name} = ${rhs}.${p.key} == null ? ${p.def} : ${rhs}.${p.key};`
      : `${m[1]} ${p.name} = ${rhs}.${p.key};`));
    // Every line carries its own `;`; the statement's original one was consumed.
    out = out.slice(0, at) + lines.join('\n' + indent) + out.slice(end);
    scan = 0;
  }
  return out;
}

/** Split a left value into its state base and the path from it. The state
 *  accessors the exporters spell (`st.get('s')`, `app.v("s")`) become a base
 *  with `key`; a bare name or a read call (`n`, `n()`) keeps `key` null - the
 *  target decides whether that name is state. */
export function parseWritePath(lhs: string): WritePath | null {
  const t = lhs.trim();
  const accessor = /^(st\s*\.\s*get\s*\(\s*(['"])([\w$]+)\2\s*\)|st\s*\[\s*(['"])([\w$]+)\4\s*\]|app\s*\.\s*[vV]\s*\(\s*(['"])([\w$]+)\6\s*\))/.exec(t);
  if (accessor) {
    const key = accessor[3] ?? accessor[5] ?? accessor[7];
    const steps = parseWriteSteps(t.slice(accessor[0].length));
    return steps ? { base: accessor[0], key, steps } : null;
  }
  const m = /^([A-Za-z_$][\w$]*)\s*(\(\s*\))?/.exec(t);
  if (!m) return null;
  const steps = parseWriteSteps(t.slice(m[0].length));
  if (!steps) return null;
  return { base: m[1] + (m[2] ? '()' : ''), key: null, steps };
}


/**
 * `x?.['k']` - the optional-chain INDEX. The member-read passes spell `x.k`
 * and the subscript passes spell `x['k']`, but the `?.` in between is a chain
 * link neither owns: left alone it reaches the file as `x.["k"]` (Java,
 * Python) or `x?.["a"]` (Swift, where the dot is wrong). The receiver ends at
 * the `?` and is walked back over the same shapes - a callified state read, a
 * chain, a local - and the caller spells the null-safe read it owns. The key
 * is delivered WITHOUT its quotes.
 */
export function rewriteOptionalIndex(code: string, spell: (recv: string, key: string) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 128; guard++) {
    const at = out.indexOf('?.[', scan);
    if (at < 0) break;
    const open = at + 2;
    let depth = 0;
    let quote = '';
    let close = -1;
    for (let k = open; k < out.length; k++) {
      const c = out[k];
      if (quote) { if (c === '\\') k++; else if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { close = k; break; } }
    }
    if (close < 0) break;
    const key = out.slice(open + 1, close).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!/^([A-Za-z_$][\w$]*)$/.test(key)) { scan = close + 1; continue; }
    const recvAt = receiverStartAtDot(out, at);
    if (recvAt < 0) { scan = close + 1; continue; }
    const recv = out.slice(recvAt, at).trim();
    const spelled = spell(recv, key);
    if (spelled === null) { scan = close + 1; continue; }
    out = out.slice(0, recvAt) + spelled + out.slice(close + 1);
    scan = recvAt;
  }
  return out;
}

/**
 * `s.replace(/pat/flags, repl)` - the regex-literal replace. No native target
 * has a regex literal: the pattern arrives as a string (backslashes doubled,
 * the quote escaped) and the caller spells the call its kit owns - a global
 * pattern is `global` (every match), its absence replaces the first only. The
 * receiver may be a literal, a chain or a callified state read; a receiver the
 * scan cannot name is left alone.
 */
export function rewriteRegexReplace(code: string, spell: (recv: string, pat: string, repl: string, global: boolean) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 128; guard++) {
    const m = /\.\s*replace\s*\(\s*\//.exec(out.slice(scan));
    if (!m) break;
    const dot = scan + m.index;
    let recvAt = receiverStartAtDot(out, dot);
    if (recvAt < 0) {
      let q = dot - 1;
      while (q >= 0 && /\s/.test(out[q])) q--;
      if (q >= 0 && (out[q] === '"' || out[q] === "'" || out[q] === '`')) {
        const quote = out[q];
        let k = q - 1;
        while (k >= 0 && out[k] !== quote) { if (out[k] === '\\') k--; k--; }
        recvAt = k < 0 ? -1 : k;
      }
    }
    if (recvAt < 0) { scan = dot + 1; continue; }
    const recv = out.slice(recvAt, dot).trim();
    let i = out.indexOf('/', dot);
    if (i < 0) break;
    let pat = '';
    let j = i + 1;
    while (j < out.length) {
      if (out[j] === '\\') { pat += out[j] + out[j + 1]; j += 2; continue; }
      if (out[j] === '/') break;
      pat += out[j];
      j++;
    }
    if (j >= out.length) break;
    let flags = '';
    let k = j + 1;
    while (k < out.length && /[a-z]/.test(out[k])) { flags += out[k]; k++; }
    let e = k;
    while (e < out.length && /\s/.test(out[e])) e++;
    if (out[e] !== ',') { scan = dot + 1; continue; }
    // The replacement runs to the close paren that matches `.replace(`'s own -
    // it is the LAST argument, so a balanced scan from the comma is enough.
    const open = out.indexOf('(', dot);
    let depth = 0;
    let close = -1;
    let q2 = '';
    for (let t = open; t < out.length; t++) {
      const c = out[t];
      if (q2) { if (c === '\\') t++; else if (c === q2) q2 = ''; continue; }
      if (c === '"' || c === "'" || c === '`') { q2 = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { close = t; break; } }
    }
    if (close < 0) break;
    const repl = out.slice(e + 1, close).trim();
    const spelled = spell(recv, pat, repl, flags.includes('g'));
    if (spelled === null) { scan = close + 1; continue; }
    out = out.slice(0, recvAt) + spelled + out.slice(close + 1);
    scan = recvAt;
  }
  return out;
}

/**
 * `Object.assign(a, b)` - the two-argument map copy. No native target has it:
 * the caller spells the merge its kit owns (the arguments ride through
 * verbatim, and each target's own object-literal pass spells the `{ ... }`
 * arguments around it).
 */
export function rewriteObjectAssign(code: string, spell: (a: string, b: string) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 64; guard++) {
    const m = /\bObject\s*\.\s*assign\s*\(/.exec(out.slice(scan));
    if (!m) break;
    const open = scan + m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    let q = '';
    for (let k = open; k < out.length; k++) {
      const c = out[k];
      if (q) { if (c === '\\') k++; else if (c === q) q = ''; continue; }
      if (c === '"' || c === "'" || c === '`') { q = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { close = k; break; } }
    }
    if (close < 0) break;
    const inner = out.slice(open + 1, close);
    // One top-level comma splits the two arguments (a nested call keeps its
    // commas inside its own parens).
    let d2 = 0;
    let q2 = '';
    let comma = -1;
    for (let k = 0; k < inner.length; k++) {
      const c = inner[k];
      if (q2) { if (c === '\\') k++; else if (c === q2) q2 = ''; continue; }
      if (c === '"' || c === "'" || c === '`') { q2 = c; continue; }
      if (c === '(' || c === '[' || c === '{') d2++;
      else if (c === ')' || c === ']' || c === '}') d2--;
      else if (c === ',' && d2 === 0) { comma = k; break; }
    }
    if (comma < 0) { scan = close + 1; continue; }
    const a = inner.slice(0, comma).trim();
    const rest = inner.slice(comma + 1).trim();
    // JS Object.assign merges MANY sources; fold the rest recursively.
    const more = /^Object\s*\.\s*assign\s*\(/.test(rest);
    const spelled = more ? null : spell(a, rest);
    if (spelled === null) { scan = close + 1; continue; }
    out = out.slice(0, scan + m.index) + spelled + out.slice(close + 1);
    scan = 0;
  }
  return out;
}

/**
 * `[...new Set(xs)]` - the JS dedupe idiom. The `new` trips every target's
 * refusal before anything else runs, so the whole shape is rewritten FIRST,
 * wherever it appears: the caller spells the deduped list its kit owns (the
 * argument rides through verbatim).
 */
export function rewriteSetDedupe(code: string, spell: (list: string) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 64; guard++) {
    const m = /\.\.\.\s*new\s+Set\s*\(/.exec(out.slice(scan));
    if (!m) break;
    const open = scan + m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < out.length; k++) {
      if (out[k] === '(') depth++;
      else if (out[k] === ')') { depth--; if (depth === 0) { close = k; break; } }
    }
    if (close < 0) break;
    const list = out.slice(open + 1, close).trim();
    const spelled = spell(list);
    if (spelled === null) { scan = close + 1; continue; }
    // The spread's `[` ... the Set's `)` ... and the spread's own `]` are all
    // consumed: leaving the `]` behind would ride into the next expression.
    let start = scan + m.index;
    while (start > 0 && out[start] !== '[') start--;
    let end = close + 1;
    if (out[end] === ']') end++;
    out = out.slice(0, start) + spelled + out.slice(end);
    scan = start;
  }
  return out;
}

/**
 * `key in map` - the JS membership test over a map/object. Every target reads
 * it differently (Java `containsKey`, C# `ContainsKey`, Swift `keys.contains`,
 * Kotlin `containsKey`, Dart `containsKey`) and the raw `in` reaches every
 * file as garbage. Only a string-literal key is rewritten - the common shape -
 * and the caller spells the test it owns.
 */
export function rewriteInCheck(code: string, spell: (key: string, obj: string) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 128; guard++) {
    const m = /(['"])([^'"\\\n]+)\1\s+in\s+/.exec(out.slice(scan));
    if (!m) break;
    const key = m[2];
    const objStart = scan + m.index + m[0].length;
    // The receiver is a map-ish expression: a callified read, a chain or a local.
    const rm = /^[A-Za-z_$][\w$.]*(?:\([^()]*\))?/.exec(out.slice(objStart));
    if (!rm) { scan = objStart; continue; }
    const obj = rm[0];
    const spelled = spell(key, obj);
    if (spelled === null) { scan = objStart + obj.length; continue; }
    out = out.slice(0, scan + m.index) + spelled + out.slice(objStart + obj.length);
    scan = 0;
  }
  return out;
}

export function rewriteCollectionChain(code: string, spell: (method: string, recv: string, args: string[]) => string | null): string {
  const NAMES = ['join', 'split', 'indexOf', 'every', 'startsWith', 'endsWith', 'toUpperCase', 'toLowerCase', 'map', 'filter', 'reduce'];
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') { const end = skipStr(code, i); out += code.slice(i, end); i = end; continue; }
    const name = ch === '.' ? NAMES.find((m) => code.startsWith(`.${m}(`, i)) : undefined;
    // Skip if already translated by the dialect (RoseTheme.join(...) has .join( in it)
    if (name && out.endsWith('RoseTheme')) { out += ch; i++; continue; }
    if (name) {
      const open = i + name.length + 1;
      let close = matchParen(code, open);
      // An arrow's param parens double as the call's first paren: `xs.map((r) => r.id)`
      // closes after `r` for a depth scan …
      for (let guard = 0; guard < 8; guard++) {
        if (/=>/.test(code.slice(open + 1, close)) || !/^\s*=>/.test(code.slice(close + 1))) break;
        const next = (() => {
          let d = 0;
          for (let k = close + 1; k < code.length; k++) {
            if (code[k] === '(') d++;
            else if (code[k] === ')') { d--; if (d === 0) return k; }
          }
          return -1;
        })();
        if (next < 0) break;
        close = next;
      }
      // The receiver is spelled in OUT (the text emitted so far), and it is a whole chain:
      // `RoseTheme.filterList(app.v("items"), x -> ...)` …
      const recvStart = close < 0 ? -1 : receiverStartAtDot(code, i);
      if (close >= 0 && recvStart >= 0) {
        // The receiver comes from OUT (the text emitted so far): a chained call (map ->
        // reduce) has its inner link ALREADY converted in out …
        const recvStartOut = out.length - (i - recvStart);
        const recv = out.slice(recvStartOut);
        const args = splitTopLevel(code.slice(open + 1, close));
        const spelled = spell(name, recv, args);
        if (spelled !== null) {
          out = out.slice(0, recvStartOut) + spelled;
          // Keep code and out in sync: the NEXT call in the chain (reduce)
          // walks code for its receiver, which must read the CONVERTED text.
          code = code.slice(0, recvStart) + spelled + code.slice(close + 1);
          i = recvStart + spelled.length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}
/**
 * `const name = (params) => body` inside a handler body: a LOCAL lambda. The
 * declaration and the call sites spell differently per target - python and
 * swift keep the call sites (`f(x)` works on a lambda/closure), java and C#
 * need them rewritten (`f.apply(x)` / `f.Invoke(x)`). `spell` receives the
 * declaration pieces and the CALL SITES as balanced spans, keyed by the call
 * offset in the ORIGINAL text, so a target that rewrites calls can find them
 * after the declaration splice shifted everything.
 */
export function rewriteLocalArrow(
  code: string,
  spell: (name: string, params: string[], body: string, callSites: Array<{ start: number; text: string }>) => string | [string, string] | null,
): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 32; guard++) {
    const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(/.exec(out.slice(scan));
    if (!m) break;
    const declStart = scan + m.index;
    const open = declStart + m[0].length - 1;
    // The params parens: balanced from `open`.
    let depth = 0;
    let paramsClose = -1;
    for (let k = open; k < out.length; k++) {
      if (out[k] === '(') depth++;
      else if (out[k] === ')') { depth--; if (depth === 0) { paramsClose = k; break; } }
    }
    if (paramsClose < 0) break;
    // The `=>` must follow (this is an arrow, not a parenthesized expression).
    let at = paramsClose + 1;
    while (at < out.length && /\s/.test(out[at])) at++;
    if (out.slice(at, at + 2) !== '=>') { scan = paramsClose + 1; continue; }
    const arrowAt = at;
    // The declaration ends at the statement's `;` (balanced, strings aware). The slice is
    // bounded at that `;` BEFORE matchArrow runs …
    let end = arrowAt + 2;
    let d2 = 0;
    let q2 = '';
    while (end < out.length) {
      const c = out[end];
      if (q2) { if (c === '\\') end++; else if (c === q2) q2 = ''; }
      else if (c === '"' || c === "'" || c === '`') q2 = c;
      else if (c === '(' || c === '[' || c === '{') d2++;
      else if (c === ')' || c === ']' || c === '}') { if (d2 === 0) break; d2--; }
      else if (c === ';' && d2 === 0) break;
      end++;
    }
    if (out[end] === ';') end++;
    // The body slice stops before the statement `;` the splice consumed.
    const bodyBound = out[end - 1] === ';' ? end - 1 : end;
    const arrow = matchArrow(out.slice(open, bodyBound));
    if (!arrow || arrow.params.length === 0) { scan = paramsClose + 1; continue; }
    // The call sites: every `name(` inside the SAME handler body, outside the declaration
    // span.
    const params = arrow.params;
    const bodyText = arrow.body.trim();
    const spelled = spell(m[1], params, bodyText, []);
    if (spelled === null) { scan = end; continue; }
    const [text, safe] = Array.isArray(spelled) ? spelled : [spelled, m[1]];
    out = out.slice(0, declStart) + text + out.slice(end);
    // A target that renamed the arrow (a reserved word) renames its call
    // sites too - bare calls only, member reads keep their own name.
    if (safe !== m[1]) out = out.replace(new RegExp(`(?<![\\w$.])${m[1]}\\s*\\(`, 'g'), `${safe}(`);
    scan = 0;
  }
  return out;
}

/**
 * The arrow's parameter list and body, target-ready: a reserved-word param
 * gains a `_` suffix (its body reads follow), and a parameter read that is an
 * operand of unambiguous arithmetic or a comparison is wrapped (an Object
 * parameter cannot take `*` directly). `+` stays bare - String concat
 * compiles, numeric `+` would need real type inference; upgrade when a page
 * trips it.
 */
export function spellArrowParams(params: string[], body: string, reserved: RegExp, wrap: (p: string) => string, wrapStr?: (p: string) => string): { names: string[]; body: string } {
  const names = params.map((p) => (reserved.test(p) ? `${p}_` : p));
  let b = body;
  params.forEach((p, i) => { if (names[i] !== p) b = b.replace(new RegExp(`(?<![\\w$.])${p}\\b`, 'g'), names[i]); });
  // A `+` whose other side is a literal settles the ambiguity: a string literal makes the
  // chain concat …
  if (wrapStr) {
    for (const n of names) {
      b = b.replace(new RegExp(`(?<![\\w$.])${n}\\b(?=\\s*\\+\\s*['"])`, 'g'), wrapStr(n))
        .replace(new RegExp(`(['"])\\s*\\+\\s*(?<![\\w$.])${n}\\b`, 'g'), `$1 + ${wrapStr(n)}`)
        .replace(new RegExp(`(?<![\\w$.])${n}\\b(?=\\s*\\+\\s*-?\\d)`, 'g'), wrap(n))
        .replace(new RegExp(`((?<![\\w.])-?\\d+)\\s*\\+\\s*(?<![\\w$.])${n}\\b`, 'g'), `$1 + ${wrap(n)}`);
    }
  }
  if (/[*%<>\/-]/.test(b)) {
    for (const n of names) {
      b = b.replace(new RegExp(`(?<![\\w$.])${n}\\b(?=\\s*[*%<>\\/-])`, 'g'), wrap(n))
        .replace(new RegExp(`(?<=[*%<>\\/-]\\s*)(?<![\\w$.])${n}\\b`, 'g'), wrap(n));
    }
  }
  return { names, body: b };
}

/**
 * esbuild (target es2020) lowers `x ||= y` to `x || (x = y)` before any
 * emitter pass runs. The shape is JS-correct and no target accepts it: the
 * left is a state READ, and `(x = y)` assigns to it. The caller spells the
 * whole statement from its parts - the read (identical on both sides), the
 * operator, and the right-hand side - or returns null to leave this one as-is.
 * The scan is statement-shaped: the operand starts after the nearest `;`, `{`,
 * `}` or newline, and the parenthesized assignment must re-state that operand.
 */
export function rewriteLoweredLogicalAssign(code: string, spell: (read: string, op: '||' | '&&' | '??', rhs: string, indent: string) => string | null): string {
  let out = code;
  let scan = 0;
  for (let guard = 0; guard < 256; guard++) {
    const m = /\s*(\|\||&&|\?\?)\s*\(/.exec(out.slice(scan));
    if (!m) break;
    const op = m[1] as '||' | '&&' | '??';
    const opAt = scan + m.index + m[0].indexOf(op);
    let s = opAt - 1;
    while (s >= 0 && !';{}'.includes(out[s]) && out[s] !== '\n') s--;
    s++;
    const read = out.slice(s, opAt).trim();
    const open = out.indexOf('(', opAt);
    let depth = 0;
    let close = -1;
    for (let k = open; k < out.length; k++) {
      const c = out[k];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { close = k; break; } }
    }
    if (close < 0) break;
    const inner = out.slice(open + 1, close);
    const eq = inner.indexOf('=');
    const ok = read && !/[+\-*/%,&|?:;]/.test(read) && eq > 0
      && inner.slice(0, eq).replace(/\s+/g, '') === read.replace(/\s+/g, '');
    if (!ok) { scan = open + 1; continue; }
    const rhs = inner.slice(eq + 1).trim();
    const indent = out.slice(s, opAt).match(/^\s*/)![0];
    const spelled = spell(read, op, rhs, indent);
    if (spelled === null) { scan = close + 1; continue; }
    let end = close + 1;
    if (out[end] === ';') end++;
    // A statement without `;` (Python) keeps its newline: skipping it would
    // glue the replacement to the next statement.
    while (end < out.length && (out[end] === ' ' || out[end] === '\t')) end++;
    out = out.slice(0, s) + indent + spelled + out.slice(end);
    scan = s;
  }
  return out;
}

/**
 * JS `+` concatenates the moment one operand is a string, coercing the rest;
 * several target languages raise on `"a" + 1` (Python, Dart, Swift, C++). Walk
 * every top-level `+` chain (a chain ends at a comma or a bracket) and, when a
 * top-level operand is a string literal, wrap the non-literal operands with the
 * target's own coercion `wrap`, so the exported app produces the same string the
 * web build does - `'Item ' + n + 1` -> `'Item 31'`. Everything outside a coerced
 * chain - commas, spacing, plain arithmetic, `+=`, `>=` - is preserved
 * byte-for-byte, and an operand with a top-level `:` (an object value) is left
 * alone so `{ 'k': "x" + n }` still reads as a dict/map entry.
 */
export function coerceStringConcat(src: string, wrap: (expr: string) => string): string {
  // A top-level ternary makes the whole expression one chain. The split below is blind to
  // `?`/`:` …
  const arrowAt = (() => {
    let depth = 0;
    let quote = '';
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === '=' && src[i + 1] === '>' && depth === 0) return i;
    }
    return -1;
  })();
  if (arrowAt >= 0) return src.slice(0, arrowAt + 2) + coerceStringConcat(src.slice(arrowAt + 2), wrap);
  if (hasTopLevelTernary(src)) return coerceTernaryChain(src, wrap);
  const parts: Array<{ operand: string; gap: string; kind: '+' | ',' | 'end' }> = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipStr(src, i); continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; i++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; i++; continue; }
    // A comprehension clause (`for x in y` / `if p`) inside a bracket is not part of the
    // concatenation chain …
    if (depth === 1 && /^[A-Za-z]/.test(ch) && (src.startsWith('for ', i) || src.startsWith('if ', i)) && /[\s[\]]/.test(src[i - 1] ?? '')) {
      // The space before the clause belongs to the clause, not to the body: coercing the
      // body trims it, and the list came out as `[str(t) + "!"for t in xs]`.
      const raw = src.slice(start, i);
      const tail = raw.match(/\s*$/)?.[0] ?? '';
      parts.push({ operand: coerceBelow(tail ? raw.slice(0, raw.length - tail.length) : raw, wrap) + tail, gap: '', kind: 'end' });
      start = i;
      i++;
      continue;
    }
    const isPlus = ch === '+' && src[i + 1] !== '=' && src[i - 1] !== '+' && src[i + 1] !== '+';
    if (depth === 0 && (isPlus || ch === ',')) {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j++;
      parts.push({ operand: src.slice(start, i), gap: src.slice(i, j), kind: isPlus ? '+' : ',' });
      start = j;
      i = j;
      continue;
    }
    i++;
  }
  parts.push({ operand: src.slice(start), gap: '', kind: 'end' });
  for (const p of parts) p.operand = coerceInside(p.operand, wrap);
  let out = '';
  let k = 0;
  while (k < parts.length) {
    let end = k;
    while (end < parts.length - 1 && parts[end].kind === '+') end++;
    const chain = parts.slice(k, end + 1).map((p) => p.operand);
    // A comprehension body operand carries an unclosed `[` - its quotes are "inside a
    // bracket" to hasTopLevel …
    if (chain.length > 1 && chain.some((t) => hasTopLevelOpen(t, '\'"`'))) {
      out += chain.map((t) => (isStringLiteral(t) || hasTopLevel(t, ':') ? t.trim() : wrap(t.trim()))).join(' + ');
    } else {
      for (let m = k; m <= end; m++) { out += parts[m].operand; if (m < end) out += parts[m].gap; }
    }
    if (end < parts.length - 1) out += parts[end].gap;
    k = end + 1;
  }
  return out;
}

/**
 * Rewrite `$setState('k', [...A, B])` (append) and `$setState('k', [B, ...A])`
 * (prepend) into the target's spelling. A write with any other shape is left
 * exactly as it was, so the target's own refusal still catches it.
 */
export function rewriteSpreadWrites(
  code: string,
  spell: SpreadSpell,
  autoSetter?: (setterName: string) => string | null,
): string {
  for (;;) {
    // The AUTO-SETTER form - `setItems([...items(), 'new'])` - is what real handlers write,
    // exactly like 's `.map()` gap.
    let at = -1;
    let open = -1;
    let key = '';
    let value = '';
    if (autoSetter) {
      for (const m of code.matchAll(/\b(set[A-Z][\w$]*)\s*\(/g)) {
        const k = autoSetter(m[1] as string);
        if (!k) continue;
        const o = (m.index ?? 0) + (m[0] as string).length - 1;
        const c = matchParen(code, o);
        if (c < 0) continue;
        const raw = code.slice(o + 1, c).trim();
        if (!raw.startsWith('[')) continue;
        at = m.index ?? 0;
        open = o;
        key = k;
        value = raw;
        break;
      }
    }
    if (at < 0) {
      at = code.indexOf('$setState(');
      if (at < 0) return code;
      open = at + '$setState'.length;
      const close = matchParen(code, open);
      if (close < 0) return code;
      const args = splitTopLevel(code.slice(open + 1, close));
      if (args.length < 2) return code;
      key = (/^['"]([^'"]*)['"]$/.exec(args[0]) ?? [])[1] ?? args[0];
      value = args.slice(1).join(', ').trim();
    }
    const replacement = spreadReplacement(value, key, spell);
    if (replacement === null) return code;
    // Every target that uses this pass is a semicolon-terminated language (Python does not
    // call it), so the terminator is re-appended after the replacement rather than dropped.
    const close = matchParen(code, open);
    if (close < 0) return code;
    let end = close + 1;
    if (code[end] === ';') end++;
    code = code.slice(0, at) + replacement + ';' + code.slice(end);
  }
}

/** The append/prepend spelling for one state write's value, or null. */
function spreadReplacement(value: string, key: string, spell: SpreadSpell): string | null {
  if (!(value.startsWith('[') && value.endsWith(']'))) return null;
  const parts = splitTopLevel(value.slice(1, -1));
  if (parts.length !== 2) return null;
  if (parts[0].startsWith('...') && !parts[1].startsWith('...')) {
    return spell('append', key, parts[0].slice(3).trim(), parts[1]);
  }
  if (parts[1].startsWith('...') && !parts[0].startsWith('...')) {
    return spell('prepend', key, parts[1].slice(3).trim(), parts[0]);
  }
  // `[...a, ...b]` - two spreads joined (a splice-by-range lowering, and the ordinary
  // "concat two lists").
  if (parts[0].startsWith('...') && parts[1].startsWith('...')) return null;
  return null;
}

/**
 * The web form contract, as one neutral rune. A desktop target reads the named
 * fields of the form that submitted through its input widgets, which are bound
 * to state keys named after the inputs - so `new FormData(form).get('name')`
 * becomes the same state read every other handler uses.
 */
export function rewriteFormReads(body: string): string {
  let out = body
    .replace(/new\s+FormData\s*\([^()]*\)\s*\.\s*get\s*\(\s*(['"])([^'"]*)\1\s*\)/g, (_m, _q: string, name: string) => `$formRead('${name}')`)
    .replace(/new\s+FormData\s*\([^()]*\)\s*\.\s*has\s*\(\s*(['"])([^'"]*)\1\s*\)/g, (_m, _q: string, name: string) => `$formRead('${name}') !== ''`)
    // A server action's parameter IS the FormData: `form.get('name')` is the
    // same read the widgets bind to. `store.get()` (no argument) is not.
    .replace(/\b([A-Za-z_$][\w$]*)\s*\.\s*get\s*\(\s*(['"])([^'"]*)\2\s*\)/g, (_m, _obj: string, _q: string, name: string) => `$formRead('${name}')`)
    .replace(/\b([A-Za-z_$][\w$]*)\s*\.\s*has\s*\(\s*(['"])([^'"]*)\2\s*\)/g, (_m, _obj: string, _q: string, name: string) => `$formRead('${name}') !== ''`);
  // The reads are null-safe already, so the JS `|| ''` / `?? ''` default is noise.
  out = out.replace(/\$formRead\(\s*(['"])([^'"]*)\1\s*\)\s*(?:\|\||\?\?)\s*(?:''|""|`)/g, (_m, _q: string, name: string) => `$formRead('${name}')`);
  // A submit handler's web-event bookkeeping has no desktop meaning. The script
  // is compiled before it reaches here, so the type cast is already gone.
  out = out
    .replace(/^\s*\w+\.preventDefault\s*\(\s*\)\s*;?\s*$/gm, '')
    .replace(/^\s*\w+\.reset\s*\(\s*\)\s*;?\s*$/gm, '')
    .replace(/^\s*(?:const|let|var)\s+\w+\s*=\s*\w+\.target\s*(?:as\s+[^;]*)?;\s*$/gm, '');
  return out;
}

/**
 * `if (name)` on a string local: JS truthiness. Each desktop language needs
 * its own emptiness test, and the local is the one this body just declared.
 */
export function rewriteStringTruth(body: string, spell: (ident: string) => string): string {
  const locals = new Set<string>();
  // The caller runs this after the declaration keyword was already spelled in
  // the target language (var/auto), so both vocabularies are collected.
  for (const m of body.matchAll(/(?:const|let|var|auto)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*/g)) locals.add(m[1]);
  if (!locals.size) return body;
  return body.replace(/\bif\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g, (whole, name: string) =>
    locals.has(name) ? `if (${spell(name)})` : whole);
}

/**
 * JS truthiness in an expression: `<stringy> || <fallback>`.
 *
 * A template like `{name() || 'stranger'}` is ordinary JavaScript, and the web
 * build emits it unchanged. Every other target must spell the emptiness test
 * itself, so this rewrites the fallback pattern into a call the target can
 * compile - the caller supplies how a value is tested for "empty".
 *
 * Which operands qualify is the caller's call, because only it knows the types:
 * `isString` decides for a bare identifier (a state field, say), while anything
 * with a call or member chain in it is treated as a string on the grounds that
 * a page rarely writes `flag() || x`. `flag || false` on a boolean is therefore
 * left alone unless the caller says `flag` is a string.
 */
export function rewriteOrFallback(body: string, empty: (expr: string) => string, isString: (ident: string) => boolean = () => false): string {
  // Match `<operand> || <literal>`, where the operand is an identifier, a member read, a
  // call, or any chain mixing them (`RoseTheme.text(x)`).
  const re = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*(?:\s*\((?:[^()]|\([^()]*\))*\))?)\s*\|\|\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|-?\d+(?:\.\d+)?)/g;
  let out = '';
  let last = 0;
  for (;;) {
    const m = re.exec(body);
    if (m === null) break;
    const operand = m[1];
    const fallback = m[2];
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    const grown = growOperand(body, matchStart, operand);
    const spanStart = grown ? matchStart - (grown.length - operand.length) : matchStart;
    const full = grown ?? operand;
    let replacement: string | null = null;
    const stringFallback = /^['"`]/.test(fallback);
    const bare = /^[A-Za-z_$][\w$]*$/.test(full) ? full : '';
    if (bare) {
      // A bare identifier needs the caller to vouch for it AND a string
      // fallback, so `flag || false` / `count || 0` survive untouched.
      if (stringFallback && isString(bare)) replacement = `${empty(full)} ? ${full} : ${fallback}`;
    } else if (/\(/.test(full) || stringFallback) {
      replacement = `${empty(full)} ? ${full} : ${fallback}`;
    }
    if (replacement === null) {
      // Unchanged: keep scanning after this match.
      if (matchEnd === re.lastIndex) re.lastIndex++;
      continue;
    }
    out += body.slice(last, spanStart) + replacement;
    last = matchEnd;
  }
  re.lastIndex = 0;
  return out + body.slice(last);
}

/**
 * Grow a matched `||` operand to its real extent. The regex's operand
 * chain cannot span two calls, so `app.v("colors").join(", ")` matches as
 * either `app.v("colors")` (a `.join` link after it) or `join(", ")` alone
 * (the receiver to its left is missed) - both leave raw text inside the
 * rewritten operand. Walk BACKWARD from the match over the same shapes the
 * regex walks forward - `.name` link, callee name, balanced group, identifier
 * (string-aware, the receiverStart rule the other passes use) - and return the
 * full operand; null leaves the match as-is.
 */
function growOperand(body: string, start: number, operand: string): string | null {
  // Walk back from the START of the regex's match. `at` is the start of the
  // text claimed so far; each step claims one more `.name` + receiver pair.
  let at = start;
  for (;;) {
    let j = at;
    while (j > 0 && /\s/.test(body[j - 1])) j--;
    if (j === 0 || body[j - 1] !== '.') break;
    // The receiver ends before the link's dot. The link's NAME may sit inside the match
    // (`join` in `x.join(", ")`, where the match starts at the name) or before it …
    let p = j - 1;
    while (p > 0 && /\s/.test(body[p - 1])) p--;
    if (p === 0) return null;
    const prev = body[p - 1];
    if (prev === ')' || prev === ']') {
      // The receiver is a balanced group: walk to its open (string-aware).
      const openChar = prev === ')' ? '(' : '[';
      let depth = 0;
      let q = p - 1;
      for (; q >= 0; q--) {
        const c = body[q];
        if (c === '"' || c === "'") { q = strStart(body, q); continue; }
        if (c === prev) depth++;
        else if (c === openChar) { if (--depth === 0) break; }
      }
      if (q < 0) return null;
      // The callee name (and any chain in front of it) sits before the `(`:
      // `app` + `.v` in `app.v("colors")` - the group alone is not the start.
      let r = q;
      while (r > 0 && /[A-Za-z0-9_$]/.test(body[r - 1])) r--;
      at = r;
    } else if (/[A-Za-z0-9_$]/.test(prev)) {
      let q = p;
      while (q > 0 && /[A-Za-z0-9_$]/.test(body[q - 1])) q--;
      at = q;
    } else {
      return null;
    }
  }
  return at < start ? body.slice(at, start + operand.length) : null;
}

/**
 * Translate a `$state(...)` initializer expression into target syntax.
 *
 * A state initializer is a *fourth* code path - not the template translator, not
 * the handler translator, not the literal emitter. It used to go straight to the
 * literal emitter, so `let nc = $state(s() ?? 'x')` emitted a raw `??` into
 * Kotlin/Java/C++/ArkTS and `let c = $state(1 === 1)` emitted `===` into every
 * one of them.
 *
 * The order is what makes this work, and it is the reverse of the naive one:
 * the state getters are unwrapped FIRST (so `s()` becomes the bare name `s`,
 * which the target reads directly), and the operator rewrites run on the result.
 * Doing it the other way round makes `rewriteOrFallback` spell its emptiness
 * test over `s()`, and the later unwrap then corrupts `s().toString()` into
 * `s.toString` - a method reference instead of a call.
 *
 * `empty` is how the target spells "this string is empty"; it receives the
 * already-unwrapped name. `isState` says whether a bare identifier is a state
 * field, so a boolean `flag || false` or a numeric `count || 0` survives.
 */
export function rewriteInitializer(
  init: string,
  opts: {
    empty: (name: string) => string;
    nullish: (left: string, right: string) => string;
    isState: (name: string) => boolean;
    /** The target's collection dialect, when it has one. */
    dialect?: { translate(expr: string, params: Set<string>): string | null };
    /**
     * The target's spelling of a launch-parameter read. `$query().k` and
     * `$query().k ?? d` are both rewritten through this before anything else
     * runs, because the leak check that follows looks for bare identifiers and
     * would otherwise read `query` as a module binding the page does not
     * declare - which silently drops the query string on the targets whose
     * rune rewrite used to run after that check.
     */
    query?: (key: string, fallback: string) => string;
  },
): string {
  let out = init.trim();
  if (!out) return out;
  // 0. A collection chain - `list().map((x) => x * 2)` - is translated first,
  //    while the state getter is still spelled as a call and therefore still
  //    readable by the IR's identifier pass.
  if (opts.dialect && /\.(map|filter|reduce|find|some|concat)\s*\(/.test(out)) {
    const translated = opts.dialect.translate(out, new Set());
    if (translated !== null) out = translated;
  }
  // 0b. `$query().k` / `$query().k ?? d` is the launch parameter, spelled per target.
  if (opts.query && /\$query\s*\(/.test(out)) {
    out = out.replace(/\$query\s*\(\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g, (_m, key: string) => opts.query!(key, ''));
    out = out.replace(/\$query\s*\(\s*\)/g, (_m) => opts.query!('', ''));
  }
  // 1. Unwrap the state getters: `s()` is the page's own state field.
  out = out.replace(/\b([A-Za-z_$][\w$]*)\s*\(\s*\)/g, (whole, name: string) => (opts.isState(name) ? name : whole));
  // 2. Comparisons and logical operators.
  out = out.replace(/===/g, '==').replace(/!==/g, '!=');
  // 3. JS truthiness, now over a bare identifier the caller can type.
  out = rewriteOrFallback(out, opts.empty, opts.isState);
  // 4. Nullish coalescing.
  out = rewriteNullish(out, opts.nullish);
  return out;
}

/**
 * Rewrite `obj.key` into the target's map read, but never a method call.
 *
 * The naive form - `/(\w+)\s*\.\s*(\w+)(?!\s*\()/` - is defeated by regex
 * backtracking: against `s.toString()` the second group can give back the final
 * `g`, the lookahead then sees `g` rather than `(`, and the rewrite fires,
 * producing `s["toStrin"]g()`. The trailing `\b` does not help either. The fix
 * is to require that the character after the key is neither an identifier
 * character nor `(`: that rejects both a shorter backtracked match and a call.
 *
 * `{` is excluded for the same reason in the other direction: Kotlin spells a
 * trailing lambda `list.map { x -> ... }`, and treating that `{` as an object
 * literal turns the method into `list["map"] { x -> ... }`. Whitespace is
 * allowed before the excluded character, because `map {` is the idiomatic form.
 */
export function rewriteMemberReads(code: string, spell: (obj: string, key: string) => string): string {
  let out = '';
  let i = 0;
  const re = /\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)(?!\s*[\w({])/g;
  while (i < code.length) {
    const q = code[i];
    if (q === '"' || q === "'" || q === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== q) { if (code[j] === '\\') j++; j++; }
      out += code.slice(i, Math.min(j + 1, code.length));
      i = j + 1;
      continue;
    }
    re.lastIndex = i;
    const m = re.exec(code);
    if (!m) { out += code.slice(i); break; }
    out += code.slice(i, m.index) + spell(m[1], m[2]);
    i = m.index + m[0].length;
  }
  return out;
}

/** `for (const x of list)` is a loop every target spells differently: Kotlin's
 *  `in`, Python's `in ...:`, C#'s `foreach`, Java/C++'s `:`, Swift's `in`,
 *  Dart's `(final x in ...)`. The JS text itself compiles nowhere, and the
 *  statement is common enough that leaving it to each emitter's refusal list
 *  stubbed whole handlers. */
/** `Object.keys(x)` / `Object.values(x)` / `Object.entries(x)` have no direct
 *  spelling on any native target: each kit answers them through its own map
 *  helpers, so a page's "list the config keys" handler compiles everywhere. */
export function rewriteObjectBuiltins(code: string, keys: (x: string) => string, values: (x: string) => string, entries: (x: string) => string): string {
  return code
    .replace(/\bObject\s*\.\s*entries\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (_m, x: string) => entries(x.trim()))
    .replace(/\bObject\s*\.\s*values\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (_m, x: string) => values(x.trim()))
    .replace(/\bObject\s*\.\s*keys\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (_m, x: string) => keys(x.trim()));
}

/** The expression a `.method(` sits on, scanned on the SOURCE from its dot: a
 * name, a call, a subscript or a brace group - balanced, so
 * `a().b(x -> ...)`.method(` and `xs.sortedWith { ... }.join(` keep their whole
 * receiver. Returns the start of that scanned run, or -1 when nothing was
 * consumed (a literal receiver, a stray operator) and the caller leaves the
 * call to a later pass. */
export function receiverStartAtDot(src: string, dot: number): number {
  let i = dot - 1;
  while (i >= 0 && /\s/.test(src[i])) i--;
  let consumed = false;
  while (i >= 0) {
    const ch = src[i];
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      let depth = 0;
      for (; i >= 0; i--) {
        if (src[i] === ch) depth++;
        else if (src[i] === open) { depth--; if (!depth) { i--; consumed = true; break; } }
      }
      if (!consumed) return -1;
      continue;
    }
    if (/[A-Za-z0-9_$.]/.test(ch)) { i--; consumed = true; continue; }
    break;
  }
  return consumed ? i + 1 : -1;
}

export function rewriteForOf(code: string, spell: (name: string, list: string) => string): string {
  let out = code;
  for (let guard = 0; guard < 64; guard++) {
    const at = /\bfor\s*\(/.exec(out);
    if (!at) break;
    const open = at.index + at[0].length - 1;
    // The list expression ends at the BALANCED close: `for (const x of a())`
    // would otherwise stop at the call's own `)`.
    let depth = 0;
    let close = -1;
    let quote = '';
    for (let i = open; i < out.length; i++) {
      const ch = out[i];
      if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) { close = i; break; }
    }
    if (close < 0) break;
    const inner = out.slice(open + 1, close);
    const m = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([\s\S]+)$/.exec(inner);
    if (!m) {
      // Not a for-of: skip this `for` and keep scanning after it.
      const skip = out.slice(0, close + 1);
      const rest = rewriteForOf(out.slice(close + 1), spell);
      return skip + rest;
    }
    out = out.slice(0, at.index) + spell(m[1], m[2].trim()) + out.slice(close + 1);
  }
  return out;
}

/**
 * Spell a bare state read the way the target reads it.
 *
 * A template says `{count}`, `{#if show}`, `class={tone}`, `{#each items as
 * item}` - bare names - because the WEB build callifies them into `count()` in
 * a pass the export IR never runs. A native emitter that forwards the source
 * spelling then emits an identifier nobody declared (`RoseTheme.list(items)` in
 * generated Java, `Text(show)` in Dart, `V(show)` in C#): code that does not
 * compile, and that no shape gate can see, because the shape is fine.
 *
 * This walks the expression the way a lexer does - strings, template literals
 * and comments are copied untouched - and rewrites only the reads the caller
 * claims (`isRead`), leaving every shape the caller still translates alone:
 * a call (`items()`, which is the callified spelling), a member access,
 * a declaration (`let count`), and an object key or label (`count:`).
 *
 * When `member` is given, `user.name` on a read becomes
 * `member(spell('user'), 'name')` - the target's map read - but a chain whose
 * next link is a call (`list.map(...)`) is left alone entirely, because the
 * method has no native translation to fold into.
 */
export function callifyBareReads(
  code: string,
  isRead: (name: string) => boolean,
  spell: (name: string) => string,
  member?: (base: string, key: string) => string,
): string {
  const DECL = /(?:^|[^\w$])(?:let|const|var|function|class|new|case|import|export|interface|type)\s+$/;
  // A switch label is a statement start too: `case 0: s = 'zero'` - the `:` in front of it
  // is punctuation, not an object-literal key.
  const LABEL = /(?:^|[^\w$])case[^:;{}]*:\s*$|(?:^|[^\w$])default\s*:\s*$/;
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i] as string;
    if (ch === "'" || ch === '"' || ch === '`') { const end = skipStr(code, i); out += code.slice(i, end); i = end; continue; }
    if (ch === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i); const end = e < 0 ? code.length : e; out += code.slice(i, end); i = end; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i); const end = e < 0 ? code.length : e + 2; out += code.slice(i, end); i = end; continue; }
    if (!/[A-Za-z_$]/.test(ch) || (i > 0 && /[\w$]/.test(code[i - 1] as string))) { out += ch; i++; continue; }
    let end = i;
    while (end < code.length && /[\w$]/.test(code[end] as string)) end++;
    const name = code.slice(i, end);
    if (!isRead(name)) { out += name; i = end; continue; }
    const before = code.slice(0, i).replace(/\s+$/, '');
    let k = end;
    while (k < code.length && /\s/.test(code[k] as string)) k++;
    const next = code[k] ?? '';
    // A call is the callified spelling (`items()`), a leading `.` means this is a member
    // read rather than a binding, `key:` at the head of an object literal is punctuation …
    if (before.endsWith('.') || DECL.test(before) || LABEL.test(before) || next === '(' || (next === ':' && (/[{,]$/.test(before) || before === '' || /[=&|!<>+\-*/?:]$/.test(before))) || (next === '?' && code[k + 1] === ':')) {
      out += name;
      i = end;
      continue;
    }
    if (next === '.' && member) {
      // One plain property read folds into the target's map read; anything
      // deeper - a method call or a second link - has no native spelling, so
      // the chain is left as written.
      let p = k + 1;
      while (p < code.length && /\s/.test(code[p] as string)) p++;
      let q = p;
      while (q < code.length && /[\w$]/.test(code[q] as string)) q++;
      let r = q;
      while (r < code.length && /\s/.test(code[r] as string)) r++;
      const afterKey = code[r] ?? '';
      if (q > p && afterKey !== '(' && afterKey !== '.') {
        // The member spelling has consumed the dot: appending `code.slice(end, p)` here
        // re-emitted the `.` after the spelled Get(...) call …
        out += `${member(spell(name), code.slice(p, q))}`;
        i = q;
        continue;
      }
      out += name;
      i = end;
      continue;
    }
    out += spell(name);
    i = end;
  }
  return out;
}

/**
 * The export warnings, as a README section.
 *
 * A page whose construct could not be mapped degrades silently unless someone
 * says so - and the README is the file a developer opens first. Folding the
 * warnings into it turns "the button does nothing" into a named line in the
 * file you are already reading. Warnings that are pure noise (per-page
 * repetition of the same fact) are collapsed to one line with a count.
 */
export function renderWarningSection(warnings: string[], heading = 'Notes from this export'): string {
  if (!warnings.length) return '';
  const counts = new Map<string, number>();
  for (const w of warnings) counts.set(w, (counts.get(w) ?? 0) + 1);
  const lines = [...counts.entries()].map(([w, n]) => `- ${w}${n > 1 ? ` (x${n})` : ''}`);
  return `\n## ${heading}\n\n${lines.join('\n')}\n`;
}

/**
 * The identifiers a state initializer actually *reads*, or null when it reads
 * something the page cannot see.
 *
 * A state initializer is evaluated in a scope that has the page's own state
 * fields and nothing else, so `let x = $state(otherModule.thing)` has to become
 * null rather than a reference that does not compile. The hard part is telling a
 * real module read from the names that merely *appear* in a legitimate
 * expression: an arrow's parameters and body are its own locals, a method name
 * after a dot is not a binding, and a bare object key is punctuation.
 *
 * Returns null for "safe" - every identifier is either a known binding, a
 * language builtin, or one of the shapes above. Otherwise it returns the first
 * offending identifier so the caller can warn precisely.
 */
export function initializerLeak(init: string, known: Set<string>, builtins: Iterable<string> = []): string | null {
  // Blank out arrow functions entirely: `list().map((x) => x * 2)` is a
  // collection transform, not a read of `map` or `x`.
  const withoutArrows = init
    .replace(/\(([^()]*)\)\s*=>\s*(?:[^(),]|\([^()]*\))*/g, 'ARROW')
    .replace(/\b([A-Za-z_$][\w$]*)\s*=>\s*[^,)]*/g, 'ARROW');
  const bare = withoutArrows
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    // Bare object keys are punctuation, not identifier reads.
    .replace(/([{,]\s*)[A-Za-z_$][\w$]*\s*:/g, '$1')
    // A method call's name is not a module binding.
    .replace(/\.\s*[A-Za-z_$][\w$]*/g, '.')
    // A comprehension is one expression whose loop variable is local to it, so
    // the whole thing - `[x * 2 for x in list]` or `[x for x in list if x > 1]` -
    // is blanked and only the iterable is kept. Blanking just the header would
    // leave the body's uses of the variable looking like module reads, and
    // keeping the trailing `if` clause would leak the variable through it.
    .replace(/\[[^[\]]*?\bfor\b[^[\]]*?\bin\b[^[\]]*?\]/g, (whole) => {
      const at = whole.lastIndexOf(' in ');
      if (at < 0) return 'COMP';
      const rest = whole.slice(at + 4, whole.lastIndexOf(']'));
      const ifAt = rest.search(/\bif\b/);
      return `[COMP in ${ifAt < 0 ? rest : rest.slice(0, ifAt)}]`;
    });
  // Both cases of the JS booleans/null: a target may have already rewritten `true` to
  // `True` (Python) before this scan runs.
  const ok = new Set([...builtins, 'true', 'false', 'null', 'undefined', 'True', 'False', 'None', 'Math', 'Date', 'JSON', 'Object', 'Array', 'map', 'filter', 'reduce', 'ARROW', 'COMP', 'VAR', 'enumerate', 'functools', 'in', 'if', 'else', 'not', 'and', 'or', 'lambda', 'is',
    'query', 'store', 'kv', 'cookies', 'actionError', 'actionPending', 'sessionCookie', 't', 'state', 'persist', 'derived', 'data']);
  for (const m of bare.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
    if (!known.has(m[1]) && !ok.has(m[1])) return m[1];
  }
  return null;
}

/** A form a page declares: its submit handler and the inputs it carries. */
export interface FormInfo {
  /** The on:submit handler code (usually a bare function name). */
  submit: string;
  /** The named fields inside, in document order. */
  fields: string[];
}

/**
 * Walk a page's IR for `<form on:submit>` and the named inputs inside it. A
 * desktop target has no form element: the submit handler rides the submit
 * button, and each named input is bound to a state key named after the input,
 * which is what makes `$formRead('name')` resolve.
 */
export function collectForms(nodes: Array<Record<string, any>>): FormInfo[] {
  const out: FormInfo[] = [];
  const visit = (list: Array<Record<string, any>>): void => {
    for (const n of list) {
      if (!n || typeof n !== 'object') continue;
      if (n.kind === 'element' && String(n.tag).toLowerCase() === 'form') {
        const submitAttr = (n.attrs ?? []).find((a: Record<string, any>) => a.name === 'on:submit');
        const submit = submitAttr && submitAttr.value && submitAttr.value.kind === 'expr' ? submitAttr.value.code.trim() : '';
        const fields: string[] = [];
        const scanFields = (children: Array<Record<string, any>>): void => {
          for (const c of children ?? []) {
            if (!c || typeof c !== 'object') continue;
            if (c.kind === 'element' && ['input', 'textarea', 'select'].includes(String(c.tag).toLowerCase())) {
              const nameAttr = (c.attrs ?? []).find((a: Record<string, any>) => a.name === 'name');
              const field = nameAttr && nameAttr.value && nameAttr.value.kind === 'text' ? nameAttr.value.text.trim() : '';
              if (field && /^[A-Za-z_$][\w$]*$/.test(field)) fields.push(field);
            }
            scanFields(c.children ?? []);
            if (c.kind === 'if') (c.branches ?? []).forEach((b: Record<string, any>) => scanFields(b.children ?? []));
            if (c.kind === 'each' || c.kind === 'block') scanFields(c.children ?? []);
          }
        };
        scanFields(n.children ?? []);
        // A form posts even without an on:submit (the page action takes
        // it): its named inputs still bind, so record it either way.
        if (submit || fields.length) out.push({ submit, fields });
      }
      visit(n.children ?? []);
      if (n.kind === 'if') (n.branches ?? []).forEach((b: Record<string, any>) => visit(b.children ?? []));
      if (n.kind === 'each' || n.kind === 'block') visit(n.children ?? []);
      if (n.kind === 'await') { visit(n.pending ?? []); visit(n.then ?? []); visit(n.catch ?? []); }
    }
  };
  visit(nodes);
  return out;
}

/** The form whose submit handler is `code`, for a button inside it. */
export function formFor(forms: FormInfo[], code: string): FormInfo | undefined {
  return forms.find((f) => f.submit === code);
}

/** A named input inside ANY submitting form auto-binds to its name. */
export function formFieldKey(forms: FormInfo[], name: string): string | null {
  return forms.some((f) => f.fields.includes(name)) ? name : null;
}

/**
 * `$setState('k', (p) => EXPR)` - a state write whose value is a MAPPER over
 * the current value. This is how a handler rebuilds a list, and it is the one
 * setter shape no target can spell as a plain assignment. The callback
 * translates EXPR through the functional subset (see expr-ir) and returns the
 * whole statement in target syntax, or null to refuse - in which case the call
 * is left untouched and the target's own refusal fires as usual.
 */
export function rewriteMapperSets(body: string, spell: (key: string, param: string, expr: string) => string | null): string {
  let out = body;
  // Both spellings: Flutter's pipeline renames $setState to __set before the
  // handler bodies reach their translator.
  for (const m of body.matchAll(/(?:\$setState|__set)\s*\(\s*(['"])([^'"]*)\1\s*,/g)) {
    const at = m.index ?? 0;
    const open = at + m[0].indexOf('(');
    const close = matchParen(body, open);
    if (close < 0) continue;
    const arrow = matchArrow(body.slice(at + m[0].length, close).trim());
    if (!arrow || arrow.params.length !== 1) continue;
    const spelled = spell(m[2] as string, arrow.params[0], arrow.body);
    if (spelled === null) continue;
    // Every target that uses this pass is a semicolon-terminated language, so the
    // terminator is re-appended after the replacement.
    let end = close + 1;
    if (body[end] === ';') end++;
    const whole = body.slice(at, end);
    out = out.replace(whole, () => spelled + ';');
  }
  return out;
}

/** Lower JS-only `||=`, `&&=`, `??=` for locals and `st['field']`. */
export function rewriteJsOnlyCompoundAssign(code: string): string {
  let out = '';
  let i = 0;

  const readTarget = (at: number): { read: string; end: number } | null => {
    let j = at;
    if (code.startsWith('st[', j)) {
      j += 3;
      const quote = code[j];
      if (quote !== "'" && quote !== '"') return null;
      j++;
      while (j < code.length && code[j] !== quote) {
        if (code[j] === '\\') { j += 2; continue; }
        j++;
      }
      if (code[j] !== quote || code[j + 1] !== ']') return null;
      // Keep the target's own quoting byte-for-byte: `st["k"]` stays double.
      return { read: code.slice(at, j + 2), end: j + 2 };
    }
    if (!/[A-Za-z_$]/.test(code[j] ?? '')) return null;
    j++;
    while (j < code.length && /[\w$]/.test(code[j] ?? '')) j++;
    return { read: code.slice(at, j), end: j };
  };

  const rhsEnd = (at: number): number => {
    let j = at;
    let depth = 0;
    let quote = '';
    while (j < code.length) {
      const c = code[j] ?? '';
      if (quote) { if (c === '\\') j += 2; else { if (c === quote) quote = ''; j++; } continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; j++; continue; }
      if (c === '#' || (c === '/' && code[j + 1] === '/')) { const e = code.indexOf('\n', j); j = e < 0 ? code.length : e; continue; }
      if (c === '/' && code[j + 1] === '*') { const e = code.indexOf('*/', j + 2); j = e < 0 ? code.length : e + 2; continue; }
      if (c === '(' || c === '[' || c === '{') { depth++; j++; continue; }
      if (c === ')' || c === ']' || c === '}') { if (depth === 0) return j; depth--; j++; continue; }
      if (depth === 0 && (c === ';' || c === '\n' || c === ',')) return j;
      j++;
    }
    return j;
  };

  const horizontal = (at: number): number => { let j = at; while (code[j] === ' ' || code[j] === '\t') j++; return j; };
  const spell = (read: string, which: 'or' | 'and' | 'nullish', rhs: string): string =>
    which === 'or'
      ? `${read} = ${read} or ${rhs}`
      : which === 'and'
        ? `${read} = ${rhs} if ${read} else ${read}`
        : `${read} = ${read} if ${read} is not None else ${rhs}`;

  const matchAt = (at: number): { replacement: string; end: number } | null => {
    const parsed = readTarget(at);
    if (!parsed) return null;
    const read = parsed.read;
    const j = horizontal(parsed.end);

    // Direct JS-only compound assignments.
    for (const [op, which] of [['||=', 'or'], ['&&=', 'and'], ['??=', 'nullish']] as const) {
      if (!code.startsWith(op, j)) continue;
      const valueStart = horizontal(j + op.length);
      const valueEnd = rhsEnd(valueStart);
      const rhs = code.slice(valueStart, valueEnd).trim();
      if (!rhs) return null;
      return { replacement: spell(read, which, rhs), end: valueEnd };
    }

    // esbuild target es2020 lowers `a op= b` to `a op (a = b)`.
    for (const [op, which] of [['||', 'or'], ['&&', 'and'], ['??', 'nullish']] as const) {
      if (!code.startsWith(op, j) || code[j + op.length] === '=') continue;
      const open = horizontal(j + op.length);
      if (code[open] !== '(') continue;
      const close = matchParen(code, open);
      if (close < 0) return null;
      const inner = code.slice(open + 1, close);
      const eq = inner.indexOf('=');
      if (eq <= 0) return null;
      const left = inner.slice(0, eq).trim();
      const rhs = inner.slice(eq + 1).trim();
      if (left.replace(/\s+/g, '') !== read.replace(/\s+/g, '')) return null;
      let end = close + 1;
      if (code[end] === ';') end++;
      const next = code[end];
      if (next && next !== '\n' && next !== '}') return null;
      return { replacement: spell(read, which, rhs), end };
    }
    return null;
  };

  while (i < code.length) {
    const ch = code[i] ?? '';
    if (ch === '#' || (ch === '/' && code[i + 1] === '/')) { const e = ch === '#' ? code.indexOf('\n', i) : code.indexOf('\n', i + 2); const end = e < 0 ? code.length : e; out += code.slice(i, end); i = end; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); const end = e < 0 ? code.length : e + 2; out += code.slice(i, end); i = end; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { const end = skipStr(code, i); out += code.slice(i, end); i = end; continue; }
    const atStatementStart = i === 0 || /[;{}\n\s]/.test(code[i - 1] ?? '');
    if (atStatementStart) {
      const hit = matchAt(i);
      if (hit) { out += hit.replacement; i = hit.end; continue; }
    }
    out += ch; i++;
  }
  return out;
}

/**
 * Replace outside string literals and comments only.
 *
 * Python's `!x` -> `not x` rewrite is a bare regex, and a handler that
 * appends a bang to a string (`t + '!'`) had its LITERAL turned into
 * `t + "not "` - valid Python that silently did the wrong thing (a generator
 * expression, in the worst case). Every target's "one symbol to another"
 * rewrite has the same hazard, so the scan lives here: it walks the string,
 * skips quoted spans and line/block comments, and applies `fn` to the rest.
 */
export function replaceOutsideStrings(src: string, re: RegExp, fn: (m: RegExpExecArray, at: number) => string): string {
  let out = '';
  let last = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    // Comments: skip to the end of the line / block.
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl < 0 ? src.length : nl;
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close < 0 ? src.length : close + 2;
      continue;
    }
    if (ch === '#' && (i === 0 || src[i - 1] === '\n')) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    // Strings (and template literals): skip the whole span.
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') { j += 2; continue; }
        if (ch === '`' && src[j] === '$' && src[j + 1] === '{') {
          let depth = 1;
          j += 2;
          while (j < src.length && depth > 0) {
            if (src[j] === '{') depth++;
            else if (src[j] === '}') depth--;
            if (depth === 0) break;
            j++;
          }
          continue;
        }
        j++;
      }
      i = j + 1;
      continue;
    }
    // Outside a string: try the pattern at this position.
    re.lastIndex = i;
    const m = re.exec(src);
    if (m && m.index === i) {
      out += src.slice(last, i) + fn(m, i);
      i = Math.max(i + 1, re.lastIndex);
      last = i;
      continue;
    }
    i++;
  }
  out += src.slice(last);
  return out;
}

/**
 * `xs.push(item)` / `xs.unshift(item)` / `xs.splice(at, n)` - a direct
 * array MUTATION. JS mutates in place and the setter re-publishes; a compiled
 * target has mutable lists too, but its state write goes through a setter, so
 * the mutation has to become a WRITE the target can spell. Lowered to the
 * already-translatable forms on the same state field:
 * `items().push(x); setItems(items())` -> `setItems([...items(), x])`,
 * `items().splice(i, n); setItems(items())` -> `setItems(items().filter((__e, __j) => __j < i || __j >= i + n))`.
 * The spread and filter spellings are the target's own , so every
 * compiled target gains the two most-written list mutations for free.
 *
 * Only a mutation over a known state getter whose setter is called in the SAME
 * body qualifies; anything else is left untouched for the target's refusal.
 */
export function rewriteArrayMutations(
  body: string,
  setterFor: (name: string) => string | null,
  uid: () => string,
): string {
  let out = body;
  for (const m of body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\.\s*(push|unshift|splice)\s*\(/g)) {
    const name = m[1] as string;
    const method = m[2] as string;
    const setter = setterFor(name);
    if (!setter) continue;
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = matchParen(body, open);
    if (close < 0) continue;
    const args = splitTopLevel(body.slice(open + 1, close)).map((a) => a.trim());
    if (method === 'splice') {
      // The IR's filter takes ONE parameter (no index), so the "drop a range" mutation is
      // spelled as two slices joined.
      const at = args[0] ?? '0';
      const count = args[1] ?? '1';
      const lowered = `$setState('${name}', ${name}().slice(0, ${at}).concat(${name}().slice((${at}) + (${count}))))`;
      // Consume the trailing re-publish, exactly like the push/unshift branch.
      const restS = body.slice(close + 1);
      const eatS = new RegExp(`^\\s*;?\\s*set[A-Z][\\w$]*\\s*\\(\\s*${name}\\s*\\(\\s*\\)\\s*\\)\\s*;?`).exec(restS);
      const endS = eatS ? close + 1 + eatS[0].length : close + 1;
      out = out.replace(body.slice(m.index ?? 0, endS), lowered);
      continue;
    }
    const item = args[0] ?? '';
    const wrapped = method === 'push' ? `[...${name}(), ${item}]` : `[${item}, ...${name}()]`;
    // The idiom is `xs.push(x); setItems(xs())` - the setter republishes the mutated list.
    const rest = body.slice(close + 1);
    const republish = new RegExp(`^\\s*;?\\s*set[A-Z][\\w$]*\\s*\\(\\s*${name}\\s*\\(\\s*\\)\\s*\\)\\s*;?`);
    const eat = republish.exec(rest);
    const spanEnd = eat ? close + 1 + eat[0].length : close + 1;
    out = out.replace(body.slice(m.index ?? 0, spanEnd), `$setState('${name}', ${wrapped})`);
  }
  return out;
}
/**
 * `setList(list().map((x) => ...))` - the AUTO-SETTER form of the same
 * write `rewriteDirectSetValue` covers for `$setState`. The compiler mints
 * `setTodos` for every `let todos = $state(...)`, so this is the shape real
 * handlers actually write - and it had no path at all: the raw JS arrow and
 * member chain reached the target's refusal, which stubbed the whole handler
 * with "a handler uses .map(". The documented workaround was to switch to
 * `$setState('todos', ...)`, which is the same write in a worse spelling.
 *
 * Only a known state setter whose single argument is a collection chain over
 * that same state's getter qualifies; anything else is left untouched, so the
 * target's own refusal still fires as usual.
 */
export function rewriteAutoSetterWrites(
  body: string,
  setterFor: (setterName: string) => string | null,
  spell: (key: string, expr: string) => string | null,
): string {
  let out = body;
  for (const m of body.matchAll(/\b(set[A-Z][\w$]*)\s*\(/g)) {
    const setter = m[1] as string;
    const key = setterFor(setter);
    if (!key) continue;
    const at = m.index ?? 0;
    const open = at + m[0].length - 1;
    const close = matchParen(body, open);
    if (close < 0) continue;
    const raw = body.slice(open + 1, close).trim();
    // A mapper (an arrow over the value) is rewriteMapperSets' business; a spread is
    // rewriteSpreadWrites' - both run before this pass in every target that uses them.
    if (matchArrow(raw) || raw.includes('...')) continue;
    if (!/\.(?:map|filter|reduce|find|some|concat)\s*\(/.test(raw)) continue;
    const spelled = spell(key, raw);
    if (spelled === null) continue;
    let end = close + 1;
    if (body[end] === ';') end++;
    out = out.replace(body.slice(at, end), () => spelled);
  }
  return out;
}

/**
 * `$setState('k', EXPR)` where EXPR is a direct value rather than an arrow.
 *
 * `rewriteMapperSets` covers the function form (`$setState('k', xs => ...)`).
 * The value form - `$setState('list', list().filter((x) => x !== 1))`, the
 * ordinary "remove from a list" - had no path at all, so the raw JS arrow and
 * member chain survived into the compiled target. This runs the same translator
 * over the value, with the state getter spelled by the caller.
 *
 * A spelling that returns null (the construct is outside the subset) leaves the
 * call untouched, so the target's own refusal still catches it.
 */
export function rewriteDirectSetValue(body: string, spell: (key: string, expr: string) => string | null): string {
  let out = body;
  for (const m of body.matchAll(/(?:\$setState|__set)\s*\(\s*(['"])([^'"]*)\1\s*,/g)) {
    const at = m.index ?? 0;
    const open = at + m[0].indexOf('(');
    const close = matchParen(body, open);
    if (close < 0) continue;
    const raw = body.slice(at + m[0].length, close).trim();
    // An arrow is rewriteMapperSets' business, not this one.
    if (matchArrow(raw)) continue;
    // A spread is rewriteSpreadWrites' business: it has the dedicated append/prepend
    // spellings and runs after this pass …
    if (raw.includes('...')) continue;
    // A collection chain is the reason this pass exists: `list().filter(...)` needs the
    // IR's translator, which no other path provides.
    if (!/\.(map|filter|reduce|find|some|concat)\s*\(/.test(raw)) continue;
    const spelled = spell(m[2] as string, raw);
    if (spelled === null) continue;
    // A statement terminator after the call is part of the replaced span: JS writes
    // `$setState …
    let end = close + 1;
    if (body[end] === ';') end++;
    out = out.replace(body.slice(at, end), () => spelled);
  }
  return out;
}

/**
 * `const store = $store('key', payload)` read back as `store.get()`.
 * A device build has no server to hold the store, so the payload IS the seed:
 * the read is rewritten to the literal here, before any emitter scans the
 * script, and every target seeds its state from the same value. The write
 * side (`store.update(...)`) keeps its honest refusal - a desktop app has no
 * shared server to write through.
 */
export function rewriteStoreGets(script: string): string {
  let out = script;
  for (const m of script.matchAll(/(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*\$store\s*\(/g)) {
    const name = m[1];
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = matchParen(script, open);
    if (close < 0) continue;
    const args = splitTopLevel(script.slice(open + 1, close));
    const payload = (args.length >= 2 ? args[1] : args[0])?.trim() ?? '';
    if (!payload) continue;
    out = out.replace(new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*\\.\\s*get\\s*\\(\\s*\\)`, 'g'), `(${payload})`);
  }
  return out;
}

/** Byte budget for one emitted string literal. Every target has a ceiling - the
 *  JVM's constant pool is 65,535 bytes, MSVC's single literal is 16,380 - and a
 *  real app's baked state grows past both. ROSETACK_LITERAL_CHUNK overrides it so
 *  a test can force the split on a small fixture. */
export function literalChunkSize(): number {
  const raw = Number(process.env.ROSETACK_LITERAL_CHUNK);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 8000;
}

/** Bytes one character costs inside an emitted literal: the escapes the targets
 *  use, then UTF-8. Counting bytes (not characters) is what keeps a CJK-heavy
 *  app under MSVC's 16,380 and the JVM pool's 65,535. */
function emittedWidth(ch: string): number {
  if (ch === '"' || ch === '\\' || ch === '$' || ch === '\n' || ch === '\r' || ch === '\t') return 2;
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

/** Split a string for emission as several literals, by EMITTED BYTES. A split
 *  never lands between a backslash and its escapee, so each piece is valid on
 *  its own. */
export function chunkLiteral(text: string, size = literalChunkSize()): string[] {
  const chars = [...text];
  const out: string[] = [];
  let piece = '';
  let used = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const width = emittedWidth(ch);
    if (used + width > size && piece) {
      // A piece may not end on a backslash: the next character is its escapee.
      let backslashes = 0;
      for (let j = piece.length - 1; j >= 0 && piece[j] === '\\'; j--) backslashes++;
      if (backslashes % 2) {
        const last = piece.slice(-1);
        piece = piece.slice(0, -1);
        out.push(piece);
        piece = last;
        used = emittedWidth(last);
      } else {
        out.push(piece);
        piece = '';
        used = 0;
      }
    }
    piece += ch;
    used += width;
  }
  if (piece) out.push(piece);
  return out.length ? out : [text];
}

/** The per-route state the web build baked next to each prerendered page,
 *  keyed by route. Absent (or unreadable) dist means no bake - the app then
 *  starts from each page's declared defaults, exactly as before. */
export function bakeRouteStates(root: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const dist = join(root, 'dist');
  const walk = (dir: string): string[] => {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return []; }
    const files: string[] = [];
    for (const name of entries) {
      const p = join(dir, name);
      let isDir = false;
      try { isDir = statSync(p).isDirectory(); } catch { continue; }
      if (isDir) files.push(...walk(p));
      else if (name === 'index.html' || name === 'rosetack-state.json') files.push(p);
    }
    return files;
  };
  for (const file of walk(dist)) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    // The sibling file first: it is what `rosetack build` writes for this purpose.
    const raw = file.endsWith('.json')
      ? text
      : (/<script type="application\/json" id="__rosetack_state">([\s\S]*?)<\/script>/.exec(text)?.[1] ?? '');
    if (!raw) continue;
    try {
      const state = JSON.parse(raw);
      if (!state || typeof state !== 'object') continue;
      const rel = relative(dist, dirname(file)).split(sep).filter(Boolean).join('/');
      out['/' + rel] = state;
    } catch { /* a malformed state file is the build's problem, not the export's */ }
  }
  return out;
}

/**
 * `store.update((p) => EXPR)` - the write side of the same keyed store. A
 * device build has no server to hold the store, so the write lands on the
 * state key the store's payload seeded (rewriteStoreGets made the read the
 * seed). Rewriting it to the mapper form here means every target's mapper
 * channel translates it, and the write side stops being an honest refusal.
 */
export function rewriteStoreUpdates(script: string): string {
  let out = script;
  for (const m of script.matchAll(/(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*\$store\s*\(\s*(['"])([^'"]*)\2\s*,/g)) {
    const name = m[1];
    const key = m[3];
    const re = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*\\.\\s*update\\s*\\(`, 'g');
    out = out.replace(re, `$setState('${key}', `);
  }
  return out;
}

/** A `<button type="submit">`: the form's submit trigger on every target. */
export function isSubmitButton(node: Record<string, any>): boolean {
  const typeAttr = (node.attrs ?? []).find((a: Record<string, any>) => a.name === 'type');
  return !!typeAttr && typeAttr.value && typeAttr.value.kind === 'text' && typeAttr.value.text.trim() === 'submit';
}

/**
 * The names a script declares with `$persist`. A target that has no local
 * storage for them must say so - silently behaving as plain `$state` would
 * break the one promise the primitive makes (the value survives a reload).
 */
export function persistKeys(script: string): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(/\b(?:let|const|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*\$persist\b(?:<[^>]*>)?\s*\(/g)) out.push(m[1]);
  return out;
}

/**
 * The font families a stylesheet asks for that no target can honor from CSS
 * alone: a custom `font-family` needs the font file registered with the
 * platform (a Flutter asset, an Android res/font entry, a bundled face), which
 * the exporter cannot infer. The generic families are the platform default
 * anyway, so they are not reported.
 */
export function customFontFamilies(css: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/font-family\s*:\s*([^;}]+)/g)) {
    for (const fam of m[1].split(',')) {
      const name = fam.trim().replace(/^['"]|['"]$/g, '');
      if (!name || GENERIC_FONTS.has(name.toLowerCase())) continue;
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** The families that mean "whatever this platform already uses". */
const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'sans', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'cursive', 'fantasy', 'inherit', 'initial', 'unset']);

/**
 * Bake a project's markdown collections into a plain data tree a client target
 * can ship.
 *
 * `__rosetackContent` is a server-side bridge over `<root>/src/content`: the
 * compiler reads the markdown at request time and serves the result. A client
 * target has no server, so the same read can only work if the data travels with
 * the build - which is exactly what static generation means. The exporter scans
 * the collections once and writes them next to the generated sources, so a page
 * that lists posts renders the same posts offline.
 *
 * Returns null when the project has no content directory at all, which is the
 * common case and must stay free.
 */
export function bakeContent(root: string): Record<string, Array<Record<string, unknown>>> | null {
  const dir = join(root, 'src', 'content');
  if (!existsSync(dir)) return null;
  let out: Record<string, Array<Record<string, unknown>>>;
  try {
    out = scanContentDir(dir) as unknown as Record<string, Array<Record<string, unknown>>>;
  } catch {
    // A content tree the scanner cannot read must not fail the whole export.
    return null;
  }
  // The markdown body is server-side working data; a client never renders it.
  for (const entries of Object.values(out)) for (const e of entries) delete e.body;
  return out;
}

/** A page script reads the collections through this bridge. */
export const CONTENT_BRIDGE = '__rosetackContent';

/**
 * The server-only globals a script reads that no client target can provide.
 *
 * `__rosetackContent` is installed by the content module on the server at request
 * time - it reads markdown collections off disk. A client target has neither the
 * disk nor the bridge, so a page that reads it gets `undefined` and then throws
 * on the very first property access. The page *looks* correct (the field is
 * referenced, the markup renders), which is why this has to be reported rather
 * than left to a runtime crash the developer cannot trace back to the export.
 */
export function serverOnlyGlobals(script: string): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(/\bglobalThis\s*\.\s*(__rosetackContent|__rosetackExtras|__rosetackKvApi)\b/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * `globalThis.X.y(args)` -> a value the target can compile without the global.
 *
 * The whole read is consumed, not just the global's name: leaving `.list('posts')`
 * behind would emit `[].list('posts')`, which is not valid in any target. A
 * trailing member chain with no call is consumed too, because that is how a
 * scalar global would be read.
 */
export function neutralizeServerGlobals(code: string, empty: string): string {
  return code.replace(/globalThis\s*\.\s*(?:__rosetackContent|__rosetackExtras|__rosetackKvApi)\s*(?:\.\s*[A-Za-z_$][\w$]*)?\s*(?:\((?:[^()]|\([^()]*\))*\))?(?:\s*\.\s*[A-Za-z_$][\w$]*)*/g, empty);
}

/**
 * Rewrite `__rosetackContent.list(...)` / `.get(...)` reads into calls the target
 * can compile.
 *
 * The whole read is rewritten, not just the global's name, so no dangling
 * `.list('posts')` survives. `rss` has no client meaning (it renders a feed
 * document) and becomes the caller's empty-feed expression. A read the caller
 * does not map is left alone for `neutralizeServerGlobals`.
 */
export function rewriteContentReads(code: string, list: string, get: string, emptyFeed: string): string {
  const argsOf = (m: string) => {
    const open = m.indexOf('(');
    return m.slice(open + 1, m.lastIndexOf(')'));
  };
  // `get(coll, slug, vars)` carries a server-side interpolation map. The baked html is
  // already rendered …
  return code
    .replace(/globalThis\s*\.\s*__rosetackContent\s*\.\s*list\s*\((?:[^()]|\([^()]*\))*\)/g, (m) => `${list}(${argsOf(m)})`)
    .replace(/globalThis\s*\.\s*__rosetackContent\s*\.\s*get\s*\((?:[^()]|\([^()]*\))*\)/g, (m) => {
      const parts = splitTopLevel(argsOf(m));
      return `${get}(${parts.slice(0, 2).join(', ')})`;
    })
    .replace(/globalThis\s*\.\s*__rosetackContent\s*\.\s*rss\s*\((?:[^()]|\([^()]*\))*\)/g, emptyFeed);
}

/**
 * Rewrite a JS ternary whose condition is a bare truthiness test into an
 * explicit comparison.
 *
 * `user ? a : b` is a boolean in JS for any operand. In Kotlin, ArkTS, Swift,
 * Java and C# the condition must *be* a boolean, so an `Any?` / `Object` /
 * optional operand is a compile error - the same class of bug as `||` ,
 * in the construct that appears far more often. `test` is supplied by the
 * caller: each target spells "not null" its own way.
 *
 * The operand must be a complete bare identifier or member chain: the character
 * before it may not continue a longer expression (`=`, `!`, `<`, `>`, `&`, `|`,
 * `.`), which is what keeps `a === b ? x : y` and `a.b ? x : y` untouched. Run
 * this BEFORE the target rewrites a state read into a call, or the condition
 * will be a call result the rewrite must not second-guess.
 */
export function rewriteTernaryTruth(code: string, test: (operand: string) => string, isState: (name: string) => boolean = () => false): string {
  // Words that look like identifiers but are literals or keywords: rewriting
  // them would produce `null != null`.
  const LITERALS = new Set(['null', 'undefined', 'true', 'false', 'this', 'new', 'typeof', 'void']);
  // A state getter read is the common shape: `user() ? a : b`. The target rewrites `user()`
  // into a value later, so the emptiness test has to be decided here …
  const STATE_GETTER = /(^|[^$\w.!=<>&|?+\-*/%])([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\?([^?:]*):/g;
  return code.replace(STATE_GETTER, (whole, pre: string, name: string, then: string) => {
    if (!isState(name)) return whole;
    return `${pre}${test(`${name}()`)} ?${then}:`;
  }).replace(
    /(^|[^$\w.!=<>&|?+\-*/%])([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\?([^?:]*):/g,
    (whole, pre: string, operand: string, then: string, offset: number) => {
      if (LITERALS.has(operand.trim())) return whole;
      // A trailing `(` means the operand is a call: `f() ? x : y` is already a
      // boolean-or-not decision the target's own rules own.
      if (/\s*\(/.test(then.slice(0, 1))) return whole;
      // A comparison operator immediately before the operand means this `?` belongs to an
      // already-boolean condition: `a === b ? x : y`.
      const before = code.slice(0, offset + pre.length).replace(/\s+$/, '');
      if (/[=!<>&|+\-*/%]$/.test(before)) return whole;
      return `${pre}${test(operand.trim())} ?${then}:`;
    },
  );
}

/**
 * The module-level names a script binds to a content read, in declaration order.
 *
 * `moduleBinds` only accepts literal initializers, because a bare identifier
 * there usually means something the target cannot evaluate. A content read is
 * different: the exporter knows exactly what it expands to, so the binding can
 * be emitted as a call into the baked data.
 */
export function contentBindNames(script: string): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*globalThis\s*\.\s*__rosetackContent\s*\.\s*(?:list|get)\s*\(/gm)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * The CSS generic family a `font-family` stack resolves to, or null.
 *
 * The stack is scanned for the first *generic* entry rather than taking the
 * first entry outright: `Georgia, serif` names a font the host may not have, and
 * the generic is what a browser would fall back to. Taking the first entry would
 * make a target silently drop a declared fallback it could actually honor. A
 * stack with no generic entry at all returns null, because honouring a custom
 * family needs the font registered.
 */
export function genericFontFamily(value: string): 'serif' | 'monospace' | 'sans-serif' | null {
  for (const raw of value.split(',')) {
    const name = raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
    if (name === 'serif' || name === 'ui-serif') return 'serif';
    if (name === 'monospace' || name === 'ui-monospace') return 'monospace';
    if (name === 'sans-serif' || name === 'sans' || name === 'system-ui' || name === 'ui-sans-serif') return 'sans-serif';
  }
  return null;
}

/**
 * Rewrite every `@font-face` src in a stylesheet to a base64 data URI.
 *
 * A mini-program's WXSS resolves `url()` against its own package, and a font
 * file in `public/` is not in that package - so a face left as a local path
 * silently never loads and the text renders in the system default. Inlining the
 * bytes is the one way a mini-program can ship a custom font offline. A file
 * over `maxBytes` is left alone: a 500 KB font inlined into a stylesheet costs
 * more than it is worth, and the caller is told why.
 */
export function inlineFontFaces(css: string, publicDir: string, maxBytes = 96 * 1024): { css: string; inlined: string[]; skipped: Array<{ family: string; file: string; reason: string }> } {
  const inlined: string[] = [];
  const skipped: Array<{ family: string; file: string; reason: string }> = [];
  const out = css.replace(/@font-face\s*\{([^}]*)\}/g, (block, body: string) => {
    const family = /font-family\s*:\s*([^;}]+)/.exec(body)?.[1];
    const name = family ? family.trim().replace(/^['"]|['"]$/g, '') : '';
    const src = /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/.exec(body)?.[1];
    if (!src || /^data:/i.test(src)) return block;
    const file = src.startsWith('/') ? src.slice(1) : src.replace(/^\.?\//, '');
    const abs = join(publicDir, file);
    if (!existsSync(abs)) {
      skipped.push({ family: name, file, reason: 'not in public/' });
      return block;
    }
    const bytes = statSync(abs).size;
    if (bytes > maxBytes) {
      skipped.push({ family: name, file, reason: `${Math.round(bytes / 1024)} KB over the ${Math.round(maxBytes / 1024)} KB inline limit` });
      return block;
    }
    const b64 = readFileSync(abs).toString('base64');
    const mime = /\.woff2$/i.test(file) ? 'font/woff2' : /\.woff$/i.test(file) ? 'font/woff' : /\.otf$/i.test(file) ? 'font/otf' : 'font/ttf';
    inlined.push(name);
    return block.replace(/url\(\s*['"]?[^'")\s]+['"]?\s*\)/, `url(data:${mime};base64,${b64})`);
  });
  return { css: out, inlined, skipped };
}

/**
 * The `@font-face` rules a stylesheet declares: family name -> the file it
 * loads. A target that registers fonts (Flutter's pubspec, Android's res/font)
 * needs both halves; the url is normalized to a `/`-rooted public path.
 */export function fontFaces(css: string): Array<{ family: string; file: string }> {
  const out: Array<{ family: string; file: string }> = [];
  for (const m of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const family = /font-family\s*:\s*([^;}]+)/.exec(m[1])?.[1];
    const src = /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/.exec(m[1])?.[1];
    if (!family || !src) continue;
    const name = family.trim().replace(/^['"]|['"]$/g, '');
    const file = src.startsWith('/') ? src : '/' + src.replace(/^\.?\//, '');
    if (name && !GENERIC_FONTS.has(name.toLowerCase())) out.push({ family: name, file });
  }
  return out;
}

/**
 * Whether a `{#await}` head can be evaluated on a target with no async runtime.
 *
 * `normalizeAwaitExpr` (in ir.ts) rewrites `Promise.resolve(X)` to `(X)` and
 * `Promise.reject(E)` to `roseThrow(E)`, which makes the two literal forms work
 * synchronously. Any other head - a function call, a member read, an arithmetic
 * expression - is a *promise at runtime*, and assigning it where a value is
 * expected hands the target a promise object instead of its result. Those heads
 * cannot be made to work without an async runtime, so a target that supports one
 * should warn rather than silently emit a promise into a state field.
 *
 * The normalization is duplicated here rather than imported because ir.ts
 * imports this module; the two forms it recognizes are fixed syntax.
 */
export function awaitHeadIsLiteral(expr: string): boolean {
  let inner = expr.trim();
  if (!inner) return false;
  for (;;) {
    const before = inner;
    inner = inner.replace(/\bPromise\s*\.\s*(?:resolve|reject)\s*\(([^()]*)\)/g, (_m, arg: string) => `(${arg.trim()})`);
    inner = inner.replace(/new\s+Error\(([^()]*)\)/g, (_m, msg: string) => `(${msg.trim()})`);
    if (inner === before) break;
  }
  // After normalization the head must be a self-contained expression with no call or member
  // access left in it: `['a','b']`, `42`, `"x"`, a ternary over those.
  return !/\b[A-Za-z_$][\w$]*\s*\(/.test(inner) && !/\b[A-Za-z_$][\w$]*\s*\./.test(inner) && !/^[A-Za-z_$][\w$]*$/.test(inner);
}

/**
 * A `$kv` compute argument as an expression that *produces the value*.
 *
 * The argument is usually an arrow (`() => Date.now()`), but a bare expression
 * is legal too. Emitting the arrow verbatim would hand the target a function
 * object where a value is expected, so a function form is invoked here.
 */
export function kvCallable(fn: string): string {
  return /^\([^)]*\)\s*=>/.test(fn) || /^function\b/.test(fn) ? `(${fn})()` : fn;
}

/**
 * The `$kv(compute, ttl)` declarations a script makes: name -> the compute
 * expression and its TTL in seconds.
 *
 * `$kv` is a server-side memo on the web - the server computes the value once
 * per TTL window and serializes it into the state, so the browser never runs the
 * function. A target with no server at load time therefore has nothing to seed
 * the field with unless it evaluates the function itself; that is what this
 * makes possible, and it is why the value must not be baked at export time.
 */
export function kvDeclarations(script: string): Array<{ name: string; fn: string; ttl: string }> {
  const out: Array<{ name: string; fn: string; ttl: string }> = [];
  for (const m of script.matchAll(/\b(?:let|const|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*\$kv\b(?:<[^>]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const args = sliceBalanced(script, open);
    if (args === null) continue;
    const split = splitTopLevel(args);
    if (!split.length) continue;
    const ttl = split.length > 1 ? (split[1].trim() || '300') : '300';
    out.push({ name: m[1], fn: split[0].trim(), ttl });
  }
  return out;
}

/** One `$effect(...)` call as the target sees it. */
export interface EffectSource {
  /** The argument verbatim - what to name in a warning. */
  arg: string;
  /** The statements to run, when the rune carries a body the target can translate. */
  body: string | null;
  /** `$effect(bump)` - the script function to call instead of a body. */
  call: string | null;
}

/**
 * The `$effect` calls a script makes, in source order.
 *
 * On the web the rune re-runs whenever a signal it read moves. A compiled target
 * has no tracking, so there are only two honest readings: replay the body after
 * every recompute pass (what the mini-program runtime does), or say out loud
 * that the body is dropped. Silently losing it is the worst of the three, because
 * the field an effect maintains then keeps its initial value forever and nothing
 * tells the user why.
 */
export function effectBodies(script: string): EffectSource[] {
  const out: EffectSource[] = [];
  let i = 0;
  for (;;) {
    const at = script.indexOf('$effect', i);
    if (at < 0) break;
    // `.${'$'}effect` / `my$effect` is somebody else's identifier.
    if (/[A-Za-z0-9_$.]/.test(script[at - 1] ?? '')) { i = at + 7; continue; }
    let open = at + 7;
    while (open < script.length && /\s/.test(script[open])) open++;
    if (script[open] !== '(') { i = at + 7; continue; }
    const close = matchDelim(script, open);
    if (close < 0) { i = at + 7; continue; }
    const arg = script.slice(open + 1, close).trim();
    i = close + 1;
    if (!arg) continue;
    out.push({ arg, body: effectBodyOf(arg), call: /^[A-Za-z_$][\w$]*$/.test(arg) ? arg : null });
  }
  return out;
}

/** The statement list of an effect argument, or null when it is not a body. */
function effectBodyOf(arg: string): string | null {
  const src = arg.replace(/^\s*async\s+/, '');
  // `function name? (…) {…}` / `(…) => {…}` / `x => {…}` - a block body.
  let m = /^\s*(?:function\s*(?:[A-Za-z_$][\w$]*\s*)?)?\(([^()]*)\)\s*(?::[^=>]*)?(?:=>)?\s*\{([\s\S]*)\}$/.exec(src);
  if (m) return m[2].trim();
  m = /^\s*(?:function\s*)?([A-Za-z_$][\w$]*)\s*(?::[^=>]*)?=>\s*\{([\s\S]*)\}$/.exec(src);
  if (m) return m[2].trim();
  // `… => expr` - one statement, which is what an assignment or a call is.
  m = /^\s*(?:function\s*[A-Za-z_$][\w$]*\s*)?\(([^()]*)\)\s*(?::[^=>]*)?=>\s*([\s\S]+)$/.exec(src);
  if (m) return m[2].trim();
  m = /^\s*(?:function\s*)?([A-Za-z_$][\w$]*)\s*(?::[^=>]*)?=>\s*([\s\S]+)$/.exec(src);
  if (m && m[2].trim() !== src.replace(/^\s*async\s+/, '').trim()) return m[2].trim();
  return null;
}

/**
 * A one-line note for a target that cannot run the rune yet. Kept in one place so
 * every emitter words the same loss the same way.
 */
export function effectDropWarning(target: string, count: number): string {
  return `${target}: ${count} $effect ${count === 1 ? 'body does' : 'bodies do'} not run on this platform - a field an effect maintains keeps its initial value (a $derived of the same inputs is live)`;
}

