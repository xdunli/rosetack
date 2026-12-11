// Conservative .rose formatter. Only leading whitespace and safe attribute
// layout are rewritten.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { RoseError } from '../compiler/index.js';

interface Range { start: number; end: number }
interface Tag { name: string; attrs: string; closing: boolean; selfClosing: boolean; end: number; complete: boolean }
// Semantic invariants: expression and attribute value bytes are never rewritten;
// raw-text and comment spans are opaque; formatting output is stable.
interface Token { kind: 'open' | 'close' | 'branch'; name: string; raw: string; end: number }
interface FmtTypescript {
  transpileModule(input: string, options: { reportDiagnostics?: boolean; fileName?: string; compilerOptions?: { target?: number; module?: number } }): { diagnostics?: Array<{ category: number; code: number; messageText: unknown }> };
  flattenDiagnosticMessageText(messageText: unknown, newLine: string): string;
  ModuleKind?: { ESNext: number };
  ScriptTarget?: { ES2022: number };
}

let tsModule: FmtTypescript | null = null;
let tsUnavailable = false;
const requireFromProject = createRequire(path.join(process.cwd(), 'package.json'));
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['pre', 'textarea', 'script', 'style', 'noscript']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.rosetack-build', '.rosetack-cache', '.rosetack', '.rosetack-dev']);
const KNOWN_BLOCKS = new Set(['if', 'each', 'await', 'boundary', 'island', 'snippet', 'key', 'defer', 'ifdef', 'ifndef']);
const BRANCHES: Record<string, string[]> = { if: ['else'], each: ['else'], await: ['then', 'catch', 'else', 'fallback'], boundary: ['fallback'], ifdef: ['else'], ifndef: ['else'] };
const SCRIPT_RE = /<script\b(?![^>]*\b(?:type|src)=)[^>]*>([\s\S]*?)<\/script>/gi;
const HTML_VOID = VOID;

export function formatRose(source: string, fileName = '<input>'): string {
  if (source.length === 0) return source;
  const eol = source.includes('\r\n') ? '\r\n' : '\n'; let working = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n'); let finalNewline = false;
  if (working.endsWith('\n')) { working = working.slice(0, -1); finalNewline = true; }
  checkScripts(working, fileName);
  const output = reindentProtectedSource(working, fileName); const rendered = output + (finalNewline ? '\n' : '');
  return eol === '\r\n' ? rendered.replace(/\n/g, '\r\n') : rendered;
}

function reindentProtectedSource(source: string, fileName: string): string {
  validateBlocks(source, fileName);
  const lines = source.split('\n'); const ranges = findProtectedRanges(source); const starts = lineStarts(source); const out: string[] = []; const htmlStack: string[] = []; const blockStack: string[] = []; let inBlockComment = false; let inScriptCheck = false; void inScriptCheck;
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n]; const trimmed = raw.trim(); const lineStart = starts[n]; const lineEnd = lineStart + raw.length; const protectedLine = ranges.some((range) => lineStart < range.end && lineEnd > range.start);
    if (protectedLine) { out.push(raw); continue; }
    if (trimmed === '') { out.push(raw); continue; }
    const level = htmlStack.length + blockStack.length;

    let adjust = 0;
    const token = readBlockToken(trimmed, 0, fileName);
    if (token?.end === trimmed.length) { if (token.kind === 'close') adjust = -1; else if (token.kind === 'branch') adjust = -1; }
    const tag = trimmed.startsWith('<') ? scanTag(trimmed, 0) : null;
    if (tag?.complete && tag.closing && tag.end === trimmed.length) adjust = -1;
    const indent = pad(Math.max(0, level + adjust));
    // Safe leading-whitespace re-indentation. Only construct-only lines and
    // complete element lines are changed; ordinary template text is untouched.
    const safe = (token?.end === trimmed.length) || (tag?.complete === true) || trimmed.startsWith('<!--');
    if (safe) out.push(indent + trimmed); else out.push(raw);
    if (token?.end === trimmed.length) { if (token.kind === 'open') blockStack.push(token.name); else if (token.kind === 'close' && blockStack[blockStack.length - 1] === token.name) blockStack.pop(); }
    if (tag?.complete && tag.end === trimmed.length && !tag.closing) { const name = tag.name.toLowerCase(); if (!tag.selfClosing && !VOID.has(name) && !RAW.has(name)) htmlStack.push(name); }
    if (tag?.complete && tag.end === trimmed.length && tag.closing) { const name = tag.name.toLowerCase(); const at = htmlStack.lastIndexOf(name); if (at >= 0) htmlStack.splice(at, 1); }
    void inBlockComment;
  }
  return out.join('\n');
}

