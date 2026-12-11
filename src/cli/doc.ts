// rosetack doc - API documentation generated from the project's own sources:
// .rose pages/components, src/types/*.d.ts and src/runtime/index.ts.
// Nothing here is a maintained list of names: every entry is read from a file.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoseError, extractExports, resolveProjectLayers, scanComponentFiles, scanRoseFiles, scriptOf } from '../compiler/index.js';

export interface DocProp { name: string; type: string | null; default: string | null; unparsed?: boolean }
export interface DocEvent { name: string; element: string; handler: string }
export interface DocSlotProp { name: string; value: string }
export interface DocSlot { name: string; props: DocSlotProp[] }
export interface DocExport { name: string; kind: string; statement: string }
export interface DocFile {
  file: string;
  kind: 'page' | 'component';
  props: DocProp[];
  events: DocEvent[];
  slots: DocSlot[];
  exports: DocExport[];
}
export interface DocApiEntry { name: string; kind: string; signature: string; doc: string | null }
export interface DocApiGroup { module: string; entries: DocApiEntry[] }
export interface DocError { file: string; message: string }
export interface DocManifest {
  format: 1;
  generator: string;
  files: DocFile[];
  api: DocApiGroup[];
  errors: DocError[];
}
export interface DocOptions { dir: string; out: string; json: boolean; help: boolean }
export interface DocResult { manifest: DocManifest; written: string[]; ok: boolean }

const posix = (p: string): string => p.split(path.sep).join('/');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Read as UTF-8 with one line-ending convention, so output does not depend on the checkout's CRLF setting. */
function readSource(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
}

// --- shared scanners -------------------------------------------------------

/** If a string or comment starts at i, the index just past it; otherwise i. */
function skipTrivia(source: string, i: number): number {
  const c = source[i];
  if (c === '/' && source[i + 1] === '/') {
    const nl = source.indexOf('\n', i + 2);
    return nl < 0 ? source.length : nl;
  }
  if (c === '/' && source[i + 1] === '*') {
    const close = source.indexOf('*/', i + 2);
    return close < 0 ? source.length : close + 2;
  }
  if (c === "'" || c === '"' || c === '`') {
    let j = i + 1;
    while (j < source.length) {
      const ch = source[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === c) return j + 1;
      j++;
    }
    return source.length;
  }
  return i;
}

/** The index of the `}` matching the `{` at open (source.length - 1 when unclosed). */
function matchBrace(source: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const skip = skipTrivia(source, i);
    if (skip !== i) { i = skip; continue; }
    const c = source[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
    i++;
  }
  return source.length - 1;
}

/** The index just past the `;` that ends the statement starting at start (or the end of the source). */
function scanStatementEnd(source: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const skip = skipTrivia(source, i);
    if (skip !== i) { i = skip; continue; }
    const c = source[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) return i + 1;
    i++;
  }
  return source.length;
}

/** The JSDoc block immediately above start, cleaned of its leading stars; null when there is none. */
function docBefore(source: string, start: number): string | null {
  let i = start - 1;
  while (i >= 0 && /\s/.test(source[i])) i--;
  if (i < 1 || source[i] !== '/' || source[i - 1] !== '*') return null;
  const open = source.lastIndexOf('/*', i);
  if (open < 0 || source[open + 2] !== '*') return null;
  if (source.indexOf('*/', open + 2) !== i - 1) return null;
  const raw = source.slice(open + 3, i - 1);
  const lines = raw.split('\n').map((line) => line.replace(/^\s*\*?\s?/, '').replace(/\s+$/, ''));
  while (lines.length && lines[0] === '') lines.shift();
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.length ? lines.join('\n') : null;
}

function balanced(type: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < type.length) {
    const skip = skipTrivia(type, i);
    if (skip !== i) { i = skip; continue; }
    const c = type[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth < 0) return false; }
    i++;
  }
  return depth === 0;
}

// --- .rose files -----------------------------------------------------------

