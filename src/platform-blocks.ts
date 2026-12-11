/**
 * Conditional compilation - one source tree, many targets.
 *
 * Three surfaces, one resolver:
 *
 *   // #if target:web,desktop        (inside <script>)
 *   <!-- #if web -->                 (inside template text)
 *   #if weapp                        (inside a CSS comment)
 *   {#ifdef web} ... {:elif desktop} ... {:else} ... {/ifdef}
 *
 * A branch that loses is deleted as TEXT, before any parser or emitter sees
 * it: the web build carries no runtime marker and no emitter has to implement
 * the feature, so no target can drift from another.
 *
 * Why this lives at the root and not inside `export/`: the WEB compiler has its
 * own parser and must not import export code. Both pipelines -
 * `compiler/index.ts` and `export/ir.ts` - import this one leaf.
 *
 * Conditions are a tiny expression language:
 *   - a target name (`web`, `java`, `weapp`, ...) or a family
 *     (`mini-program`, `native`, `desktop`, `server`);
 *   - `,` is OR, `&&` is AND, `!` is NOT, parentheses group;
 *   - an optional `target:` prefix is accepted (`target:web,desktop`);
 *   - `#ifndef` inverts the whole condition.
 *
 * Structural mistakes (an unclosed block, an `#else` with no `#if`, an
 * `#elif` after `#else`, a malformed condition) are compile errors with the
 * file and line. An unknown target name is a warning and evaluates to false,
 * the same rule the legacy `{#ifdef}` form always had.
 */
import { RoseError, lineOf } from './compiler/errors.js';

/**
 * Target families. They mirror `TARGETS[].family` in `export/index.ts`; a test
 * checks the two stay in sync (the compiler leaf cannot import the exporter
 * without making the web build depend on the export path).
 */
const TARGET_GROUPS: Record<string, readonly string[]> = {
  'mini-program': ['weapp', 'qq', 'alipay', 'baidu', 'toutiao'],
  miniprogram: ['weapp', 'qq', 'alipay', 'baidu', 'toutiao'],
  native: ['flutter', 'android', 'arkts', 'xcode', 'capacitor', 'cordova', 'ionic', 'rust-mobile', 'rust-core', 'rust-native'],
  desktop: ['electron', 'wails', 'tauri', 'python', 'dotnet', 'java', 'cpp', 'rust-desktop'],
  server: ['zig', 'vue', 'rust', 'rust-web'],
};

/** Every export target plus `web`, the browser build. */
const PLATFORM_NAMES = new Set([
  'weapp', 'qq', 'alipay', 'baidu', 'toutiao',
  'flutter', 'android', 'arkts', 'xcode', 'capacitor', 'cordova', 'ionic',
  'electron', 'wails', 'tauri', 'python', 'dotnet', 'java', 'cpp', 'rust-desktop',
  'zig', 'vue', 'rust', 'rust-web', 'rust-mobile', 'rust-core', 'rust-native',
  'web',
]);

/** The uni-app spellings, so code migrating from it keeps working - these are
 *  the names an author already has in their `// #ifdef MP-WEIXIN` markers. */
const UNI_APP_ALIASES: Record<string, string> = {
  'mp-weixin': 'weapp', 'mp-qq': 'qq', 'mp-alipay': 'alipay',
  'mp-baidu': 'baidu', 'mp-toutiao': 'toutiao',
};

/** Strip the optional `target:` prefix the directive syntax allows. */
function normalizeTerm(want: string): string {
  let term = want.trim().toLowerCase();
  if (term.startsWith('target:')) term = term.slice('target:'.length).trim();
  return UNI_APP_ALIASES[term] ?? term;
}

/** True when `platform` is covered by the condition term `want`. */
export function platformSatisfies(want: string, platform: string): boolean {
  const me = platform.trim().toLowerCase();
  const term = normalizeTerm(want);
  const group = TARGET_GROUPS[term];
  if (group) return group.includes(me);
  return term === me;
}

/** An unknown spelling is worth naming; naming another platform is not - it is
 *  simply false for this build, which is the whole point of the block. */
export function platformTermIsKnown(want: string): boolean {
  const term = normalizeTerm(want);
  return TARGET_GROUPS[term] !== undefined || PLATFORM_NAMES.has(term);
}