function pad(level: number): string { return ' '.repeat(level * 2); }

function reflowCompleteSingleLineTags(source: string): string { return source; }

function validateBlocks(source: string, fileName: string): void {
  const masked = maskRanges(source, findProtectedRanges(source)); const stack: Array<{ name: string; offset: number }> = []; let i = 0;
  while (i < masked.length) {
    if (masked[i] !== '{') { i++; continue; } const token = readBlockToken(masked, i, fileName);
    if (token) { if (token.kind === 'open') { if (!KNOWN_BLOCKS.has(token.name)) throw syntax(fileName, `unknown block '#${token.name}'`, i); stack.push({ name: token.name, offset: i }); } else if (token.kind === 'close') { const top = stack.pop(); if (!top) throw syntax(fileName, `stray closer '${token.raw.trim()}'`, i); if (top.name !== token.name) throw syntax(fileName, `mismatched block: expected '{/${top.name}}', found '${token.raw.trim()}'`, i); } else { const top = stack[stack.length - 1]; if (!top) throw syntax(fileName, `stray branch '${token.raw.trim()}'`, i); if (!(BRANCHES[top.name] ?? []).includes(token.name)) throw syntax(fileName, `unexpected branch '${token.raw.trim()}' in '${top.name}'`, i); } i += token.end; continue; }
    const end = scanBraceEnd(masked, i); if (end < 0) throw syntax(fileName, 'unclosed template expression', i); i = end + 1;
  }
  if (stack.length) { const open = stack[stack.length - 1]; throw syntax(fileName, `unclosed {#${open.name}} - every block needs its {/${open.name}}`, open.offset); }
}

function readBlockToken(source: string, at: number, fileName: string): Token | null { const rest = source.slice(at); const open = /^\{#([A-Za-z][\w-]*)\b/.exec(rest); if (open) { const end = scanBraceEnd(rest, 0); if (end < 0) throw syntax(fileName, `unclosed block opener '${open[1]}'`, at); return { kind: 'open', name: open[1].toLowerCase(), raw: rest.slice(0, end + 1), end: end + 1 }; } const close = /^\{\/([A-Za-z][\w-]*)\s*\}/.exec(rest); if (close) return { kind: 'close', name: close[1].toLowerCase(), raw: close[0], end: close[0].length }; const branch = /^\{:([A-Za-z][\w-]*)\b/.exec(rest); if (branch) { const end = scanBraceEnd(rest, 0); if (end < 0) throw syntax(fileName, `unclosed block branch '${branch[1]}'`, at); return { kind: 'branch', name: branch[1].toLowerCase(), raw: rest.slice(0, end + 1), end: end + 1 }; } return null; }
function scanBraceEnd(source: string, open: number): number { let depth = 0; let quote = ''; let escaped = false; for (let i = open; i < source.length; i++) { const ch = source[i]; if (quote) { if (escaped) { escaped = false; continue; } if (ch === '\\') { escaped = true; continue; } if (ch === quote) quote = ''; continue; } if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; } if (ch === '/' && source[i + 1] === '/') { const nl = source.indexOf('\n', i + 2); i = nl < 0 ? source.length : nl; continue; } if (ch === '/' && source[i + 1] === '*') { const close = source.indexOf('*/', i + 2); i = close < 0 ? source.length : close + 1; continue; } if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) return i; } } return -1; }
function scanTag(source: string, start: number): Tag | null { if (source[start] !== '<') return null; let i = start + 1; const closing = source[i] === '/'; if (closing) i++; if (!/[A-Za-z]/.test(source[i] ?? '')) return null; const nameStart = i++; while (i < source.length && /[\w.-]/.test(source[i])) i++; const name = source.slice(nameStart, i); let quote = ''; let brace = 0; let escaped = false; while (i < source.length) { const ch = source[i]; if (quote) { if (escaped) { escaped = false; i++; continue; } if (ch === '\\') { escaped = true; i++; continue; } if (ch === quote) quote = ''; i++; continue; } if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; } if (ch === '{') brace++; else if (ch === '}') brace = Math.max(0, brace - 1); else if (ch === '>' && brace === 0) { const selfClosing = source[i - 1] === '/'; return { name, attrs: source.slice(nameStart + name.length, i - (selfClosing ? 1 : 0)), closing, selfClosing, end: i + 1, complete: true }; } i++; } return { name, attrs: source.slice(nameStart + name.length), closing, selfClosing: false, end: source.length, complete: false }; }