/** The `: Type` annotation of `export let <name>`, kept verbatim; unparsed when its brackets do not balance. */
function propType(script: string, name: string): { type: string | null; unparsed: boolean } {
  const m = new RegExp(`export\\s+let\\s+${name}\\b`).exec(script);
  if (!m) return { type: null, unparsed: false };
  let depth = 0;
  let quote = '';
  let colon = -1;
  let eq = -1;
  let end = script.length;
  for (let i = m.index + m[0].length; i < script.length; i++) {
    const c = script[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '/' && script[i + 1] === '/') { const nl = script.indexOf('\n', i + 2); i = nl < 0 ? script.length : nl; continue; }
    if (c === '/' && script[i + 1] === '*') { const close = script.indexOf('*/', i + 2); i = close < 0 ? script.length : close + 1; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === ':' && colon < 0 && eq < 0) colon = i;
    else if (depth === 0 && c === '=') {
      const prev = script[i - 1] ?? '';
      const next = script[i + 1] ?? '';
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || next === '=' || next === '>') continue;
      eq = i;
      break;
    } else if (depth === 0 && (c === ';' || c === '\n')) { end = i; break; }
  }
  if (colon < 0) return { type: null, unparsed: false };
  const raw = script.slice(colon + 1, eq >= 0 ? eq : end).trim();
  if (!raw) return { type: null, unparsed: false };
  return { type: raw, unparsed: !balanced(raw) };
}

interface TemplateAttr { name: string; value: string }
interface TemplateTag { name: string; attrs: TemplateAttr[] }

function parseAttrs(text: string): TemplateAttr[] {
  const attrs: TemplateAttr[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length || text[i] === '/') break;
    const nameMatch = /^[^\s=/>]+/.exec(text.slice(i));
    if (!nameMatch) { i++; continue; }
    const name = nameMatch[0];
    i += name.length;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== '=') { attrs.push({ name, value: '' }); continue; }
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    let value = '';
    if (text[i] === '{') {
      const start = i;
      let depth = 0;
      let quote = '';
      for (; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
        if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
      }
      value = text.slice(start + 1, i - 1).trim();
    } else if (text[i] === '"' || text[i] === "'") {
      const quote = text[i++];
      const start = i;
      while (i < text.length && text[i] !== quote) i++;
      value = text.slice(start, i);
      i++;
    } else {
      const start = i;
      while (i < text.length && !/[\s>]/.test(text[i])) i++;
      value = text.slice(start, i);
    }
    attrs.push({ name, value });
  }
  return attrs;
}

/** Every element tag in the template, with its attributes; comments are skipped and `>` inside `{...}` does not end a tag. */
function* scanTags(source: string): Generator<TemplateTag> {
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[i] !== '<') { i++; continue; }
    const nameMatch = /^<([A-Za-z][\w-]*)/.exec(source.slice(i));
    if (!nameMatch) { i++; continue; }
    const name = nameMatch[1];
    let j = i + nameMatch[0].length;
    let depth = 0;
    let quote = '';
    while (j < source.length) {
      const c = source[j];
      if (quote) { if (c === '\\') j++; else if (c === quote) quote = ''; j++; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; j++; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth = Math.max(0, depth - 1);
      else if (c === '>' && depth === 0) { j++; break; }
      j++;
    }
    yield { name, attrs: parseAttrs(source.slice(i + nameMatch[0].length, Math.max(i + nameMatch[0].length, j - 1))) };
    i = j;
  }
}

function stripScripts(source: string): string {
  return source.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ');
}

function collectEvents(template: string): DocEvent[] {
  const events: DocEvent[] = [];
  for (const tag of scanTags(template)) {
    for (const attr of tag.attrs) {
      if (/^on:[A-Za-z][\w-]*$/.test(attr.name) || /^on[a-z]+$/.test(attr.name)) {
        events.push({ name: attr.name, element: tag.name.toLowerCase(), handler: attr.value });
      }
    }
  }
  return events;
}

function collectSlots(template: string): DocSlot[] {
  const slots: DocSlot[] = [];
  for (const tag of scanTags(template)) {
    if (tag.name.toLowerCase() !== 'slot') continue;
    const nameAttr = tag.attrs.find((attr) => attr.name === 'name');
    slots.push({
      name: nameAttr && nameAttr.value ? nameAttr.value : 'default',
      props: tag.attrs.filter((attr) => attr.name !== 'name').map((attr) => ({ name: attr.name, value: attr.value })),
    });
  }
  return slots;
}

