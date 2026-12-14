/**
 * Did the export emit a call to a kit function that does not exist?
 *
 * A page that calls `roseToastt('hi')` (one letter over) compiles fine as
 * rosetack source, and every emitter treats an unknown `rose*` name as "the kit
 * must provide it" - so the export succeeds and writes
 * `import dev.rosetack.app.kit.roseToastt`, and the Kotlin/Swift/C# build then
 * fails with a message about a symbol the user never wrote. That is exactly the
 * silent export this framework promises never to do.
 *
 * The check needs no per-target table: it reads the tree the emitter just
 * wrote. Anything the tree declares (kit files, plugin modules, per-app helper
 * files) counts as defined; a `rose*` name that is CALLED but declared nowhere
 * in the tree cannot compile anywhere, in any of the target languages.
 *
 * False-positive guard: only `rose[A-Z]…` names are in scope (the kit
 * convention), a name is "defined" if it appears on a declaration-looking line
 * anywhere in the tree, and a file that is itself a kit is read whole (its
 * bodies mention the helpers they call).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Extensions worth reading. A kit is source code, never a binary. */
const CODE = new Set(['.kt', '.ets', '.swift', '.cs', '.java', '.dart', '.py', '.js', '.mjs', '.ts', '.ets', '.h', '.hpp', '.c', '.cc', '.cpp', '.m', '.mm', '.scala', '.go', '.rs', '.tsx', '.jsx', '.vue', '.wxml', '.axml', '.ttml', '.swan', '.qml']);

/** A declaration line, in any of the target languages. `val roseX = …` and
 *  `function roseX(` and `pub fn rose_x` all define; a bare call does not. */
const DECL = /(?:^|[\s;{}])(?:pub\s+)?(?:export\s+)?(?:public\s+|private\s+|internal\s+|protected\s+|static\s+|final\s+|override\s+|suspending\s+|async\s+|external\s+|declare\s+|partial\s+|open\s+|abstract\s+|sealed\s+|data\s+)*\b(?:fun|func|def|fn|function|val|var|let|const|class|object|struct|enum|interface|protocol|actor|type|module|namespace)\b[^\n=;]*?\b(rose[A-Z][A-Za-z0-9_]*|Rose[A-Z][A-Za-z0-9_]*)\b/;

/** Return-type form: `Color roseColorOf(dynamic v) {` (Dart), `RoseStyle
 *  rosePropsOf(...)` (Dart), `static Color roseX(` already covered above. No
 *  keyword introduces these, so they need their own shape: a type, a space,
 *  the name, then `(` - and no `=`, `.` or `,` before it, which is what tells a
 *  signature from a call. */
const DECL_TYPED = /^[ \t]*(?:@\w+[ \t]+)*(?:final[ \t]+|const[ \t]+|static[ \t]+)*(?:(?:[A-Za-z_][\w<>\[\]?.]*)[ \t]+)+?(rose[A-Z][A-Za-z0-9_]*)[ \t]*\(/;

/** A call site: the name, then `(`. `roseGet(x, "k")`, `roseToastt("hi")`. */
const CALL = /\b(rose[A-Z][A-Za-z0-9_]*)\s*\(/g;

const KIT_FILE = /^(?:RoseKit|RoseTheme|RoseEnv|rosekit|rosetheme|rosetack|rose)\.(?:kt|ets|swift|cs|java|dart|py|js|mjs|ts|h|hpp)$/i;

/** A kit file is read whole: a helper body names the helpers it calls, and
 *  those are defined in the same file somewhere above or below. */
function isKitFile(file: string): boolean {
  return KIT_FILE.test(path.basename(file)) || path.basename(path.dirname(file)).toLowerCase() === 'kit';
}

/** Levenshtein distance capped at two, so a suggestion stays a typo and not a
 *  random neighbour. */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (l.length - s.length > 2) return false;
  let i = 0;
  while (i < s.length && s[i] === l[i]) i++;
  if (l.length - s.length === 0) {
    // one substitution, or one adjacent transposition
    return s.slice(i + 1) === l.slice(i + 1) || (s.slice(i + 2) === l.slice(i + 2) && s[i] === l[i + 1] && s[i + 1] === l[i]);
  }
  if (l.length - s.length === 1) return s.slice(i) === l.slice(i + 1);
  // Two edits: compare the tails with one skip on each side.
  return s.slice(i + 1) === l.slice(i + 1) || s.slice(i) === l.slice(i + 2);
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries: import('node:fs').Dirent[] = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'target' || e.name === 'build' || e.name === 'dist') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (CODE.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
}

/**
 * Names a page calls but the tree never declares, with a suggestion when a
 * declared name is one or two edits away. Empty means clean.
 */
export async function auditKitSymbols(outDir: string): Promise<string[]> {
  const files: string[] = [];
  await walk(outDir, files);
  if (!files.length) return [];
  const declared = new Set<string>();
  const called = new Map<string, string>(); // name -> first file that calls it
  for (const file of files) {
    let text = '';
    try { text = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
    const kit = isKitFile(file);
    const lines = text.split('\n');
    for (const line of lines) {
      if (kit) {
        // Every `rose*` name in a kit file is a definition or a helper it
        // already declares - never an unknown.
        for (const m of line.matchAll(/\b(rose[A-Z][A-Za-z0-9_]*|Rose[A-Z][A-Za-z0-9_]*)\b/g)) declared.add(m[1]);
      } else if (DECL.test(line) || DECL_TYPED.test(line)) {
        for (const m of line.matchAll(/\b(rose[A-Z][A-Za-z0-9_]*|Rose[A-Z][A-Za-z0-9_]*)\b/g)) declared.add(m[1]);
      }
      // A line comment naming a helper is not a call: strip `//`, `#` and `--`
      // tails before the call scan.
      const code = line.replace(/\/\/.*$/, '').replace(/(^|\s)#[^"'\n]*$/, '$1').replace(/--.*$/, '');
      for (const m of code.matchAll(CALL)) if (!called.has(m[1])) called.set(m[1], path.relative(outDir, file));
    }
  }
  const unknown = [...called.keys()].filter((name) => !declared.has(name));
  if (!unknown.length) return [];
  const warnings: string[] = [];
  for (const name of unknown.slice(0, 8)) {
    const suggestion = [...declared].find((d) => near(d, name));
    warnings.push(`${called.get(name)}: calls ${name}(), which no kit or module in this export defines`
      + (suggestion ? ` - did you mean ${suggestion}?` : '')
      + ' - the target language will not compile it');
  }
  if (unknown.length > 8) warnings.push(`${unknown.length - 8} more undefined rose* call(s) - the first eight are named above`);
  return warnings;
}