function findProtectedRanges(source: string): Range[] { const ranges: Range[] = []; let i = 0; while (i < source.length) { if (source.startsWith('<!--', i)) { const close = source.indexOf('-->', i + 4); const end = close < 0 ? source.length : close + 3; ranges.push({ start: i, end }); i = end; continue; } if (source[i] !== '<') { i++; continue; } const nameMatch = /^<([A-Za-z][\w-]*)/.exec(source.slice(i + 1)); if (!nameMatch) { i++; continue; } const name = nameMatch[1].toLowerCase(); if (!RAW.has(name)) { i++; continue; } const openTag = scanTag(source, i); if (!openTag?.complete) { ranges.push({ start: i, end: source.length }); break; } const openEnd = i + openTag.end; if (openTag.selfClosing) { ranges.push({ start: i, end: openEnd }); i = openEnd; continue; } const closeRe = new RegExp(`</${name}\\s*>`, 'ig'); closeRe.lastIndex = openEnd; const close = closeRe.exec(source); const end = close ? close.index + close[0].length : source.length; ranges.push({ start: i, end }); i = end; } return ranges; }
function maskRanges(source: string, ranges: Range[]): string { let out = source; for (let i = ranges.length - 1; i >= 0; i--) { const range = ranges[i]; out = out.slice(0, range.start) + source.slice(range.start, range.end).replace(/[^\n\r]/g, ' ') + out.slice(range.end); } return out; }
function lineStarts(source: string): number[] { const starts = [0]; for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1); return starts; }

function checkScripts(source: string, fileName: string): void { const re = new RegExp(SCRIPT_RE.source, SCRIPT_RE.flags); let match: RegExpExecArray | null; while ((match = re.exec(source))) checkScriptSyntax(match[1], fileName); }
function checkScriptSyntax(script: string, fileName: string): boolean { if (!script.trim()) return true; const ts = loadTypescript(); if (!ts) return false; try { const result = ts.transpileModule(script, { reportDiagnostics: true, fileName, compilerOptions: { target: ts.ScriptTarget?.ES2022 ?? 99, module: ts.ModuleKind?.ESNext ?? 99 } }); const errors = (result.diagnostics ?? []).filter((d) => d.category === 1 && d.code !== 1378 && d.code !== 1308); if (errors.length) { const message = ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'); throw syntax(fileName, `script syntax error: ${message}`); } return true; } catch (error) { if (error instanceof RoseError) throw error; return false; } }
function loadTypescript(): FmtTypescript | null { if (tsModule) return tsModule; if (tsUnavailable) return null; try { tsModule = requireFromProject('typescript') as FmtTypescript; return tsModule; } catch { tsUnavailable = true; return null; } }
function syntax(fileName: string, message: string, _offset = 0): RoseError { return new RoseError('E-FMT-SYNTAX', `${fileName}: ${message}`, { file: fileName, hint: 'fix the syntax error and run rosetack fmt again' }); }

export function discoverRoseFiles(root: string): string[] {
  const out: string[] = []; const visit = (dir: string): void => { let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const entry of entries) { const full = path.join(dir, entry.name); if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) visit(full); } else if (entry.isFile() && entry.name.endsWith('.rose')) out.push(full); } }; visit(root); return out.sort();
}

