// `rosetack check`: the project's own TypeScript over every .rose script, a
// conservative template-identifier pass, and one diagnostic shape for both.
//
// esbuild strips types without checking them, so a wrong argument type or a
// typo in an interface is invisible at build time: the build succeeds and the
// bug ships. The same is true of a template: `{titel}` renders nothing and
// ships a page with a hole. This module closes both holes:
//
// - scripts are extracted at their exact source position (newlines and columns
//   preserved), so a TypeScript diagnostic names the .rose file, its line and
//   its column;
// - a template identifier that no script declaration, import, template binding
//   (each item, await branch, snippet parameter, {@const}), imported/ancestor
//   slot prop, project global or framework/JS global declares is reported as
//   E-TMPL - and an expression that does not parse is skipped, never guessed
//   at (zero false positives beats one more catch);
// - the project's tsconfig is used when it exists (include/exclude/paths/strict
//   all respected); without one a fixed conservative strict program runs.
//
// Build calls this when a project has a tsconfig and `typecheck` is not 'off';
// the CLI's `check` command always runs it.

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { pathToFileURL, fileURLToPath } from 'url';
import {
  codeFrame, extractExports, RoseError, scanComponentFiles, scanRoseFiles, scriptOf, templateExprSpans,
} from '../compiler/index.js';
import { contentTypeDeclarations } from './content.js';
import type * as ts from 'typescript';

export interface CheckResult {
  issues: RoseError[];
  /** .rose files whose script blocks joined the TypeScript program */
  scripts: number;
  /** .rose files whose template was scanned */
  templates: number;
  /** the tsconfig the program used, when the project has one */
  tsconfig?: string;
  /** set when the TypeScript half could not run (a build skips instead of failing) */
  tsSkipped?: string;
}

export interface CheckOptions {
  /** run the TypeScript program; false is `--no-check` (template lint only) */
  full?: boolean;
  /** missing typescript is an E-TS-MISSING issue instead of a silent skip */
  requireTypeScript?: boolean;
}

const norm = (f: string): string => path.resolve(f).replace(/\\/g, '/');

function nextTo(rel: string[]): string | undefined {
  return rel.map((r) => fileURLToPath(new URL(r, import.meta.url))).find((p) => fs.existsSync(p));
}

async function loadTypeScript(root: string): Promise<typeof ts | null> {
  try {
    const req = createRequire(pathToFileURL(path.join(root, 'package.json')).href);
    const mod = await import(pathToFileURL(req.resolve('typescript')).href) as typeof ts & { default?: typeof ts };
    const api = (mod && mod.ScriptTarget ? mod : mod.default) as typeof ts | undefined;
    return api && api.ScriptTarget ? api : null;
  } catch {
    return null;
  }
}

// A code block, exactly the definition the compiler builds with: a <script>
// that carries type= or src= is data (JSON-LD), not page code.
const CODE_SCRIPT_RE = /<script\b(?![^>]*\b(?:type|src)=)[^>]*>([\s\S]*?)<\/script>/g;
const RAW_ELEMENT_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;

/**
 * The same text with [from, to) blanked - newlines and carriage returns kept,
 * every other character a space. Ranges are spliced, never copied character by
 * character: a 30k-line page costs one pass over the blanked stretches instead
 * of three `[...source]` arrays (and the splice keeps UTF-16 offsets exact -
 * a spread of `[...source]` walks code points, so one emoji above a script
 * block used to shift every offset below it by one).
 */
function blankRange(source: string, from: number, to: number): string {
  return source.slice(from, to).replace(/[^\n\r]/g, ' ');
}

/**
 * The script blocks at their true source positions: every non-script byte
 * becomes a space (newlines kept), so a TypeScript line/column IS the .rose
 * line/column - including a second `<script lang="ts">` block below the first.
 */
function virtualScript(source: string): { text: string; blocks: number } {
  // Walk the code blocks in order, blanking the gap before each and copying
  // the block itself verbatim: the template never reaches TypeScript.
  let text = '';
  let at = 0;
  let blocks = 0;
  for (const m of source.matchAll(CODE_SCRIPT_RE)) {
    const codeStart = m.index! + m[0].indexOf('>') + 1;
    const codeEnd = codeStart + m[1].length;
    text += blankRange(source, at, codeStart) + source.slice(codeStart, codeEnd);
    at = codeEnd;
    blocks++;
  }
  text += blankRange(source, at, source.length);
  return { text: text + '\nexport {};', blocks };
}

/** The markup with scripts, styles, noscript interiors and HTML comments
 *  blanked (same length, newlines kept): CSS braces and JS code are not
 *  template expressions. */
function maskedTemplate(source: string): string {
  const ranges: Array<[number, number]> = [];
  for (const m of source.matchAll(RAW_ELEMENT_RE)) ranges.push([m.index!, m.index! + m[0].length]);
  for (const m of source.matchAll(/<!--[\s\S]*?-->/g)) ranges.push([m.index!, m.index! + m[0].length]);
  if (ranges.length === 0) return source;
  // Sorted, overlaps clipped: a comment inside <style> is blanked once.
  ranges.sort((a, b) => a[0] - b[0]);
  let text = '';
  let at = 0;
  for (const [from, to] of ranges) {
    if (to <= at) continue;
    const start = from > at ? from : at;
    text += source.slice(at, start) + blankRange(source, start, to);
    at = to;
  }
  return text + source.slice(at);
}

function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineColumn(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}

/** Globals a template reads on any runtime, plus server-only names a shared
 *  script may use (`process.env` in an api route helper). */
