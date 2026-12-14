// `rosetack a11y`: a static accessibility audit over the project's .rose
// templates.
//
// It reads the markup, never the scripts: an `<img>` without `alt`, an `<iframe>`
// without `title`, a literal `tabindex` above 0, a duplicate literal `id` and a
// labelable field (input/select/textarea) with no accessible name are all visible
// in the template alone. The rules are deliberately literal-only (an attribute
// whose value is a `{...}` expression counts as present, a dynamic `id` is never
// compared), so the audit never guesses; control-flow-exclusive duplicates and
// composition across files are what `--built` resolves instead.
//
// Findings are warnings by default; `--strict` turns them into a failing exit
// code for CI. `--json` prints one machine-readable array.

import * as fs from 'fs';
import * as path from 'path';

export interface A11yFinding {
  code: string;
  message: string;
  file: string;
  line: number;
  column: number;
  hint?: string;
}

interface Attr {
  name: string;
  /** Literal value without quotes; null for a valueless attribute or an expression. */
  value: string | null;
  /** The value is a `{...}` expression (present, but unknowable statically). */
  dynamic: boolean;
  start: number;
  end: number;
}

interface Tag {
  name: string;
  attrs: Attr[];
  start: number;
  end: number;
  closing: boolean;
}

const RAW_ELEMENT_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/** Offsets of every line start, for offset -> line:column. */
function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

function locate(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}

/** Read one attribute list from `from` (just after the tag name) until the
 *  closing `>`. Quoted values may contain `>`; `{...}` values may contain both
 *  quotes and `>`, so the brace depth wins over the quote state. */
function readAttrs(src: string, from: number): { attrs: Attr[]; end: number } | null {
  const attrs: Attr[] = [];
  let i = from;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src[i] === '>') return { attrs, end: i };
    if (src[i] === '/' && src[i + 1] === '>') return { attrs, end: i + 1 };
    if (i >= src.length) return null;
    const nameStart = i;
    while (i < src.length && !/[\s=/>]/.test(src[i]!)) i++;
    if (i === nameStart) { i++; continue; }
    const name = src.slice(nameStart, i);
    let value: string | null = null;
    let dynamic = false;
    let j = i;
    while (j < src.length && /\s/.test(src[j]!)) j++;
    if (src[j] === '=') {
      j++;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      const q = src[j];
      if (q === '"' || q === "'") {
        const close = src.indexOf(q, j + 1);
        if (close < 0) return null;
        value = src.slice(j + 1, close);
        i = close + 1;
      } else if (q === '{') {
        let depth = 0;
        let k = j;
        for (; k < src.length; k++) {
          if (src[k] === '{') depth++;
          else if (src[k] === '}') { depth--; if (depth === 0) { k++; break; } }
        }
        value = null;
        dynamic = true;
        i = k;
      } else {
        const start = j;
        while (j < src.length && !/[\s/>]/.test(src[j]!)) j++;
        value = src.slice(start, j);
        i = j;
      }
    } else {
      i = j;
    }
    attrs.push({ name, value, dynamic, start: nameStart, end: i });
  }
  return null;
}

/** Lowercase HTML tags in the template, scripts and styles masked out. */
function scanTags(src: string): Tag[] {
  // Splice the masked ranges (same offsets, same length) rather than spreading
  // the page into one single-character string per character: an audit of a 30k-
  // line page allocated tens of MiB for a mask two slices produce.
  const ranges: Array<[number, number]> = [];
  for (const re of [RAW_ELEMENT_RE, HTML_COMMENT_RE]) {
    for (const m of src.matchAll(re)) ranges.push([m.index!, Math.min(m.index! + m[0].length, src.length)]);
  }
  let masked = src;
  if (ranges.length > 0) {
    ranges.sort((a, b) => a[0] - b[0]);
    let text = '';
    let at = 0;
    for (const [from, to] of ranges) {
      const start = from > at ? from : at;
      if (to <= start) continue;
      text += src.slice(at, start) + src.slice(start, to).replace(/[^\n\r]/g, ' ');
      at = to;
    }
    masked = text + src.slice(at);
  }
  const tags: Tag[] = [];
  let i = 0;
  while (i < masked.length) {
    const lt = masked.indexOf('<', i);
    if (lt < 0) break;
    i = lt + 1;
    if (masked[i] === '!' || masked[i] === '?') continue;
    const closing = masked[i] === '/';
    const from = closing ? i + 1 : i;
    const m = /^[a-z][a-z0-9:-]*/.exec(masked.slice(from));
    if (!m) continue;
    const name = m[0].toLowerCase();
    if (closing) {
      const gt = masked.indexOf('>', from + m[0].length);
      if (gt < 0) break;
      tags.push({ name, attrs: [], start: lt, end: gt, closing: true });
      i = gt + 1;
      continue;
    }
    const parsed = readAttrs(masked, from + m[0].length);
    if (!parsed) { i = from + m[0].length; continue; }
    tags.push({ name, attrs: parsed.attrs, start: lt, end: parsed.end, closing: false });
    i = parsed.end + 1;
  }
  return tags;
}