/** A condition that cannot be parsed; the caller turns it into a RoseError
 *  with the line of the directive that contains it. */
class ConditionSyntaxError extends Error {}

/**
 * Evaluate a condition expression for `platform`. `onUnknown` hears every
 * unknown target name (the caller prefixes the directive that named it).
 */
function evaluateCondition(expr: string, platform: string, onUnknown: (name: string) => void): boolean {
  let i = 0;
  const fail = (message: string): never => { throw new ConditionSyntaxError(message); };
  const skip = (): void => { while (i < expr.length && /\s/.test(expr[i]!)) i++; };
  const readName = (): string => {
    const start = i;
    if (!/[A-Za-z_]/.test(expr[i] ?? '')) fail(`expected a target name at "${expr.slice(i)}"`);
    while (i < expr.length && /[\w-]/.test(expr[i]!)) i++;
    return expr.slice(start, i);
  };
  const primary = (): boolean => {
    skip();
    if (expr[i] === '!') { i++; return !primary(); }
    if (expr[i] === '(') {
      i++;
      const value = orExpr();
      skip();
      if (expr[i] !== ')') fail('missing ")"');
      i++;
      return value;
    }
    const raw = readName();
    if (raw.toLowerCase() === 'target' && expr[i] === ':') { i++; return primary(); }
    const name = raw.toLowerCase();
    if (!platformTermIsKnown(name)) onUnknown(name);
    return platformSatisfies(name, platform);
  };
  const andExpr = (): boolean => {
    let value = primary();
    for (;;) {
      skip();
      if (!expr.startsWith('&&', i)) break;
      i += 2;
      const right = primary();
      value = value && right;
    }
    return value;
  };
  const orExpr = (): boolean => {
    let value = andExpr();
    for (;;) {
      skip();
      if (expr[i] !== ',') break;
      i++;
      const right = andExpr();
      value = value || right;
    }
    return value;
  };
  skip();
  if (i >= expr.length) fail('missing condition');
  const value = orExpr();
  skip();
  if (i < expr.length) fail(`unexpected "${expr.slice(i)}"`);
  return value;
}

/** One open conditional block. `parent` is whether the enclosing region was
 *  emitting, so a nested block can never re-enable a dropped branch. */
interface Frame {
  parent: boolean;
  taken: boolean;
  active: boolean;
  elseSeen: boolean;
  line: number;
  label: string;
}

const CONDITION_HINT = 'name a target (web, java, weapp, ...) or a family (desktop, native, mini-program, server); use , for OR, && for AND, ! for NOT';

function roseError(file: string, line: number, message: string, hint?: string): RoseError {
  return new RoseError('E-CONDITIONAL', `${file}:${line}: ${message}`, { file, line, hint });
}

/** A directive written as a whole-line comment. */
const DIRECTIVE_RE = /^[ \t]*(?:\/\/|\/\*|<!--)[ \t]*#(if|ifdef|ifndef|elif|else|endif)\b(.*?)(?:\*\/|-->)?[ \t]*$/;
/** A line that clearly TRIES to be a directive (`#iff`, `#elseif`, ...). */
const MALFORMED_RE = /^[ \t]*(?:\/\/|\/\*|<!--)[ \t]*#((?:if|elif|else|endif)[\w-]*)\b/;

/** Drop a trailing `// ...` or `/* ... *\/` note from a directive's tail. */
function directiveTail(rest: string): string {
  return rest.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/, ' ').trim();
}

/**
 * Resolve the comment form in the WHOLE source - script, style and template
 * text - line by line. The losing lines are removed outright.
 */