const JS_GLOBALS = new Set([
  'globalThis', 'window', 'document', 'navigator', 'location', 'history', 'screen', 'localStorage', 'sessionStorage',
  'console', 'crypto', 'performance', 'fetch', 'Request', 'Response', 'Headers', 'FormData', 'URL', 'URLSearchParams',
  'AbortController', 'AbortSignal', 'Blob', 'File', 'FileReader', 'EventSource', 'WebSocket', 'TextEncoder', 'TextDecoder',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
  'structuredClone', 'atob', 'btoa', 'Math', 'JSON', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'BigInt', 'Proxy', 'Reflect', 'Intl', 'Array', 'Object', 'String',
  'Number', 'Boolean', 'Function', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI',
  'encodeURIComponent', 'decodeURIComponent', 'undefined', 'NaN', 'Infinity', 'alert', 'confirm', 'prompt', 'matchMedia',
  'getComputedStyle', 'customElements', 'scheduler', 'indexedDB',
  'process', 'Buffer', 'global', '__dirname', '__filename', 'require', 'module', 'exports',
]);

const COMPILER_KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'await',
  'async', 'of', 'as', 'satisfies',
]);

/** Bound names of a destructuring pattern / parameter list / identifier. */
function bindingNames(pat: string): string[] {
  const inner = pat.replace(/^[{[]/, '').replace(/[}\]]$/, '');
  return inner.split(',').map((part) => {
    const noDefault = part.split('=')[0].trim();
    const colon = noDefault.indexOf(':');
    return colon >= 0 ? noDefault.slice(0, colon).trim() : noDefault;
  }).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
}

function nodeBindingNames(tsMod: typeof ts, name: ts.BindingName, out: Set<string>): void {
  if (tsMod.isIdentifier(name)) { out.add(name.text); return; }
  for (const element of name.elements) {
    if (tsMod.isOmittedExpression(element)) continue;
    nodeBindingNames(tsMod, element.name, out);
  }
}

/**
 * Every name ANY scope of the script binds: module declarations, imports,
 * function parameters, locals, catch clauses... A template only sees module
 * scope, but collecting every binding keeps the pass over-approximate - it can
 * miss a bug, it never invents one.
 */