const attr = (tag: Tag, name: string): Attr | undefined =>
  tag.attrs.find((a) => a.name.toLowerCase() === name);

const hasAttr = (tag: Tag, name: string): boolean => !!attr(tag, name);

/** A present, non-empty attribute: `title=""` and a bare `aria-label` are
 *  present but name nothing, so a screen reader never announces them. */
const hasUsable = (tag: Tag, name: string): boolean => {
  const hit = attr(tag, name);
  if (!hit) return false;
  if (hit.dynamic) return true;
  return hit.value !== null && hit.value.trim() !== '';
};

function literal(tag: Tag, name: string): string | null {
  const hit = attr(tag, name);
  return hit && hit.value !== null ? hit.value : null;
}

/**
 * Audit one .rose source. Pure: the same text always produces the same list,
 * in source order.
 */
export function auditA11y(source: string, file: string): A11yFinding[] {
  const starts = lineStarts(source);
  const findings: A11yFinding[] = [];
  const add = (code: string, message: string, offset: number, hint: string): void => {
    const at = locate(starts, offset);
    findings.push({ code, message, file, line: at.line, column: at.column, hint });
  };
  const tags = scanTags(source);

  // Implicit labels: an <input> wrapped by <label> ... </label> is named by
  // that label's text, so it needs no for= or aria-label.
  const labelSpans: Array<{ start: number; end: number }> = [];
  const labelStack: number[] = [];
  for (const tag of tags) {
    if (tag.name !== 'label') continue;
    if (!tag.closing) labelStack.push(tag.start);
    else {
      const start = labelStack.pop();
      if (start !== undefined) labelSpans.push({ start, end: tag.end });
    }
  }

  const ids = new Map<string, Tag>();
  for (const tag of tags) {
    if (tag.closing) continue;
    if (tag.name === 'img' && !hasAttr(tag, 'alt')) {
      add('W-A11Y-IMG-ALT', '<img> has no alt attribute', tag.start,
        'set alt="a description", or alt="" for a purely decorative image');
    }
    if (tag.name === 'iframe' && !hasUsable(tag, 'title')) {
      add('W-A11Y-IFRAME-TITLE', '<iframe> has no usable title attribute', tag.start,
        'give the frame a short title so a screen reader can name it');
    }
    if (tag.name === 'html' && !hasUsable(tag, 'lang')) {
      add('W-A11Y-HTML-LANG', '<html> has no usable lang attribute', tag.start,
        'set lang="en" (or the page language) on the root element');
    }
    const id = literal(tag, 'id');
    if (id) {
      const first = ids.get(id);
      if (first) {
        add('W-A11Y-DUP-ID', `duplicate id "${id}" in one template`, tag.start,
          'ids must be unique within a document; give the second element another id or use a class');
      } else ids.set(id, tag);
    }
    const tabindex = literal(tag, 'tabindex');
    if (tabindex !== null && /^\d+$/.test(tabindex.trim()) && Number(tabindex) > 0) {
      add('W-A11Y-TABINDEX', `tabindex="${tabindex}" forces a positive tab order`, attr(tag, 'tabindex')!.start,
        'use tabindex="0" for "focusable in natural order" and tabindex="-1" for "programmatic focus only"');
    }
  }

  // An empty <button> or <a href> is focusable and announces nothing. Only a
  // PURELY blank body is reported: any child tag or {expression} could supply
  // a name (an icon's alt, a snippet) and a static scan cannot prove it does not.
  const pairStacks = new Map<string, Tag[]>();
  for (const tag of tags) {
    if (tag.name !== 'button' && tag.name !== 'a') continue;
    const stack = pairStacks.get(tag.name) ?? [];
    if (!tag.closing) { stack.push(tag); pairStacks.set(tag.name, stack); continue; }
    const open = stack.pop();
    if (!open) continue;
    if (hasUsable(open, 'aria-label') || hasUsable(open, 'aria-labelledby') || hasUsable(open, 'title')) continue;
    if (tag.name === 'a' && !hasAttr(open, 'href')) continue;
    const body = source.slice(open.end + 1, tag.start).replace(HTML_COMMENT_RE, '');
    if (body.trim() !== '') continue;
    if (tag.name === 'button') {
      add('W-A11Y-BUTTON-EMPTY', '<button> has no accessible name and no content', open.start,
        'put text in the button, or give it an aria-label');
    } else {
      add('W-A11Y-LINK-EMPTY', '<a href> has no accessible name and no content', open.start,
        'put text in the link, or give it an aria-label (an icon-only link needs one)');
    }
  }

  // An <input> needs a name a screen reader can announce: aria-label(ledby),
  // or a <label for="id"> pointing at a literal id in the same template.
  const labelled = new Set<string>();
  for (const tag of tags) {
    if (tag.closing || tag.name !== 'label') continue;
    const htmlFor = literal(tag, 'for');
    if (htmlFor) labelled.add(htmlFor);
  }
  for (const tag of tags) {
    if (tag.closing || !['input', 'select', 'textarea'].includes(tag.name)) continue;
    const type = tag.name === 'input' ? (literal(tag, 'type') ?? 'text').toLowerCase() : tag.name;
    if (tag.name === 'input') {
      if (type === 'image') {
        if (!hasAttr(tag, 'alt')) {
          add('W-A11Y-INPUT-IMAGE-ALT', '<input type="image"> has no alt attribute', tag.start,
            'an image button needs alt text; it is the button label');
        }
        continue;
      }
      if (['hidden', 'submit', 'reset', 'button'].includes(type)) continue;
    }
    if (hasUsable(tag, 'aria-label') || hasUsable(tag, 'aria-labelledby')) continue;
    if (labelSpans.some((s) => tag.start > s.start && tag.start < s.end)) continue;
    const id = literal(tag, 'id');
    if (id && labelled.has(id)) continue;
    const what = tag.name === 'input' ? `<input type="${type}">` : `<${tag.name}>`;
    add('W-A11Y-INPUT-LABEL', `${what} has no accessible name`, tag.start,
      'add a <label for="..."> that matches its id, or an aria-label');
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.code.localeCompare(b.code));
  return findings;
}