export function resolveCommentBlocks(src: string, platform = 'web', warnings: string[] = [], file = '<source>'): string {
  const me = platform || 'web';
  const lines = src.split('\n');
  const out: string[] = [];
  const stack: Frame[] = [];
  const emitting = (): boolean => stack.every((frame) => frame.active);
  const unknownWarner = (label: string) => (name: string): void => {
    warnings.push(`${label} names an unknown target or family ("${name}") - treated as false`);
  };

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const lineNo = index + 1;
    const match = DIRECTIVE_RE.exec(line);
    if (!match) {
      const malformed = MALFORMED_RE.exec(line);
      if (malformed) {
        throw roseError(file, lineNo, `unknown conditional directive #${malformed[1]}`, 'use #if, #ifdef, #ifndef, #elif, #else or #endif');
      }
      if (emitting()) out.push(raw);
      continue;
    }
    const kind = match[1]!;
    const rest = directiveTail(match[2] ?? '');
    const label = `#${kind}${rest ? ` ${rest}` : ''}`;

    if (kind === 'endif') {
      if (!stack.length) throw roseError(file, lineNo, '#endif has no matching #if', 'every #endif closes exactly one #if, #ifdef or #ifndef');
      if (rest) throw roseError(file, lineNo, `unexpected "${rest}" after #endif`);
      stack.pop();
      continue;
    }
    if (kind === 'else' || kind === 'elif') {
      const frame = stack[stack.length - 1];
      if (!frame) throw roseError(file, lineNo, `#${kind} has no matching #if`, `every #${kind} belongs to an open #if block`);
      if (frame.elseSeen) throw roseError(file, lineNo, `#${kind} after #else`, '#elif branches come before #else');
      if (kind === 'else') {
        if (rest) throw roseError(file, lineNo, `unexpected "${rest}" after #else`);
        frame.active = frame.parent && !frame.taken;
        frame.taken = true;
        frame.elseSeen = true;
        continue;
      }
      if (!rest) throw roseError(file, lineNo, '#elif needs a condition', CONDITION_HINT);
      let value: boolean;
      try {
        value = evaluateCondition(rest, me, unknownWarner(label));
      } catch (err) {
        if (err instanceof ConditionSyntaxError) throw roseError(file, lineNo, `#elif ${rest}: ${err.message}`, CONDITION_HINT);
        throw err;
      }
      frame.active = frame.parent && !frame.taken && value;
      if (frame.active) frame.taken = true;
      continue;
    }

    // #if / #ifdef / #ifndef
    if (!rest) throw roseError(file, lineNo, `#${kind} needs a condition`, CONDITION_HINT);
    let value: boolean;
    try {
      value = evaluateCondition(rest, me, unknownWarner(label));
    } catch (err) {
      if (err instanceof ConditionSyntaxError) throw roseError(file, lineNo, `${label}: ${err.message}`, CONDITION_HINT);
      throw err;
    }
    const hit = kind === 'ifndef' ? !value : value;
    const parent = emitting();
    stack.push({ parent, taken: parent && hit, active: parent && hit, elseSeen: false, line: lineNo, label });
  }

  if (stack.length) {
    const frame = stack[stack.length - 1]!;
    throw roseError(file, frame.line, `${frame.label} has no #endif`, 'close every conditional block with #endif');
  }
  return out.join('\n');
}

/**
 * One open template block. Only conditional frames affect what is emitted;
 * ordinary template blocks are tracked so a shared `{:else}` is paired with
 * its real owner (`{#if}`, `{#each}`, `{#await}`, `{#boundary}`) instead of a
 * conditional block that merely surrounds it.
 *
 * The template conditional form stays `{#ifdef ...}` / `{#ifndef ...}`:
 * `{#if ...}` is the framework's ordinary runtime block and must never be
 * read as a compile-time directive.
 */
type BraceFrame =
  | { kind: 'if' | 'each' | 'await' | 'boundary' }
  | { kind: 'conditional'; parent: boolean; taken: boolean; active: boolean; elseSeen: boolean; line: number; label: string };