/** extractExports joins the non-prop statements with newlines; each one starts at a line's `export`. */
function splitExportStatements(text: string): string[] {
  if (!text.trim()) return [];
  const starts: number[] = [];
  const re = /(^|\n)export\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) starts.push(m.index + m[1].length);
  return starts.map((start, i) => text.slice(start, i + 1 < starts.length ? starts[i + 1] : text.length).trim()).filter(Boolean);
}

function collectExports(script: string): DocExport[] {
  const extracted = extractExports(script);
  const out: DocExport[] = extracted.actions.map((action) => ({ name: action.name, kind: 'action', statement: action.stmt }));
  for (const statement of splitExportStatements(extracted.exports)) {
    const decl = /^export\s+(?:(async)\s+)?(function|const|let|var|class|type|interface|enum|namespace)\s+([\w$]+)/.exec(statement);
    if (decl) {
      out.push({ name: decl[3], kind: decl[1] ? 'async function' : decl[2], statement });
      continue;
    }
    const named = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(statement);
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) out.push({ name, kind: 'reexport', statement });
      }
      continue;
    }
    const first = /^export\s+(?:default\s+)?([\w$]+)/.exec(statement);
    out.push({ name: first ? first[1] : '(anonymous)', kind: 'other', statement });
  }
  return out;
}

function documentRoseFile(abs: string, rel: string, kind: 'page' | 'component'): DocFile {
  const source = readSource(abs);
  const open = /<script\b/i.exec(source);
  if (open && !/<\/script\s*>/i.test(source.slice(open.index))) {
    throw new Error('unclosed <script> block');
  }
  const script = scriptOf(source) ?? '';
  const extracted = extractExports(script);
  const props = extracted.props.map((prop) => {
    const type = propType(script, prop.name);
    const out: DocProp = { name: prop.name, type: type.type, default: prop.def };
    if (type.unparsed) out.unparsed = true;
    return out;
  });
  const template = stripScripts(source);
  return {
    file: rel,
    kind,
    props,
    events: collectEvents(template),
    slots: collectSlots(template),
    exports: collectExports(script),
  };
}

// --- runtime API -----------------------------------------------------------

function compareEntries(a: DocApiEntry, b: DocApiEntry): number {
  return cmp(a.name, b.name) || cmp(a.kind, b.kind) || cmp(a.signature, b.signature);
}

function parseDts(source: string): DocApiEntry[] {
  const entries: DocApiEntry[] = [];
  const re = /^(?:export\s+)?(?:declare\s+)?(function|var|const|let|class|interface|type|namespace|enum)\s+([\w$]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const start = m.index;
    const kind = m[1];
    const name = m[2];
    let end: number;
    if (kind === 'class' || kind === 'interface' || kind === 'namespace') {
      const brace = source.indexOf('{', start);
      end = brace < 0 ? scanStatementEnd(source, start) : matchBrace(source, brace) + 1;
    } else {
      end = scanStatementEnd(source, start);
    }
    entries.push({ name, kind, signature: source.slice(start, end).trim(), doc: docBefore(source, start) });
    re.lastIndex = Math.max(end, start + m[0].length);
  }
  const modules = /^(?:export\s+)?(?:declare\s+)?module\s+['"]([^'"]+)['"]/gm;
  while ((m = modules.exec(source))) {
    const start = m.index;
    const brace = source.indexOf('{', start);
    const end = brace < 0 ? scanStatementEnd(source, start) : matchBrace(source, brace) + 1;
    entries.push({ name: m[1], kind: 'module', signature: source.slice(start, brace < 0 ? end : brace).trim(), doc: docBefore(source, start) });
    modules.lastIndex = Math.max(end, start + m[0].length);
  }
  return entries.sort(compareEntries);
}

function skipSpace(source: string, i: number): number {
  while (i < source.length && /\s/.test(source[i])) i++;
  return i;
}

/** A runtime function's signature: everything before the body `{`, keeping an object return type. */
function runtimeFunctionSignature(source: string, start: number): { signature: string; end: number } {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const skip = skipTrivia(source, i);
    if (skip !== i) { i = skip; continue; }
    const c = source[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '{' && depth === 0) {
      const close = matchBrace(source, i);
      const next = source[skipSpace(source, close + 1)];
      // `{...}` followed by another `{` (or a type operator) was an object return type, not the body.
      if (next === '{' || next === '|' || next === '&' || next === '[' || next === ';' || next === ',' || next === ')' || next === '=' || next === ':') { i = close + 1; continue; }
      return { signature: source.slice(start, i).trim(), end: close + 1 };
    } else if (c === ';' && depth === 0) {
      return { signature: source.slice(start, i + 1).trim(), end: i + 1 };
    }
    i++;
  }
  return { signature: source.slice(start).trim(), end: source.length };
}