function scriptNames(tsMod: typeof ts, script: string): Set<string> {
  const names = new Set<string>();
  const sf = tsMod.createSourceFile('script.ts', script, tsMod.ScriptTarget.Latest, true, tsMod.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (tsMod.isVariableDeclaration(node)) {
      nodeBindingNames(tsMod, node.name, names);
      const init = node.initializer;
      if (init && tsMod.isCallExpression(init) && tsMod.isIdentifier(init.expression)
        && ['$state', '$data', '$kv', '$persist', '$derived'].includes(init.expression.text)
        && tsMod.isIdentifier(node.name)) {
        const n = node.name.text;
        names.add('set' + n.charAt(0).toUpperCase() + n.slice(1));
      }
    } else if (tsMod.isParameter(node)) {
      nodeBindingNames(tsMod, node.name, names);
    } else if (tsMod.isFunctionDeclaration(node) || tsMod.isClassDeclaration(node)
      || tsMod.isEnumDeclaration(node) || tsMod.isInterfaceDeclaration(node) || tsMod.isTypeAliasDeclaration(node)) {
      if (node.name) names.add(node.name.text);
    } else if (tsMod.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause) {
        if (clause.name) names.add(clause.name.text);
        const nb = clause.namedBindings;
        if (nb && tsMod.isNamespaceImport(nb)) names.add(nb.name.text);
        else if (nb && tsMod.isNamedImports(nb)) for (const el of nb.elements) names.add(el.name.text);
      }
    } else if (tsMod.isCatchClause(node) && node.variableDeclaration) {
      nodeBindingNames(tsMod, node.variableDeclaration.name, names);
    }
    tsMod.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** `declare function/var/class` names anywhere in an ambient file. */
function ambientNames(tsMod: typeof ts, text: string): Set<string> {
  const names = new Set<string>();
  const sf = tsMod.createSourceFile('ambient.d.ts', text, tsMod.ScriptTarget.Latest, true, tsMod.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (tsMod.isVariableStatement(node)) for (const decl of node.declarationList.declarations) nodeBindingNames(tsMod, decl.name, names);
    else if (tsMod.isFunctionDeclaration(node) || tsMod.isClassDeclaration(node)) {
      if (node.name) names.add(node.name.text);
    }
    tsMod.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

function regexAmbientNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\bdeclare\s+(?:function|var|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  return names;
}

/** Slot props declared by imported components and ancestor layouts: the
 *  caller's slot content renders with those names in scope. */
function slotProps(file: string, root: string): Set<string> {
  const out = new Set<string>();
  const collect = (source: string): void => {
    for (const slot of source.matchAll(/<slot\b([^>]*)>/g)) {
      for (const attr of slot[1].matchAll(/\b([A-Za-z_$][\w$]*)\s*=/g)) {
        if (attr[1] !== 'name') out.add(attr[1]);
      }
    }
  };
  try {
    const source = fs.readFileSync(file, 'utf-8');
    const script = virtualScript(source).text;
    for (const m of script.matchAll(/import\s+[\s\S]*?\s+from\s+['"]([^'"]+\.rose)['"]/g)) {
      const target = path.resolve(path.dirname(file), m[1]);
      try { collect(fs.readFileSync(target, 'utf-8')); } catch { /* a missing import is TS's diagnostic */ }
    }
  } catch { /* vanished */ }
  // A layout wraps the page: its <slot ...> props are the page template's scope.
  // A layout ITSELF receives from the layout above it - its own slot attributes
  // are what it hands DOWN, so the walk starts at its parent's directory.
  const pagesDir = path.join(root, 'src', 'pages');
  let dir = path.dirname(file);
  if (path.basename(file) === '_layout.rose') dir = path.dirname(dir);
  while (dir === pagesDir || dir.startsWith(pagesDir + path.sep)) {
    try { collect(fs.readFileSync(path.join(dir, '_layout.rose'), 'utf-8')); } catch { /* no layout at this level */ }
    if (dir === pagesDir) break;
    dir = path.dirname(dir);
  }
  return out;
}

/** The PascalCase component name a file answers to: `StatCard.rose` ->
 *  `StatCard`, `stat-card.rose` -> `StatCard` (a kebab tag in the markup). */
function componentName(file: string): string {
  return path
    .basename(file, '.rose')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * The props each component is HANDED by its call sites - the names its
 * template reads as bare identifiers.
 *
 * `src/components/StatCard.rose` rendering `{value}` / `{label}` is correct
 * markup: the caller writes `<StatCard value={…} label={…}/>` and the compiler
 * puts those attributes in the component's scope. Without this scan the
 * template pass only knew `export let`, so every props-by-call-site component
 * was reported `E-TMPL … nothing declares it` - and a project that never
 * declared them (0.2.6 accepted that) turned its whole check red.
 *
 * A tag with a spread (`<StatCard {...props}/>`) names no attributes, so that
 * component's scope is OPEN and its template is not name-checked at all: the
 * pass only reports what it can prove.
 */
interface CallSiteScope {
  props: Set<string>;
  open: boolean;
}

function callSiteScopes(sources: Array<{ file: string; source: string }>): Map<string, CallSiteScope> {
  const scopes = new Map<string, CallSiteScope>();
  for (const { source } of sources) {
    // Comments are not markup; a commented-out example must not declare props.
    const clean = source.replace(/<!--[\s\S]*?-->/g, '');
    for (const tag of clean.matchAll(/<([A-Z][\w$]*|[a-z][\w$]*-[\w$-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
      const name = componentName(tag[1] + '.rose');
      const attrs = tag[2];
      // A lower-case tag with no dash is an HTML element (div, span), not a
      // component; only a PascalCase or a kebab tag can be one.
      if (tag[1] === tag[1].toLowerCase() && !tag[1].includes('-')) continue;
      const scope = scopes.get(name) ?? { props: new Set<string>(), open: false };
      if (/\{\s*\.\.\./.test(attrs)) scope.open = true;
      // Every attribute name, `name=value` or bare (`<Card active/>` - the
      // compiler reads a bare attribute as `active={true}`). Stripping the
      // values first keeps a value's own words out of the set while staying a
      // cheap over-approximation: a wrong extra prop name is never a false
      // report, a missing one is.
      const stripped = attrs.replace(/=\s*("[^"]*"|'[^']*'|\{[^}]*\}|[^\s>]+)/g, '');
      for (const attr of stripped.matchAll(/[A-Za-z_$][\w$-]*/g)) scope.props.add(attr[0]);
      scopes.set(name, scope);
    }
  }
  return scopes;
}

/** Snippet names, each/await/{@const} bindings across the whole template.
 *  Collected file-wide on purpose: a name bound anywhere is never reported,
 *  which keeps the pass at zero false positives. */
function templateBindings(masked: string): Set<string> {
  const out = new Set<string>();
  for (const span of templateExprSpans(masked)) {
    const expr = span.expr;
    if (/^\s*\/(?:if|each|await|key|snippet|boundary|island|defer)\s*$/.test(expr)) continue;
    const each = /^\s*#each\s+([\s\S]+?)\s+as\s+(\{[^{}]*\}|\[[^[\]]*\]|\w+)(?:\s*,\s*(\w+))?(?:\s*\([\s\S]+\))?\s*$/.exec(expr);
    if (each) {
      for (const n of bindingNames(each[2])) out.add(n);
      if (each[3]) out.add(each[3]);
    }
    const awaitM = /^\s*#await\s+[\s\S]+?\s+(?:then|catch)\s+([A-Za-z_$][\w$]*)\s*$/.exec(expr);
    if (awaitM) out.add(awaitM[1]);
    const branch = /^\s*:(?:then|catch)\s+([A-Za-z_$][\w$]*)\s*$/.exec(expr);
    if (branch) out.add(branch[1]);
    const snippet = /^\s*#snippet\s+(\w+)(?:\s*\(([\s\S]*)\))?\s*$/.exec(expr);
    if (snippet) {
      out.add(snippet[1]);
      for (const n of bindingNames(snippet[2] ?? '')) out.add(n);
    }
    const constant = /^\s*@const\s+([A-Za-z_$][\w$]*)\s*=/.exec(expr);
    if (constant) out.add(constant[1]);
  }
  return out;
}

/** A TS-parsed expression's identifier references (offsets inside `expr`).
 *  Null when the expression does not parse or no parser is available: the
 *  caller then only checks a lone identifier, never guessing. */
function expressionNames(tsMod: typeof ts | null, expr: string): Array<{ name: string; offset: number }> | null {
  if (!tsMod) return null;
  const prefix = 'const __rose_check = (';
  const text = prefix + expr + '\n);';
  const sf = tsMod.createSourceFile('expr.ts', text, tsMod.ScriptTarget.Latest, true, tsMod.ScriptKind.TS);
  if ((sf as unknown as { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length > 0) return null;
  const stmt = sf.statements[0];
  if (!stmt || !tsMod.isVariableStatement(stmt)) return null;
  const init = stmt.declarationList.declarations[0]?.initializer;
  if (!init) return null;
  // Names declared INSIDE the expression (arrow/function params, local vars) are
  // out of scope for the template: over-approximate the set, never under-.
  const locals = new Set<string>();
  const collectLocals = (node: ts.Node): void => {
    if (tsMod.isParameter(node)) nodeBindingNames(tsMod, node.name, locals);
    else if (tsMod.isVariableDeclaration(node)) nodeBindingNames(tsMod, node.name, locals);
    else if (tsMod.isFunctionDeclaration(node) || tsMod.isClassDeclaration(node)) {
      if (node.name) locals.add(node.name.text);
    } else if (tsMod.isCatchClause(node) && node.variableDeclaration) nodeBindingNames(tsMod, node.variableDeclaration.name, locals);
    tsMod.forEachChild(node, collectLocals);
  };
  collectLocals(init);
  const out: Array<{ name: string; offset: number }> = [];
  const inType = (node: ts.Node): boolean => {
    for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
      if (tsMod.isTypeNode(p)) return true;
      if (tsMod.isExpression(p) || tsMod.isStatement(p)) return false;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (tsMod.isIdentifier(node)) {
      const p = node.parent;
      const isName = !!p && (
        (p as ts.NamedDeclaration).name === node
        || (tsMod.isBindingElement(p) && (p.propertyName === node || p.name === node))
        || (tsMod.isPropertyAccessExpression(p) && p.name === node)
        || (tsMod.isPropertyAssignment(p) && p.name === node)
        || (tsMod.isQualifiedName(p) && p.right === node)
        || tsMod.isMetaProperty(p)
        || (tsMod.isLabeledStatement(p) && p.label === node)
        || (tsMod.isBreakOrContinueStatement(p) && p.label === node)
      );
      if (!isName && !locals.has(node.text) && !inType(node)) {
        out.push({ name: node.text, offset: node.getStart(sf) - prefix.length });
      }
    }
    tsMod.forEachChild(node, visit);
  };
  visit(init);
  return out;
}

/** Declarations from the script without a TypeScript parser (used only by
 *  the template pass when the project has none): over-captures on purpose. */
function regexScriptNames(script: string): Set<string> {
  const names = new Set<string>();
  const add = (pat: RegExp): void => { for (const m of script.matchAll(pat)) for (const n of bindingNames(m[1])) names.add(n); };
  add(/\b(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)/g);
  add(/\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g);
  add(/\bclass\s+([A-Za-z_$][\w$]*)/g);
  for (const m of script.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\$(state|data|kv|persist|derived)\b/g)) {
    names.add('set' + m[1].charAt(0).toUpperCase() + m[1].slice(1));
  }
  for (const m of script.matchAll(/import\s+([\s\S]*?)\s+from\s+['"]/g)) {
    for (const n of bindingNames(m[1].replace(/\btype\b/g, ''))) names.add(n);
    const def = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(m[1]);
    if (def) names.add(def[1]);
    for (const ns of m[1].matchAll(/\*\s+as\s+([A-Za-z_$][\w$]*)/g)) names.add(ns[1]);
  }
  for (const m of script.matchAll(/\b(?:async\s+)?(?:function\s+)?[A-Za-z_$][\w$]*\s*\(([^)]*)\)/g)) {
    for (const n of bindingNames(m[1])) names.add(n);
  }
  return names;
}

/** Every global value the TypeScript libs declare (`TextEncoder`,
 *  `structuredClone`, ...): a name that resolves there is data, not a typo. */
function libGlobalNames(tsMod: typeof ts): Set<string> {
  const names = new Set<string>();
  const scan = (file: string): void => {
    try {
      const text = fs.readFileSync(file, 'utf-8');
      for (const m of text.matchAll(/\bdeclare\s+(?:var|let|const|function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
    } catch { /* unreadable lib: the curated set still applies */ }
  };
  try {
    const libDir = path.dirname(tsMod.getDefaultLibFilePath({}));
    for (const name of fs.readdirSync(libDir)) if (/^lib\..*\.d\.ts$/.test(name)) scan(path.join(libDir, name));
  } catch { /* a stripped install */ }
  return names;
}

/** Globals declared by the project's own declaration files under src/ - a
 *  project-level `declare const APP_VERSION` is data a template may read. */
function projectGlobalNames(tsMod: typeof ts | null, root: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.rosetack')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.name.endsWith('.d.ts')) continue;
      try {
        const text = fs.readFileSync(full, 'utf-8');
        for (const n of tsMod ? ambientNames(tsMod, text) : regexAmbientNames(text)) names.add(n);
      } catch { /* unreadable declaration: skip */ }
    }
  };
  walk(path.join(root, 'src'));
  return names;
}

/** The framework's own globals: the shipped d.ts plus the runtime's `$`
 *  exports (a few helpers exist only in the runtime). */
function frameworkGlobals(tsMod: typeof ts | null, root: string): Set<string> {
  const names = new Set<string>(JS_GLOBALS);
  if (tsMod) for (const n of libGlobalNames(tsMod)) names.add(n);
  for (const n of projectGlobalNames(tsMod, root)) names.add(n);
  const typesFile = nextTo(['./types/rosetack.d.ts', '../types/rosetack.d.ts', '../src/types/rosetack.d.ts']);
  if (typesFile) {
    try {
      const text = fs.readFileSync(typesFile, 'utf-8');
      for (const n of tsMod ? ambientNames(tsMod, text) : regexAmbientNames(text)) names.add(n);
    } catch { /* the check reports a missing d.ts itself */ }
  }
  const runtimeSource = nextTo(['../runtime/index.ts', '../src/runtime/index.ts']);
  if (runtimeSource) {
    try {
      const text = fs.readFileSync(runtimeSource, 'utf-8');
      for (const m of text.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+(\$[A-Za-z_$][\w$]*)/g)) names.add(m[1]);
    } catch { /* optional */ }
  }
  return names;
}

interface TemplateCheckContext {
  file: string;
  declared: Set<string>;
  bindings: Set<string>;
  builtins: Set<string>;
  tsMod: typeof ts | null;
  starts: number[];
  /** A spread call site names no attributes: the component's scope cannot be
   *  enumerated, so the pass reports nothing rather than guessing. */
  openScope?: boolean;
}

/** Levenshtein distance <= 1, or one adjacent transposition - a misspelling,
 *  not an unknown. `titel` for `title` is the typo every user makes and plain
 *  edit distance 1 would miss it. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  if (long.length === short.length) {
    if (short.slice(i + 1) === long.slice(i + 1)) return true;
    // One swap: `titel` / `title`.
    return short.slice(i + 2) === long.slice(i + 2) && short[i] === long[i + 1] && short[i + 1] === long[i];
  }
  return short.slice(i) === long.slice(i + 1);
}

function checkTemplate(masked: string, ctx: TemplateCheckContext, issues: RoseError[]): void {
  const { file, tsMod, starts, declared, bindings, builtins } = ctx;
  if (ctx.openScope) return;
  const known = (name: string): boolean => declared.has(name) || bindings.has(name) || builtins.has(name) || COMPILER_KEYWORDS.has(name);
  const knownNames = (): string[] => [...declared, ...bindings, ...builtins];
  // The character just before a span says what position it is in: an event
  // handler (`on:click={bump}`) must exist, and a near-miss of a declared name
  // is a typo. Everything else - a name the CALL SITE supplies, a layout
  // injection, a future framework binding - is unproven, so it warns instead of
  // failing a build. `checkErrors` counts E- only.
  const beforeSpan = (offset: number): string => masked.slice(Math.max(0, offset - 24), offset);
  const report = (name: string, offset: number): void => {
    if (known(name)) return;
    const at = lineColumn(starts, offset);
    const near = beforeSpan(offset);
    const handler = /\bon:[a-z-]+\s*=\s*\{?\s*$/.test(near);
    const typo = knownNames().some((k) => k.length > 2 && oneEditApart(k, name));
    const fatal = handler || typo;
    issues.push(new RoseError(fatal ? 'E-TMPL' : 'W-TMPL', `template uses '${name}', but nothing declares it`, {
      file,
      line: at.line,
      column: at.column,
      hint: fatal
        ? `declare it in the <script> block (let ${name} = $state(...)), import it, or fix the spelling - template identifiers are checked against the script`
        : `declare it in the <script> block, or pass it as a prop from the call site - a name the checker cannot see only warns`,
    }));
  };
  const checkExpr = (expr: string, exprOffset: number): void => {
    const ids = expressionNames(tsMod, expr);
    if (ids) {
      for (const id of ids) report(id.name, exprOffset + id.offset);
      return;
    }
    // No parser (or the expression does not parse): only a lone identifier is
    // certain enough to report.
    const lone = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(expr);
    if (lone) report(lone[1], exprOffset + expr.indexOf(lone[1]));
  };

  for (const span of templateExprSpans(masked)) {
    const raw = span.expr;
    const exprOffset = span.start + 1;
    const at = (part: string): number => exprOffset + raw.indexOf(part);
    if (/^\s*\/(?:if|each|await|key|snippet|boundary|island|defer)\s*$/.test(raw)) continue;
    if (/^\s*:(?:else|then|catch|fallback)\b/.test(raw)) {
      const elseIf = /^\s*:else\s+if\s+([\s\S]+)$/.exec(raw);
      if (elseIf) checkExpr(elseIf[1], at(elseIf[1]));
      continue;
    }
    const each = /^\s*#each\s+([\s\S]+?)\s+as\s+(\{[^{}]*\}|\[[^[\]]*\]|\w+)(?:\s*,\s*(\w+))?(?:\s*\(([\s\S]+)\))?\s*$/.exec(raw);
    if (each) {
      checkExpr(each[1], at(each[1]));
      // The key expression is evaluated inside the each scope: its own parens
      // are the last ones in the head, so locate it from there.
      if (each[4] && each[4].trim()) checkExpr(each[4], exprOffset + raw.lastIndexOf('(') + 1);
      continue;
    }
    const awaitM = /^\s*#await\s+([\s\S]+?)(?:\s+(?:then|catch)\s+[A-Za-z_$][\w$]*)?\s*$/.exec(raw);
    if (awaitM) {
      checkExpr(awaitM[1], at(awaitM[1]));
      continue;
    }
    if (/^\s*#snippet\b/.test(raw)) continue;
    const plain = /^\s*#(?:if|key)\s+([\s\S]+)$/.exec(raw);
    if (plain) {
      checkExpr(plain[1], at(plain[1]));
      continue;
    }
    if (/^\s*#(?:boundary|island|defer)\b/.test(raw)) continue;
    const constant = /^\s*@const\s+[A-Za-z_$][\w$]*\s*=([\s\S]*)$/.exec(raw);
    if (constant) {
      checkExpr(constant[1], at(constant[1]));
      continue;
    }
    const html = /^\s*@(?:html|debug)\s+([\s\S]+)$/.exec(raw);
    if (html) {
      checkExpr(html[1], at(html[1]));
      continue;
    }
    const render = /^\s*@render\s+([\s\S]+)$/.exec(raw);
    if (render) {
      checkExpr(render[1], at(render[1]));
      continue;
    }
    if (/^\s*@(?:const|html|debug|render)\b/.test(raw)) continue;
    // A spread (component props) is not an expression of its own: blank the dots.
    const expr = raw.replace(/^(\s*)\.\.\./, '$1   ');
    checkExpr(expr, exprOffset);
  }
}

/** The project's tsconfig, when it exists. A broken one is a hard error - a
 *  check that silently ignores its config is worse than no check. */
function tsconfigOptions(tsMod: typeof ts, root: string): { options: ts.CompilerOptions; fileNames: string[]; configPath: string } | null {
  const configPath = path.resolve(root, 'tsconfig.json');
  if (!fs.existsSync(configPath)) return null;
  const bad = (line: number, column: number, message: string): never => {
    throw { tsconfig: configPath, line, column, message };
  };
  const locate = (d: ts.Diagnostic): { line: number; column: number } => {
    if (!d.file || typeof d.start !== 'number') return { line: 1, column: 1 };
    const pos = tsMod.getLineAndCharacterOfPosition(d.file, d.start);
    return { line: pos.line + 1, column: pos.character + 1 };
  };
  // TypeScript asserts a diagnostic's file path equals the one it was handed;
  // on Windows its parser writes forward slashes, so hand it the same shape.
  const read = tsMod.readConfigFile(configPath.replace(/\\/g, '/'), tsMod.sys.readFile);
  if (read.error) {
    const where = locate(read.error);
    bad(where.line, where.column, tsMod.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  const parsed = tsMod.parseJsonConfigFileContent(read.config, tsMod.sys, root, {}, configPath);
  // 18003 "No inputs were found" is not a broken config: a project whose
  // tsconfig lists only `src/**/*.ts` has no files yet, and the .rose scripts
  // are virtual. 18002 (an empty "files" list) is the same shape. Everything
  // else at error level is a real problem.
  const fatal = parsed.errors.find((d) => d.category === tsMod.DiagnosticCategory.Error && d.code !== 18003 && d.code !== 18002);
  if (fatal) {
    const where = locate(fatal);
    bad(where.line, where.column, tsMod.flattenDiagnosticMessageText(fatal.messageText, '\n'));
  }
  return { options: parsed.options, fileNames: parsed.fileNames, configPath };
}

function generatedTypeFiles(root: string): string[] {
  const dir = path.join(root, 'src', '.rosetack');
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.ts')) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

const BUILTIN_OPTIONS = (tsMod: typeof ts): ts.CompilerOptions => ({
  noEmit: true,
  strict: true,
  target: tsMod.ScriptTarget.ES2022,
  module: tsMod.ModuleKind.ESNext,
  moduleResolution: tsMod.ModuleResolutionKind.Bundler,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  allowNonTsExtensions: true,
  allowImportingTsExtensions: true,
  skipLibCheck: true,
});

/** Fill the handful of options whose absence would silently degrade a program
 *  (TS defaults target/module to ES5/CommonJS when a tsconfig omits them) and
 *  make sure a check never writes into the project. */
function withDefaults(tsMod: typeof ts, options: ts.CompilerOptions): ts.CompilerOptions {
  const out: ts.CompilerOptions = { ...options };
  if (out.target === undefined) out.target = tsMod.ScriptTarget.ES2022;
  if (out.module === undefined) out.module = tsMod.ModuleKind.ESNext;
  if (out.moduleResolution === undefined) out.moduleResolution = tsMod.ModuleResolutionKind.Bundler;
  out.noEmit = true;
  out.allowNonTsExtensions = true;
  out.allowImportingTsExtensions = true;
  out.incremental = false;
  out.composite = false;
  out.declaration = false;
  out.declarationMap = false;
  out.emitDeclarationOnly = false;
  return out;
}

/** The script's relative imports resolved the way the build resolves them:
 *  `./runtime.js` is the framework runtime, a neighbour resolves from the
 *  source dir, and the flat build dir stays a fallback for compiled layouts.
 *  `.rose` specifiers are left alone: their virtual `.d.ts` is the module. */
/**
 * The one rewrite the checker must perform before it type-checks: an assignment
 * to a `.rose` state binding. `open = !open` is a WRITE the compiler turns into
 * the generated setter; a TypeScript callable type can never be an assignment
 * target, so checking the raw text would report a correct script as broken.
 *
 * The rewrite keeps the statement's length (the left side is replaced by the
 * same number of characters where it can be) so line and column numbers still
 * point at the .rose source. When it cannot keep the length, the diagnostic for
 * that file is about the rewritten text, and `rosetack check`'s own position is
 * still the .rose file: the length difference is at most the setter name.
 */
function wireImports(script: string, file: string, root: string, runtimeSource: string | undefined): string {
  const flatDir = path.join(root, '.rosetack-build', 'check-flat');
  return script.replace(/(from\s*['"])(\.{1,2}(?:\/[^'"]*)+)(['"])/g, (_mm, pre: string, spec: string, post: string) => {
    if (/\.rose$/.test(spec)) return _mm;
    const sourceAbs = path.resolve(path.dirname(file), spec);
    const flatAbs = path.resolve(flatDir, spec);
    const locate = (abs: string): string | undefined =>
      [abs, `${abs}.ts`, `${abs}.tsx`, `${abs}.js`, `${abs}.mjs`, path.join(abs, 'index.ts'), path.join(abs, 'index.js')]
        .find((p) => fs.existsSync(p));
    const cand = locate(sourceAbs) ?? locate(flatAbs);
    if (!cand && runtimeSource && /(?:^|\/)runtime\.js$/.test(spec)) return pre + norm(runtimeSource) + post;
    if (!cand) return _mm;
    return pre + norm(cand) + post;
  });
}

/** Project tsconfig path, when the project has one (what the build hook asks). */
export function projectTsconfig(root: string): string | null {
  const file = path.join(path.resolve(root), 'tsconfig.json');
  return fs.existsSync(file) ? file : null;
}

export async function runCheck(rootArg: string, opts: CheckOptions = {}): Promise<CheckResult> {
  const root = path.resolve(rootArg);
  const full = opts.full !== false;
  const result: CheckResult = { issues: [], scripts: 0, templates: 0 };
  const files = [...(await scanRoseFiles(root)), ...(await scanComponentFiles(root))];
  if (files.length === 0) {
    result.issues.push(new RoseError(
      'E-ROUTE',
      `no .rose pages found under ${path.join(root, 'src', 'pages')} - run rosetack check from a project root, or pass one: rosetack check <dir>`,
      { hint: 'create src/pages/index.rose in that directory (or run the command from the project root)' },
    ));
    return result;
  }

  const tsMod = await loadTypeScript(root);
  const typesFile = nextTo(['./types/rosetack.d.ts', '../types/rosetack.d.ts', '../src/types/rosetack.d.ts']);
  const runtimeSource = nextTo(['../runtime/index.ts', '../src/runtime/index.ts']);
  const generated = generatedTypeFiles(root);
  const generatedNorm = new Set(generated.map(norm));
  // The build writes src/.rosetack/content.ts from each collection's _schema.ts.
  // A checkout can carry a stale copy (a collection added without a build), and
  // blaming the page for it would be a false positive: regenerate it in memory,
  // exactly as the build does, and keep the on-disk routes.ts.
  const contentTypes = contentTypeDeclarations(path.join(root, 'src', 'content'));
  const virtualGenerated = new Map<string, string>();
  if (contentTypes) virtualGenerated.set(norm(path.join(root, 'src', '.rosetack', 'content.ts')), contentTypes);
  for (const n of virtualGenerated.keys()) generatedNorm.add(n);
  const builtins = frameworkGlobals(tsMod, root);

  // ---- templates ---------------------------------------------------------
  const sources = await Promise.all(files.map(async (file) => ({ file, source: await fs.promises.readFile(file, 'utf-8') })));
  const scopes = callSiteScopes(sources);
  for (const { file, source } of sources) {
    const script = virtualScript(source);
    const declared = tsMod ? scriptNames(tsMod, script.text) : regexScriptNames(script.text);
    const bindings = templateBindings(maskedTemplate(source));
    // A component's props arrive from its call sites; a layout's from the
    // ancestor layout's <slot>, and a page's from the layout that wraps it.
    const scope = scopes.get(componentName(file));
    if (scope) for (const prop of scope.props) bindings.add(prop);
    for (const prop of slotProps(file, root)) bindings.add(prop);
    result.templates++;
    checkTemplate(maskedTemplate(source), {
      file,
      declared,
      bindings,
      builtins,
      tsMod,
      starts: lineStarts(source),
      openScope: scope?.open === true,
    }, result.issues);
  }

  if (!full) return result;

  if (!tsMod) {
    if (opts.requireTypeScript !== false) {
      result.issues.push(new RoseError(
        'E-TS-MISSING',
        'type checking needs typescript in this project - npm i -D typescript',
        { hint: 'add typescript to devDependencies, or run rosetack check --no-check for the template pass alone' },
      ));
    } else {
      result.tsSkipped = 'typescript not installed';
    }
    return result;
  }
  if (!typesFile) {
    result.issues.push(new RoseError(
      'E-INTERNAL',
      'the type definitions (src/types/rosetack.d.ts) were not found next to the compiler',
      { hint: 'the published package ships src/ beside dist-cli/ - reinstall it' },
    ));
    return result;
  }

  // ---- the TypeScript program -------------------------------------------
  const virtual = new Map<string, string>();
  for (const file of files) {
    const source = await fs.promises.readFile(file, 'utf-8');
    const script = virtualScript(source);
    if (script.blocks === 0) continue;
    virtual.set(norm(file), wireImports(script.text, file, root, runtimeSource));
    result.scripts++;
  }

  let options: ts.CompilerOptions;
  let roots: string[];
  // routes.ts stays the on-disk build artifact; content.ts is the fresh in-memory one.
  const generatedRoots = [...generated.filter((f) => !virtualGenerated.has(norm(f))), ...virtualGenerated.keys()];
  try {
    const configured = tsconfigOptions(tsMod, root);
    if (configured) {
      result.tsconfig = configured.configPath;
      options = withDefaults(tsMod, configured.options);
      roots = [...configured.fileNames, ...virtual.keys(), ...generatedRoots, typesFile];
    } else {
      options = BUILTIN_OPTIONS(tsMod);
      roots = [...virtual.keys(), ...generatedRoots, typesFile];
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'tsconfig' in err) {
      const bad = err as { tsconfig: string; line: number; column: number; message: string };
      result.issues.push(new RoseError('E-TSCONFIG', `tsconfig could not be read: ${bad.message}`, {
        file: bad.tsconfig,
        line: bad.line,
        column: bad.column,
        hint: 'fix the JSON or remove the file - without a tsconfig rosetack falls back to a built-in strict config',
      }));
      return result;
    }
    throw err;
  }
  

  // Component prop declarations: every .rose import gets a sibling .d.ts, so a
  // wrong prop type through a component is a real diagnostic.
  const propType = (def: string | null): string => {
    if (!def) return 'unknown';
    if (/^['"`]/.test(def)) return 'string';
    if (/^-?\d+(\.\d+)?$/.test(def)) return 'number';
    if (/^(true|false)$/.test(def)) return 'boolean';
    return 'unknown';
  };
  const declaredTargets = new Set<string>();
  for (const file of [...virtual.keys()]) {
    const original = await fs.promises.readFile(file, 'utf-8').catch(() => '');
    const script = scriptOf(original) ?? virtualScript(original).text;
    for (const m of script.matchAll(/['"](\.[^'"]+\.rose)['"]/g)) {
      const target = norm(path.resolve(path.dirname(file), m[1]));
      if (target === file || declaredTargets.has(target)) continue;
      const targetSource = await fs.promises.readFile(target, 'utf-8').catch(() => null);
      if (targetSource === null) continue;
      const props = extractExports(scriptOf(targetSource) ?? '').props;
      virtual.set(`${target}.d.ts`, [
        `declare function render(closes: unknown[], children: string, __props: { ${props.map((p) => `${p.name}?: ${propType(p.def)}`).join('; ')} }, __slots?: Record<string, unknown>): string;`,
        'export default render;',
        '',
      ].join('\n'));
      declaredTargets.add(target);
    }
  }

  const host = tsMod.createCompilerHost(options);
  host.getCurrentDirectory = () => root;
  const virtualAll = new Map([...virtual]);
  for (const [k, v] of virtualGenerated) virtualAll.set(k, v);
  const realRead = host.readFile.bind(host);
  const realGet = host.getSourceFile.bind(host);
  host.readFile = (f) => virtualAll.get(norm(f)) ?? realRead(f);
  host.fileExists = (f) => virtualAll.has(norm(f)) || tsMod.sys.fileExists(f);
  host.getSourceFile = (f, version, onError, shouldCreate) => {
    const src = virtualAll.get(norm(f));
    return src ? tsMod.createSourceFile(f, src, version, true) : realGet(f, version, onError, shouldCreate);
  };
  // A project's `rosetack-env.d.ts` says `/// <reference types="rosetack" />`.
  // In a checkout `node_modules/rosetack` does not exist, so that reference
  // would fail with TS2688 - the globals are already program roots (typesFile),
  // and the filter below treats that one diagnostic as satisfied.

  const program = tsMod.createProgram([...new Set(roots)], options, host);
  const isProjectFile = (fileName: string): boolean => {
    const n = norm(fileName);
    return virtual.has(n) || generatedNorm.has(n);
  };
  // A missing `/// <reference types="rosetack" />` is the framework's own
  // resolution (handled above); never blame the project's env.d.ts for it.
  // A write statement whose target is a $state-like declaration is rewritten by
  // the .rose compiler before TypeScript sees it (`open = !open` -> the generated
  // setter). No static type is both the callable read form and an assignment
  // target, so a diagnostic that points at such a write is not a real error.
  const stateBindings = new Map<string, Set<string>>();
  for (const file of files) {
    if (!virtual.has(norm(file))) continue;
    try {
      const source = await fs.promises.readFile(file, 'utf-8');
      const script = scriptOf(source) ?? virtualScript(source).text;
      const names = new Set<string>();
      for (const m of script.matchAll(/(?:^|\n)[ \t]*(?:let|const|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\$(?:state|data|kv|persist|derived)\s*\(/g)) {
        names.add(m[1]);
      }
      if (names.size) stateBindings.set(norm(file), names);
    } catch { /* a vanished file is TS's diagnostic */ }
  }
  const isStateWrite = (d: ts.Diagnostic): boolean => {
    if (!d.file || d.start === undefined) return false;
    const names = stateBindings.get(norm(d.file.fileName));
    if (!names) return false;
    const pos = tsMod.getLineAndCharacterOfPosition(d.file, d.start);
    const line = d.file.text.split(/\r?\n/)[pos.line] ?? '';
    const at = line.slice(pos.character);
    for (const name of names) {
      if (new RegExp(`^${name}[ \\t]*=(?![=>])`).test(at)) return true;
    }
    return false;
  };
  const diagnostics = tsMod.getPreEmitDiagnostics(program).filter((d) =>
    (d.category === tsMod.DiagnosticCategory.Error || d.category === tsMod.DiagnosticCategory.Warning)
    && (!d.file || isProjectFile(d.file.fileName))
    && !(d.code === 2688 && /rosetack/.test(tsMod.flattenDiagnosticMessageText(d.messageText, '\n')))
    && !isStateWrite(d));
  for (const d of diagnostics) {
    const at = d.file ? tsMod.getLineAndCharacterOfPosition(d.file, d.start ?? 0) : null;
    const isError = d.category === tsMod.DiagnosticCategory.Error;
    const text = tsMod.flattenDiagnosticMessageText(d.messageText, '\n');
    result.issues.push(new RoseError(
      `${isError ? 'E' : 'W'}-TS${d.code}`,
      `TS${d.code}: ${text}`,
      {
        file: d.file?.fileName,
        line: at ? at.line + 1 : undefined,
        column: at ? at.character + 1 : undefined,
        hint: isError ? 'the build strips types without checking them - this is the error it would have shipped' : undefined,
      },
    ));
  }
  return result;
}

/** One diagnostic in the shape reportFailure prints: code, file:line:column,
 *  a numbered source excerpt with the caret, and the hint. */
export function printCheckIssues(issues: RoseError[], root: string): void {
  for (const err of issues) {
    const info = err.info();
    const where = info.file
      ? `${path.relative(root, info.file) || info.file}${info.line ? `(${info.line},${info.column ?? 1})` : ''}`
      : 'rosetack';
    console.error(`${where}: ${info.code}: ${info.message}`);
    if (info.file && info.line) {
      try { console.error(codeFrame(fs.readFileSync(info.file, 'utf-8'), info.line, { column: info.column })); } catch { /* convenience */ }
    }
    if (info.hint) console.error(`  hint: ${info.hint}`);
  }
}

export function checkErrors(result: CheckResult): RoseError[] {
  return result.issues.filter((issue) => issue.code.startsWith('E-'));
}