const BRACE_RE = /\{#([\w-]+)(?:\s+([^}]*))?\}|\{:([\w-]+)(?:\s+([^}]*))?\}|\{\/([\w-]+)\}/g;

export function resolveBraceBlocks(src: string, platform = 'web', warnings: string[] = [], file = '<source>'): string {
  const me = platform || 'web';
  const stack: BraceFrame[] = [];
  const out: string[] = [];
  const emitting = (): boolean => stack.every((frame) => frame.kind !== 'conditional' || frame.active);
  const unknownWarner = (label: string) => (name: string): void => {
    warnings.push(`${label} names an unknown target or family ("${name}") - treated as false`);
  };
  let last = 0;
  BRACE_RE.lastIndex = 0;
  for (let match = BRACE_RE.exec(src); match; match = BRACE_RE.exec(src)) {
    const before = emitting();
    if (before) out.push(src.slice(last, match.index));
    last = match.index + match[0].length;
    const lineNo = lineOf(src, match.index);
    // A marker we do not own (a normal `{#if}`, its `{:else}`, an each's
    // `{:else}`, ...) is put back exactly as written; only conditional
    // markers are consumed.
    let owned = false;

    if (match[1]) {
      const opener = match[1];
      const rest = (match[2] ?? '').trim();
      if (opener === 'ifdef' || opener === 'ifndef') {
        owned = true;
        const label = `{#${opener}${rest ? ` ${rest}` : ''}}`;
        if (!rest) throw roseError(file, lineNo, `${label} needs a condition`, CONDITION_HINT);
        let value: boolean;
        try {
          value = evaluateCondition(rest, me, unknownWarner(label));
        } catch (err) {
          if (err instanceof ConditionSyntaxError) throw roseError(file, lineNo, `${label}: ${err.message}`, CONDITION_HINT);
          throw err;
        }
        const hit = opener === 'ifndef' ? !value : value;
        stack.push({ kind: 'conditional', parent: before, taken: before && hit, active: before && hit, elseSeen: false, line: lineNo, label });
      } else if (opener === 'if' || opener === 'each' || opener === 'await' || opener === 'boundary') {
        stack.push({ kind: opener });
      }
    } else if (match[3]) {
      const marker = match[3];
      const rest = (match[4] ?? '').trim();
      const frame = stack[stack.length - 1];
      if ((marker === 'else' || marker === 'elif') && frame?.kind === 'conditional') {
        owned = true;
        if (frame.elseSeen) throw roseError(file, lineNo, `{:${marker}} after {:else}`, '{:elif} branches come before {:else}');
        if (marker === 'else') {
          if (rest) throw roseError(file, lineNo, `{:else} does not take a condition - use {:elif ${rest}}`);
          frame.active = frame.parent && !frame.taken;
          frame.taken = true;
          frame.elseSeen = true;
        } else {
          if (!rest) throw roseError(file, lineNo, '{:elif} needs a condition', CONDITION_HINT);
          let value: boolean;
          try {
            value = evaluateCondition(rest, me, unknownWarner(`{:elif ${rest}}`));
          } catch (err) {
            if (err instanceof ConditionSyntaxError) throw roseError(file, lineNo, `{:elif ${rest}}: ${err.message}`, CONDITION_HINT);
            throw err;
          }
          frame.active = frame.parent && !frame.taken && value;
          if (frame.active) frame.taken = true;
        }
      }
    } else if (match[5]) {
      const closer = match[5];
      const frame = stack[stack.length - 1];
      if (closer === 'ifdef' || closer === 'ifndef') {
        if (frame?.kind !== 'conditional') {
          throw roseError(file, lineNo, `{/${closer}} has no matching {#${closer}}`, 'every closing marker belongs to an open conditional block');
        }
        owned = true;
        stack.pop();
      } else if (closer === 'if') {
        if (frame?.kind === 'if') stack.pop();
        else if (frame?.kind === 'conditional') { owned = true; stack.pop(); }
      } else if (closer === 'each' || closer === 'await' || closer === 'boundary') {
        if (frame?.kind === closer) stack.pop();
      }
    }

    if (!owned && before) out.push(match[0]);
  }
  if (emitting()) out.push(src.slice(last));
  const open = [...stack].reverse().find((frame) => frame.kind === 'conditional');
  if (open && open.kind === 'conditional') {
    throw roseError(file, open.line, `${open.label} has no closing {/ifdef}`, 'close every conditional block');
  }
  return out.join('');
}

/** Both forms, comment first then template - the order the pipelines used
 *  before they called the two resolvers separately. */
export function resolvePlatformBlocks(src: string, platform = 'web', warnings: string[] = [], file = '<source>'): string {
  return resolveCommentBlocks(resolveBraceBlocks(src, platform, warnings, file), platform, warnings, file);
}