/** A runtime const/let signature: everything before the initializer `=`, so an annotated type stays. */
function runtimeValueSignature(source: string, start: number): { signature: string; end: number } {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const skip = skipTrivia(source, i);
    if (skip !== i) { i = skip; continue; }
    const c = source[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === '=' && depth === 0) {
      const prev = source[i - 1] ?? '';
      const next = source[i + 1] ?? '';
      if (prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && next !== '=' && next !== '>') {
        return { signature: source.slice(start, i).trim(), end: i };
      }
    } else if ((c === ';' || c === '\n') && depth === 0) {
      return { signature: source.slice(start, i).trim(), end: i };
    }
    i++;
  }
  return { signature: source.slice(start).trim(), end: source.length };
}

function parseRuntimeSource(source: string): DocApiEntry[] {
  const entries: DocApiEntry[] = [];
  let offset = 0;
  for (const line of source.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (!line.startsWith('export ')) continue;
    const doc = docBefore(source, start);
    const fn = /^export\s+(?:async\s+)?function\s+([\w$]+)/.exec(line);
    if (fn) {
      const sig = runtimeFunctionSignature(source, start);
      entries.push({ name: fn[1], kind: 'function', signature: sig.signature, doc });
      continue;
    }
    const cls = /^export\s+class\s+([\w$]+)/.exec(line);
    if (cls) {
      const brace = source.indexOf('{', start);
      const end = brace < 0 ? scanStatementEnd(source, start) : matchBrace(source, brace) + 1;
      entries.push({ name: cls[1], kind: 'class', signature: source.slice(start, brace < 0 ? end : brace).trim(), doc });
      continue;
    }
    const iface = /^export\s+interface\s+([\w$]+)/.exec(line);
    if (iface) {
      const brace = source.indexOf('{', start);
      const end = brace < 0 ? scanStatementEnd(source, start) : matchBrace(source, brace) + 1;
      entries.push({ name: iface[1], kind: 'interface', signature: source.slice(start, end).trim(), doc });
      continue;
    }
    const type = /^export\s+type\s+([\w$]+)\s*=/.exec(line);
    if (type) {
      const end = scanStatementEnd(source, start);
      entries.push({ name: type[1], kind: 'type', signature: source.slice(start, end).trim(), doc });
      continue;
    }
    const value = /^export\s+(const|let|var)\s+([\w$]+)/.exec(line);
    if (value) {
      const sig = runtimeValueSignature(source, start);
      entries.push({ name: value[2], kind: value[1], signature: sig.signature, doc });
      continue;
    }
    const reexport = /^export\s+(type\s+)?\{([^}]*)\}/.exec(line);
    if (reexport) {
      const end = scanStatementEnd(source, start);
      const statement = source.slice(start, end).trim();
      for (const part of reexport[2].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) entries.push({ name, kind: reexport[1] ? 'type reexport' : 'reexport', signature: statement, doc });
      }
    }
  }
  return entries.sort(compareEntries);
}

/**
 * Where the runtime API is documented FROM. A project may have its own
 * `src/types` and `src/runtime/index.ts` (an app that vendors the framework, or
 * augments the surface); most projects do not, and documenting only the app
 * would report zero API entries. The framework's own declarations are the
 * fallback - that is the API every project actually calls.
 */
function apiSourceRoot(root: string): { root: string; label: string } {
  if (fs.existsSync(path.join(root, 'src', 'types'))) return { root, label: '' };
  // This file ships inside the framework: <pkg>/dist-cli or <repo>/src/cli.
  const framework = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // The framework root is its `src/` (types/ and runtime/ live directly in it);
  // the repo layout is one level higher.
  if (fs.existsSync(path.join(framework, 'types'))) return { root: framework, label: 'rosetack:' };
  if (fs.existsSync(path.join(framework, 'src', 'types'))) return { root: path.join(framework, 'src'), label: 'rosetack:' };
  return { root, label: '' };
}