/** Every .rose file under `<root>/src`, sorted, as absolute paths. */
function roseFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(full); continue; }
      if (e.name.endsWith('.rose')) out.push(full);
    }
  };
  walk(path.join(root, 'src'));
  return out.sort();
}

/** Every .html file under `<root>/dist`, sorted, as absolute paths. */
function builtFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (e.name.endsWith('.html')) out.push(full);
    }
  };
  walk(path.join(root, 'dist'));
  return out.sort();
}

/**
 * Audit one project: `.rose` sources by default, rendered `dist/*.html` with
 * `built`. Returns the files it read and every finding, with paths relative to
 * the project (or to dist/ in built mode).
 */
export function auditProject(root: string, built = false): { files: string[]; findings: A11yFinding[] } {
  const files = built ? builtFiles(root) : roseFiles(root);
  const relRoot = built ? path.join(root, 'dist') : root;
  const findings: A11yFinding[] = [];
  for (const file of files) {
    let source = '';
    try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
    findings.push(...auditA11y(source, path.relative(relRoot, file).split(path.sep).join('/')));
  }
  return { files, findings };
}

/**
 * `rosetack a11y [dir] [--built] [--json] [--strict] [--baseline <file>]`:
 * audit every .rose template (or, with --built, every rendered page under
 * dist/) and print a warning per finding. Warnings never fail a build;
 * `--strict` makes them a failing exit code for CI. `--baseline` suppresses the
 * findings a previous `--json` run recorded, so an existing project can ratchet
 * down without failing on day one.
 */