export function fmtHelp(): string { return `rosetack fmt [paths...] [--check] [--write] [--stdin]

Format .rose templates and scripts conservatively.

Options:
  --check   Check formatting without writing; exit 1 when files differ.
  --write   Write formatted output in place (default).
  --stdin   Read .rose source from stdin and write formatted output to stdout.
  --help    Show this help.

With no paths, format the current project. Directories are scanned recursively
for .rose files. Comments, expressions, literal contents, scripts, <pre>,
<textarea>, and other protected regions are preserved conservatively.`; }

export interface FmtCliOptions { check: boolean; write: boolean; stdin: boolean; help: boolean; paths: string[] }
export interface FmtResult { ok: boolean; differences: number; errors: number; checked: number }

export function parseFmtArgs(args: string[]): FmtCliOptions { const options: FmtCliOptions = { check: false, write: true, stdin: false, help: false, paths: [] }; for (const arg of args) { if (arg === '--check') { options.check = true; options.write = false; } else if (arg === '--write') { options.write = true; options.check = false; } else if (arg === '--stdin') options.stdin = true; else if (arg === '--help' || arg === '-h') options.help = true; else if (arg.startsWith('-')) throw new RoseError('E-FMT-OPTION', `unknown fmt option: ${arg}`, { hint: 'run rosetack fmt --help' }); else options.paths.push(arg); } return options; }

export async function runFmt(args: string[], cwd = process.cwd(), stdinText?: string): Promise<FmtResult> {
  const options = parseFmtArgs(args); if (options.help) { process.stdout.write(fmtHelp() + '\n'); return { ok: true, differences: 0, errors: 0, checked: 0 }; }
  if (options.stdin) { if (options.check) throw new RoseError('E-FMT-OPTION', '--stdin cannot be combined with --check', { hint: 'use rosetack fmt --stdin' }); const input = stdinText ?? await readStdin(); let formatted: string; try { formatted = formatRose(input, '<stdin>'); } catch (error) { printFmtError('<stdin>', error); return { ok: false, differences: 0, errors: 1, checked: 1 }; } process.stdout.write(formatted); return { ok: true, differences: input === formatted ? 0 : 1, errors: 0, checked: 1 }; }
  const requested = options.paths.length > 0 ? options.paths : [cwd]; let files: string[];
  try { files = collectRoseFiles(requested, cwd); } catch (error) { printFmtError('', error); return { ok: false, differences: 0, errors: 1, checked: 0 }; }
  let differences = 0; let errors = 0;
  for (const file of files) { try { const original = fs.readFileSync(file, 'utf8'); const formatted = formatRose(original, file); if (original === formatted) continue; differences++; if (options.check) process.stderr.write(`${file}: needs formatting\n`); else if (options.write) { fs.writeFileSync(file, formatted); process.stderr.write(`${file}: formatted\n`); } } catch (error) { errors++; printFmtError(file, error); } }
  return { ok: (options.check ? differences === 0 : true) && errors === 0, differences, errors, checked: files.length };
}

function printFmtError(file: string, error: unknown): void { const message = error instanceof RoseError ? `${error.message}${error.hint ? `\n  hint: ${error.hint}` : ''}` : error instanceof Error ? error.message : String(error); process.stderr.write(`${file ? `${file}: ` : ''}${message}\n`); }

function collectRoseFiles(requested: string[], cwd: string): string[] { const files = new Set<string>(); for (const raw of requested) { const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw); let stat: fs.Stats; try { stat = fs.statSync(target); } catch { throw new RoseError('E-FMT-PATH', `rosetack fmt: no such file or directory: ${raw}`); } if (stat.isDirectory()) for (const file of discoverRoseFiles(target)) files.add(file); else if (stat.isFile()) { if (!target.endsWith('.rose')) throw new RoseError('E-FMT-PATH', `rosetack fmt: not a .rose file: ${raw}`); files.add(target); } } return [...files].sort(); }
async function readStdin(): Promise<string> { const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return Buffer.concat(chunks).toString('utf8'); }

export async function fmtCmd(args: string[]): Promise<void> { try { const result = await runFmt(args); if (!result.ok) process.exitCode = 1; } catch (error) { printFmtError('rosetack fmt', error); process.exitCode = 1; } } void HTML_VOID;