function collectApi(root: string, errors: DocError[]): DocApiGroup[] {
  const groups: DocApiGroup[] = [];
  const source = apiSourceRoot(root);
  const scopeRoot = source.root;
  // `<project>/src/types`, or `<framework>/types` when the framework root IS its src/.
  const typesDir = [
    path.join(scopeRoot, 'src', 'types'),
    path.join(scopeRoot, 'types'),
  ].find((candidate) => fs.existsSync(candidate)) ?? path.join(scopeRoot, 'src', 'types');
  // Module labels are relative to the project's root so a reader sees
  // `src/types/...`; the framework fallback keeps its own names.
  const labelRoot = source.root === root ? root : path.dirname(scopeRoot);
  let typeFiles: string[] = [];
  try { typeFiles = fs.readdirSync(typesDir).filter((name) => name.endsWith('.d.ts')).sort(); } catch { typeFiles = []; }
  for (const name of typeFiles) {
    const abs = path.join(typesDir, name);
    const rel = source.root === root ? posix(path.relative(labelRoot, abs)) : posix(path.relative(scopeRoot, abs));
    const label = source.label ? source.label + rel : rel;
    try {
      const entries = parseDts(readSource(abs));
      if (entries.length) groups.push({ module: label, entries });
    } catch (error) {
      errors.push({ file: rel, message: messageOf(error) });
    }
  }
  const runtimeFile = [
    path.join(scopeRoot, 'src', 'runtime', 'index.ts'),
    path.join(scopeRoot, 'runtime', 'index.ts'),
  ].find((candidate) => fs.existsSync(candidate)) ?? path.join(scopeRoot, 'src', 'runtime', 'index.ts');
  if (fs.existsSync(runtimeFile)) {
    const rel = posix(path.relative(scopeRoot, runtimeFile));
    try {
      const entries = parseRuntimeSource(readSource(runtimeFile));
      if (entries.length) groups.push({ module: rel, entries });
    } catch (error) {
      errors.push({ file: rel, message: messageOf(error) });
    }
  }
  return groups.sort((a, b) => cmp(a.module, b.module));
}

// --- manifest --------------------------------------------------------------