export async function a11yCmd(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const baselineAt = args.indexOf('--baseline');
  const dirArg = args.find((a, i) => !a.startsWith('-') && (baselineAt < 0 || i !== baselineAt + 1));
  const root = path.resolve(cwd, dirArg ?? '.');
  const asJson = args.includes('--json');
  const asSarif = args.includes('--sarif');
  const strict = args.includes('--strict');
  const built = args.includes('--built');
  let baselinePath = '';
  if (baselineAt >= 0) {
    const value = args[baselineAt + 1];
    if (!value || value.startsWith('-')) {
      console.error('rosetack a11y: --baseline needs a file (write one with `rosetack a11y --json > a11y-baseline.json`)');
      process.exitCode = 1;
      return;
    }
    baselinePath = path.resolve(cwd, value);
  }

  if (asJson && asSarif) {
    console.error('rosetack a11y: --json and --sarif are two output formats - pick one');
    process.exitCode = 1;
    return;
  }

  const where = built ? path.join(root, 'dist') : path.join(root, 'src');
  const report = auditProject(root, built);
  if (report.files.length === 0) {
    console.error(`rosetack a11y: no ${built ? '.html files under ' : '.rose files under '}${where}`);
    process.exitCode = 1;
    return;
  }
  const files = report.files;
  const all = report.findings;

  // The baseline is a multiset, not a set: a file with the same warning twice
  // keeps one suppressed and one reported until the second is fixed too.
  let known: A11yFinding[] = [];
  let fresh = all;
  if (baselinePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) throw new Error('the file does not hold the array `rosetack a11y --json` prints');
      known = parsed.filter((f): f is A11yFinding =>
        !!f && typeof f === 'object'
        && typeof (f as A11yFinding).code === 'string'
        && typeof (f as A11yFinding).file === 'string'
        && typeof (f as A11yFinding).message === 'string');
    } catch (err) {
      console.error(`rosetack a11y: cannot use baseline ${baselinePath} - ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    const budget = new Map<string, number>();
    const keyOf = (f: A11yFinding): string => `${f.code}\u0000${f.file}\u0000${f.message}`;
    for (const f of known) budget.set(keyOf(f), (budget.get(keyOf(f)) ?? 0) + 1);
    fresh = all.filter((f) => {
      const left = budget.get(keyOf(f)) ?? 0;
      if (left === 0) return true;
      budget.set(keyOf(f), left - 1);
      return false;
    });
  }

  if (asSarif) {
    console.log(JSON.stringify({
      version: '2.1.0',
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      runs: [{
        tool: { driver: { name: 'rosetack a11y', informationUri: 'https://github.com/xdunli/rosetack' } },
        results: fresh.map((f) => ({
          ruleId: f.code,
          level: 'warning',
          message: { text: f.message },
          locations: [{
            physicalLocation: {
              artifactLocation: { uri: f.file },
              region: { startLine: f.line, startColumn: f.column },
            },
          }],
        })),
      }],
    }, null, 2));
  } else if (asJson) {
    console.log(JSON.stringify(fresh, null, 2));
  } else if (fresh.length === 0) {
    console.log(`rosetack a11y: ${files.length} ${built ? 'built page(s)' : 'template(s)'}, no ${baselinePath ? 'new ' : ''}findings${baselinePath && all.length ? ` (${all.length} known suppressed)` : ''}`);
  } else {
    console.log(`rosetack a11y: ${fresh.length} finding(s) in ${new Set(fresh.map((f) => f.file)).size} of ${files.length} ${built ? 'built page(s)' : 'template(s)'}${baselinePath ? ` (${all.length - fresh.length} known suppressed)` : ''}`);
    for (const f of fresh) console.log(`  ${f.code}  ${f.file}:${f.line}:${f.column}  ${f.message}`);
    console.log(baselinePath
      ? 'new findings only - fix them or refresh the baseline with `rosetack a11y --json > <file>`'
      : 'warnings only - pass --strict to make them fail CI');
  }
  if (strict && fresh.length > 0) process.exitCode = 1;
}