export async function buildDocManifest(root: string): Promise<DocManifest> {
  const errors: DocError[] = [];
  const files: DocFile[] = [];
  // Layers keep real layer paths for errors, but the manifest speaks the merged
  // tree: a page from ../shared-base is documented as src/pages/about.rose, the
  // path the compiler and every other command use.
  const layers = await resolveProjectLayers(root);
  const mergedRel = (abs: string): string => {
    for (const layer of layers.roots) {
      const rel = path.relative(layer.root, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      return posix(rel);
    }
    return posix(path.relative(root, abs));
  };
  const scan = async (kind: 'page' | 'component', dir: string, list: () => Promise<string[]>): Promise<void> => {
    let found: string[] = [];
    try {
      found = (await list()).slice().sort();
    } catch (error) {
      errors.push({ file: `src/${dir}`, message: messageOf(error) });
      return;
    }
    for (const abs of found) {
      const rel = mergedRel(abs);
      try {
        files.push(documentRoseFile(abs, rel, kind));
      } catch (error) {
        errors.push({ file: rel, message: messageOf(error) });
      }
    }
  };
  await scan('page', 'pages', () => scanRoseFiles(root));
  await scan('component', 'components', () => scanComponentFiles(root));
  files.sort((a, b) => cmp(a.file, b.file));
  const api = collectApi(root, errors);
  errors.sort((a, b) => cmp(a.file, b.file) || cmp(a.message, b.message));
  return { format: 1, generator: 'rosetack doc', files, api, errors };
}

// --- Markdown --------------------------------------------------------------

function codeCell(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (!oneLine) return '-';
  return '`' + oneLine.replace(/`/g, '\\`').replace(/\|/g, '\\|') + '`';
}

function codeFence(text: string, lang: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}

function groupSlug(module: string): string {
  return module.replace(/^src\//, '').replace(/\.d\.ts$/, '').replace(/\.ts$/, '').replace(/[\\/]+/g, '-').replace(/[^\w.-]+/g, '-');
}

function runtimeSlugs(manifest: DocManifest): Map<string, string> {
  const used = new Set<string>();
  const slugs = new Map<string, string>();
  for (const group of manifest.api) {
    const base = groupSlug(group.module);
    let slug = base;
    let n = 2;
    while (used.has(slug)) slug = `${base}-${n++}`;
    used.add(slug);
    slugs.set(group.module, slug);
  }
  return slugs;
}

function renderIndex(manifest: DocManifest): string {
  const pages = manifest.files.filter((file) => file.kind === 'page').length;
  const components = manifest.files.filter((file) => file.kind === 'component').length;
  const apiEntries = manifest.api.reduce((n, group) => n + group.entries.length, 0);
  const lines = [
    '# API documentation',
    '',
    "Generated by `rosetack doc` from the project's `.rose` files, `src/types/*.d.ts` and `src/runtime/index.ts`.",
    '',
    `- ${pages} page(s), ${components} component(s)`,
    `- ${apiEntries} runtime API declaration(s) in ${manifest.api.length} module(s)`,
    '',
    '## Pages and components',
    '',
    '- [Pages](pages.md)',
    '- [Components](components.md)',
    '',
  ];
  if (manifest.api.length) {
    lines.push('## Runtime API', '');
    const slugs = runtimeSlugs(manifest);
    for (const group of manifest.api) lines.push(`- [\`${group.module}\`](runtime/${slugs.get(group.module)}.md) (${group.entries.length})`);
    lines.push('');
  }
  if (manifest.errors.length) {
    lines.push('## Failed files', '');
    for (const error of manifest.errors) lines.push(`- \`${error.file}\`: ${error.message}`);
    lines.push('');
  }
  return lines.join('\n');
}

function renderRoseKind(manifest: DocManifest, kind: 'page' | 'component', title: string, dir: string): string {
  const entries = manifest.files.filter((file) => file.kind === kind);
  const lines = [`# ${title}`, '', `Generated from \`${dir}\`.`, ''];
  if (!entries.length) {
    lines.push(`No ${kind}s found.`, '');
    return lines.join('\n');
  }
  for (const entry of entries) {
    lines.push(`## ${entry.file}`, '');
    if (entry.props.length) {
      lines.push('### Props', '', '| Name | Type | Default |', '| --- | --- | --- |');
      for (const prop of entry.props) {
        const type = prop.type === null ? '-' : codeCell(prop.type) + (prop.unparsed ? ' (unparsed)' : '');
        lines.push(`| ${codeCell(prop.name)} | ${type} | ${prop.default === null ? '-' : codeCell(prop.default)} |`);
      }
      lines.push('');
    }
    if (entry.events.length) {
      lines.push('### Events', '', '| Attribute | Element | Handler |', '| --- | --- | --- |');
      for (const event of entry.events) lines.push(`| ${codeCell(event.name)} | ${codeCell(event.element)} | ${codeCell(event.handler)} |`);
      lines.push('');
    }
    if (entry.slots.length) {
      lines.push('### Slots', '');
      for (const slot of entry.slots) {
        const props = slot.props.map((prop) => `${codeCell(prop.name)} = ${codeCell(prop.value)}`).join(', ');
        lines.push(props ? `- ${codeCell(slot.name)} - props: ${props}` : `- ${codeCell(slot.name)}`);
      }
      lines.push('');
    }
    if (entry.exports.length) {
      lines.push('### Exports', '', codeFence(entry.exports.map((item) => item.statement).join('\n'), 'ts'), '');
    }
  }
  return lines.join('\n');
}

function renderApiGroup(group: DocApiGroup): string {
  const lines = [`# ${group.module}`, ''];
  if (!group.entries.length) lines.push('No declarations found.', '');
  for (const entry of group.entries) {
    lines.push(`## ${codeCell(entry.name)}`, '', codeFence(entry.signature, 'ts'), '');
    if (entry.doc) lines.push(entry.doc, '');
  }
  return lines.join('\n');
}

/** Every generated Markdown file, keyed by its path under the output directory. */
export function renderDocMarkdown(manifest: DocManifest): Map<string, string> {
  const files = new Map<string, string>();
  files.set('index.md', renderIndex(manifest));
  files.set('pages.md', renderRoseKind(manifest, 'page', 'Pages', 'src/pages'));
  files.set('components.md', renderRoseKind(manifest, 'component', 'Components', 'src/components'));
  const slugs = runtimeSlugs(manifest);
  for (const group of manifest.api) files.set(`runtime/${slugs.get(group.module)}.md`, renderApiGroup(group));
  return files;
}

/** Write only changed bytes; a generated runtime page that no longer exists is removed. */
export function writeDocFiles(outDir: string, files: Map<string, string>): string[] {
  const written: string[] = [];
  for (const rel of [...files.keys()].sort()) {
    const abs = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const content = files.get(rel) as string;
    let previous: string | null = null;
    try { previous = fs.readFileSync(abs, 'utf8'); } catch { /* new file */ }
    if (previous !== content) fs.writeFileSync(abs, content);
    written.push(rel);
  }
  const runtimeDir = path.join(outDir, 'runtime');
  try {
    for (const name of fs.readdirSync(runtimeDir)) {
      if (name.endsWith('.md') && !files.has(`runtime/${name}`)) fs.rmSync(path.join(runtimeDir, name), { force: true });
    }
  } catch { /* no runtime directory yet */ }
  return written;
}

// --- CLI -------------------------------------------------------------------

export function docHelp(): string {
  return `rosetack doc [dir] [--out <dir>] [--json]

Generate API documentation from a rosetack project.

It reads src/pages and src/components (.rose props, events, slots and exports),
src/types/*.d.ts and src/runtime/index.ts, and writes Markdown plus an index.

Options:
  --out <dir>  Output directory (default: docs/api).
  --json       Print the machine-readable manifest to stdout instead of writing files.
  --help       Show this help.

A file that cannot be parsed is reported and skipped; the other files are still
documented, and the command exits non-zero.`;
}

export function parseDocArgs(args: string[]): DocOptions {
  const options: DocOptions = { dir: '.', out: 'docs/api', json: false, help: false };
  let dirSet = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--out') {
      const value = args[++i];
      if (!value) throw new RoseError('E-DOC-OPTION', 'rosetack doc: --out needs a directory');
      options.out = value;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new RoseError('E-DOC-OPTION', 'rosetack doc: --out needs a directory');
      options.out = value;
    } else if (arg.startsWith('-')) {
      throw new RoseError('E-DOC-OPTION', `rosetack doc: unknown option: ${arg}`, { hint: 'run rosetack doc --help' });
    } else if (!dirSet) {
      options.dir = arg;
      dirSet = true;
    } else {
      throw new RoseError('E-DOC-OPTION', `rosetack doc: unexpected argument: ${arg}`);
    }
  }
  return options;
}

const emptyManifest = (): DocManifest => ({ format: 1, generator: 'rosetack doc', files: [], api: [], errors: [] });

export async function runDoc(args: string[], cwd = process.cwd()): Promise<DocResult> {
  const options = parseDocArgs(args);
  if (options.help) {
    process.stdout.write(docHelp() + '\n');
    return { manifest: emptyManifest(), written: [], ok: true };
  }
  const root = path.resolve(cwd, options.dir);
  let stat: fs.Stats;
  try { stat = fs.statSync(root); } catch {
    throw new RoseError('E-DOC-PATH', `rosetack doc: no such directory: ${options.dir}`);
  }
  if (!stat.isDirectory()) throw new RoseError('E-DOC-PATH', `rosetack doc: not a directory: ${options.dir}`);
  const manifest = await buildDocManifest(root);
  const ok = manifest.errors.length === 0;
  if (options.json) {
    process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
    return { manifest, written: [], ok };
  }
  const outDir = path.resolve(cwd, options.out);
  const written = writeDocFiles(outDir, renderDocMarkdown(manifest));
  return { manifest, written, ok };
}

export async function docCmd(args: string[]): Promise<void> {
  try {
    const result = await runDoc(args);
    if (!result.ok) {
      process.stderr.write(`rosetack doc: ${result.manifest.errors.length} file(s) failed:\n`);
      for (const error of result.manifest.errors) process.stderr.write(`  ${error.file}: ${error.message}\n`);
      process.exitCode = 1;
    } else if (!args.includes('--json') && !args.includes('--help') && !args.includes('-h')) {
      const apiEntries = result.manifest.api.reduce((n, group) => n + group.entries.length, 0);
      process.stdout.write(`rosetack doc: wrote ${result.written.length} file(s) for ${result.manifest.files.length} .rose file(s) and ${apiEntries} API entries\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof RoseError ? `rosetack doc: ${error.message}` : messageOf(error)}\n`);
    process.exitCode = 1;
  }
}
