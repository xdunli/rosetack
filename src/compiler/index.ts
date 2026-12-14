
// rosetack Compiler - Compile .rose components to SSR + client-resume JS
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import * as esbuild from 'esbuild';

// A dev hot-rebuild reuses an esbuild build context so a one-file edit only rebundles the
// changed module instead of re-walking the whole graph …
const __esbuildCache = new Map<string, esbuild.BuildContext>();
function runEsbuild(key: string, opts: esbuild.BuildOptions, incremental: boolean): Promise<esbuild.BuildResult> {
  // Every bundle this build emits - the client's, the block server's, the split/sliced
  // variants - gets the same public-env define table …
  const env = publicEnvStamp();
  const withEnv: esbuild.BuildOptions = { ...opts, define: { ...publicEnvDefine(), ...(opts.define ?? {}) } };
  // One entry can be bundled more than once in a build - the server half as ESM and as CJS -
  // and a context is only reusable when its OUTPUT matches. Keying by the entry alone let
  // the second format rebuild the first format's context: after the first hot rebuild
  // server.js stopped updating (the CJS context rewrote server.cjs instead). The format and
  // the output target are part of the key; both are fixed per call site, so a same-format
  // rebuild still hits.
  key += `|env:${env}|format:${opts.format ?? 'default'}|out:${opts.outfile ?? opts.outdir ?? ''}`;
  // esbuild.context() cannot be used with code splitting (outdir+splitting); fall back to a plain one-shot build there.
  if (!incremental || opts.splitting) return esbuild.build(withEnv);
  const ex = __esbuildCache.get(key);
  if (ex) return ex.rebuild().catch((e) => { __esbuildCache.delete(key); throw e; });
  return esbuild.context(withEnv).then((c) => { __esbuildCache.set(key, c); return c.rebuild(); });
}
/** Test seam: the context keys a dev session has cached - a rebuild that reuses one adds no key. */
export function __esbuildCacheKeys(): string[] { return [...__esbuildCache.keys()]; }
// The error contract every compiler failure speaks: a stable code, the file, the line when known.
import { RoseError, lineOf, lineAt } from './errors.js';
import { rewriteStateWrites, rewriteTemplateStateWrites, derivedWrite } from './state-writes.js';
import { rmTreeParallel, sweepStaleBuildDirs } from './rm-fast.js';
import { resolveProjectLayers, mergeLayerConfigs } from './layers.js';
import type { LayerFile } from './layers.js';
import { fnv1a32 } from '../hash.js';
import { resolveBraceBlocks, resolveCommentBlocks } from '../platform-blocks.js';
import { loadDataConfig, runtimeDataConfig } from '../data/config.js';
import { assertPluginCapabilities, createPluginContext, PluginCapabilityError } from '../cli/plugin-caps.js';
import type { PluginCapability, PluginContext, PluginMode } from '../cli/plugin-caps.js';
export { RoseError, lineOf, lineAt, errorInfo, codeFrame } from './errors.js';
export type { RoseErrorInfo } from './errors.js';
export { PLUGIN_CAPABILITIES } from '../cli/plugin-caps.js';
export type { PluginCapability, PluginContext, PluginMode } from '../cli/plugin-caps.js';
export { resolveProjectLayers } from './layers.js';
export type { ProjectLayers, LayerFile, LayerRoot, LayerSpec } from './layers.js';
import type { PwaInput } from '../pwa.js';
import type { ImagesConfig } from '../cli/images.js';
import { resolveImagesConfig, processPublicImages, detectEncoders, lowerImgTags, parseImgTag, resolveInside, type ImageVariant, rewriteImgTags, scanImageTagRanges } from '../cli/images.js';

const COMPONENT_RE = /<script>([\s\S]*?)<\/script>/;
// `<script lang="ts">` and friends are page code too - and used to LEAK into the rendered
// HTML verbatim …
const CODE_SCRIPT_RE = /<script\b(?![^>]*\b(?:type|src)=)[^>]*>([\s\S]*?)<\/script>/g;
function allScriptBlocks(source: string): string {
  return [...source.matchAll(CODE_SCRIPT_RE)].map((m) => m[1]).join('\n');
}
/**
 * Split a .rose source into its merged page script and the rest of the file.
 * Code blocks merge in document order; blocks that live INSIDE a `<head>`
 * block (a loader, head-carried markup) stay in the head untouched. The head
 * is located on a same-length masked copy, so a `<head>` string inside a
 * script cannot confuse the range - the reason scripts are stripped before
 * the head is extracted at all.
 */
export function splitScriptBlocks(source: string): { script: string; rest: string } {
  const blocks = [...source.matchAll(CODE_SCRIPT_RE)].map((m) => ({ start: m.index!, end: m.index! + m[0].length, code: m[1] }));
  let masked = source;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    const attrs = source.slice(b.start, source.indexOf('>', b.start) + 1);
    masked = masked.slice(0, b.start) + attrs + ' '.repeat(b.code.length) + '</script>' + masked.slice(b.end);
  }
  const head = masked.match(HEAD_RE);
  const hs = head && head.index !== undefined ? head.index : -1;
  const he = head && head.index !== undefined ? head.index + head[0].length : -1;
  const kept = blocks.filter((b) => !(hs >= 0 && b.start >= hs && b.end <= he));
  let rest = source;
  for (let i = kept.length - 1; i >= 0; i--) {
    const b = kept[i];
    rest = rest.slice(0, b.start) + rest.slice(b.end);
  }
  return { script: kept.map((b) => b.code).join('\n'), rest };
}
const TEMPLATE_RE = /<template>([\s\S]*?)<\/template>/;
// <head> block: per-route document metadata (title/meta/link), compiled
const HEAD_RE = /<head>([\s\S]*?)<\/head>/;
// <style> block: component CSS, scoped by a build-time attribute on the component's
// top-level elements and inlined into the document (zero stylesheet).
const STYLE_PATTERN = '<style>([\\s\\S]*?)<\\/style>';
const styleBlocksIn = (src: string): string[] =>
  [...src.matchAll(new RegExp(STYLE_PATTERN, 'g'))].map((m) => m[1]);
const stripStyleBlocks = (src: string): string =>
  src.replace(new RegExp(STYLE_PATTERN, 'g'), '');
/**
 * True when two versions of one .rose source differ only in style text: the contents of
 * <style> blocks (a component's scoped CSS, a page's route-level block, or one inside
 * <head>). Everything else - markup, script, <head> tags - counts as structural. The dev
 * server uses it to decide between an in-place style swap and a full reload.
 * splitScriptBlocks runs first, so a script that merely mentions "<style>" is code, not a
 * style block.
 */
export function styleOnlyChange(before: string, after: string): boolean {
  if (before === after) return false;
  const structural = (source: string): string => {
    const { script, rest } = splitScriptBlocks(source);
    return script + stripStyleBlocks(rest);
  };
  return structural(before) === structural(after);
}
// the bridge was `[^=]*`, which crosses `}`, `;` and newlines - `function f() { let t }`
// (ASI) made the NEXT top-level decl match from `t` and misreport it as nested …
const DECL_RE = /(?<=^|[;}{\n])[ \t]*(?:let|const|var)\s+(\w+)[^\n;{}=]*=\s*\$(state|data|kv|persist|derived)\b/g;
const DECL_CAST_RE = /^\s+as\s+[^;\n]+/;
/**
 * Scan the argument list of a call whose `(` sits at `open`, returning the
 * index of the top-level comma and of the matching `)`, or null when the call
 * never closes or has no comma.
 *
 * The `$setState('n', ...)` rewrite used a regex - `\$setState\(([^,]+),\s*([^)]+)\)`
 * - which knows nothing about nesting or quoting: `$setState('n', 'a)b')` ended
 * the match inside the string and the rewrite dropped the rest of the
 * expression. This walks the source instead, skipping strings (single, double,
 * template with ${} holes), comments and regex literals, and counting
 * ( [ { so only the call's own closing paren ends the scan.
 */
function scanCallArgs(src: string, open: number): { comma: number; close: number } | null {
  let depth = 0;
  let comma = -1;
  let i = open + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') { i = skipQuoted(src, i); continue; }
    if (ch === '`') { i = skipTemplate(src, i); continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === '/') {
      const lit = skipLiteral(src, i);
      if (lit !== null) { i = lit; continue; }
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' && depth-- === 0) return comma < 0 ? null : { comma, close: i };
    else if ((ch === ']' || ch === '}') && depth > 0) depth--;
    else if (ch === ',' && depth === 0 && comma < 0) comma = i;
    i++;
  }
  return null;
}

/**
 * Rewrite every `$setState(key, value)` call in `src` through `rewrite`,
 * keeping all text between calls untouched. A call the scanner cannot read
 * (unbalanced, or missing one of the two arguments) is left exactly as written.
 */
function rewriteSetStateCalls(src: string, rewrite: (key: string, value: string) => string): string {
  const CALL = '$setState(';
  let out = '';
  let pos = 0;
  for (;;) {
    const at = src.indexOf(CALL, pos);
    if (at < 0) return out + src.slice(pos);
    const args = scanCallArgs(src, at + CALL.length - 1);
    if (!args) return out + src.slice(pos);
    const key = src.slice(at + CALL.length, args.comma);
    const value = src.slice(args.comma + 1, args.close).replace(/^\s+/, '');
    if (!key.trim() || !value.trim()) {
      out += src.slice(pos, args.close + 1);
      pos = args.close + 1;
      continue;
    }
    out += src.slice(pos, at) + rewrite(key, value);
    pos = args.close + 1;
  }
}
const SLOT_RE = /<slot\s*\/>|<slot>([\s\S]*?)<\/slot>/g;
const SLOT_NAMED_RE = /<slot\s+((?=[^>]*\bname\s*=)[^>]*?)(?:\/>|>([\s\S]*?)<\/slot>)/g;

function encodeSlotCall(attrs: string): string {
  const name = /\bname\s*=\s*["'](\w+)["']/.exec(attrs)?.[1];
  if (!name) throw new RoseError('E-TEMPLATE', '<slot> with attributes must declare a name: <slot name="row" ... />', { hint: 'a slot carrying attributes is a NAMED slot - it must declare which one: <slot name="row" item={post} />' });
  const pairs = [...attrs.matchAll(/\b(\w+)\s*=\s*\{([^}]*)\}/g)]
    .filter((m) => m[1] !== 'name')
    .map((m) => `['${m[1]}', (${m[2].trim()})]`);
  return `${JSON.stringify(name)}, [${pairs.join(', ')}]`;
}
const BOUNDARY_FALLBACK = '<p>This section failed to render.</p>';
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const TS_LOADER = { loader: { '.js': 'ts' as const } };

// === Client-visible environment: the rosetack_PUBLIC_* convention === One prefix …
const PUBLIC_ENV_PREFIX = 'rosetack_PUBLIC_';
// A var name must be a valid JS identifier to be written as `import.meta.env.X` in source;
// an OS env var may legally contain anything (`FOO-BAR`) …
const PUBLIC_ENV_NAME_RE = /^[A-Za-z_$][\w$]*$/;
const publicEnvEntries = (): Array<[string, string]> =>
  Object.entries(process.env)
    .filter((entry): entry is [string, string] => entry[0].startsWith(PUBLIC_ENV_PREFIX) && typeof entry[1] === 'string')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** Fingerprint of the public env: part of an esbuild cache key, so a changed value rebuilds instead of reusing a dev context built with the old one. */
const publicEnvStamp = (): string => __fnv1a(JSON.stringify(publicEnvEntries()));

/**
 * The esbuild `define` table: one entry per public var plus the object itself.
 * Values are JSON with `<` escaped as the JSON escape `\u003c` - esbuild keeps
 * the escape in its output, so a value containing `</script>` can never close
 * the script tag that inlines this bundle into a document.
 */
function publicEnvDefine(): Record<string, string> {
  const env = Object.fromEntries(publicEnvEntries());
  const define: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!PUBLIC_ENV_NAME_RE.test(k)) continue;
    define[`import.meta.env.${k}`] = JSON.stringify(v).replace(/</g, '\\u003c');
  }
  define['import.meta.env'] = JSON.stringify(env).replace(/</g, '\\u003c');
  return define;
}

/**
 * The `import.meta.env.<name>` reads in generated code - used to warn about
 * names the convention does not expose. A read of a non-public name is
 * undefined on BOTH sides (the define table carries the public names only),
 * which is the leak guard working: the build says which name, instead of
 * shipping a page that works in dev and renders an empty string in production.
 */
function envReadsOf(code: string): string[] {
  return [...code.matchAll(/\bimport\.meta\.env\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
}

export interface CompileResult {
  ssr: string;
  client: string;
  stateKeys: string[];
  actionNames: string[];
  guardName: string | null;
  /** scoped CSS from the component's <style> block ('' when it has none) */
  style: string;
  hasParams: boolean;
  /** api route: the module source (handlers stay exported verbatim) */
  api?: string;
  /** HTTP method names the api route exports (GET/POST/...) */
  apiMethods?: string[];
  hasPrerender?: boolean;
  /** the component reads the request context (getContext()): it is dynamic */
  usesContext?: boolean;
  /** the component references a shared $store() - the app opts into the live store channel */
  usesStore?: boolean;
  revalidate?: number;
  cache?: number;
  /** opt-in fixed-window rate limit for this route's actions/handlers (export const limit) */
  limit?: { window: number; max: number };
  /** the root layout exports onError(err, info) - the client installs window error hooks */
  hasOnError?: boolean;
  /** false when the page exports `sitemap = false`: keep it out of sitemap.xml */
  sitemap?: boolean;
  /** request headers this route's representation is negotiated on, beyond cookie/accept-language - folded into every shared cache key (see hot-vary.ts) */
  hotVary?: string[];
  csr?: boolean;
  /**
   * still needs it - comments widgets, third-party scripts) but drop the
   * shell's demo dressing - the #app wrapper and STYLES_MIN. A real app ships
   * outrank it on equal specificity. Same escape the zero-JS branch has, for
   * routes that cannot go JS-free.
   */
  shell?: boolean;
  /**
   * request on the BUFFERED path instead of streaming. A streamed response
   * commits its status and headers before the body exists, so an onResponse
   * hook cannot see (let alone replace) the document and a route that fails
   * mid-render still answers 200. This is the explicit opt-out: the route
   * keeps the exact same features, it just refuses to trade them for TTFB.
   * Implies dynamic: a baked file on disk is the one path a hook can never
   */
  buffer?: boolean;
  /**
   * Both are thrown signals whose answer is the RESPONSE's status - a 30x
   * with a Location, or a real 404 - and a streamed response has committed
   * its status before the render runs. Such a route is therefore buffered
   */
  controlSignal?: boolean;
  prefetch?: string;
  /** app-global hydration strategy: defer the initial wire() to requestIdleCallback (lazy hydration / partial resumability) */
  lazyHydration?: boolean;
  vitals?: boolean;
  bundle?: string;
 /** The static analysis says this component needs the client bundle */
  needsClient?: boolean;
 /** WHY it needs the client - the rules that fired, for the build report */
  clientReasons?: string[];
  /**
 * Shapes that MIGHT need JavaScript but the syntactic
   * predicate cannot prove, on a component that otherwise ships none (an
   * inline on* attribute, a javascript: URL, eval/new Function). Warnings,
   * never errors: the document still ships, but the build says it out loud.
   */
  jsWarnings?: string[];
  headers?: Record<string, string>;
  /** Page-level rendering strategy (`export const render`), outranks config routeRules */
  render?: RenderMode;
  /** `export const tags = [...]` when every element is a string literal: the
   *  route's own cache tags, as statically known at build time. A tag that
   *  reads state stays a runtime $cacheTag call and is not listed here. */
  cacheTags?: string[];
  /**
   * `export const ppr = true` (or a route rule's `ppr: true`): partial
   * prerendering. The build bakes the page's static shell; the dynamic holes
   * (blocks reading $data/getContext/$query/a request-scoped store) stay
   * placeholders and are rendered per request, only the hole content.
   */
  ppr?: boolean;
  /** `ppr` resolved for this compiled file (a page export or a route rule) */
  pprOn?: boolean;
  /**
   * The conservative hole analysis could not prove this route PPR-safe (a
   * request read outside a recognisable block, a component, a mixed block):
   * the build warns once and the route serves plain SSR - never a wrong page.
   */
  pprFallback?: string;
  /**
   * per-request nonce policy instead of the hashed one. Never prerendered: a
   * baked file cannot carry a fresh nonce.
   */
  cspNonce?: boolean;
  /** a route's script references globalThis.__rosetackAuth - emit the node:crypto auth helpers */
  usesrosetackAuth?: boolean;
  /**
   * A prop is a plain value the caller passes per invocation (never a
   * signal: the parent re-renders the child when a prop changes), so it is
   * read straight from the props object with its default as the fallback.
   */
  props?: Array<{ name: string; def: string | null }>;
  /**
   * The specifiers are rewritten per bundle (ssr/client) by the generators,
   * so one source resolves against both module sets.
   */
  roseImports?: Array<{ name: string; specifier: string; index: number }>;
 /** This file lives in src/components/ (a reusable component, not a route) */
  isComponent?: boolean;
}

export interface RouteInfo {
  filePath: string;
  routePath: string;
  pattern: string;
  paramNames: string[];
  isLayout: boolean;
  /** pages/404.rose: the not-found page, not a matchable route */
  isNotFound: boolean;
  /** pages/500.rose: the error page for routes whose render throws */
  isError: boolean;
  /** pages/api/*.rose: a Web-standard handler route, not an HTML page */
  isApi: boolean;
  /** pages/_middleware.rose: the request interceptor, not a route */
  isMiddleware: boolean;
 /** src/components/*.rose: a reusable component, never a route */
  isComponent?: boolean;
  /**
   * The layer that provides this file, project-relative ('.' is the project
   * itself, '../shared-base' a base layer). Present only when layers are in
   * use; routes.json and `rosetack routes` show it.
   */
  layer?: string;
  /**
   * The file's path in the MERGED tree (src/pages/... under the project root).
   * filePath stays the real layer path for errors; layout ancestry is decided
   * on this one, or a base layout would never wrap a project page.
   */
  mergedPath?: string;
}

interface Decl {
  name: string;
  // 'derived' is a computed read the state pass synthesizes from another
  // declaration - the regex at ~2900 captures it, so the union must carry it.
  kind: 'state' | 'data' | 'kv' | 'persist' | 'derived';
  expr: string;
  start: number;
  end: number;
}

/**
 * BUG.md BT: a name bound by a function parameter or by a local declaration
 * SHADOWS the state of the same name. The rewrite below is a flat scan, so it
 * callified the binding too: `function showLoading(title) { return title; }`
 * became `function showLoading(title()) { return title(); }` and esbuild
 * rejected the whole build.
 *
 * These ranges say where a shadow is in force: the [start, end) span of the
 * source, and the names it binds. The scan consults them before it callifies.
 * A shadow is scoped - the same name read OUTSIDE the function is still the
 * signal.
 */
interface ShadowRange {
  start: number;
  end: number;
  names: Set<string>;
}

/** The index of the bracket that closes the one at `open` (masked text). */
function matchBracketMasked(masked: string, open: number): number {
  const close = { '(': ')', '[': ']', '{': '}' }[masked[open]] ?? '';
  if (!close) return -1;
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === masked[open]) depth++;
    else if (masked[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The index of the bracket that opens the one at `close` (masked text). */
function matchBracketBackMasked(masked: string, close: number): number {
  const open = { ')': '(', ']': '[', '}': '{' }[masked[close]] ?? '';
  if (!open) return -1;
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (masked[i] === masked[close]) depth++;
    else if (masked[i] === open) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The end of the expression that starts at `i` (masked text): the first
 * depth-0 `,`/`;`, or the bracket that ends the enclosing group.
 */
function exprEndMasked(masked: string, i: number): number {
  let depth = 0;
  for (let j = i; j < masked.length; j++) {
    const ch = masked[j];
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return j;
      depth--;
      continue;
    }
    if (depth === 0 && (ch === ',' || ch === ';')) return j;
  }
  return masked.length;
}

/**
 * Every scope in the script where a name is bound by something other than the
 * module: a function parameter, a local declaration, an arrow parameter.
 *
 * The scan runs on the masked copy of the source (strings and comments
 * blanked, same length), so an index here is an index in the original.
 */
function shadowRanges(script: string): ShadowRange[] {
  const masked = maskCommentsAndStrings(script);
  const out: ShadowRange[] = [];
  const localsOf = (from: number, to: number): string[] => {
    const names: string[] = [];
    for (const d of masked.slice(from, to).matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) names.push(d[1]);
    return names;
  };
  // A function declaration/expression: `function name(params) { body }`.
  for (const m of masked.matchAll(/\bfunction\b/g)) {
    let i = m.index + m[0].length;
    while (i < masked.length && /\s/.test(masked[i])) i++;
    if (masked[i] === '*') i++;
    while (i < masked.length && /[A-Za-z_$]/.test(masked[i])) i++;
    while (i < masked.length && /\s/.test(masked[i])) i++;
    if (masked[i] !== '(') continue;
    const close = matchBracketMasked(masked, i);
    if (close < 0) continue;
    let j = close + 1;
    while (j < masked.length && /\s/.test(masked[j])) j++;
    // A TS return type annotation rides between the params and the body: `function f(on:
    // boolean): void {`.
    if (masked[j] === ':') {
      j++;
      while (j < masked.length && /[^{};\n]/.test(masked[j])) j++;
      while (j < masked.length && /\s/.test(masked[j])) j++;
    }
    if (masked[j] !== '{') continue;
    const bodyEnd = matchBracketMasked(masked, j);
    if (bodyEnd < 0) continue;
    const names = new Set(bindingNames(script.slice(i + 1, close)));
    for (const n of localsOf(j, bodyEnd)) names.add(n);
    out.push({ start: i, end: bodyEnd + 1, names });
  }
  // An arrow function: `(a, b) => body` or `a => body`.
  for (const m of masked.matchAll(/=>/g)) {
    const arrow = m.index;
    let p = arrow - 1;
    while (p >= 0 && /\s/.test(masked[p])) p--;
    let params = '';
    let start = arrow;
    if (masked[p] === ')') {
      const open = matchBracketBackMasked(masked, p);
      if (open < 0) continue;
      params = script.slice(open + 1, p);
      start = open;
    } else if (/[A-Za-z_$]/.test(masked[p] ?? '')) {
      let q = p;
      while (q >= 0 && /[\w$]/.test(masked[q])) q--;
      params = script.slice(q + 1, p + 1);
      start = q + 1;
    } else continue;
    let j = arrow + 2;
    while (j < masked.length && /\s/.test(masked[j])) j++;
    const end = masked[j] === '{' ? matchBracketMasked(masked, j) + 1 : exprEndMasked(masked, j);
    if (end <= 0) continue;
    const names = new Set(bindingNames(params));
    // A block-bodied arrow declares its own locals too: `on:click={() => { const
    // mode = ... }}` used to have that `mode` callified into `const mode() =`
    if (masked[j] === '{') for (const n of localsOf(j, end)) names.add(n);
    out.push({ start, end, names });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 *
 * A regex cannot do this safely - it would rewrite state names inside string
 * This scanner copies those verbatim and only rewrites identifier positions,
 * keeping the original exclusions: not after [\w$.] (property access) and not
 * before [\w$:(] (call, declaration, or object key).
 */
/**
 * The same bare-read rewrite with an optional RENAME map: a matched
 * identifier becomes `${rename[word]}()` instead of `${word}()`. The const
 * pass uses it to point uses at the internal thunk name. Rename wins over
 * callify when both could match - a {@const} that shadows a signal must
 * resolve to the const, not the signal. The position rules are shared, so a
 * property access, a call, a declaration, or an object key is never touched
 * by either.
 */
function callifyStateReads(script: string, names: string[], rename?: Record<string, string>): string {
  if (names.length === 0 && !rename) return script;
  // BUG.md BT: the scopes where a name is bound by a parameter or a local declaration
  // shadow the state of the same name.
  const shadows = shadowRanges(script);
  const shadowedAt = (abs: number, word: string): boolean => {
    for (const r of shadows) {
      if (r.start > abs) break;
      if (abs < r.end && r.names.has(word)) return true;
    }
    return false;
  };
  const scan = (src: string, off = 0, inExpr = false): string => {
    let out = '';
    let i = 0;
    // Bracket context, so an identifier in KEY position of an object literal
    // (`{ count }`, `{ count, ... }`) is a shorthand property, not a state read.
    // A template interpolation starts in expression position.
    const stack: string[] = inExpr ? ['('] : [];
    const prevSignificant = (): string => {
      for (let k = out.length - 1; k >= 0; k--) if (!/\s/.test(out[k])) return out[k];
      return '';
    };
    // A `{` opens an object literal (or a destructuring pattern) in expression
    // position; after `)`/`}`/`;`, an arrow, `else`, `try`, … it opens a block.
    const opensObject = (): boolean => {
      const prev = prevSignificant();
      if (!prev) return false;
      if ('=([,:?!&|+-*/%<>~^'.includes(prev)) return true;
      if (prev === '>') return false; // `=> {` opens a block, not an object
      if (/[\w$]/.test(prev)) {
        const tail = /([\w$]+)\s*$/.exec(out);
        const kw = tail ? tail[1] : '';
        return ['return', 'yield', 'typeof', 'await', 'new', 'delete', 'void', 'in', 'of', 'instanceof', 'const', 'let', 'var', 'import', 'export'].includes(kw);
      }
      return false;
    };
    while (i < src.length) {
      const ch = src[i];
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < src.length && src[j] !== ch) {
          if (src[j] === '\\') j++;
          j++;
        }
        out += src.slice(i, Math.min(j + 1, src.length));
        i = j + 1;
        continue;
      }
      if (ch === '`') {
        out += ch;
        i++;
        while (i < src.length && src[i] !== '`') {
          if (src[i] === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
            continue;
          }
          if (src[i] === '$' && src[i + 1] === '{') {
            let depth = 1;
            let j = i + 2;
            while (j < src.length && depth > 0) {
              if (src[j] === '{') depth++;
              else if (src[j] === '}') depth--;
              if (depth === 0) break;
              j++;
            }
            out += '${' + scan(src.slice(i + 2, j), off + i + 2, true) + '}';
            i = j + 1;
            continue;
          }
          out += src[i];
          i++;
        }
        out += '`';
        i++;
        continue;
      }
      // comments: copy verbatim
      if (ch === '/' && src[i + 1] === '/') {
        const nl = src.indexOf('\n', i);
        const end = nl === -1 ? src.length : nl;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        const close = src.indexOf('*/', i + 2);
        const end = close === -1 ? src.length : close + 2;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      // BUG.md BI: a regex is not a division. `replace(/[\/:*?"<>|]+/g, ...)` used to fall
      // through to the quote scanner, the `"` in the class flipped string state …
      if (ch === '/' && isRegexStart(src, i)) {
        const end = skipRegexLiteral(src, i);
        out += src.slice(i, end);
        i = end;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i;
        while (j < src.length && /[\w$]/.test(src[j])) j++;
        const word = src.slice(i, j);
        // `x as { settings?: unknown }` / `x satisfies Foo`: a TYPE is not an expression -
        // its identifiers are property types, not state reads.
        if ((word === 'as' || word === 'satisfies') && !/[\w$.]/.test(out[out.length - 1] ?? '')) {
          out += word;
          let k = j;
          while (k < src.length && /\s/.test(src[k])) k++;
          out += src.slice(j, k);
          if (src[k] === '{' || src[k] === '(' || src[k] === '[') {
            let d = 0;
            let m = k;
            let q = '';
            for (; m < src.length; m++) {
              const c = src[m];
              if (q) { if (c === '\\') m++; else if (c === q) q = ''; continue; }
              if (c === "'" || c === '"' || c === '`') { q = c; continue; }
              if (c === '{' || c === '(' || c === '[') d++;
              else if (c === '}' || c === ')' || c === ']') { d--; if (d === 0) break; }
            }
            out += src.slice(k, m + 1);
            i = m + 1;
            continue;
          } else {
            let m = k;
            let depth = 0;
            while (m < src.length) {
              const c = src[m];
              if (c === '<') depth++;
              else if (c === '>') depth = Math.max(0, depth - 1);
              else if (c === '[' && src[m + 1] === ']') { m += 2; continue; }
              else if (depth === 0 && !/[\w$.:<>| ]/.test(c)) break;
              m++;
            }
            out += src.slice(k, m);
            i = m;
            continue;
          }
          i = k;
          continue;
        }
        const prev = out.length ? out[out.length - 1] : '';
        const next = src[j] ?? '';
        // `siteOptions?: unknown` in a TYPE annotation: the optional-property marker
        // follows the key, and no expression read does …
        const typeOptional = next === '?' && src[j + 1] === ':';
        // A `@` before the word marks a template directive (`{@html x}`, `{@debug x}`,
        // `{@const x = —`) …
        const directive = prev === '@';
        const bare = !/[\w$.]/.test(prev) && !/[\w$:(]/.test(next) && !typeOptional;
        // BUG.md: `{ count }` is a shorthand property - the identifier is the KEY
        // (and the value binding), so `{ count() }` would be an illegal key. Key
        // position is just after `{` or `,` at an object literal's own level;
        // `{ count: count }`'s VALUE sits after `:`, so it still callifies.
        const objectKey = stack[stack.length - 1] === '{' && (prevSignificant() === '{' || prevSignificant() === ',');
        const rewrite = bare && !directive && !objectKey && names.includes(word) && !shadowedAt(off + i, word);
        const renamed = bare && !objectKey && rename != null && Object.prototype.hasOwnProperty.call(rename, word);
        out += rewrite ? `${word}()` : renamed ? `${rename[word]}()` : word;
        i = j;
        continue;
      }
      // Track bracket context for the shorthand-key rule. A `{` becomes `{`
      // (object literal / destructuring) or a block marker that never matches.
      if (ch === '{') stack.push(opensObject() ? '{' : 'block');
      else if (ch === '}') stack.pop();
      else if (ch === '(' || ch === '[') stack.push(ch);
      else if (ch === ')' || ch === ']') stack.pop();
      out += ch;
      i++;
    }
    return out;
  };
  return scan(script);
}

/**
 * the same bare-read rewrite, and nothing else does. A whole-template scan
 * "likes()" - so the pass walks expressions only.
 *
 * The walk is also where {@const} scoping lives, for BOTH passes that use
 * this function:
 *
 * - the state pass (compileComponent) must stop calling a signal whose name
 *   a const shadows - a use site after the declaration belongs to the const,
 *   and the const pass rewrites it to the internal thunk;
 * - the const pass (compileTemplate) must stop renaming a name once a NESTED
 *   declaration shadows the const it is rewriting - the inner const's own
 *   pass owns the uses that follow it.
 *
 * A declaration is processed with the shadow set as it stands BEFORE the
 * name joins it: the initializer still sees the outer binding, which is what
 * makes {@const total = total() * 2} shadow instead of self-recurse.
 *
 * Block syntax is NOT skipped: the expanders that run after the state pass
 * (expandIfElse, expandAwaitBlocks, — parse conditions straight out of this
 * text, so a `{:else}` whose condition still reads `show` would compile to
 * `{#if !(show)}` - a dead branch, because autoCall only calls a BARE name.
 * Block spans therefore go through the same rewrite as any other span; the
 * scope stack is what separates them.
 *
 * Blocks also INTRODUCE bindings, and those shadow outer names exactly like
 * a const does: the each item/index (and every name in a destructuring
 * pattern), the snippet parameters, the {:then}/{:catch} variable. Their
 * names are declarations, not use sites - rewriting one used to shatter the
 * head itself ({#each rows as name} became {#each rows as name()}, which
 * fails the build) and to hijack the body's uses. The head is therefore
 * split: the ITEMS expression is rewritten against the enclosing scope,
 * the bindings are copied verbatim and join the new scope, and a keyed
 * each's key - evaluated inside the block, where the item shadows - is
 * rewritten after the scope opens.
 */
const BLOCK_OPEN_RE = /^\s*#(?:if|each|await|key|snippet|boundary|island|defer|ppr)\b/;
const BLOCK_CLOSE_RE = /^\s*\/(?:if|each|await|key|snippet|boundary|island|defer|ppr)\s*$/;
const ELSE_BRANCH_RE = /^\s*:(?:else|then|catch|fallback)\b/;
// Head shapes mirrored from parseBlockHead, so this pass and the block
// machinery always agree on where the bindings are.
const EACH_HEAD_RE = /^\s*#each\s+([\s\S]+?)\s+as\s+(\{[^{}]*\}|\[[^[\]]*\]|\w+)(?:\s*,\s*(\w+))?(?:\s*\(([\s\S]+)\))?\s*$/;
const SNIPPET_HEAD_RE = /^\s*#snippet\s+(\w+)(?:\s*\(([\s\S]*)\))?\s*$/;
const THEN_VAR_RE = /^\s*:(?:then|catch)\s+([A-Za-z_$][\w$]*)\s*$/;

/**
 * The bound names of a destructuring pattern ({a, b} / [a, b]), a parameter
 * list (a, b = 1), or a plain identifier. A property key before a colon is
 * NOT a binding - {name: alias} binds alias. Junk parts (a default value
 * with a comma inside) filter out instead of poisoning the shadow set.
 */
function bindingNames(pat: string): string[] {
  const inner = pat.replace(/^[{[]/, '').replace(/[}\]]$/, '');
  return inner.split(',').map((part) => {
    const noDefault = part.split('=')[0].trim();
    const colon = noDefault.indexOf(':');
    // `q: DovtQuestion` binds the NAME before the colon; the type annotation rides after
    // it.
    return colon >= 0 ? noDefault.slice(0, colon).trim() : noDefault;
  }).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
}

/**
 * The [start, end) text ranges of every component's CHILDREN - the default
 * slot plus every named slot. compileTemplate compiles those through a
 * recursive call, so they are a scope boundary exactly like a block: a
 * {@const} declared there belongs to THAT call's scope. A scope-aware pass
 * that collected or rewrote it here would rename its uses to a thunk this
 * scope never emits - a ReferenceError at render time, the worst failure
 * mode a template compiler has (a wrong page, no build error).
 *
 * Ranges are disjoint and ordered: the scan skips past each component whole,
 * so a component nested inside another's children is covered by the outer
 * range. Same tag scanner the compile loop uses (findCompTag/findClose), so
 * the two always agree on where a component's children start and end.
 */
function compChildrenRanges(template: string, comps: Map<string, unknown>): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let base = 0;
  while (base < template.length) {
    const tag = findCompTag(template.slice(base), comps);
    if (!tag) break;
    if (tag.selfClosing) {
      base += tag.end;
      continue;
    }
    const close = findClose(template, base + tag.end, tag.name);
    const end = close >= 0 ? close + tag.name.length + 3 : template.length;
    ranges.push([base + tag.start, end]);
    base = end;
  }
  return ranges;
}

/**
 * The {@const} names declared at THIS scope level of a template (nested
 * blocks' and components' declarations excluded - they belong to the
 * recursive call that compiles their body). Same block-boundary shapes
 * callifyTemplateExprs walks, plus the component-children ranges, so the two
 * always agree on where a scope ends.
 *
 * compileTemplate uses it to assign every const of the scope its internal
 * thunk name in ONE upfront pass, instead of re-walking the whole remaining
 * template per declaration - the old per-const pass made a template with C
 * consts cost O(C x template). Each name is declared once per scope (a
 * second one is a build error, ), so a flat name -> thunk map is exact.
 */
function scopeConstNames(template: string, comps: Map<string, unknown>): string[] {
  const names: string[] = [];
  let depth = 0;
  const ranges = comps.size > 0 ? compChildrenRanges(template, comps) : [];
  let ri = 0;
  let rangeEnd = -1;
  for (const s of templateExprSpans(template)) {
    while (ri < ranges.length && ranges[ri][0] <= s.start) rangeEnd = ranges[ri++][1];
    // Inside a component's children: that scope's const, not ours.
    if (s.start < rangeEnd) continue;
    const expr = s.expr;
    if (BLOCK_CLOSE_RE.test(expr)) {
      if (depth > 0) depth--;
      continue;
    }
    if (BLOCK_OPEN_RE.test(expr)) {
      depth++;
      continue;
    }
    if (ELSE_BRANCH_RE.test(expr)) continue;
    if (depth === 0) {
      const m = /^\s*@const\s+([A-Za-z_$][\w$]*)\s*=/.exec(expr);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

function callifyTemplateExprs(
  template: string,
  names: string[],
  rename?: Record<string, string>,
  opts?: { ownScope?: boolean; comps?: Map<string, unknown> }
): string {
  if (names.length === 0 && !rename) return template;
  let out = '';
  let last = 0;
  // One entry per open block; the root scope holds top-level declarations. A name is
  // shadowed while ANY enclosing scope has declared it …
  const scopes: Array<Set<string>> = [new Set<string>()];
  const top = (): Set<string> => scopes[scopes.length - 1];
  const shadowed = (n: string): boolean => scopes.some((s) => s.has(n));
  // The const pass (ownScope) renames a use only when the NEAREST enclosing declaration of
  // the name is THIS scope's: it walks the whole template including the declaration …
  const keepRename = opts?.ownScope
    ? (k: string): boolean => {
        for (let i = scopes.length - 1; i >= 0; i--) {
          if (scopes[i].has(k)) return i === 0;
        }
        return false;
      }
    : (k: string): boolean => !shadowed(k);
  const eff = (): [string[], Record<string, string> | undefined] => [
    names.filter((n) => !shadowed(n)),
    rename ? Object.fromEntries(Object.entries(rename).filter(([k]) => keepRename(k))) : undefined,
  ];
  // A component's children are compiled by a recursive call, so they bound a scope exactly
  // like a block: push when the walk reaches the tag, pop after the matching close.
  const events: Array<{ pos: number; open: boolean }> = [];
  if (opts?.comps && opts.comps.size > 0) {
    for (const [a, b] of compChildrenRanges(template, opts.comps)) {
      events.push({ pos: a, open: true });
      events.push({ pos: b, open: false });
    }
  }
  let ei = 0;
  for (const s of templateExprSpans(template)) {
    while (ei < events.length && events[ei].pos <= s.start) {
      if (events[ei].open) scopes.push(new Set<string>());
      else if (scopes.length > 1) scopes.pop();
      ei++;
    }
    const expr = s.expr;
    if (BLOCK_CLOSE_RE.test(expr)) {
      if (scopes.length > 1) scopes.pop();
      out += template.slice(last, s.end + 1);
      last = s.end + 1;
      continue;
    }
    if (BLOCK_OPEN_RE.test(expr)) {
      const eachM = EACH_HEAD_RE.exec(expr);
      if (eachM) {
        const [, items, item, index, key] = eachM;
        const [en, er] = eff();
        const bindings = ` as ${item}${index ? `, ${index}` : ''}`;
        // The item (and index, and every pattern name) shadow from here to
        // the matching {/each}; the key is evaluated inside that scope.
        scopes.push(new Set<string>([...bindingNames(item), ...(index ? [index] : [])]));
        const keyOut = key != null && key.trim() !== ''
          ? ` (${callifyStateReads(key, ...eff())})`
          : '';
        out += template.slice(last, s.start) + `{#each ${callifyStateReads(items, en, er)}${bindings}${keyOut}}`;
        last = s.end + 1;
        continue;
      }
      const snipM = SNIPPET_HEAD_RE.exec(expr);
      if (snipM) {
        // A snippet head is a registry key plus bindings: nothing in it is
        // a use site, and the params shadow inside the body.
        scopes.push(new Set<string>(snipM[2] ? bindingNames(snipM[2]) : []));
        out += template.slice(last, s.end + 1);
        last = s.end + 1;
        continue;
      }
      // The head is evaluated in the ENCLOSING scope, so it is rewritten
      // before this block's own scope opens.
      const [en, er] = eff();
      out += template.slice(last, s.start) + '{' + callifyStateReads(expr, en, er) + '}';
      scopes.push(new Set<string>());
      last = s.end + 1;
      continue;
    }
    if (ELSE_BRANCH_RE.test(expr)) {
      // {:else}/{:then}/{:catch} open a sibling scope inside the same block: names the
      // earlier branch declared do not survive into it …
      top().clear();
      const thenM = THEN_VAR_RE.exec(expr);
      if (thenM) {
        // {:then x}/{:catch e} introduce a binding for the branch body.
        top().add(thenM[1]);
        out += template.slice(last, s.end + 1);
        last = s.end + 1;
        continue;
      }
      const [en, er] = eff();
      out += template.slice(last, s.start) + '{' + callifyStateReads(expr, en, er) + '}';
      last = s.end + 1;
      continue;
    }
    const constDecl = /^\s*@const\s+([A-Za-z_$][\w$]*)\s*=([\s\S]*)$/.exec(expr);
    const [en, er] = eff();
    if (constDecl) {
      // The declaration name is copied verbatim. Rewriting it is what used to shatter
      // {@const total = total() * 2} into {@const total() = …
      const init = constDecl[2];
      const body = callifyStateReads(init, en, er);
      top().add(constDecl[1]);
      out += template.slice(last, s.start)
        + (body === init ? template.slice(s.start, s.end + 1) : `{@const ${constDecl[1]} =${body}}`);
      last = s.end + 1;
      continue;
    }
    out += template.slice(last, s.start) + '{' + callifyStateReads(expr, en, er) + '}';
    last = s.end + 1;
  }
  return out + template.slice(last);
}

/**
 *
 * the compiler rewrote THAT and left the rest as prose - the served document
 * A wrong page with no error anywhere is the worst failure mode a template
 * compiler has, so the scan below walks the source once, skipping quoted
 * separately), and reports the expression a reader sees.
 *
 * Shared by every pass that must agree on where an expression ends: the
 * compiler itself, the state-read rewrite, the {#each} item rename and the
 * named-slot prop rewrite.
 */
export function templateExprSpans(src: string): Array<{ start: number; end: number; expr: string }> {
  const spans: Array<{ start: number; end: number; expr: string }> = [];
  let i = 0;
  while (i < src.length) {
    if (src[i] === '{') {
      // `{/if}`, `{/each}` … is a BLOCK TAG, not an expression. Without this
      // branch scanExprEnd reads the `/` as the start of a regex literal
      // (the `{` before it is a legal regex position), runs to the end of the
      // line and swallows the tag's own `}` - so it never balances, walks to
      // EOF and answers -1. One `{/if}` per line then costs a full-file rescan
      // per tag: quadratic, and a 30k-line page never finishes.
      const close = blockCloseEnd(src, i);
      if (close > 0) {
        i = close;
        continue;
      }
      const end = scanExprEnd(src, i);
      if (end > i + 1) {
        spans.push({ start: i, end, expr: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return spans;
}

/**
 * The index just past the `}` of a block CLOSE tag starting at `open`
 * ("{/if}", "{/ each }", "{/snippet}"), or -1 when `open` does not start one.
 *
 * Sticky, not `slice`-then-match: the tag is a dozen chars, and copying the
 * remaining template at every brace is the quadratic the callers just lost.
 * The name list is the block set `{#…}` can open; an unknown `/foo` stays an
 * expression (a division or a regex) and is left to scanExprEnd.
 */
const BLOCK_CLOSE = /\{\/\s*(?:if|each|await|key|snippet|boundary|island|defer|ppr)\s*\}/y;

function blockCloseEnd(src: string, open: number): number {
  if (src[open] !== '{' || src[open + 1] !== '/') return -1;
  BLOCK_CLOSE.lastIndex = open;
  const m = BLOCK_CLOSE.exec(src);
  return m ? m.index + m[0].length : -1;
}

/**
 * The FIRST expression span only, at or after `from`, stopping at it.
 * compileTemplate's loop asks for "the next construct" once per iteration
 * over a shrinking `remaining`; building the whole span array there
 * (templateExprSpans(src)[0]) scanned - and allocated for - every span still
 * ahead on every iteration, which is quadratic in the template size. Same
 * answer, one span, and absolute positions so the caller can cache it.
 */
function firstExprSpanFrom(src: string, from: number): { index: number; end: number; expr: string } | null {
  let i = from;
  while (i < src.length) {
    if (src[i] === '{') {
      // Same rule as templateExprSpans: a block close tag is structure, and
      // reading its `/` as a regex send this loop to EOF once per tag.
      const close = blockCloseEnd(src, i);
      if (close > 0) {
        i = close;
        continue;
      }
      const end = scanExprEnd(src, i);
      if (end > i + 1) return { index: i, end, expr: src.slice(i + 1, end) };
    }
    i++;
  }
  return null;
}

function scanExprEnd(src: string, open: number): number {
  // A block close tag is not an expression at any call site: answering -1 in
  // O(tag) is the difference between a 3.6s check and a check that never ends
  // on a page with one `{/if}` per line.
  if (blockCloseEnd(src, open) > 0) return -1;
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(src, i);
      continue;
    }
    // A regex literal inside the expression can contain quote chars:
    // `x.replace(/[\\/:*?"<>|]/g, '-')` would open a phantom "string" here and swallow the
    // rest of the file …
    if (ch === '/') {
      // A comment is not an expression token: a `}` inside `/* … */` (or a quote
      // inside `// …`) must not close the span. This is the bug where
      // {#key show /* } */ ? 'a' : 'b'} lost everything past the comment.
      const comment = skipComment(src, i);
      if (comment !== null) {
        i = comment;
        continue;
      }
      const lit = skipLiteral(src, i);
      if (lit !== null) {
        i = lit;
        continue;
      }
      // skipLiteral is conservative after `>` (an arrow body) where a regex is
      // still legal; isRegexStart knows that context.
      if (isRegexStart(src, i)) {
        i = skipRegexLiteral(src, i);
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
    i++;
  }
  return -1;
}

/**
 * The index just past the `}` that closes the block opener starting at
 * `openAt` ("{#if", "{#each", ...), or -1 when it never closes. A block
 * opener's head is an arbitrary expression, so its braces are counted with
 * the same quote/template awareness the expression scanner uses:
 * {#each [{id: 1}] as row} holds THREE closing braces before the opener's
 * own, and a [^}]* regex stops at the first - silently truncating the head
 * (the directive then reads as malformed) or, worse, matching the wrong
 * token entirely.
 */
function blockOpenerEnd(src: string, openAt: number): number {
  let i = openAt + 2; // past '{#'
  let depth = 1;
  const headStart = i;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(src, i);
      continue;
    }
    if (ch === '/') {
      // Same rule as scanExprEnd: a `}` written inside a comment belongs to the
      // comment, not to the opener's brace balance.
      const comment = skipComment(src, i);
      if (comment !== null) {
        i = comment;
        continue;
      }
      // A regex may hold `}`, `{` or a quote: {#if /}/.test(x)}. At the very
      // start of the head the preceding token is the directive word itself
      // (`if`, `each`), which no regex-start keyword list knows, so that
      // position is treated as an expression start.
      if (isRegexStart(src, i) || /^[a-z]*\s*$/.test(src.slice(headStart, i))) {
        i = skipRegexLiteral(src, i);
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
    i++;
  }
  return -1;
}

function skipQuoted(src: string, i: number): number {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === '\\') {
      j += 2;
      continue;
    }
    if (src[j] === q) return j + 1;
    j++;
  }
  return j;
}

function skipTemplate(src: string, i: number): number {
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '`') return j + 1;
    if (ch === '$' && src[j + 1] === '{') {
      const end = scanExprEnd(src, j + 1);
      j = end < 0 ? src.length : end + 1;
      continue;
    }
    j++;
  }
  return j;
}

/**
 * The index just past the `//` or `/* *\/` comment starting at `i`, or null
 * when `i` does not start one. Shared by the brace scanners: a delimiter
 * written inside a comment is comment text, never structure. An unterminated
 * comment runs to the end of the source, as it does in JS.
 */
function skipComment(src: string, i: number): number | null {
  if (src[i] !== '/') return null;
  if (src[i + 1] === '/') {
    const nl = src.indexOf('\n', i + 2);
    return nl < 0 ? src.length : nl + 1;
  }
  if (src[i + 1] === '*') {
    const close = src.indexOf('*/', i + 2);
    return close < 0 ? src.length : close + 2;
  }
  return null;
}

/**
 * The identifier that ENDS at index `end` (inclusive), or '' if the character
 * there is not one. Walking back is O(word); the form this replaces -
 * `/(\w+)$/.exec(src.slice(0, end + 1))` - copied the whole prefix and let
 * the end-anchored run try every start position, which is quadratic in the
 * source length. It fired on every `</tag>` (a slash after a word character)
 * and on every `/` inside a `<script>`, so a 200KB static chunk spent 11.7s
 * in that one regex before fixed it. The callers only ever compare the
 * result against a keyword list, so accepting a leading digit (which the old
 * pattern rejected) cannot change a decision - no keyword starts with one.
 */
function wordBefore(src: string, end: number): string {
  let e = end;
  while (e >= 0 && /[\w$]/.test(src[e])) e--;
  return e === end ? '' : src.slice(e + 1, end + 1);
}

function skipLiteral(src: string, i: number): number | null {
  const q = src[i];
  if (q === '"' || q === "'") return skipQuoted(src, i);
  if (q === '`') return skipTemplate(src, i);
  if (q !== '/') return null;
  if (src[i + 1] === '/' || src[i + 1] === '*') return null;
  let b = i - 1;
  while (b >= 0 && /\s/.test(src[b])) b--;
  if (b >= 0) {
    if (!'(,=:[!&|?{};+-*%~^'.includes(src[b])) {
      const word = wordBefore(src, b);
      if (!['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'instanceof', 'yield', 'await'].includes(word)) return null;
    }
  }
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '\n') return null;
    // a regex cannot span lines: this was division
    if (inClass) { if (c === ']') inClass = false; }
    else if (c === '[') inClass = true;
    else if (c === '/') { j++; break; }
    j++;
  }
  if (j > src.length) return null;
  while (j < src.length && /[dgimsuvy]/.test(src[j])) j++;
  return j;
}

// 's scanners are syntactic, and prose is not code: the demo's own "the same zero-JS document." (a sentence ending).
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const lit = skipLiteral(src, i);
    if (lit !== null) {
      out += src.slice(i, lit);
      i = lit;
      continue;
    }
    if (src.startsWith('//', i)) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (src.startsWith('/*', i)) {
      i += 2;
      while (i < src.length && !src.startsWith('*/', i)) i++;
      i = Math.min(i + 2, src.length);
      continue;
    }
    if (src.startsWith('<!--', i)) {
      i += 4;
      while (i < src.length && !src.startsWith('-->', i)) i++;
      i = Math.min(i + 3, src.length);
      continue;
    }
    out += src[i++];
  }
  return out;
}

// Q1 (bug report): the zero-JS scanner cried wolf on the standard isomorphic guard.
function stripGuardedBranches(src: string): string {
  // sticky on purpose: the walker tests the pattern at one index at a
  const GUARD = /typeof\s+(?:window|document|navigator|location|localStorage|sessionStorage)\s*(!==|===)\s*["']undefined["']/y;
  const ws = (i: number): number => { while (i < src.length && /\s/.test(src[i])) i++; return i; };
  const ternaryColon = (q: number): number => {
    let depth = 0;
    let i = q + 1;
    while (i < src.length) {
      const c = src[i];
      const lit = skipLiteral(src, i);
      if (lit !== null) { i = lit; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { depth--; if (depth < 0) return -1; }
      else if (depth === 0 && c === ':') return i;
      else if (depth === 0 && c === '?') { const inner = ternaryColon(i); if (inner < 0) return -1; i = inner + 1; continue; }
      i++;
    }
    return -1;
  };
  const exprEnd = (i: number): number => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      const lit = skipLiteral(src, i);
      if (lit !== null) { i = lit; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return i; depth--; }
      else if (depth === 0 && (c === ',' || c === ';')) return i;
      else if (depth === 0 && c === '?') { const inner = ternaryColon(i); if (inner < 0) return src.length; i = inner + 1; continue; }
      i++;
    }
    return src.length;
  };
  const braceEnd = (b: number): number => {
    let depth = 0;
    let i = b;
    while (i < src.length) {
      const c = src[i];
      const lit = skipLiteral(src, i);
      if (lit !== null) { i = lit; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return i; }
      i++;
    }
    return src.length;
  };
  // the end of the statement starting at i (the brace-less if-body)
  const stmtEnd = (i: number): number => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      const lit = skipLiteral(src, i);
      if (lit !== null) { i = lit; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return i; depth--; }
      else if (depth === 0 && (c === ';' || c === '\n')) return i;
      i++;
    }
    return src.length;
  };
  const isIfGuard = (src: string, at: number): boolean => {
    let b = at - 1;
    while (b >= 0 && /\s/.test(src[b])) b--;
    if (b < 0 || src[b] !== '(') return false;
    b--;
    while (b >= 0 && /\s/.test(src[b])) b--;
    return b >= 1 && src[b] === 'f' && src[b - 1] === 'i' && (b < 2 || !/[\w$]/.test(src[b - 2]));
  };

  const blanks: Array<[number, number]> = [];
  let i = 0;
  while (i < src.length) {
    const lit = skipLiteral(src, i);
    if (lit !== null) { i = lit; continue; }
    GUARD.lastIndex = i;
    const m = GUARD.exec(src);
    if (!m) { i++; continue; }
    const browserAfter = m[1] === '!==';
    const j = ws(i + m[0].length);
    const two = src.slice(j, j + 2);
    if (two === '&&' && browserAfter) {
      blanks.push([j + 2, exprEnd(j + 2)]);
    } else if (two === '||' && !browserAfter) {
      blanks.push([j + 2, exprEnd(j + 2)]);
    } else if (src[j] === '?') {
      const colon = ternaryColon(j);
      if (colon < 0) {
        if (browserAfter) blanks.push([j + 1, src.length]);
      } else if (browserAfter) {
        blanks.push([j + 1, colon]);
      } else {
        blanks.push([colon + 1, exprEnd(colon + 1)]);
      }
    } else if (src[j] === ')' && isIfGuard(src, i)) {
      // if (guard) <body> [else <body>] - the else is the opposite side
      let bodyEnd: number;
      const k = ws(j + 1);
      if (src[k] === '{') {
        bodyEnd = braceEnd(k);
        if (browserAfter) blanks.push([k + 1, bodyEnd]);
      } else {
        bodyEnd = stmtEnd(k);
        if (browserAfter) blanks.push([k, bodyEnd]);
      }
      const after = ws(bodyEnd + 1);
      if (src.startsWith('else', after)) {
        const e = ws(after + 4);
        if (src[e] === '{') {
          const close = braceEnd(e);
          if (!browserAfter) blanks.push([e + 1, close]);
        } else {
          const stop = stmtEnd(e);
          if (!browserAfter) blanks.push([e, stop]);
        }
      }
    }
    i = j;
  }
  if (blanks.length === 0) return src;
  // Splice the ranges instead of copying the whole page into one single-character
  // string per character: on a 30k-line page the copy alone was tens of MiB of
  // garbage on every build, for a result a slice and one regex produce.
  blanks.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [a, b] of blanks) {
    const from = a > at ? a : at;
    const to = b < src.length ? b : src.length;
    if (to <= from) continue;
    out += src.slice(at, from) + src.slice(from, to).replace(/[^\n]/g, ' ');
    at = to;
  }
  return out + src.slice(at);
}

// The <script> block of a .rose source, verbatim.
export function scriptOf(source: string): string | null {
  return source.match(COMPONENT_RE)?.[1] ?? null;
}

// The per-request bag the runtime hooks receive.
export interface RequestHookContext {
  request: Request;
  url: URL;
  method: string;
  pathname: string;
  state: Record<string, unknown>;
}

export interface StoreBridge {
  /** Install the sender: every $store write in this worker calls it. Pass null to detach. */
  install(send: ((name: string, value: unknown) => void) | null): void;
  /** Apply a patch that arrived from another process or machine. */
  deliver(name: string, value: unknown): void;
}


export interface Plugin {
  name: string;
  /** What this plugin may use: fs:read, fs:write, net, compiler:transform, hooks:build, hooks:serve, hooks:request.
   *  Least privilege is the default - no field means no capabilities, and an undeclared API throws. */
  capabilities?: PluginCapability[];
  /** Return `{ code, deps }` to declare the files this transform reads (a
   *  compile-time `fs.readFileSync` of injected CSS, for instance): the memo
   *  key folds each dep's mtime, so editing a dep recompiles the .rose that
   *  pulled it in - BUG.md BB. A bare string return keeps the old contract. */
  transform?(code: string, filePath: string, ctx: PluginContext): string | Promise<string> | { code: string; deps?: string[] } | Promise<{ code: string; deps?: string[] }>;
  /** Once per build, after the config loads and before compilation: generate assets, warm a cache... */
  onBuild?(info: { root: string; outDir: string; mode: PluginMode }, ctx: PluginContext): void | Promise<void>;
  /** Before routing and middleware. Return a Response to short-circuit (auth wall, rate limit, maintenance page). */
  onRequest?(ctx: RequestHookContext, pluginCtx: PluginContext): Response | void | Promise<Response | void>;
  /** After the response exists, before it is sent. Return a Response to replace it. */
  onResponse?(ctx: RequestHookContext, res: Response, pluginCtx: PluginContext): Response | void | Promise<Response | void>;
  /** Worker start: open a connection pool, warm a cache, install a cross-machine store driver. */
  onServe?(meta: { port: number; workers: number; store: StoreBridge }, ctx: PluginContext): void | Promise<void>;
  /** Worker drain, before exit: close the pool. */
  onShutdown?(ctx: PluginContext): void | Promise<void>;
}


export interface I18nConfig {
  preload?: string[];
}

export interface CspConfig {
  /** Extra connect-src sources appended after 'self' (e.g. 'https:' or a host list) */
  connectSrc?: string;
  /** Extra img-src sources appended after the defaults (e.g. 'https://www.gravatar.com https:') */
  imgSrc?: string;
}

export type RenderMode = 'ssr' | 'ssg' | 'isr' | 'stream' | 'buffered' | 'csp' | 'zero-js';

export interface RouteRule {
  /** glob (`/docs/**`) or dynamic pattern (`/posts/:id`); exact strings match exactly */
  pattern: string;
  render?: RenderMode;
  headers?: Record<string, string>;
  cache?: { maxAge?: number; tags?: string[] };
  redirect?: string | { to: string; status?: number };
  /**
   * Partial prerendering: bake the page's static shell at build time, render
   * its dynamic holes per request. Conflicts with `ssg` (both bake a whole
   * document); allowed with `zero-js` (the holes ship as plain HTML).
   */
  ppr?: boolean;
}

export interface rosetackConfig {
  plugins: Plugin[];
  i18n: I18nConfig;
  /** absolute origin of the deployed site - sitemap.xml/robots.txt are only
   *  written when it is set (a sitemap of relative URLs is invalid) */
  site?: string;
  pwa?: PwaInput;
  brotli?: BrotliConfig;
  csp?: CspConfig;
  /**
   * The runtime preset for dev/preview/serve: 'node' (the reference), 'bun'
   * or 'deno'. Default: auto-detect. `--preset` on the CLI wins over this.
   */
  runtime?: 'node' | 'bun' | 'deno';
  /** Image optimization for the web build: responsive variants, modern formats,
   *  content-hashed file names, and compile-time rewriting. Web target only;
   *  other targets keep the original images untouched. `false` disables it. */
  images?: ImagesConfig | false;
  /** Files a plugin reads at compile time (injected CSS, font maps...). Their
   *  mtimes join the compile memo key, so editing one recompiles the .rose
   *  files whose compiled output depends on it - BUG.md BB. Glob-less: list
   *  exact paths (a plugin can compute them). */
  watch?: string[];
  /**
   * The viewport meta of every document: the tablet/phone breakpoint
   * strategy. `width=device-width, initial-scale=1.0` is the default; a
   * tablet app can declare `width=device-width, initial-scale=1.0,
   * viewport-fit=cover` (or a fixed maximum width) so the shell scales the
   * page the way the design intends.
   */
  viewport?: string;
  /**
   * Streaming SSR tuning. `shellDelayMs` is how long the server may hold the
   * shell back so a fast render failure can still answer a real 500 status;
   * the default is 60ms, and 0 streams the shell immediately.
   */
  stream?: { shellDelayMs?: number };
  /**
   * Bundle size budgets. A build that exceeds one fails (or warns with
   * `budget.enforce: false`), so a regression cannot ship silently. Sizes are
   * byte strings: '150kb', '1.5mb', '900000'. `js` caps the total client
   * JavaScript, `total` the whole dist/, `perRoute` the largest single
   * route's client JS.
   */
  budget?: BudgetConfig | false;
  /**
   * Build-time type check. `'on'` (default) runs the full `rosetack check`
   * before a production build **only when the project has a tsconfig**;
   * `'off'` skips it. `rosetack build --no-check` wins over both.
   */
  typecheck?: 'on' | 'off';
  /**
   * Per-route rendering strategies. Rules are checked in declaration order;
   * the first rule matching a pathname supplies that route's mode, headers,
   * cache policy and redirect. A page's `export const render` is applied first
   * and outranks config `routeRules`.
   */
  routeRules?: RouteRule[];
  /**
   * Extra response security headers, merged over the framework baseline
   * (HSTS, nosniff, frame DENY, referrer, permissions policy). A value of
   * `null` removes a baseline header. Cross-Origin-Opener/Embedder-Policy are
   * off by default because they break third-party embeds; an app that wants
   * `SharedArrayBuffer`/high-resolution timers opts in here.
   */
  securityHeaders?: Record<string, string | null> | false;
  /**
   * Transport settings for the long-running Node servers (`dev`, `preview`,
   * `serve`). Timeouts are milliseconds; 0 disables one only when explicit.
   * `https` takes PEM certificate/key strings or file paths.
   */
  server?: {
    timeouts?: {
      headersTimeout?: number;
      requestTimeout?: number;
      writeTimeout?: number;
      keepAliveTimeout?: number;
      readBodyTimeout?: number;
      shutdownTimeout?: number;
    };
    timeout?: {
      headersTimeout?: number;
      requestTimeout?: number;
      writeTimeout?: number;
      keepAliveTimeout?: number;
      readBodyTimeout?: number;
      shutdownTimeout?: number;
    };
    https?: { cert: string; key: string; passphrase?: string };
  };
}

/**
 * Build-time precompression (`dist/<file>.br`, written by `rosetack build`).
 * `quality` defaults to 11 - the brotli maximum, and the right default for the
 * bytes a visitor downloads: the file is compressed once per build and served
 * from memory forever. The curve is brutally steep though (measured on a 520KB
 * prerendered page: q11 862ms/15,143B, q10 92ms/15,945B, q9 15ms/16,452B), so
 * a large app may prefer q10 - a 9x cheaper cold build for ~5% more bytes.
 */
export interface BrotliConfig {
  quality?: number;
}

/** Bundle size budgets. Each figure is a byte string ('150kb', '1.5mb') or a
 *  raw number of bytes. `enforce: false` downgrades an overrun to a warning. */
export interface BudgetConfig {
  js?: string | number;
  total?: string | number;
  perRoute?: string | number;
  enforce?: boolean;
}

/** Parse a budget figure: '150kb', '1.5mb', '2 gb' or a raw byte count. */
export function parseByteSize(value: string | number): number {
  if (typeof value === 'number') return Math.max(0, Math.floor(value));
  const m = /^\s*([\d.]+)\s*(b|kb|mb|gb)?\s*$/i.exec(value);
  if (!m) throw new RoseError('E-CONFIG', `budget: '${value}' is not a size`, { hint: "write it as a byte count or with a unit: '150kb', '1.5mb'" });
  const n = Number(m[1]);
  // '1.2.3kb' matches the regex but Number() is NaN - a NaN budget makes every
  // `actual > max` comparison false and silently disables the gate.
  if (!Number.isFinite(n)) throw new RoseError('E-CONFIG', `budget: '${value}' is not a size`, { hint: "write it as a byte count or with a unit: '150kb', '1.5mb'" });
  const unit = (m[2] ?? 'b').toLowerCase();
  const factor = unit === 'gb' ? 1024 ** 3 : unit === 'mb' ? 1024 ** 2 : unit === 'kb' ? 1024 : 1;
  return Math.floor(n * factor);
}

export async function loadConfig(root: string, mode: PluginMode = 'production'): Promise<rosetackConfig> {
  // Layers + capability checks are shared by every caller; images are read from
  // the merged config too so a base layer can define the image policy.
  const layers = await resolveProjectLayers(root);
  const merged = mergeLayerConfigs(layers.configs);
  const plugins = ((merged.plugins as Plugin[] | undefined) ?? []).filter((p): p is Plugin => Boolean(p));
  for (const plugin of plugins) assertPluginCapabilities(plugin, { mode });
  // `watch` keeps the layer that declared each file: a shallow merge would let
  // the project's list hide a base layer's, so every contributing layer's
  // entries are collected and relative paths resolve against that layer root.
  const watch = layers.configs
    .filter((layer) => layer.contributesConfig)
    .flatMap((layer) => ((layer.mod.watch as unknown[] | undefined) ?? [])
      .filter((w): w is string => typeof w === 'string' && w.trim() !== '')
      .map((w) => path.isAbsolute(w) ? w : path.join(layer.root, w)));
  return {
    plugins,
    i18n: (merged.i18n as I18nConfig | undefined) ?? {},
    site: typeof merged.site === 'string' ? merged.site : typeof merged.siteUrl === 'string' ? merged.siteUrl : undefined,
    pwa: (merged.pwa as PwaInput | undefined) ?? undefined,
    brotli: (merged.brotli as BrotliConfig | undefined) ?? undefined,
    csp: (merged.csp as CspConfig | undefined) ?? undefined,
    runtime: (merged.runtime as rosetackConfig['runtime'] | undefined) ?? undefined,
    images: (merged.images as ImagesConfig | false | undefined) ?? undefined,
    watch: watch.length ? watch : undefined,
    viewport: typeof merged.viewport === 'string' ? merged.viewport : undefined,
    stream: (merged.stream as { shellDelayMs?: number } | undefined) ?? undefined,
    typecheck: merged.typecheck === 'off' ? 'off' : 'on',
    routeRules: (merged.routeRules as RouteRule[] | undefined) ?? undefined,
    server: (merged.server as rosetackConfig['server'] | undefined) ?? undefined,
    securityHeaders: merged.securityHeaders === false ? false : (merged.securityHeaders as Record<string, string | null> | undefined) ?? undefined,
    budget: merged.budget === false ? false : (merged.budget as BudgetConfig | undefined) ?? undefined,
  };
}

/** The plugins alone (the serve command's lifecycle hooks). */
export async function loadPlugins(root: string, mode: PluginMode = 'production'): Promise<Plugin[]> {
  return (await loadConfig(root, mode)).plugins;
}

/**
 * The module registry the build hands every compileComponent call.
 * Maps a resolved .rose file to its module index and scope key, so an
 * compiled module in BOTH bundles (the specifier differs per bundle, the
 * index does not). One map, built once per build from the full file list -
 * a component may import a component, so the graph is resolved before any
 * compilation starts.
 *
 * pre-scanned from its template: the parent needs the names the child passes
 * INTO a slot to resolve them in the slot content it writes, and compilation
 * order cannot guarantee the child is compiled first.
 */
export type RoseRegistry = Map<string, { index: number; scopeKey: string; slots: Array<{ name: string; props: string[] }> }>;

/**
 * rewritten script plus the (local name, specifier, index) triples, so the
 * generators can emit the right module path per bundle. An unresolvable
 * specifier fails the build naming the file and the import - a typo'd
 * component path must not silently ship a broken bundle.
 *
 * Relative imports that do NOT end in `.rose` (local TypeScript/JavaScript
 * modules, e.g. `../../server/core.js`) are rewritten to an absolute path
 * derived from the SOURCE file: compiled component modules live in a temp
 * `.rosetack-build/<pid>/` directory, where a relative specifier would resolve
 * to the wrong place. This is the `src/server/**` / `src/lib/**` seam desktop
 * apps need when porting an existing Node codebase onto RoseTack.
 * - Only relative specifiers are touched: bare packages and `node:` builtins
 *   keep resolving through the project's node_modules as before.
 * - Path separators are normalized to `/` so Windows drive paths
 *   (`F:/repo/src/server/core.ts`) remain valid ESM specifiers for esbuild.
 * - A missing target still fails loudly with the resolved path named.
 */
function resolveRoseImports(script: string, fromFile: string, registry: RoseRegistry, resolveFrom = fromFile): { script: string; imports: Array<{ name: string; specifier: string; index: number }> } {
  const imports: Array<{ name: string; specifier: string; index: number }> = [];
  const resolve = (spec: string, at: number): { index: number; scopeKey: string } => {
    // A layered file resolves an import against its MERGED path first, so
    // `../components/Card.rose` in a base page picks the project's override;
    // the real path is the fallback for explicit cross-layer imports.
    const mergedAbs = path.resolve(path.dirname(resolveFrom), spec);
    const realAbs = path.resolve(path.dirname(fromFile), spec);
    const hit = registry.get(mergedAbs) ?? registry.get(realAbs);
    if (!hit) {
      throw new RoseError(
        'E-IMPORT',
        `${path.basename(fromFile)}: cannot import '${spec}' - no .rose file at ${mergedAbs}. A component lives under src/components/ (or src/pages/) and is imported by relative path.`,
        {
          file: fromFile,
          line: lineOf(script, at),
          hint: `create ${mergedAbs} (a .rose component) or fix the import path - a .rose import resolves to a file, never to a package`,
        },
      );
    }
    return hit;
  };
  let rewritten = script.replace(/import\s+(\w+)\s+from\s*(['"])([^'"]+\.rose)\2/g, (whole, name, q, spec, at: number) => {
    const hit = resolve(spec, at);
    imports.push({ name, specifier: spec, index: hit.index });
    return `import { render as ${name} } from ${q}__rose_${hit.index}__${q}`;
  });
  rewritten = rewritten.replace(/import\s*(\{[^}]*\})\s+from\s*(['"])([^'"]+\.rose)\2/g, (whole, clause, q, spec, at: number) => {
    const hit = resolve(spec, at);
    const alias = /\bas\s+(\w+)/.exec(clause)?.[1] ?? 'render';
    imports.push({ name: alias, specifier: spec, index: hit.index });
    return `import ${clause} from ${q}__rose_${hit.index}__${q}`;
  });
  // Local (non-.rose) relative modules: rebase to the source file's absolute directory.
  rewritten = rewritten.replace(
    /(\bfrom\s*)(['"])(\.\.?\/[^'"]+)(['"])/g,
    (whole, lead, q, spec, endQ) => {
      if (q !== endQ) return whole;
      const abs = path.resolve(path.dirname(fromFile), spec).replace(/\\/g, '/');
      let target = abs;
      if (!fs.existsSync(target)) {
        // TypeScript projects commonly write `./core.js` while the file on disk is
        // `core.ts` (esbuild/tsc resolve the .js specifier to the .ts source).
        const tsVariant = abs.replace(/\.(js|mjs|cjs)$/, '.ts');
        if (tsVariant !== abs && fs.existsSync(tsVariant)) target = tsVariant;
        else return whole;
      }
      return `${lead}${q}${target}${q}`;
    },
  );
  return { script: rewritten, imports };
}

/**
 * bundles are generated from the same resolved script, so one placeholder
 * resolves to two different files - the only per-bundle difference in the
 * whole component pipeline.
 */
function rewriteRoseImports(script: string, kind: 'ssr' | 'client'): string {
  return script.replace(/from\s*(['"])__rose_(\d+)__\1/g, (_, q, n) => `from ${q}./comp-${n}.${kind}.js${q}`);
}

/**
 * The specifiers that can never reach a browser
 * bundle. Node builtins by prefix, plus the database drivers the docs tell
 * you to use - the packages a rosetack app reaches for on the server and
 * nowhere else.
 *
 * Trade-off: a specifier list, not a resolver. A package that merely LOOKS
 * server-side but bundles fine for the browser still builds (nothing is
 * lost); the list only has to catch what esbuild's browser platform would
 * refuse anyway, which is what turns a cryptic failure into a clear one.
 */
const NODE_ONLY_SPEC = /^(?:node:|(?:fs|path|os|crypto|http|https|net|tls|stream|child_process|worker_threads|dns|cluster|better-sqlite3|sqlite3|pg|mysql2|mongodb|redis|ioredis)$)/;

/** The node-only specifiers among a module's hoisted imports (type imports excluded: esbuild erases them). */
function nodeOnlyImports(importStmts: string): string[] {
  const out: string[] = [];
  for (const m of importStmts.matchAll(/import\s+(type\s+)?[\s\S]*?from\s*['"]([^'"]+)['"]/g)) {
    if (m[1]) continue;
    if (NODE_ONLY_SPEC.test(m[2])) out.push(m[2]);
  }
  return out;
}

/**
 * one `{#each}` body's text range plus the
 * names it binds - the pair the inline-handler decision needs. A handler may
 * be inlined only when the INNERMOST {#each} containing it declares the
 * iteration variable it reads: that is exactly where compileTemplate's item
 * rename (`it` -> `__s`) rewrites the read, and where `__s` still means that
 * block's item. Same scanners the compile loop uses (findBlockFrom +
 * blockOpenerEnd), so the decision and the emitted code cannot disagree.
 */
interface EachBody {
  names: Set<string>;
  contentStart: number;
  contentEnd: number;
  /** The items expression as authored (`items()` after callify) - the state
   *  root a row-field two-way binding writes back through. */
  items: string;
}

function eachBodiesOf(src: string): EachBody[] {
  const out: EachBody[] = [];
  for (let from = 0; ; ) {
    const m = findBlockFrom(src, 'each', from);
    if (!m) break;
    from = m.index + 1;
    const openEnd = blockOpenerEnd(src, m.index);
    const content = m[5];
    if (openEnd < 0 || content == null) continue;
    out.push({
      names: new Set<string>([...bindingNames(m[2] ?? ''), ...(m[3] ? [m[3]] : [])]),
      contentStart: openEnd,
      contentEnd: openEnd + content.length,
      items: (m[1] ?? '').trim(),
    });
  }
  return out;
}

/**
 * Whether a scope-breaking block sits between the each body's start and
 * the handler. {#snippet} re-binds `__s` to its own parameter, and {#key} and
 * {#await} expand into a NESTED {#each} - under any of them the read would
 * capture a different `__s` than the item the handler names, so the handler
 * cannot be inlined there and keeps the loud refusal. {#if}/{#boundary}/
 * {#island}/{#defer} pass the enclosing scope through and stay transparent.
 */
function insideScopeBreak(src: string, from: number, to: number): boolean {
  let net = 0;
  for (const m of src.slice(from, to).matchAll(/\{#(?:snippet|key|await)\b|\{\/(?:snippet|key|await)\s*\}/g)) {
    net += m[0][1] === '/' ? -1 : 1;
    if (net > 0) return true;
  }
  return false;
}

/** Escape a literal for use inside a RegExp. */
const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** file:line of the first match of `re`, preferring code (comments/strings blanked). */
function usageLoc(filePath: string, source: string, re: RegExp, fallback?: RegExp): string {
  const masked = maskCommentsAndStrings(source);
  const m = re.exec(masked) ?? re.exec(source) ?? fallback?.exec(source);
  const at = m ? m.index : 0;
  return `${filePath}:${source.slice(0, at).split('\n').length}`;
}

/** The balanced argument text of a generated call whose "(" sits at `open`. */
function callArgsAt(code: string, open: number): string {
  let depth = 1;
  let i = open + 1;
  while (i < code.length && depth > 0) {
    const ch = code[i];
    if (ch === '"' || ch === "'") { i = skipQuoted(code, i); continue; }
    if (ch === '`') { i = skipTemplate(code, i); continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    i++;
  }
  return code.slice(open + 1, i - 1);
}

const MARKER_LABEL: Record<string, string> = {
  textMark: 'text marker (m)',
  attrMark: 'attribute marker (b)',
  boolAttrMark: 'attribute marker (b)',
  ifMark: 'block marker (i)',
  eachMark: 'each marker (l)',
  headMark: 'head marker (h)',
  rawMark: 'raw html marker (i)',
  slotBlockMark: 'slot marker (i)',
};

/**
 * Deterministic client evidence, read from what THIS compile actually
 * produced: the final template's wiring attributes (events, bind:/group,
 * bind:this refs, use:/transition:/animate: directives, $action dispatches),
 * the handler lists those passes built, lifecycle calls in the script, the
 * boot code {#defer}/{#await} expand into, and markers in the generated
 * render code whose closure reads a LIVE source ($store).
 *
 * A plain marker over $data/$state/$kv/$derived is deliberately NOT evidence:
 * nothing on the client can change it, so a zero-JS document renders it once
 * and stays correct (tests pin exactly that).
 */
function clientEvidence(input: {
  filePath: string;
  source: string;
  rawScript: string;
  template: string;
  eventBindings: number;
  inlineEachHandlers: number;
  bindHandlers: number;
  groupHandlers: number;
  deferCount: number;
  awaitCount: number;
  compiledTemplate: string;
}): string[] {
  const { filePath, source, rawScript, template } = input;
  const reasons: string[] = [];
  const seen = new Set<string>();
  const add = (label: string, loc: string): void => {
    if (seen.has(label)) return;
    seen.add(label);
    reasons.push(`${label} at ${loc}`);
  };
  if (input.eventBindings > 0) add('event wiring (on:)', usageLoc(filePath, source, /\son:[a-z]+/));
  if (input.inlineEachHandlers > 0) add('event wiring in an {#each} row', usageLoc(filePath, source, /\bon:[a-z]+/));
  if (input.bindHandlers + input.groupHandlers > 0 || /\sdata-selmulti=/.test(template)) {
    add('a two-way binding (bind:)', usageLoc(filePath, source, /\sbind:(?:value|checked|group|open)\s*=/));
  }
  if (/\sdata-bind-this=/.test(template)) add('a template ref (bind:this)', usageLoc(filePath, source, /\sbind:this\s*=/));
  if (/\sdata-bind-size-/.test(template)) add('a size binding (bind:clientWidth)', usageLoc(filePath, source, /\sbind:(?:clientWidth|clientHeight|offsetWidth|offsetHeight|scrollTop|scrollLeft)\s*=/));
  if (/\sdata-use=/.test(template)) add('a directive (use:)', usageLoc(filePath, source, /\suse:[\w-]+/));
  if (/\sdata-transition=/.test(template)) add('a transition', usageLoc(filePath, source, /\s(?:transition|in|out):[\w-]+/));
  if (/\sdata-animate=/.test(template)) add('an animation', usageLoc(filePath, source, /\sanimate:[\w-]+/));
  if (/\$action:/.test(template)) add('a form bound to a client dispatch ($action)', usageLoc(filePath, source, /\$action:/, /\son:[a-z]+/));
  if (input.deferCount > 0) add('{#defer} progressive content', usageLoc(filePath, source, /\{#defer\b/));
  if (input.awaitCount > 0) add('{#await} async block', usageLoc(filePath, source, /\{#await\b/));
  // client:only has no SSR body at all - the document is empty without the bundle.
  if (/\bonlyIsland\s*\(/.test(input.compiledTemplate)) add('a client:only island', usageLoc(filePath, source, /\{#island\b/));
  const scriptCode = maskCommentsAndStrings(rawScript);
  for (const api of ['onMount', 'onCleanup', 'refresh', 'adopt', '$effect', '$action']) {
    const re = new RegExp(`(?<![\\w$])${reEscape(api)}\\s*\\(`);
    if (re.test(scriptCode)) add(`${api}()`, usageLoc(filePath, source, re));
  }
  // A marker whose closure reads a $store is live: the store channel patches it
  // after the document loads, and a JS-free document never opens that channel.
  const stores = [...scriptCode.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\$store\s*\(/g)].map((m) => m[1]);
  if (stores.length > 0) {
    const markerRe = /\b(textMark|attrMark|boolAttrMark|ifMark|eachMark|headMark|rawMark|slotBlockMark)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = markerRe.exec(input.compiledTemplate))) {
      const args = callArgsAt(input.compiledTemplate, m.index + m[0].length - 1);
      const hit = stores.find((s) => new RegExp(`\\b${reEscape(s)}\\b`).test(args));
      if (hit) add(`a live ${MARKER_LABEL[m[1]]} reading $store`, usageLoc(filePath, source, new RegExp(`\\b${reEscape(hit)}\\s*=`)));
    }
  }
  return reasons;
}

/**
 * the client module needs. One pass, two outputs, so the attribute and the
 * registry can never disagree.
 *
 * truncated at its own closing brace - which emitted
 * and skips string and template literals, exactly like templateExprSpans.
 *
 * and never reaches the client registry (the body is server-only). An inline
 * the rest of the page uses.
 */
function wireEventBindings(template: string, actionNames: Set<string>, filePath = '<template>', moduleId = '', isComponent = false): {
  template: string;
  bindings: Array<{ event: string; fn: string }>;
  /** Handlers inlined into their {#each} render closure instead of the module registry */
  inlineCount: number;
} {
  const bindings: Array<{ event: string; fn: string }> = [];
  let inlineCount = 0;
  // The template's {#each} body ranges, scanned at most once per template.
  let bodies: EachBody[] | null = null;
  let out = '';
  let rest = template;
  let consumed = 0;
  const TARGET_MODS: Record<string, string> = { window: 'w', document: 'd' };
  const MOD_PRE: Record<string, (p: string) => string> = {
    preventDefault: () => 'e.preventDefault()',
    stopPropagation: () => 'e.stopPropagation()',
    self: (p) => `const __self = e.target.closest && e.target.closest('[data-${p}-' + e.type + ']'); if (__self && e.target !== __self) return;`,
  };
  const MOD_POST: Record<string, (p: string) => string> = {
    once: (p) => `const __o = e.target && e.target.closest ? e.target.closest('[data-${p}-' + e.type + ']') : null; if (__o) __o.removeAttribute('data-${p}-' + e.type);`,
  };
  const KNOWN_MODS: string[] = [...Object.keys(MOD_PRE), ...Object.keys(MOD_POST), ...Object.keys(TARGET_MODS)];
  // a component's registry name must resolve per INSTANCE - two <Panel/> used to write the
  // same `handlers` key (last wired won) and the static attribute pointed both buttons at …
  const hAttrRaw = (attr: string, name: string): string =>
    isComponent ? ` ${attr}={__hk(${JSON.stringify(name)})}` : ` ${attr}="${name}"`;
  for (;;) {
    const m = /\bon:(\w+)((?:\|\w+)*)\s*=\s*\{/.exec(rest);
    if (!m) {
      out += rest;
      break;
    }
    // Whether THIS handler inlines into its {#each} render closure.
    let inlineEach = false;
    const mods = m[2] ? m[2].slice(1).split('|') : [];
    const targets = mods.filter((mod) => TARGET_MODS[mod]);
    if (targets.length > 1) {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: on:${m[1]} carries both |${targets.join(' and |')}`,
        { hint: 'a handler binds to one target - the element (default), |window or |document' },
      );
    }
    const prefix = targets.length ? 'on' + TARGET_MODS[targets[0]] : 'on';
    for (const mod of mods) {
      if (!KNOWN_MODS.includes(mod)) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: unknown event modifier |${mod}`,
          { hint: `the supported modifiers are ${KNOWN_MODS.map((k) => '|' + k).join(' ')} - capture/passive are listener options a delegated listener cannot carry per element; anything else belongs inside the handler body` },
        );
      }
    }
    out += rest.slice(0, m.index);
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '"' || ch === "'") {
        i = skipQuoted(rest, i);
        continue;
      }
      if (ch === '`') {
        i = skipTemplate(rest, i);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      }
      i++;
    }
    const expr = rest.slice(m.index + m[0].length, i).trim();
    // BUG.md BE: an inline handler is hoisted to the page module, where the {#each}
    // iteration variables do not exist …
    const eachVars = new Set<string>();
    for (const mEach of template.matchAll(/\{#each\s+[\s\S]+?\s+as\s+([A-Za-z_$][\w$]*)\s*(?:,\s*([A-Za-z_$][\w$]*))?/g)) {
      eachVars.add(mEach[1]);
      if (mEach[2]) eachVars.add(mEach[2]);
    }
    if (/=>/.test(expr) && !/^\w+$/.test(expr)) {
      const readVars = [...eachVars].filter((v) => new RegExp(`\\b${v}\\b`).test(expr));
      if (readVars.length > 0) {
        const pos = consumed + m.index;
        const inner = (bodies ??= eachBodiesOf(template))
          .filter((b) => pos >= b.contentStart && pos < b.contentEnd)
          .sort((a, b) => a.contentStart - b.contentStart)
          .pop() ?? null;
        const safe = inner != null
          && !insideScopeBreak(template, inner.contentStart, pos)
          && readVars.every((v) => inner.names.has(v));
        if (safe) {
          inlineEach = true;
        } else {
          const badVar = readVars.find((v) => !inner || !inner.names.has(v)) ?? readVars[0];
          throw new RoseError(
            'E-TEMPLATE',
            `${filePath}: this inline handler reads the {#each} variable "${badVar}" but is hoisted to the page module, where it does not exist`,
            { file: filePath, line: lineOf(template, consumed + m.index), hint: `name the handler in the script block (function onX(e) { ... }) and write on:${m[1]}={onX} - the named form closes over nothing and works for every item` },
          );
        }
      }
    }
    const wrap = (body: string): string => {
      if (!mods.length) return body;
      const pre = mods.filter((mod) => MOD_PRE[mod]).map((mod) => MOD_PRE[mod](prefix));
      const post = mods.filter((mod) => MOD_POST[mod]).map((mod) => MOD_POST[mod](prefix));
      return `(e) => {${pre.length ? ' ' + pre.join('; ') + ';' : ''} (${body})(e);${post.length ? ' ' + post.join('; ') + ';' : ''} }`;
    };
    if (mods.length && actionNames.has(expr)) {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: event modifiers are not supported on the server action ${expr}`,
        { hint: '$action already preventDefaults - drop the modifiers, or bind a local handler that calls $action' },
      );
    }
    if (inlineEach) {
      // the handler stays an attribute EXPRESSION, so compileTemplate emits it inside the
      // {#each} render closure …
      const keyPrefix = moduleId ? `__rh_${moduleId}_` : '__rh_';
      out += `data-${prefix}-${m[1]}={__rhreg(${JSON.stringify(keyPrefix)}, ${mods.length ? wrap(expr) : expr})}`;
      inlineCount++;
    } else if (mods.length) {
      // BUG.md BE (second half): `__h0/__h1/...` were module-locally unique but globally
      // colliding - two pages both declaring an inline handler registered the same key …
      const name = moduleId ? `__h_${moduleId}_${bindings.length}` : `__h${bindings.length}`;
      out += hAttrRaw(`data-${prefix}-${m[1]}`, name);
      bindings.push({ event: m[1], fn: `${name}: ${wrap(expr)}` });
    } else if (actionNames.has(expr)) {
      out += `data-on-${m[1]}="$action:${expr}"`;
    } else if (/^\w+$/.test(expr)) {
      out += hAttrRaw(`data-on-${m[1]}`, expr);
      bindings.push({ event: m[1], fn: expr });
    } else {
      // Same namespacing as the modifier branch above.
      const name = moduleId ? `__h_${moduleId}_${bindings.length}` : `__h${bindings.length}`;
      out += hAttrRaw(`data-on-${m[1]}`, name);
      bindings.push({ event: m[1], fn: `${name}: ${expr}` });
    }
    consumed += i + 1;
    rest = rest.slice(i + 1);
  }
  return { template: out, bindings, inlineCount };
}

/**
 * Pre-scan a file's template for its slot declarations -
 * Cheap regex on purpose: the parent's compiler needs the names the child
 * passes INTO a slot, before (and independently of) compiling the child.
 */
function scanSlotDecls(filePath: string): Array<{ name: string; props: string[] }> {
  let src: string;
  try {
    src = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  const noScript = src.replace(CODE_SCRIPT_RE, '');
  const noBlocks = stripStyleBlocks(noScript);
  const tpl = noBlocks.match(TEMPLATE_RE)?.[1] ?? noBlocks.replace(HEAD_RE, '').trim();
  const out: Array<{ name: string; props: string[] }> = [];
  for (const m of tpl.matchAll(/<slot\s+([^>]*?)\/?>/g)) {
    const name = /\bname\s*=\s*["'](\w+)["']/.exec(m[1]);
    if (!name) continue;
    const props = [...m[1].matchAll(/\b(\w+)\s*=\s*\{/g)].map((x) => x[1]).filter((n) => n !== 'name');
    out.push({ name: name[1], props });
  }
  return out;
}

/**
 * script body is embedded inside render(), where an import declaration is a
 * syntax error - and a component import is exactly what a page/component
 * script now carries. Line-based on purpose: multi-line imports are tracked
 */
function hoistImports(script: string): { imports: string; rest: string } {
  const imports: string[] = [];
  const rest: string[] = [];
  let buf: string[] | null = null;
  let depth = 0;
  const done = (line: string) => depth <= 0 && /from\s*['"][^'"]+['"]\s*;?\s*$/.test(line);
  for (const line of script.split('\n')) {
    if (buf) {
      buf.push(line);
      for (const ch of line) {
        if (ch === '{' || ch === '(') depth++;
        else if (ch === '}' || ch === ')') depth--;
      }
      if (done(line)) {
        imports.push(buf.join('\n'));
        buf = null;
      }
      continue;
    }
    if (/^\s*import\b/.test(line)) {
      buf = [line];
      depth = 0;
      for (const ch of line) {
        if (ch === '{' || ch === '(') depth++;
        else if (ch === '}' || ch === ')') depth--;
      }
      if (done(line)) {
        imports.push(line);
        buf = null;
      }
      continue;
    }
    rest.push(line);
  }
  if (buf) imports.push(buf.join('\n'));
  return { imports: imports.join('\n'), rest: rest.join('\n') };
}

const __compileMemo = new Map<string, CompileResult>();
// BUG.md BB: per-.rose deps a plugin's transform declared, and the app-level
// watch list from rosetack.config.js - both fold into the memo key.
const __pluginDeps = new Map<string, Set<string>>();
function __pluginDepsFor(filePath: string): Set<string> {
  let s = __pluginDeps.get(filePath);
  if (!s) { s = new Set<string>(); __pluginDeps.set(filePath, s); }
  return s;
}
let __watchList: string[] = [];
/** Image config + manifest fingerprint: a widths/quality change recompiles pages. */
let __imagesKey = '';
const __memoCap = 2000;
const __regKeyCache = new WeakMap<RoseRegistry, string>();
const __pluginFpCache = new WeakMap<Plugin[], string>();
function registryKey(registry: RoseRegistry): string {
  let k = __regKeyCache.get(registry);
  if (k === undefined) {
    const reg: string[] = [];
    for (const [p, e] of registry) reg.push(`${p}#${e.index}:${e.scopeKey}:${e.slots.join('|')}`);
    k = reg.join(';');
    __regKeyCache.set(registry, k);
  }
  return k;
}
// Only transform() can change what compileComponent() emits; onRequest/
// onResponse/onServe/onShutdown run at serve time and never touch the compile.
function pluginFingerprint(plugins: Plugin[]): string {
  let fp = __pluginFpCache.get(plugins);
  if (fp === undefined) {
    const parts: string[] = [];
    for (const p of plugins) {
      if (!p.transform) continue;
      let src: string;
      try { src = String(p.transform); } catch { src = 'opaque'; }
      parts.push(`${p.name}\u0001${__fnv1a(src)}`);
    }
    fp = parts.join('\u0002');
    __pluginFpCache.set(plugins, fp);
  }
  return fp;
}
function compileMemoKey(
  filePath: string,
  publicDir: string,
  scopeKey: string,
  isApi: boolean,
  registry: RoseRegistry,
  plugins: Plugin[],
  resolveFrom: string,
): string | null {
  let st: fs.Stats;
  try { st = fs.statSync(filePath); } catch { return null; }
  const parts = [filePath, resolveFrom, String(st.mtimeMs), String(st.size), publicFingerprint(publicDir), scopeKey, isApi ? '1' : '0', registryKey(registry), pluginFingerprint(plugins), __imagesKey];
  // BUG.md BB: files a plugin injected at compile time are part of the compiled result …
  const deps = __pluginDepsFor(filePath);
  for (const dep of deps) {
    try { parts.push(`${dep}\u0001${String(fs.statSync(dep).mtimeMs)}`); } catch { parts.push(`${dep}\u0001gone`); }
  }
  // The config's watch list participates the same way (the declarative path).
  for (const w of __watchList) {
    try { parts.push(`watch:${w}\u0001${String(fs.statSync(w).mtimeMs)}`); } catch { /* no such watch file */ }
  }
  return parts.join('\u0000');
}
// Persistent compile cache: the memo above survives the process in
// <project>/.rosetack/cache/compile/, so a dev-server restart, a CI incremental build or a
// second `rosetack build` reuses unchanged pages instead of recompiling them. Entries are one
// JSON file per memo key, stamped with the compiler fingerprint - a framework upgrade or a
// compiler edit invalidates every old entry instead of serving stale output.
const __compileCacheFormat = 1;
// Compiled pages are text; 200 MB is thousands of them. Past the cap the least recently
// used entries are evicted (a read touches mtime), down to 80% so the next build has room.
const __compileCacheCap = 200 * 1024 * 1024;
let __compileCacheDir: string | null = null;
let __compileCacheOn = true;
let __cacheHits = 0;
let __cacheMisses = 0;
let __cacheWrites = 0;
let __cacheBytes = -1;
let __cacheSeq = 0;
let __cacheEvicting: Promise<void> | null = null;
const __cachePending = new Set<Promise<void>>();
const __cacheTouched = new Set<string>();
/** Test seam: what the last build's persistent cache did. */
export function __compileCacheStats(): { dir: string | null; hits: number; misses: number; writes: number } {
  return { dir: __compileCacheDir, hits: __cacheHits, misses: __cacheMisses, writes: __cacheWrites };
}
/** Test seam: forget the in-process memo, so the next build reads the disk cache like a new process. */
export function __clearCompileMemo(): void {
  __compileMemo.clear();
  __publicFpCache.clear();
}
/** Await every pending cache write (buildProject does this before it returns). */
export function __flushCompileCache(): Promise<void> {
  return Promise.all([...__cachePending]).then(() => {});
}
// The framework's own version: FRAMEWORK_VERSION wins when the distribution ships it,
// package.json's version otherwise. Searched relative to this module so both the src layout
// and a bundled dist-cli find it.
function __frameworkVersion(): string {
  for (const rel of ['../FRAMEWORK_VERSION', '../package.json', '../../FRAMEWORK_VERSION', '../../package.json']) {
    try {
      const raw = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');
      const v = rel.endsWith('FRAMEWORK_VERSION') ? raw.trim() : String(JSON.parse(raw).version ?? '');
      if (v) return v;
    } catch { /* try the next layout */ }
  }
  return '0';
}
// The compiler fingerprint: the framework version plus this module's own mtime+size. A
// released upgrade changes the version; a local compiler edit changes the stat. Either way
// every entry written by the old compiler is rejected on read.
const __compilerFingerprint = (() => {
  let own = 'nofile';
  try {
    const st = fs.statSync(fileURLToPath(import.meta.url));
    own = `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch { /* a virtualized entry: the version alone still separates releases */ }
  return `rosetack@${__frameworkVersion()}|${own}`;
})();
function __fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
// Assets inlined at compile time travel inside the cached module, so a public/ edit has to
// invalidate it: before this …
const __publicFpCache = new Map<string, { key: string; at: number }>();
function publicFingerprint(publicDir: string): string {
  const now = Date.now();
  const cached = __publicFpCache.get(publicDir);
  if (cached && now - cached.at < 500) return cached.key;
  const parts: string[] = [];
  const walk = (rel: string): void => {
    let entries: { name: string; isDirectory(): boolean }[];
    try { entries = fs.readdirSync(path.join(publicDir, rel), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { walk(r); continue; }
      try {
        const s = fs.statSync(path.join(publicDir, r));
        parts.push(r + '\u0001' + String(s.mtimeMs) + '\u0001' + String(s.size));
      } catch { parts.push(r + '\u0001gone'); }
    }
  };
  walk('');
  const key = '__pub(' + __fnv1a(parts.join('\u0002')) + ')';
  __publicFpCache.set(publicDir, { key, at: now });
  return key;
}
function __cacheFile(key: string): string {
  // 64 bits of name hash; the full key lives inside the file and is validated on read, so a
  // collision only costs a miss, never a wrong hit.
  return path.join(__compileCacheDir!, __fnv1a(key) + __fnv1a('\u0001' + key) + '.json');
}
// Only values that survive JSON exactly as themselves may be cached. A Map, a Set, a Date or
// a function would come back as {} / a string / nothing - a hit that is not the compile it
// claims to be. Plain objects, arrays, strings, finite numbers, booleans and null pass;
// undefined object properties are dropped by JSON on both sides, so they are harmless.
function __jsonSafe(value: unknown, depth = 0, stack: Set<object> = new Set()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth > 12) return false;
  const obj = value as object;
  if (stack.has(obj)) return false; // a cycle cannot round-trip JSON
  if (Array.isArray(value)) {
    // Arrays must hold no `undefined`, no holes: JSON would turn them into null.
    for (const v of value) if (v === undefined || !__jsonSafe(v, depth + 1, stack)) return false;
    return true;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    stack.add(obj);
    const ok = Object.values(value as Record<string, unknown>).every((v) => v === undefined || __jsonSafe(v, depth + 1, stack));
    stack.delete(obj);
    return ok;
  }
  return false;
}
function __cacheValid(value: unknown, key: string): value is { v: number; compiler: string; key: string; code: CompileResult } {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  if (e.v !== __compileCacheFormat || e.compiler !== __compilerFingerprint || e.key !== key) return false;
  const c = e.code as CompileResult | undefined;
  return !!c && typeof c === 'object'
    && typeof c.ssr === 'string' && typeof c.client === 'string' && typeof c.style === 'string'
    && Array.isArray(c.stateKeys) && c.stateKeys.every((s) => typeof s === 'string')
    && Array.isArray(c.actionNames) && c.actionNames.every((s) => typeof s === 'string')
    && (c.guardName === null || typeof c.guardName === 'string')
    && typeof c.hasParams === 'boolean';
}
function __cacheGet(key: string): CompileResult | null {
  if (!__compileCacheOn || !__compileCacheDir) return null;
  const file = __cacheFile(key);
  try {
    const entry = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!__cacheValid(entry, key)) {
      // An entry from another compiler version, or a corrupt one: drop it instead of
      // re-reading it (and its wrong bytes) forever.
      try { fs.unlinkSync(file); } catch { /* another process may have replaced it */ }
      __cacheMisses++;
      return null;
    }
    if (!__cacheTouched.has(file)) {
      __cacheTouched.add(file);
      // LRU: a hit is a use. Best effort - a failed utimes only makes eviction less exact.
      fs.promises.utimes(file, new Date(), new Date()).catch(() => {});
    }
    __cacheHits++;
    return entry.code;
  } catch {
    __cacheMisses++; // absent, unreadable or half a file from an old cache: compile fresh
    return null;
  }
}
async function __cacheWrite(file: string, payload: string): Promise<void> {
  const dir = __compileCacheDir;
  if (!dir) return;
  // Same-directory temp + rename: a reader sees the old complete file or the new one, never
  // a half-written one, and two processes writing the same key both land complete JSON
  // (last wins). A crash leaves only a .tmp, which eviction sweeps.
  const tmp = `${file}.${process.pid}.${(__cacheSeq++).toString(36)}.tmp`;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(tmp, payload);
    await fs.promises.rename(tmp, file);
    __cacheWrites++;
    if (__cacheBytes < 0) __cacheBytes = await __cacheDirBytes(dir);
    __cacheBytes += payload.length;
    if (__cacheBytes > __compileCacheCap) await __cacheEvict();
  } catch {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}
function __cacheSet(key: string, result: CompileResult): void {
  if (!__compileCacheOn || !__compileCacheDir) return;
  if (!__jsonSafe(result)) return; // non-JSON field: keep it in-process only, never a lossy hit
  const payload = JSON.stringify({ v: __compileCacheFormat, compiler: __compilerFingerprint, key, code: result });
  const pending = __cacheWrite(__cacheFile(key), payload);
  __cachePending.add(pending);
  void pending.finally(() => __cachePending.delete(pending));
}
async function __cacheDirBytes(dir: string): Promise<number> {
  let total = 0;
  try {
    for (const name of await fs.promises.readdir(dir)) {
      try { total += (await fs.promises.stat(path.join(dir, name))).size; } catch { /* raced */ }
    }
  } catch { /* not created yet */ }
  return total;
}
function __cacheEvict(): Promise<void> {
  // One sweep at a time: concurrent writers join the running one instead of each rescanning.
  if (__cacheEvicting) return __cacheEvicting;
  __cacheEvicting = (async () => {
    const dir = __compileCacheDir;
    if (!dir) return;
    const entries: Array<{ file: string; size: number; at: number }> = [];
    try {
      for (const name of await fs.promises.readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        try { const st = await fs.promises.stat(file); entries.push({ file, size: st.size, at: st.mtimeMs }); } catch { /* raced */ }
      }
    } catch { return; }
    let total = entries.reduce((n, e) => n + e.size, 0);
    if (total <= __compileCacheCap) { __cacheBytes = total; return; }
    // Oldest mtime first: a read touches mtime, so this approximates LRU.
    entries.sort((a, b) => a.at - b.at);
    for (const e of entries) {
      if (total <= __compileCacheCap * 0.8) break;
      try { await fs.promises.unlink(e.file); total -= e.size; } catch { /* raced */ }
    }
    __cacheBytes = total;
  })().finally(() => { __cacheEvicting = null; });
  return __cacheEvicting;
}

async function compileComponentMemo(
  filePath: string,
  publicDir: string,
  scopeKey: string,
  isApi: boolean,
  plugins: Plugin[],
  registry: RoseRegistry,
  resolveFrom = filePath,
  imageCtx: { config: Required<ImagesConfig>; manifest?: ImageVariant[] } | null = null,
  ruleTagsExpr: string[] = [],
  pprRule = false,
): Promise<CompileResult> {
  const key = compileMemoKey(filePath, publicDir, scopeKey, isApi, registry, plugins, resolveFrom)
    + (ruleTagsExpr.length ? '|tags:' + JSON.stringify(ruleTagsExpr) : '')
    + (pprRule ? '|ppr' : '');
  if (key) {
    const hit = __compileMemo.get(key);
    if (hit) return { ...hit };
    const disk = __cacheGet(key);
    if (disk) {
      __compileMemo.set(key, disk);
      return { ...disk }; // shallow copy, exactly what an in-process hit returns
    }
  }
  const result = await compileComponent(filePath, publicDir, scopeKey, isApi, plugins, registry, resolveFrom, imageCtx, ruleTagsExpr, pprRule);
  if (key) {
    if (__compileMemo.size >= __memoCap) {
      const oldest = __compileMemo.keys().next().value;
      if (oldest !== undefined) __compileMemo.delete(oldest);
    }
    __compileMemo.set(key, result);
    __cacheSet(key, result);
  }
  return result;
}

// `export const hotVary = ['x-rv-url']` - the request headers this route's representation
// is negotiated on …
function parseHotVary(rawScript: string, filePath: string): string[] | undefined {
  const m = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+hotVary\s*=\s*\[([\s\S]*?)\]\s*;?/);
  if (!m) return undefined;
  const dims: string[] = [];
  for (const part of m[1]!.split(',')) {
    const token = part.trim().replace(/^['"`]|['"`]$/g, '');
    if (!token) continue;
    const dim = token.toLowerCase();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(dim)) {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: export const hotVary must list request header names (got '${token}')`,
        { file: filePath, line: lineAt(rawScript, m), hint: "hotVary is a list of the request headers this route negotiates on, e.g. export const hotVary = ['x-locale', 'x-rv-url']" },
      );
    }
    // accept-encoding is negotiated per request from the stored raw bytes, so
    // partitioning on it would only multiply identical entries.
    if (dim === 'accept-encoding') {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: hotVary must not name accept-encoding - the server stores raw bytes and re-negotiates the encoding on every request`,
        { file: filePath, line: lineAt(rawScript, m), hint: 'drop accept-encoding from hotVary; it is already handled per request' },
      );
    }
    // cookie and accept-language are already in the key; naming them is a no-op and is
    // dropped rather than rejected …
    if (dim === 'cookie' || dim === 'accept-language') continue;
    if (!dims.includes(dim)) dims.push(dim);
  }
  return dims.length ? dims : undefined;
}

// `export const tags = ['posts', 'post:' + id]` - the cache tags this route's
// document depends on. The declaration is NOT evaluated at module scope (it may
// read state: `id` is a route param); it is cut out here and re-emitted as a
// `$cacheTag(...)` call inside render, after every state declaration exists.
/** The statically-known tags of a tags array literal: only plain string
 *  literals count (a stateful `'post:' + id` is a runtime value the report
 *  cannot name). */
function staticTagsOf(expr: string): string[] {
  const body = expr.trim();
  if (!body.startsWith('[') || !body.endsWith(']')) return [];
  const inner = body.slice(1, -1);
  const tags: string[] = [];
  const re = /(?:^|,)\s*(?:'([^'\\]*)'|"([^"\\]*)"|`([^`\\$]*)`)\s*(?=,|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) tags.push(m[1] ?? m[2] ?? m[3] ?? '');
  return tags;
}

function extractTagsExport(script: string, filePath: string): { script: string; expr: string | null } {
  const masked = maskCommentsAndStrings(script);
  const m = /(?:^|\n)([ \t]*)export\s+const\s+tags\s*(?::[^=;\n]+)?=\s*/.exec(masked);
  if (!m) return { script, expr: null };
  const start = m.index + (m[0].startsWith('\n') ? 1 : 0);
  const eqEnd = m.index + m[0].length;
  const open = masked.indexOf('[', eqEnd);
  if (open < 0) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const tags must be an array of strings`,
      { file: filePath, line: lineAt(script, m), hint: "write it as an array: export const tags = ['posts', 'post:' + id]" },
    );
  }
  const close = matchBracketMasked(masked, open);
  if (close < 0) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const tags has an unclosed array`,
      { file: filePath, line: lineAt(script, m), hint: 'close the array literal' },
    );
  }
  const expr = script.slice(open, close + 1);
  let end = close + 1;
  while (end < script.length && (script[end] === ';' || script[end] === '\r')) end++;
  if (script[end] === ' ' || script[end] === '\t') {
    let e = end;
    while (script[e] === ' ' || script[e] === '\t') e++;
    if (script[e] === '\n') end = e;
  }
  // Keep the newlines so every later line number is unchanged.
  const removed = script.slice(start, end).replace(/[^\n]/g, ' ');
  return { script: script.slice(0, start) + removed + script.slice(end), expr };
}

// `export const limit = { window: 60, max: 20 }` - the route's write budget.
// One parser for pages and api handlers: a rate limit declared on an api route
// must mean exactly what the same declaration means on a page action.
function parseLimit(rawScript: string, filePath: string): { window: number; max: number } | undefined {
  const m = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+limit\s*=\s*\{([^}]*)\}\s*;?/);
  if (!m) return undefined;
  const body = m[1]!;
  const windowMatch = body.match(/\bwindow\s*:\s*(\d+)/);
  const maxMatch = body.match(/\bmax\s*:\s*(\d+)/);
  const keyMatch = body.match(/\bkey\s*:\s*['"`](\w+)['"`]/);
  const win = windowMatch ? Number(windowMatch[1]) : 0;
  const cap = maxMatch ? Number(maxMatch[1]) : 0;
  if (win <= 0 || cap <= 0) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const limit needs a positive window and max`,
      { file: filePath, line: lineAt(rawScript, m), hint: 'write it as one literal: export const limit = { window: 60, max: 20 } - window in seconds, max requests per window' },
    );
  }
  if (keyMatch && keyMatch[1] !== 'ip') {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const limit key must be 'ip'`,
      { file: filePath, line: lineAt(rawScript, m), hint: "the only supported key is the caller's address: export const limit = { window: 60, max: 20, key: 'ip' }" },
    );
  }
  return { window: win, max: cap };
}

/**
 * A tag may not repeat a plain attribute: `<div class="a" class="b">` used to
 * compile to two class attributes and the browser silently kept the first.
 * Directives that legitimately repeat (on:, class:, style:, use:, let:,
 * transition:, animate:, in:, out:) and spreads are left alone.
 */
/**
 * `$state.snapshot(x)` exists to strip a state proxy; rosetack state holds
 * plain values, so the call is the identity and compiles to its argument.
 * The needle is removed (not replaced by a paren) so the call's own parens
 * stay balanced: `$state.snapshot(obj)` becomes `(obj)`. Occurrences inside
 * strings and comments are left alone via the masked copy.
 */
function rewriteStateSnapshot(source: string): string {
  const NEEDLE = '$state.snapshot';
  if (!source.includes(NEEDLE)) return source;
  const masked = maskCommentsAndStrings(source);
  let out = '';
  let pos = 0;
  let i = masked.indexOf(NEEDLE);
  while (i >= 0) {
    out += source.slice(pos, i);
    pos = i + NEEDLE.length;
    i = masked.indexOf(NEEDLE, pos);
  }
  return out + source.slice(pos);
}

/**
 * Runes rosetack does not implement used to fall through to a cryptic
 * esbuild "is not defined" or, worse, a member access on a runtime function.
 * Name the rosetack way to do the same thing instead.
 */
function assertKnownRunes(script: string, filePath: string): void {
  const RUNES: Array<[string, string]> = [
    ['$props(', 'rosetack components declare props with `export let name = default` - the parent passes them as attributes'],
    ['$bindable(', 'a child cannot write its prop: declare `export let value` and call the parent callback `onValueChange(v)` - the parent writes bind:value'],
    ['$host(', 'use `bind:this` on the component tag to capture the element'],
    ['$effect.pre(', 'use `$effect(...)` - rosetack runs effects after the DOM update'],
    ['$effect.root(', 'create one `$effect(...)` per concern instead - it returns its own cleanup'],
  ];
  const masked = maskCommentsAndStrings(script);
  for (const [needle, hint] of RUNES) {
    const at = masked.indexOf(needle);
    if (at < 0) continue;
    throw new RoseError('E-TEMPLATE', `${filePath}: ${needle.slice(0, -1)} is not a rosetack rune`, {
      file: filePath, line: lineOf(script, at), hint,
    });
  }
}

/**
 * `$inspect(expr)` is a debugging aid: rewrite it to a thunk the runtime can
 * run inside an effect, so the reads inside expr subscribe and every change
 * logs. Multi-argument form logs one array. `$inspect(...).with(fn)` is not
 * supported - the dot form would need its own parse.
 */
function rewriteInspectCalls(script: string): string {
  const NEEDLE = '$inspect(';
  if (!script.includes(NEEDLE)) return script;
  const masked = maskCommentsAndStrings(script);
  let out = '';
  let pos = 0;
  let i = masked.indexOf(NEEDLE);
  while (i >= 0) {
    let depth = 0;
    let j = i + NEEDLE.length - 1;
    while (j < masked.length) {
      const ch = masked[j];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') { depth--; if (depth === 0) break; }
      j++;
    }
    if (j >= masked.length) break;
    const args = script.slice(i + NEEDLE.length, j);
    let end = j + 1;
    let log = '';
    // $inspect(...).with(fn) swaps the logger.
    const withM = /^\s*\.with\s*\(/.exec(masked.slice(end));
    if (withM) {
      const open = end + withM[0].length - 1;
      let depthW = 0;
      let k = open;
      while (k < masked.length) {
        const ch = masked[k];
        if (ch === '(' || ch === '[' || ch === '{') depthW++;
        else if (ch === ')' || ch === ']' || ch === '}') { depthW--; if (depthW === 0) break; }
        k++;
      }
      if (k < masked.length) {
        log = ', ' + script.slice(open + 1, k);
        end = k + 1;
      }
    }
    out += script.slice(pos, i) + `__inspect(() => ([${args}])${log})`;
    pos = end;
    i = masked.indexOf(NEEDLE, pos);
  }
  return out + script.slice(pos);
}

function assertUniqueAttributes(template: string, filePath: string): void {
  // Code and comments are not markup: a tag-shaped string inside <script>,
  // <style> or <!-- --> must not be parsed as one. Ranges keep the offsets
  // exact, so the reported line is the line in the real file.
  const clean = template;
  const rawRanges: Array<[number, number]> = [];
  const RAW_OPEN = /<(style|script|noscript)\b[^>]*>/gi;
  let raw: RegExpExecArray | null;
  while ((raw = RAW_OPEN.exec(clean))) {
    const tag = raw[1].toLowerCase();
    const closeAt = clean.toLowerCase().indexOf(`</${tag}`, raw.index + raw[0].length);
    const gt = closeAt < 0 ? -1 : clean.indexOf('>', closeAt);
    const end = gt < 0 ? clean.length : gt + 1;
    rawRanges.push([raw.index, end]);
    RAW_OPEN.lastIndex = end;
  }
  const COMMENT_RE = /<!--[\s\S]*?-->/g;
  let note: RegExpExecArray | null;
  while ((note = COMMENT_RE.exec(clean))) rawRanges.push([note.index, note.index + note[0].length]);
  rawRanges.sort((a, b) => a[0] - b[0]);
  let i = 0;
  while (i < clean.length) {
    const lt = clean.indexOf('<', i);
    if (lt < 0) break;
    const covering = rawRanges.find(([s, e]) => lt >= s && lt < e);
    if (covering) { i = covering[1]; continue; }
    const t = scanRoseTag(clean, lt);
    if (!t) { i = lt + 1; continue; }
    i = t.end;
    const attrs = t.attrs;
    if (!attrs.trim()) continue;
    const seen = new Set<string>();
    const bound = new Set<string>();
    let j = 0;
    while (j < attrs.length) {
      while (j < attrs.length && /\s/.test(attrs[j]!)) j++;
      if (j >= attrs.length) break;
      const at = j;
      if (attrs[j] === '{') { j = skipAttrBraces(attrs, j); continue; }
      while (j < attrs.length && !/[\s=]/.test(attrs[j]!)) j++;
      const name = attrs.slice(at, j);
      while (j < attrs.length && /\s/.test(attrs[j]!)) j++;
      if (attrs[j] === '=') {
        j++;
        while (j < attrs.length && /\s/.test(attrs[j]!)) j++;
        if (attrs[j] === '"' || attrs[j] === "'") j = skipQuoted(attrs, j);
        else if (attrs[j] === '{') j = skipAttrBraces(attrs, j);
      }
      if (name === 'class' || name === 'style' || /^(?:on|use|let|transition|animate|in|out):/.test(name)) continue;
      if (seen.has(name)) {
        throw new RoseError('E-TEMPLATE', `${filePath}: <${t.tag}> repeats the attribute ${name}`, {
          file: filePath, line: lineOf(clean, t.start + 1 + t.tag.length + at),
          hint: `remove one of the two ${name} attributes - only the first would reach the DOM`,
        });
      }
      if (name.startsWith('bind:')) bound.add(name.slice(5));
      seen.add(name);
    }
    // bind:value and value (or checked/open) on one tag are two writers for
    // one property: the browser keeps the static attribute while the binding
    // updates the property - a silent disagreement, so refuse it here.
    for (const kind of bound) {
      if ((kind === 'value' || kind === 'checked' || kind === 'open') && seen.has(kind)) {
        throw new RoseError('E-TEMPLATE', `${filePath}: <${t.tag}> has both ${kind} and bind:${kind}`, {
          file: filePath, line: lineOf(clean, t.start),
          hint: `keep only one writer - drop ${kind}="..." and let bind:${kind} own the property, or seed the state instead`,
        });
      }
    }
  }
}

/** Skip a {...} attr value or spread, quote-aware; returns the index after its closing brace. */
function skipAttrBraces(src: string, i: number): number {
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") { i = skipQuoted(src, i); continue; }
    if (ch === '`') { i = skipTemplate(src, i); continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return i;
}

export async function compileComponent(filePath: string, publicDir: string, scopeKey: string, isApi = false, plugins: Plugin[] = [], registry: RoseRegistry = new Map(), resolveFrom = filePath, imageCtx: { config: Required<ImagesConfig>; manifest?: ImageVariant[] } | null = null, ruleTagsExpr: string[] = [], pprRule = false): Promise<CompileResult> {
  let source = await fs.promises.readFile(filePath, 'utf-8');
  for (const p of plugins) {
    if (!p.transform) continue;
    try {
      // The transform only ever sees the APIs its plugin declared.
      const ctx = createPluginContext(p);
      const out = await p.transform(source, filePath, ctx);
      if (typeof out === 'string') source = out;
      else {
        source = out.code;
        for (const dep of out.deps ?? []) __pluginDepsFor(filePath).add(dep);
      }
    } catch (err) {
      if (err instanceof PluginCapabilityError) {
        throw new RoseError('E-PLUGIN', err.message, {
          file: filePath,
          hint: `declare the missing capability on the "${p.name}" plugin in rosetack.config.js`,
        });
      }
      throw new RoseError(
        'E-PLUGIN',
        `plugin ${p.name} failed on ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
        { file: filePath, hint: 'the error above came from inside the plugin - fix its transform() (or remove the plugin from rosetack.config.js)' },
      );
    }
  }

  // The comment form (`// #ifdef target` ... `// #endif`) reaches the parts a template
  // block cannot: `<script>` and `<style>`.
  source = resolveCommentBlocks(source, 'web', [], filePath);
  source = rewriteStateSnapshot(source);

  if (isApi) {
    const rawScript = splitScriptBlocks(source).script;
    // Both handler shapes: a declaration (`export function GET(`) and the equally idiomatic
    // const binding of a function expression (`export const GET = async (req) => ...`).
    const apiMethods = [...new Set([
      ...[...rawScript.matchAll(/(?:^|\n)\s*export\s+(?:async\s+)?function\s+(\w+)\s*\(/g)].map((m) => m[1]),
      ...[...rawScript.matchAll(/(?:^|\n)\s*export\s+(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/g)].map((m) => m[1]),
    ])].filter((name) => HTTP_METHODS.has(name));
    // What makes an api route un-bakeable is the same rule pages use: reading request
    // state.
    const usesContext = /getContext\s*\(/.test(rawScript) || /\$store\s*\(/.test(rawScript) || /\$query\s*\(/.test(rawScript) || /\$db\b/.test(rawScript);
    const usesStore = /\$store\s*\(/.test(rawScript);
    // The auth helpers live in the server entry: an API route that references
    // globalThis.__rosetackAuth must raise the same flag a page does …
    const usesrosetackAuth = rawScript.includes('__rosetackAuth');
    const hasPrerender = !usesContext && /(?:^|\n)\s*export\s+(?:const|let|var)\s+prerender\s*=\s*true\b/.test(rawScript);
    const limit = parseLimit(rawScript, filePath);
    const hoisted = hoistImports(resolveRoseImports(rawScript, filePath, registry).script);
    const ownRuntimeImports = new Set(
      [...rawScript.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/runtime\.js['"]/g)]
        .flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean))
    );
    const helpers = API_RUNTIME_HELPERS.filter((n) => !ownRuntimeImports.has(n));
    const runtimeImport = (helpers.length > 0 ? `import { ${helpers.join(', ')} } from './runtime.js';\n` : '') + CACHE_RUNTIME_IMPORTS + '\n';
    const ownDataImports = new Set(
      [...rawScript.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/data\.js['"]/g)]
        .flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean))
    );
    const dataHelpers = DATA_RUNTIME_NAMES.filter((n) => mentionsRuntimeName(rawScript, n) && !ownDataImports.has(n));
    const dataImport = dataHelpers.length > 0 ? `import { ${dataHelpers.join(', ')} } from './data.js';\n` : '';
    return {
      ssr: '',
      client: '',
      stateKeys: [],
      actionNames: [],
      guardName: null,
      style: '',
      hasParams: false,
      api: `${runtimeImport}${dataImport}${rewriteRoseImports(`${hoisted.imports}\n${hoisted.rest}`, 'ssr').trim()}`,
      apiMethods,
      hasPrerender,
      usesContext,
      usesStore,
      usesrosetackAuth,
      hotVary: parseHotVary(rawScript, filePath),
      limit,
    };
  }

  assertUniqueAttributes(source, filePath);

  // Split the code <script> blocks out FIRST: every scanner below is a text matcher, and a script that merely MENTIONS "<head>" or "<style>" - a comment.
  const { script: pageScript, rest: sourceNoScript } = splitScriptBlocks(source);
  assertKnownRunes(pageScript, filePath);
  const sourceNoHead = sourceNoScript.replace(HEAD_RE, '');
  // Every <style> block in the file, in document order (a component's own rules plus the
  // app's design system).
  const styleBlocks = styleBlocksIn(sourceNoHead);
  // a LAYOUT's <style> is the app's global design system - CSS variables, the icon mask
  // classes, the base component classes.
  const isLayoutScope = scopeKey === '_layout' || scopeKey.endsWith('/_layout');
  // A layout style ships UNscoped, but the Svelte idiom authors reach for -
  // `:global(:root)` - is an invalid selector a browser drops silently …
  const layoutCss = (css: string): string => rpxToPx(css.replace(/:global\(([^()]*)\)/g, '$1'));
  const styleCss = styleBlocks.join('\n');
  const scopedStyle = styleCss.trim() ? (isLayoutScope ? layoutCss(styleCss) : scopeCss(styleCss, scopeKey)) : '';
  const sourceNoBlocks = stripStyleBlocks(sourceNoHead);

  // A second `<script lang="ts">` block is page code, not template text: the blocks merge
  // in document order …
  const roseResolved = resolveRoseImports(pageScript, filePath, registry, resolveFrom);
  // `export const tags = [...]` is not a module constant: it is evaluated inside
  // the render (it may read route params / $data) and collected through
  // $cacheTag, so the host can index the cached document by tag.
  const tagsExtracted = extractTagsExport(roseResolved.script, filePath);
  let rawScript = tagsExtracted.script;
  const cacheTagsExpr = tagsExtracted.expr;
  // `export const render = '...'` is a compile-time declaration consumed by
  // buildProject; the emitted render function owns the name `render`, so the
  // declaration must never reach either bundle. It is parsed FIRST, so an
  // invalid value still fails the build below.
  const renderMatch = rawScript.match(/(?:^|\n)[ \t]*export[ \t]+(?:const|let|var)[ \t]+render[ \t]*=[ \t]*['"`]([\w-]+)['"`][ \t]*;?[ \t]*/);
  const renderMode = renderMatch ? renderMatch[1] : undefined;
  if (renderMatch) rawScript = rawScript.replace(renderMatch[0], renderMatch[0].startsWith('\n') ? '\n' : '');
  // The server-entry's node:crypto auth helpers (globalThis.__rosetackAuth) are emitted ONLY for apps that reference them - a bundle without the flag.
  const usesrosetackAuth = rawScript.includes('__rosetackAuth');
  const roseImports = roseResolved.imports;
 
  const { imports: importStmts, rest: scriptNoImports } = hoistImports(rawScript);
 // The npm interop boundary, enforced instead of documented and hoped for.
  if (path.basename(filePath) !== '_middleware.rose') {
    for (const spec of nodeOnlyImports(importStmts)) {
      const at = importStmts.indexOf(spec);
      throw new RoseError(
        'E-NODE-ONLY',
        `${filePath}: cannot import '${spec}' in a page or component - it never reaches the browser. ` +
        `This module's script ships to the client (its $data bodies included), so move the import to ` +
        `src/pages/_middleware.rose or a pages/api/*.rose handler: those are server-only, and the rows ` +
        `travel to the page through getContext() / $data.`,
        {
          file: filePath,
          line: at >= 0 ? lineOf(importStmts, at) : undefined,
          hint: `'${spec}' is a server-only module: import it inside src/pages/_middleware.rose (or a pages/api/*.rose handler) instead - a page/component script ships to the browser`,
        },
      );
    }
  }
  const isComponent = registry.get(filePath)?.scopeKey.startsWith('components/') ?? false;
 // Boundary, stated loudly at build time: a component renders INSIDE its parent's template phase. $data is an await, so it cannot live.
  if (isComponent && /\$data\s*\(/.test(rawScript)) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: $data() is not allowed in a component - an imported component renders synchronously inside its parent. ` +
      `Fetch in the page's $data (or pages/_middleware.rose) and pass the value down as a prop: <Card user={user()}>.`,
      { file: filePath, hint: 'move the fetch to the page (or the middleware) and pass the value down as a prop' },
    );
  }
  // GetContext() in the script makes the route dynamic: the request bag is per-request.
  const usesContext = /getContext\s*\(/.test(rawScript) || /\$store\s*\(/.test(rawScript) || /\$query\s*\(/.test(rawScript) || /\$db\b/.test(rawScript);
  const usesStore = /\$store\s*\(/.test(rawScript);
  const hasParams = /(?:^|\n)\s*export\s+(?:(?:const|let|var)\s+|(?:async\s+)?function\s+)params\b/.test(rawScript);
  const revalidateMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+revalidate\s*=\s*(\d+)\s*;?/);
  const revalidate = revalidateMatch ? Number(revalidateMatch[1]) : undefined;
  // `export const prerender = true` is a baking assertion (the api half bakes
  // its GET body; a page combines it with render = 'ssg'/'isr'). Only a rule
  // conflict reads it for pages, so an app without rules is unchanged.
  const hasPrerender = /(?:^|\n)\s*export\s+(?:const|let|var)\s+prerender\s*=\s*true\b/.test(rawScript);
  // `export const ppr = true`: partial prerendering (P2 -> P1). The page's
  // static shell bakes; dynamic holes render per request. The compiler still
  // validates the template conservatively below and may fall back to plain SSR.
  const pprMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+ppr\s*=\s*(true|false)\s*;?/);
  const ppr = pprMatch ? pprMatch[1] === 'true' : undefined;
  // A route rule `ppr: true` opts in as well; a page's own `ppr = false` wins.
  const pprOn = ppr !== false && (ppr === true || (pprRule && !isComponent && !isApi));
  const cacheMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+cache\s*=\s*(\d+)\s*;?/);
  const cacheSeconds = cacheMatch ? Number(cacheMatch[1]) : undefined;
  // Opt-in rate limit, per route: `export const limit = { window: 60, max: 20 }`.
  // Fixed window, counted per caller IP, enforced by every server before it
  // runs a page action or an api handler. Absent = unlimited (today's default).
  const limit = parseLimit(rawScript, filePath);
  // `export const sitemap = false` keeps a page out of the generated sitemap
  // (an admin screen, a draft) without hiding it from the router.
  const sitemapOff = /(?:^|\n)\s*export\s+(?:const|let|var)\s+sitemap\s*=\s*false\b/.test(rawScript);
  const hotVary = parseHotVary(rawScript, filePath);
  const prefetchMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+prefetch\s*=\s*['"`](\w+)['"`]\s*;?/);
  const prefetch = prefetchMatch ? prefetchMatch[1] : undefined;
  if (prefetch && !['off', 'hover', 'viewport', 'all'].includes(prefetch)) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const prefetch must be 'off', 'hover', 'viewport' or 'all'`,
      { file: filePath, line: lineAt(rawScript, prefetchMatch), hint: "prefetch is the app-global link strategy, declared once in the root _layout.rose: 'off' | 'hover' (default) | 'viewport' | 'all'" },
    );
  }
  const lazyMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+lazyHydration\s*=\s*(true|false)\s*;?/);
  const lazyHydration = lazyMatch ? lazyMatch[1] === 'true' : undefined;
  if (lazyMatch && !lazyHydration) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const lazyHydration must be true (or be absent - hydration is eager by default)`,
      { file: filePath, line: lineAt(rawScript, lazyMatch), hint: 'omit the export entirely, or set it to exactly true - lazy hydration is opt-in per app, declared once in the root _layout.rose' },
    );
  }
  const vitalsMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+vitals\s*=\s*([^;\n]+)\s*;?/);
  const vitals = vitalsMatch ? vitalsMatch[1].trim() === 'true' : undefined;
  if (vitalsMatch && !vitals) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const vitals must be true (or be absent - the hook ships only when an app asks for it)`,
      { file: filePath, line: lineAt(rawScript, vitalsMatch), hint: 'omit the export entirely, or set it to exactly true - the web-vitals hook is opt-in per app' },
    );
  }
  const bundleMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+bundle\s*=\s*['"`](\w+)['"`]\s*;?/);
  const bundle = bundleMatch ? bundleMatch[1] : undefined;
  if (bundle && !['inline', 'split', 'sliced'].includes(bundle)) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const bundle must be 'inline', 'split' or 'sliced'`,
      { file: filePath, line: lineAt(rawScript, bundleMatch), hint: "'inline' (default) is the single-document mode; 'split' is mode B for large apps - route-level chunks, loaded on demand; 'sliced' inlines the runtime plus each route's own render chain and shares the rest via a nav chunk" },
    );
  }
  if (renderMode && !['ssr', 'ssg', 'isr', 'stream', 'buffered', 'csp', 'zero-js'].includes(renderMode)) {
    throw new RoseError(
      'E-EXPORT',
      `${filePath}: export const render must be 'ssr', 'ssg', 'isr', 'stream', 'buffered', 'csp' or 'zero-js' (got '${renderMode}')`,
      { file: filePath, hint: "choose one rendering strategy: 'ssr' (live), 'ssg' (baked), 'isr' (baked + revalidated), 'stream', 'buffered', 'csp' (nonce, dynamic) or 'zero-js'" },
    );
  }
  const csrMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+csr\s*=\s*(true|false)\s*;?/);
  const csr: boolean | undefined = csrMatch ? csrMatch[1] !== 'false' : undefined;
  const shellMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+shell\s*=\s*(true|false)\s*;?/);
  const shell: boolean | undefined = shellMatch ? shellMatch[1] !== 'false' : undefined;
  const bufferMatch = rawScript.match(/(?:^|\n)\s*export\s+(?:const|let|var)\s+buffer\s*=\s*(true|false)\s*;?/);
  const buffer: boolean | undefined = bufferMatch ? bufferMatch[1] !== 'false' : undefined;
  const controlSignal = /\b(?:redirect|notFound)\s*\(/.test(rawScript) || undefined;
  if (csr === false) {
    const dead = /\son:[a-z]+\s*=/.exec(source) ?? /\b(?:onMount|onCleanup|refresh)\s*\(/.exec(rawScript);
    if (dead) {
      const deadSrc = dead === (/\son:[a-z]+\s*=/.exec(source) ?? undefined) ? source : rawScript;
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: csr = false cannot ship ${dead[0].trim()} - event wiring, onMount/onCleanup and refresh() all need the client bundle. ` +
        `(Forms still work without JS: a native POST runs the server action.)`,
        {
          file: filePath,
          line: lineAt(deadSrc, dead),
          hint: 'drop csr = false (let the compiler decide), or remove the client-only code - a native <form method="POST"> server action works without the bundle',
        },
      );
    }
  }

  let headers: Record<string, string> | undefined;
  const headersLiteral = extractObjectLiteral(rawScript, 'headers');
  if (headersLiteral) {
    let value: unknown;
    try {
      value = new Function(`return ${headersLiteral}`)();
    } catch {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: export const headers must be an object literal`,
        { file: filePath, hint: "write it as one literal: export const headers = { 'x-robots-tag': 'noindex' }" },
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value as object).some((v) => typeof v !== 'string')) {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: export const headers must be a flat map of string -> string`,
        { file: filePath, hint: 'every value must be a string literal (a number or an array fails here instead of shipping verbatim)' },
      );
    }
    headers = value as Record<string, string>;
  }

  let cspNonce: boolean | undefined;
  const cspLiteral = extractObjectLiteral(rawScript, 'csp');
  if (cspLiteral) {
    let value: unknown;
    try {
      value = new Function(`return ${cspLiteral}`)();
    } catch {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: export const csp must be an object literal`,
        { file: filePath, hint: 'write it as one literal: export const csp = { nonce: true }' },
      );
    }
    const nonce = (value as { nonce?: unknown } | null)?.nonce;
    if (nonce !== undefined && typeof nonce !== 'boolean') {
      throw new RoseError(
        'E-EXPORT',
        `${filePath}: csp.nonce must be a boolean`,
        { file: filePath, hint: 'csp.nonce is a switch: true (per-request nonce, the route becomes dynamic) or absent (the default hashed policy)' },
      );
    }
    cspNonce = nonce === true;
  }

  const { clean: scriptNoExports, exports: exportStmts, actions, props, guard } = extractExports(scriptNoImports);
  const script = scriptNoExports;
  const actionNames = new Set(actions.map((a) => a.name));

  // The syntactic predicate, kept as the CONSERVATIVE FALLBACK: the exact
  // decision further down is read from the artifacts this compile generated,
  // and a match here that the evidence pass cannot prove dead still keeps the
  // bundle (with a warning) so behavior never regresses.
  const heuristicReasons: string[] = [];
  if (/\son:[a-z]+\s*=/.test(source)) heuristicReasons.push('event wiring (on:)');
  // A two-way binding needs the client: the edit rides a change listener, so a page that
  // only binds (no on: handler at all) still has to ship the bundle …
  if (/\sbind:(?:value|checked|group|open)\s*=/.test(source)) heuristicReasons.push('a two-way binding (bind:)');
  if (/<form[^>]*\son:[a-z]+\s*=/i.test(source) || /\$action:|data-on-/.test(source)) {
    heuristicReasons.push('a form bound to a client dispatch ($action)');
  }
  const lifecycle = rawScript.match(/\b(?:onMount|onCleanup|refresh|adopt)\s*\(|(?:\$action|\$effect)\s*\(/);
  if (lifecycle) heuristicReasons.push(`${lifecycle[0].replace(/\s*\($/, '')}()`);
  if (source.includes('{#defer')) heuristicReasons.push('{#defer} progressive content');
  if (source.includes('{#await')) heuristicReasons.push('{#await} async block');

  const templateMatch = sourceNoBlocks.match(TEMPLATE_RE);
  // <svelte:...> special elements are Svelte syntax, not rosetack's: without
  // this they render as a literal <svelte:element> custom tag, which is silently
  // broken markup. Point at the rosetack spelling instead.
  const svelteSpecial = /<svelte:([a-z]+)/.exec(sourceNoScript);
  if (svelteSpecial) {
    const which = svelteSpecial[1];
    const hint = which === 'head' ? 'put a <head>...</head> block in the page or layout'
      : which === 'window' || which === 'document' || which === 'body'
        ? `bind the event globally: on:EVENT|${which === 'window' ? 'window' : 'document'}={handler}`
        : which === 'element'
          ? 'write the tag directly, or branch with {#if}, or use a component'
          : 'use the rosetack equivalent';
    throw new RoseError('E-TEMPLATE', `${filePath}: <svelte:${which}> is Svelte syntax, not rosetack`, {
      file: filePath, hint,
    });
  }
  const headContent = sourceNoScript.match(HEAD_RE)?.[1] ?? '';
  const rawTemplate = templateMatch
    ? templateMatch[1]
    : sourceNoBlocks.replace(COMPONENT_RE, '').trim();
  const template = scopedStyle
    ? injectScopeAttr(inlineImages(rawTemplate, publicDir, imageCtx ? imageCtx.config : null, imageCtx?.manifest, { firstScreenEager: !isComponent, builtinImg: !roseImports.some((r) => r.name === 'Img') }), scopeKey)
    : inlineImages(rawTemplate, publicDir, imageCtx ? imageCtx.config : null, imageCtx?.manifest, { firstScreenEager: !isComponent, builtinImg: !roseImports.some((r) => r.name === 'Img') });

  const decls = extractDecls(script);
  const stateDecls = decls.filter((d) => d.kind === 'state' || d.kind === 'kv' || d.kind === 'persist');
  const derivedNames = decls.filter((d) => d.kind === 'derived').map((d) => d.name);
  // $data declares the same `const [name, setX] = state(...)` signal the state kinds do, so
  // its reads callify identically …
  const callifyNames = [...stateDecls.map((s) => s.name), ...decls.filter((d) => d.kind === 'data').map((d) => d.name), ...derivedNames];

  const setterNames = new Map<string, string>();
  stateDecls.forEach((s) => setterNames.set(s.name, `set${capitalize(s.name)}`));
  // BUG.md AT: the automatic setter's name is the user's namespace - a page with `let sort
  // = $state('default')` and `function setSort(e)` compiled both `const [sort …
  {
    const maskedScript = maskCommentsAndStrings(rawScript);
    const userNames = new Set<string>();
    for (const m2 of maskedScript.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) userNames.add(m2[1]);
    for (const m2 of maskedScript.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) userNames.add(m2[1]);
    for (const s of stateDecls) {
      const setter = setterNames.get(s.name)!;
      if (userNames.has(setter)) {
        throw new RoseError(
          'E-SCRIPT',
          `${filePath}: the automatic setter "${setter}" for $state("${s.name}") collides with a same-named declaration in the script`,
          { file: filePath, hint: `rename your function, or drop the auto setter and write $setState("${s.name}", v) - the explicit form never collides` },
        );
      }
      // BUG.md BF: a state named like a runtime export (`let state = $state(...)`) made
      // esbuild alias the import to the same short name as the local destructuring …
      if (RESERVED_RUNTIME_NAMES.has(s.name)) {
        throw new RoseError(
          'E-SCRIPT',
          `${filePath}: the $state name "${s.name}" collides with the framework's runtime import of the same name`,
          { file: filePath, hint: `rename the variable (e.g. ${s.name}_status) - a name matching a runtime export (${[...RESERVED_RUNTIME_NAMES].slice(0, 4).join(', ')}...) makes the bundle self-reference and 500 at render` },
        );
      }
    }
  }

  // Emission order for the state/derived declarations: a declaration whose initializer
  // reads another declared name must follow it …
  const orderedDecls = (() => {
    // `d` is re-widened to Decl here (the map produces a fresh object), so the kind check
    // is written against the full union rather than whatever the earlier stateDecls filter …
    const ALL: ReadonlyArray<string> = ['state', 'derived', 'kv', 'persist'];
    const stateLike = decls
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => ALL.includes(d.kind as string)) as Array<{ d: (typeof decls)[number]; i: number }>;
    const names = new Set(stateLike.map(({ d }) => d.name));
    const ordered: number[] = [];
    const emitted = new Set<string>();
    // Repeat until stable: each pass appends every declaration whose dependencies are
    // already emitted.
    for (let guard = 0; guard <= stateLike.length; guard++) {
      let moved = false;
      for (const { d, i } of stateLike) {
        if (emitted.has(d.name)) continue;
        const deps = [...new Set([...d.expr.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((m) => m[1]))].filter((n) => names.has(n) && n !== d.name);
        if (deps.every((n) => emitted.has(n))) {
          ordered.push(i);
          emitted.add(d.name);
          moved = true;
        }
      }
      if (!moved) break;
    }
    return ordered;
  })();

  const declCode = (d: (typeof decls)[number]): string => {
    // a component's state key used to be a static string (`components/Panel:open`), so two
    // instances of the same component shared ONE signal …
    const key = isComponent ? `${scopeKey}:${d.name}` : d.name;
    const kExpr = isComponent ? `__ik(${JSON.stringify(key)})` : JSON.stringify(key);
    // The script body was callified before these placeholder declarations were spliced
    // back in. An initializer reading another state is still a bare read here, so it
    // needs the same pass - `state("b", a + 1)` used to capture the getter itself.
    const callify = (expr: string): string => callifyStateReads(expr, callifyNames);
    if (d.kind === 'state') {
      return `const [${d.name}, ${setterNames.get(d.name)!}] = state(${kExpr}, ${callify(d.expr)});`;
    }
    const isFn = d.expr.includes('=>') || d.expr.startsWith('function');
    const fn = isFn ? callify(d.expr) : `() => (${callify(d.expr)})`;
    if (d.kind === 'persist') {
      return `const [${d.name}, ${setterNames.get(d.name)!}] = persistState(${kExpr}, ${callify(d.expr)});`;
    }
    if (d.kind === 'derived') {
      return `const ${d.name} = () => (${callify(d.expr)});`;
    }
    if (d.kind === 'kv') {
      const mTtl = /^(.*)\s*,\s*(\d+)\s*$/s.exec(d.expr);
      const fnExpr = callify(mTtl ? mTtl[1] : d.expr);
      const ttl = mTtl ? mTtl[2] : '300';
      // The memo store outlives one request, so a COMPILED key carries the
      // request dimensions the compute body can read - cookie, query, language
      // (see __kvRequestDimensions). The hash is concatenated inside the literal
      // because the callifier would read a bare __rn as a state signal.
      const base = '__kvh:' + scopeKey + ':' + d.name + ':';
      const memoKey = isComponent ? `__ik(${JSON.stringify(base)} + __rn())` : `(${JSON.stringify(base)} + __rn())`;
      return `const __seeded_${d.name} = isSeeded(${kExpr});
const [${d.name}, set${capitalize(d.name)}] = state(${kExpr}, null);
if (!__seeded_${d.name}) { const __v_${d.name} = await globalThis.__rosetackKvApi.kvMemo(${memoKey}, ${fnExpr}, ${ttl}); set${capitalize(d.name)}(__v_${d.name}); markSeeded(${kExpr}); }`;
    }
    return `const __seeded_${d.name} = isSeeded(${kExpr});
const [${d.name}, set${capitalize(d.name)}] = state(${kExpr}, null);
if (!__seeded_${d.name}) { const __v_${d.name} = await $data(${fn}); set${capitalize(d.name)}(__v_${d.name}); markSeeded(${kExpr}); }`;
  };

  const nestedDecls: (typeof decls)[number][] = [];
  let spliced = '';
  let pos = 0;
  decls.forEach((d, i) => {
    const top = braceDepthAt(script, d.start) === 0;
    if (!top) {
      if (d.kind === 'derived') {
        throw new Error(
          `${filePath}: $derived must be a top-level declaration - inside a function body a plain const arrow already does this natively`,
        );
      }
      nestedDecls.push(d);
    }
    spliced += script.slice(pos, d.start) + (top ? `'__rvdecl${i}__';` : '');
    pos = d.end;
  });
  spliced += script.slice(pos);

  // Mutation sugar. A `$state` reads like a value, so users write it like one - `count++`,
  // `n += 2`, `show = !show` - and until now only the long form `$setState …
  const writableNames = new Set(stateDecls.map((d) => d.name));
  const isWritable = (name: string): boolean => writableNames.has(name);
  const wroteDerived = derivedWrite(script);
  if (wroteDerived) {
    throw new RoseError(
      'E-STATE',
      `${filePath}: ${wroteDerived} is a $derived value and is written here - a $derived is read-only`,
      { hint: `make ${wroteDerived} a $state, or derive a different name from it` },
    );
  }
  const sugared = rewriteStateWrites(spliced, isWritable);

  let cleanScript = rewriteSetStateCalls(sugared, (key, val) => {
    const trimmedKey = key.trim().replace(/^['"`]|['"`]$/g, '');
    if (derivedNames.includes(trimmedKey)) {
      throw new Error(
        `${filePath}: $setState('${trimmedKey}', ...) - a $derived value is read-only; make it $state or derive a different expression`,
      );
    }
    const setter = setterNames.get(trimmedKey) || `set${capitalize(trimmedKey)}`;
    return `${setter}(${val})`;
  });
  cleanScript = rewriteInspectCalls(cleanScript);
  cleanScript = callifyStateReads(cleanScript, callifyNames);
  // The k-th placeholder in source order takes the k-th entry of orderedDecls, so a
  // declaration whose initializer reads another state is emitted after it.
  {
    const marks = [...cleanScript.matchAll(/'__rvdecl(\d+)__';/g)];
    if (marks.length === orderedDecls.length) {
      let slot = 0;
      cleanScript = cleanScript.replace(/'__rvdecl(\d+)__';/g, (_m, i) => declCode(decls[orderedDecls[slot++] ?? Number(i)]));
    } else {
      cleanScript = cleanScript.replace(/'__rvdecl(\d+)__';/g, (_m, i) => declCode(decls[Number(i)]));
    }
  }

  const stateDeclsCode = nestedDecls.filter((d) => d.kind === 'state').map(declCode).join('\n');
  const dataDeclsCode = nestedDecls.filter((d) => d.kind === 'data').map(declCode).join('\n');

  // The same sugar inside the template: an inline handler is source text here
  // (`on:click={() => count++}`), and it is callified below, so it has to be normalized
  // first …
  const templateExplicit = rewriteSetStateCalls(rewriteTemplateStateWrites(template, isWritable), (key, val) => {
    const trimmedKey = key.trim().replace(/^['"`]|['"`]$/g, '');
    if (derivedNames.includes(trimmedKey)) {
      throw new RoseError(
        'E-STATE',
        `${filePath}: $setState('${trimmedKey}', ...) in a template handler - a $derived value is read-only`,
        { hint: `make ${trimmedKey} a $state, or derive a different name from it` },
      );
    }
    const setter = setterNames.get(trimmedKey) || `set${capitalize(trimmedKey)}`;
    return `${setter}(${val})`;
  });
  // A $derived is read-only in the template too: `on:click={() => total = 2}` is the
  // same write as the script form checked above, and it used to slip through because
  // only the script text was scanned. Only the {expression} spans are code - a
  // paragraph that reads "total = 2" is prose, not an assignment - so each span is
  // checked on its own (HTML comments are blanked first, keeping the offsets).
  {
    const scanned = templateExplicit.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
    // derivedWrite reads the $derived declarations out of the text it is given, so the
    // probe carries them: the same names the script declared, then the expression.
    const probe = derivedNames.map((n) => `let ${n} = $derived(0);`).join('\n');
    for (const span of templateExprSpans(scanned)) {
      const wrote = derivedWrite(`${probe}\n${span.expr}`);
      if (wrote) {
        throw new RoseError(
          'E-STATE',
          `${filePath}: ${wrote} is a $derived value and is written in a template expression - a $derived is read-only`,
          { hint: `make ${wrote} a $state, or derive a different name from it` },
        );
      }
    }
  }
  const templateCalled = callifyTemplateExprs(templateExplicit, callifyNames);
  const imgDefaulted = templateCalled
    .replace(/<img\b(?![^>]*?\sloading=)/gi, '<img loading="lazy"')
    .replace(/<img\b(?![^>]*?\sdecoding=)(?![^>]*?\sloading="eager")/gi, '<img decoding="async"')
  // BUG.md BE: the page path namespaces the handler key, so two pages' inline handlers can
  // no longer overwrite each other in the global registry …
  const moduleId = scopeKey.replace(/[^\w]/g, '_').replace(/^_+|_+$/g, '').slice(-40);
  const wired = wireEventBindings(imgDefaulted, actionNames, filePath, moduleId, isComponent);
  // A handler inlined into its {#each} render closure needs `__rhreg` (and $setState, for a
  // state-write body) in the render scope of BOTH halves.
  let inlineEachCount = wired.inlineCount;

  const stateKeys = decls.filter((d) => d.kind !== 'derived').map((d) => d.name);

  const bindBindings: Array<{ event: string; fn: string }> = [];
  // bind: on an {#each} row field emits its handler inline (no registry entry),
  // so it is counted separately - the client still has to wire it.
  let bindRowHandlers = 0;
  let bindCounter = 0;
  const compNames = new Set(roseImports.map((r) => r.name));
  const propKeys = new Set(props.map((p) => p.name));
  // A two-way binding on a MEMBER PATH - `bind:value={form.name}` - binds a field of an
  // object the state holds.
  let bindUsesPath = false;
  const bindExpanded = wired.template.replace(
    /\sbind:(value|checked|this|open|files|clientWidth|clientHeight|offsetWidth|offsetHeight|scrollTop|scrollLeft|currentTime|duration|paused|volume|muted|playbackRate|indeterminate|innerHTML|textContent)\s*=\s*\{([\w$]+)(?:\(\))?((?:\.[\w$]+(?:\(\))?)*)\}/g,
    (whole, kind: string, root: string, tail: string, offset: number, str: string) => {
      const tagStart = str.lastIndexOf('<', offset);
      const tagText = tagStart >= 0 ? str.slice(tagStart, offset) : '';
      const tagName = /^<([a-zA-Z][^\s/>]*)/.exec(tagText)?.[1] ?? '';
      const path = root + tail;
      const name = root;
      // The tail is the member path AFTER the root - `form().name` arrives as the root
      // `form` plus the tail `.name` …
      const rest = tail.split('.').filter(Boolean).map((p) => p.replace(/\(\)$/, ''));
      const isPath = rest.length > 0;
      if (!stateKeys.includes(name) && !propKeys.has(name) && !isPath) {
        throw new RoseError('E-TEMPLATE',
          `${filePath}: bind:${kind}={${path}} must name a $state declaration` +
            (stateKeys.length ? ` (state keys here: ${stateKeys.join(', ')})` : ' (this file declares no $state)'),
          { file: filePath, line: lineOf(str, offset), hint: `declare it first: let ${name} = $state(...)` },
        );
      }
      // A member path whose ROOT is an {#each} item binds a ROW FIELD. The write replaces
      // the owning array with a copy that swaps the row by REFERENCE …
      if (isPath && !stateKeys.includes(name)) {
        const bodies = eachBodiesOf(wired.template);
        const inner = bodies
          .filter((b) => offset >= b.contentStart && offset < b.contentEnd)
          .sort((a, b) => a.contentStart - b.contentStart)
          .pop() ?? null;
        if (!inner || !inner.names.has(name) || insideScopeBreak(wired.template, inner.contentStart, offset)) {
          throw new RoseError('E-TEMPLATE',
            `${filePath}: bind:${kind}={${path}} binds a field of "${name}", which is not a $state declaration` +
              (stateKeys.length ? ` (state keys here: ${stateKeys.join(', ')})` : ' (this file declares no $state)'),
            { file: filePath, line: lineOf(str, offset), hint: `declare ${name} as $state, or bind a plain $state value` },
          );
        }
        const itemsExpr = inner.items;
        // The items expression must name a $state root the write goes back through -
        // `items()` after callify …
        const rootName = [...setterNames.keys()].find((k) => itemsExpr === k || itemsExpr === `${k}()`);
        if (!rootName) {
          throw new RoseError('E-TEMPLATE',
            `${filePath}: bind:${kind}={${path}} - the {#each} source "${itemsExpr}" is not a plain $state read, so the row edit has no state to write back through. Copy the row into a $state and bind through it`,
            { file: filePath, line: lineOf(str, offset) },
          );
        }
        const rowSetter = setterNames.get(rootName)!;
        const restPath = rest;
        // The row-write closure captures the row variable, which exists only inside the
        // {#each} render closure …
        bindUsesPath = true;
        inlineEachCount++;
        bindRowHandlers++;
        const rowValue = kind === 'checked' ? 'e.target.checked' : '__rvraw(e)';
        const writeRow = `(e) => __rvrow(${rowSetter}, ${itemsExpr}, ${name}, ${JSON.stringify(restPath)}, ${rowValue})`;
        const rhKeyPrefix = moduleId ? `__rh_${moduleId}_` : '__rh_';
        // The row is a VALUE in this scope (the each closure's item), not a
        // signal - the read is a plain member path off it.
        const rowRead = `${name}${restPath.map((p2) => `.${p2}`).join('')}`;
        if (kind === 'checked') {
          return ` checked={${rowRead}} data-on-change={__rhreg(${JSON.stringify(rhKeyPrefix)}, ${writeRow})}`;
        }
        return ` value={${rowRead}} data-on-input={__rhreg(${JSON.stringify(rhKeyPrefix)}, ${writeRow})} data-on-change={__rhreg(${JSON.stringify(rhKeyPrefix)}, ${writeRow})}`;
      }
      if (kind === 'innerHTML' || kind === 'textContent') {
        // The content of a contenteditable is a property, not an attribute:
        // the runtime writes it from the state and reads it on input.
        if (tagName && compNames.has(tagName)) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind} is only for an element`, {
            file: filePath, line: lineOf(str, offset),
          });
        }
        const setterC = setterNames.get(name);
        if (!setterC) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind}={${name}} must name a $state declaration`, {
            file: filePath, line: lineOf(str, offset), hint: `declare it first: let ${name} = $state('')`,
          });
        }
        const suffix = kind === 'innerHTML' ? 'html' : 'text';
        return isComponent
          ? ` data-bind-content-${suffix}={__ik(${JSON.stringify(`${scopeKey}:${name}`)})}`
          : ` data-bind-content-${suffix}="${name}"`;
      }
      if (kind === 'currentTime' || kind === 'duration' || kind === 'paused' || kind === 'volume' || kind === 'muted' || kind === 'playbackRate' || kind === 'indeterminate') {
        // Properties of a media element (or a checkbox's indeterminate flag):
        // the runtime owns the element side, the state mirrors it.
        const media = /^<(audio|video)\b/i.test(tagText);
        if (!media && !(kind === 'indeterminate' && /^<input\b/i.test(tagText))) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind} is only for ${kind === 'indeterminate' ? '<input>' : '<audio> / <video>'}`, {
            file: filePath, line: lineOf(str, offset), hint: 'the browser owns this property - bind it on the element that has it',
          });
        }
        if (tagName && compNames.has(tagName)) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind} is only for an element`, {
            file: filePath, line: lineOf(str, offset),
          });
        }
        const setterM = setterNames.get(name);
        if (!setterM) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind}={${name}} must name a $state declaration`, {
            file: filePath, line: lineOf(str, offset), hint: `declare it first: let ${name} = $state(...)`,
          });
        }
        const suffix = kind.replace(/[A-Z]/g, (c2) => '-' + c2.toLowerCase());
        return ` data-bind-prop-${suffix}="${isComponent ? `__ik(${JSON.stringify(`${scopeKey}:${name}`)})` : name}"`;
      }
      if (kind === 'scrollTop' || kind === 'scrollLeft') {
        // Two-way property binding: the runtime seeds the element from the
        // state, listens to scroll, and writes the state back. A component tag
        // has no scroll position of its own.
        if (tagName && compNames.has(tagName)) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind} is only for an element`, {
            file: filePath, line: lineOf(str, offset), hint: 'bind scroll on the element that scrolls, or expose a prop the component writes',
          });
        }
        const setterS = setterNames.get(name);
        if (!setterS) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind}={${name}} must name a $state declaration`, {
            file: filePath, line: lineOf(str, offset), hint: 'declare it first: let top = $state(0)',
          });
        }
        const suffix = kind === 'scrollTop' ? 'top' : 'left';
        return isComponent
          ? ` data-bind-scroll-${suffix}={__ik(${JSON.stringify(`${scopeKey}:${name}`)})}`
          : ` data-bind-scroll-${suffix}="${name}"`;
      }
      if (kind === 'clientWidth' || kind === 'clientHeight' || kind === 'offsetWidth' || kind === 'offsetHeight') {
        // Element size is measured, never written back: the runtime observes
        // the element and sets the state when it changes.
        const setterS = setterNames.get(name);
        if (!setterS) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:${kind}={${name}} must name a $state declaration`, {
            file: filePath, line: lineOf(str, offset), hint: 'declare it first: let width = $state(0)',
          });
        }
        // One attribute per kind, so an element can bind width AND height.
        return isComponent
          ? ` data-bind-size-${kind}={__ik(${JSON.stringify(`${scopeKey}:${name}`)})}`
          : ` data-bind-size-${kind}="${name}"`;
      }
      if (kind === 'files') {
        // A file input cannot be written back: the DOM owns its FileList. The
        // binding is one-way out - change sets the state, nothing sets the input.
        if (tagName && compNames.has(tagName)) {
          // A component wrapping a file input at its CALL SITE: pass the value
          // in and the setter out, exactly like bind:value on a component.
          const setterC = setterNames.get(name);
          if (!setterC) {
            throw new RoseError('E-TEMPLATE', `${filePath}: bind:files={${name}} must name a $state declaration`, {
              file: filePath, line: lineOf(str, offset), hint: 'declare it first: let files = $state(null)',
            });
          }
          return ` files={${name}()} __live-files={${name}} onFilesChange={${setterC}}`;
        }
        if (!/^<input[\s>]/i.test(tagText)) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:files is only for <input type="file">`, {
            file: filePath, line: lineOf(str, offset), hint: 'the browser owns the FileList of a file input - bind it there, or read the files from a change handler',
          });
        }
        const setterF = setterNames.get(name);
        if (!setterF) {
          throw new RoseError('E-TEMPLATE', `${filePath}: bind:files={${name}} must name a $state declaration`, {
            file: filePath, line: lineOf(str, offset), hint: 'declare it first: let files = $state(null)',
          });
        }
        const hnameF = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
        bindBindings.push({ event: 'change', fn: `${hnameF}: (e) => ${setterF}(e.target.files)` });
        return ` data-on-change="${hnameF}"`;
      }
      if (kind === 'this') {
        // the ref registry entry is the state key, so a component must write the SAME key
        // it declared (`components/Panel:el`) …
        return isComponent
          ? ` data-bind-this={__ik(${JSON.stringify(`${scopeKey}:${name}`)})}`
          : ` data-bind-this="${name}"`;
      }
      // A component's OWN prop (this file is the component): the edit reports
      // out through the same on<Prop>Change callback the export targets use.
      if (!stateKeys.includes(name)) {
        const cb = 'on' + capitalize(kind) + 'Change';
        const hnameC = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
        const hC = (evt: string): string => (isComponent ? ` data-on-${evt}={__hk(${JSON.stringify(hnameC)})}` : ` data-on-${evt}="${hnameC}"`);
        if (/^<select[\s>]/i.test(tagText) && /\smultiple\b/i.test(tagText)) {
          bindBindings.push({ event: 'change', fn: `${hnameC}: (e) => __p.${cb}?.(Array.from(e.target.selectedOptions, (o) => o.value))` });
          return ` data-selmulti={(__rvlive('value', ${name}) || []).join(',')}${hC('change')}`;
        }
        if (kind === 'checked') {
          bindBindings.push({ event: 'change', fn: `${hnameC}: (e) => __p.${cb}?.(e.target.checked)` });
          return ` checked={__rvlive('checked', ${name})}${hC('change')}`;
        }
        if (kind === 'open') {
          bindBindings.push({ event: 'toggle', fn: `${hnameC}: (e) => __p.${cb}?.(e.target.open)` });
          return ` open={__rvlive('open', ${name})}${hC('toggle')}`;
        }
        bindBindings.push({ event: 'input', fn: `${hnameC}: (e) => { const t = e.target; const raw = t.type === 'number' || t.type === 'range' ? t.valueAsNumber : t.value; __p.${cb}?.(typeof raw === 'number' && Number.isNaN(raw) ? null : raw); }` });
        return ` value={__rvlive('value', ${name})}${hC('input')}${hC('change')}`;
      }
      // A MEMBER PATH: the field of a state-held object. The read is the
      // path off the state value; the write replaces the owner immutably.
      if (isPath) {
        bindUsesPath = true;
        const setterP = setterNames.get(name)!;
        const readExpr = `${name}()` + rest.map((p) => `.${p}`).join('');
        const hnameP = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
        const writeExpr = `${setterP}(__rvsetpath(${name}(), ${JSON.stringify(rest)}, ${kind === 'checked' ? 'e.target.checked' : '__rvraw(e)'}))`;
        if (kind === 'checked') {
          bindBindings.push({ event: 'change', fn: `${hnameP}: (e) => { ${writeExpr}; }` });
          return ` checked={${readExpr}}${isComponent ? ` data-on-change={__hk(${JSON.stringify(hnameP)})}` : ` data-on-change="${hnameP}"`}`;
        }
        bindBindings.push({ event: 'input', fn: `${hnameP}: (e) => { ${writeExpr}; }` });
        bindBindings.push({ event: 'change', fn: `${hnameP}: (e) => { ${writeExpr}; }` });
        return ` value={${readExpr}}${isComponent ? ` data-on-input={__hk(${JSON.stringify(hnameP)})} data-on-change={__hk(${JSON.stringify(hnameP)})}` : ` data-on-input="${hnameP}" data-on-change="${hnameP}"`}`;
      }
      // A component CALL SITE: the value rides in as the prop, the edit rides out through
      // the callback - one inline closure per call site …
      if (tagName && compNames.has(tagName)) {
        const setterC = setterNames.get(name)!;
        const cbC = 'on' + capitalize(kind) + 'Change';
        // The setter IS the callback (arity matches) - and a bare identifier keeps the attr
        // free of `>` so the tag scanner still sees the rest of the tag …
        return ` ${kind}={${name}()} __live-${kind}={${name}} ${cbC}={${setterC}}`;
      }
      if (kind === 'value' && /^<select[\s>]/i.test(tagText) && /\smultiple\b/i.test(tagText)) {
        const setterM = setterNames.get(name)!;
        const hnameM = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
        bindBindings.push({
          event: 'change',
          fn: `${hnameM}: (e) => ${setterM}(Array.from(e.target.selectedOptions, (o) => o.value))`,
        });
        return ` data-selmulti={${name}().join(',')} data-on-change="${hnameM}"`;
      }
      if (kind === 'open') {
        const setterO = setterNames.get(name)!;
        const hnameO = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
        bindBindings.push({ event: 'toggle', fn: `${hnameO}: (e) => ${setterO}(e.target.open)` });
        return ` open={${name}()}${isComponent ? ` data-on-toggle={__hk(${JSON.stringify(hnameO)})}` : ` data-on-toggle="${hnameO}"`}`;
      }
      const setter = setterNames.get(name)!;
      const evt = kind === 'checked' ? 'change' : 'input';
      const hname = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
      bindBindings.push({
        event: evt,
        fn:
          kind === 'checked'
            ? `${hname}: (e) => ${setter}(e.target.checked)`
            : `${hname}: (e) => { const t = e.target; const raw = t.type === 'number' || t.type === 'range' ? t.valueAsNumber : t.value; ${setter}(typeof raw === 'number' && Number.isNaN(raw) ? null : raw); }`,
      });
      const evtAttr = kind === 'checked'
        ? (isComponent ? ` data-on-change={__hk(${JSON.stringify(hname)})}` : ` data-on-change="${hname}"`)
        : (isComponent
            ? ` data-on-input={__hk(${JSON.stringify(hname)})} data-on-change={__hk(${JSON.stringify(hname)})}`
            : ` data-on-input="${hname}" data-on-change="${hname}"`);
      return ` ${kind}={${name}()}${evtAttr}`;
    },
  );

  const comps = new Map(roseImports.map((r) => {
    // Merged path first (a base page picks the project's override), real path as fallback.
    const hit = registry.get(path.resolve(path.dirname(resolveFrom), r.specifier))
      ?? registry.get(path.resolve(path.dirname(filePath), r.specifier))!;
    return [r.name, { index: hit.index, slots: hit.slots }] as const;
  }));
  const groupBindings: Array<{ event: string; fn: string }> = [];
  let groupCounter = 0;
  // A component's input rendering a PLAIN `value={prop}` is two-way too - the same contract
  // the export targets infer with inputBoundProps …
  const compValueExpanded = (() => {
    if (!propKeys.size || !/<(input|textarea|select)[\s>]/i.test(bindExpanded)) return bindExpanded;
    return mapTemplateTags(bindExpanded, (t) => {
      const { tag, attrs } = t;
      if (!/^(input|textarea|select)$/i.test(tag)) return null;
      if (/\sdata-on-input=|\sdata-selmulti=/.test(attrs)) return null;
      const vm = /\svalue\s*=\s*\{([\w$]+)\}/.exec(attrs);
      if (!vm || !propKeys.has(vm[1])) return null;
      const prop = vm[1];
      const hnameV = `__rvbind_${scopeKey.replace(/\W/g, '_')}_${bindCounter++}`;
      bindBindings.push({
        event: 'input',
        fn: `${hnameV}: (e) => { const t = e.target; const raw = t.type === 'number' || t.type === 'range' ? t.valueAsNumber : t.value; __p.onValueChange?.(typeof raw === 'number' && Number.isNaN(raw) ? null : raw); }`,
      });
      const multi = /^select$/i.test(tag) && /\smultiple\b/i.test(attrs);
      // Read through __rvlive so a __live-value twin prop (from a bind: call site) keeps
      // the input in sync after mount …
      const liveAttrs = attrs.replace(vm[0], ` value={__rvlive('value', ${prop})}`);
      const hV = (evt: string): string => (isComponent ? ` data-on-${evt}={__hk(${JSON.stringify(hnameV)})}` : ` data-on-${evt}="${hnameV}"`);
      const extra = multi
        ? ` data-selmulti={(__rvlive('value', ${prop}) || []).join(',')}${hV('change')}`
        : `${hV('input')}${hV('change')}`;
      return liveAttrs + extra;
    });
  })();
  const groupExpanded = (() => {
    if (!compValueExpanded.includes('bind:group')) return compValueExpanded;
    return mapTemplateTags(compValueExpanded, (t) => {
      const { tag, attrs } = t;
      const gm = /\sbind:group\s*=\s*\{([\w$]+)(?:\(\))?\}/.exec(attrs);
      if (!gm) return null;
      const name = gm[1];
      const isPropG = !stateKeys.includes(name);
      if (isPropG && !propKeys.has(name)) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: bind:group={${name}} must name a $state declaration`,
          { hint: 'the group state holds the selected value (radio) or an ARRAY of checked values (checkbox) - declare it: let ' + name + ' = $state("")' },
        );
      }
      // A component call site: the group VALUE rides in as the `group` prop,
      // the selection reports out through onGroupChange.
      if (!isPropG && compNames.has(tag)) {
        const setterG = setterNames.get(name)!;
        // Bare setter reference: arity matches the callback, and no `>` for the tag scanner
        // to mistake for the end of the tag.
        return attrs.replace(gm[0], ` group={${name}()} __live-group={${name}} onGroupChange={${setterG}}`);
      }
      if (!/\stype\s*=\s*["'](radio|checkbox)["']/.test(attrs)) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: bind:group is for radio and checkbox inputs`,
          { hint: '<input type="radio" value="v" bind:group={state}> holds the selected value; type="checkbox" holds an ARRAY of the checked values (declare the state as $state([]))' },
        );
      }
      const isArrayGroup = /\stype\s*=\s*["']checkbox["']/.test(attrs);
      const vm = /\svalue\s*=\s*"([^"]*)"|\svalue\s*=\s*'([^']*)'/.exec(attrs);
      if (!vm || /\{/.test(vm[0])) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: a bind:group input needs a static value attribute`,
          { hint: '<input type="radio" value="free" bind:group={plan}> - the value IS what the state receives' },
        );
      }
      if (/\schecked\s*=/.test(attrs)) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: a bind:group input cannot also carry checked=`,
          { hint: 'the group state alone decides which inputs are checked' },
        );
      }
      const setter = isPropG ? '' : setterNames.get(name)!;
      const hname = `__rvbg_${scopeKey.replace(/\W/g, '_')}_${groupCounter++}`;
      const groupValue = JSON.stringify(vm[1] ?? vm[2]);
      // A prop-sourced group reads through __rvlive: a __live-group twin (from a bind: call
      // site) keeps checked markers and the handler's array merge on the CURRENT value …
      const gRead = isPropG ? `__rvlive('group', ${name})` : `${name}()`;
      const checkedExpr = isArrayGroup
        ? `${gRead}.includes(${groupValue})`
        : `${gRead} === ${groupValue}`;
      const handlerBody = isArrayGroup
        ? (isPropG
            ? `__p.onGroupChange?.(e.target.checked ? [...${gRead}, ${groupValue}] : ${gRead}.filter((x) => x !== ${groupValue}))`
            : `${setter}(e.target.checked ? [...${name}(), ${groupValue}] : ${name}().filter((x) => x !== ${groupValue}))`)
        : (isPropG ? `__p.onGroupChange?.(e.target.value)` : `${setter}(e.target.value)`);
      groupBindings.push({ event: 'change', fn: `${hname}: (e) => { ${handlerBody}; }` });
      return attrs.replace(gm[0], ` checked={${checkedExpr}}${isComponent ? ` data-on-change={__hk(${JSON.stringify(hname)})}` : ` data-on-change="${hname}"`}`);
    });
  })();
  const eventBindings = wired.bindings.concat(bindBindings, groupBindings);
  const useExpanded = groupExpanded.replace(
    /\suse:([\w-]+)(\s*=\s*\{([\s\S]*?)\})?/g,
    (_w, name: string, hasParam: string | undefined, expr: string) =>
      hasParam
        ? ` data-use="${name}" data-use-param={JSON.stringify(${expr})}`
        : ` data-use="${name}"`,
  );
  // Conditional compilation FIRST, before `expandIfElse` rewrites every `{:else}` into a
  // nested `{#if}` (which would shred an `{#ifdef}` block and drop both its branches).
  const platformExpanded = resolveBraceBlocks(useExpanded, 'web', [], filePath);
  const serverIslandExpanded = rewriteServerIslandElements(platformExpanded, filePath, compNames);
  const classExpanded = expandClassDirectives(serverIslandExpanded, filePath);
  const classMerged = mergeStaticClass(classExpanded);
  const styleExpanded = expandStyleDirectives(classMerged, filePath);
  const transExpanded = expandTransitionDirectives(styleExpanded, filePath);
  const animExpanded = expandAnimateDirectives(transExpanded, filePath);
  const keyExpanded = expandKeyBlocks(animExpanded, filePath);
  const elseExpanded = expandIfElse(keyExpanded);
  const deferExpanded = expandDeferBlocks(elseExpanded);
  const awaitExpanded = expandAwaitBlocks(deferExpanded.template, filePath);
  const fbExpanded = expandBoundaryFallbacks(awaitExpanded.template, filePath);
  const ssrTemplate = rewriteQuotedExprAttrs(fbExpanded
    .replace(SLOT_NAMED_RE, (_w: unknown, attrs: string, fallback: string) => {
      const call = `{__slot(${encodeSlotCall(attrs)})}`;
      if (fallback) {
        if (/\{[^{}]*\}/.test(fallback)) {
          throw new RoseError(
            'E-TEMPLATE',
            `${filePath}: slot fallback content must be static markup`,
            { hint: 'a {expr} inside a slot fallback has no reactive scope here - render the dynamic part in the parent and pass it as the slot content' },
          );
        }
        return `{__slot(${encodeSlotCall(attrs)}, ${JSON.stringify(fallback)})}`;
      }
      return call;
    })
    .replace(SLOT_RE, (_w: unknown, fallback: string) =>
      fallback && fallback.trim()
        ? `{__slotDefault(${JSON.stringify(fallback)})}`
        : '{__slot__}'), comps);
  const platformTemplate = ssrTemplate;
  // PPR: the conservative hole analysis. `pprCtx` carries whether this file
  // asks for partial prerendering and which names/components are request
  // scoped; the file-level fallback is recorded for the build to warn about.
  const pprComponents = new Set(
    roseImports
      .filter((r) => {
        const abs = path.resolve(path.dirname(filePath), r.specifier);
        const ent = registry.get(abs);
        if (!ent) return true;
        const target = [...registry.entries()].find(([, v]) => v === ent)?.[0] ?? abs;
        return pprComponentReadsDynamic(target, registry);
      })
      .map((r) => r.name),
  );
  const pprAnalyzedNames = pprDynamicNames(rawScript, decls);
  let pprFallback: string | undefined;
  let pprTemplate = platformTemplate;
  if (pprOn) {
    // A <head> that reads request data would bake a title/description from the
    // build's empty context. There is no hole mechanism in <head>, so the page
    // degrades to plain SSR (one build warning) instead of baking a wrong head.
    if (headContent.trim() && pprExprReads(headContent, pprAnalyzedNames)) {
      pprFallback = 'the <head> block reads request data';
    }
    if (!pprFallback) {
      const transformed = pprTransformRange(platformTemplate, 0, platformTemplate.length, {
        names: pprAnalyzedNames,
        components: pprComponents,
      });
      if (transformed.fallback) pprFallback = transformed.fallback;
      else pprTemplate = transformed.text;
    }
  }
  const finalTemplate = pprTemplate;
  assertKnownDirectives(finalTemplate, filePath);
  // One file, one naming sequence: the internal {@const} thunk names restart here so they
  // are stable and reviewable in the emitted output.
  const plainConstDecls = new Set<string>();
  {
    const maskedDecls = maskCommentsAndStrings(rawScript);
    const stateLike = new Set(stateDecls.map((s) => s.name));
    // A const holding a FUNCTION is not a plain value - a bare `docs` in {#each docs as d}
    // means "call it", which is what autoCall already does for an unlisted name.
    const isFnDecl = (rhs: string) => /^(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)/.test(rhs)
      || /^(?:async\s*)?\(/.test(rhs) && rhs.includes('=>')
      || /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(rhs);
    for (const m2 of maskedDecls.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]{0,200})/g)) {
      if (stateLike.has(m2[1]) || /^\s*\$state\b/.test(m2[2])) continue;
      if (isFnDecl(m2[2].trim())) continue;
      plainConstDecls.add(m2[1]);
    }
  }
  // These five resets must sit in the SAME synchronous window as compileTemplate below -
  // buildProject compiles every file in one Promise.all …
  constUid = 0;
  sourceFilePath = filePath;
  sourceScopeKey = scopeKey;
  hoistedConstNames = new Set();
  hoistTopLevelConsts = true;
  plainConstNames = new Set(plainConstDecls);
  const compiledTemplate = compileTemplate(finalTemplate, 'h', '__c', null, 0, true, comps);
  hoistTopLevelConsts = false;
  plainConstNames = new Set();
  // Capture and clear the module-level hoist state BEFORE any throw below: state left
  // behind by a failed compile leaks into the NEXT one …
  const hoistedConsts = hoistedConstCode;
  const hoistedRenames = hoistedConstRenames;
  hoistedConstCode = '';
  hoistedConstRenames = {};
  hoistedConstNames = new Set();
  const hoistedDup = hoistedConstDup;
  hoistedConstDup = null;
  if (hoistedDup) {
    throw new RoseError(
      'E-TEMPLATE',
      `${filePath}: {@const ${hoistedDup}} is declared twice at the top level`,
      {
        file: filePath,
        hint: 'a const cannot be redeclared in the same scope - rename one of them, or wrap the second in a block ({#if}/{#each}) where it shadows the first instead of colliding with it',
      },
    );
  }
  // Top-level {@const} thunks now sit in the render() scope, the same scope the handlers
  // registry is emitted in …
  for (const b of eventBindings) {
    if (!/^\w+$/.test(b.fn)) b.fn = callifyStateReads(b.fn, [], hoistedRenames);
  }
  let compiledHead = headContent.trim() ? compileHead(headContent) : '';
  // Route-scoped CSS (BUG.md #1): a page or layout's own top-level <style> is scoped to its
  // own subtree and only its own route renders that subtree …
  if (!isComponent && scopedStyle) {
    const styleId = 'rosetack-style-' + scopeKey.replace(/[^a-zA-Z0-9_-]/g, '-');
    const pageStyleBlock = `<style id="${styleId}">${scopedStyle}</style>`;
    compiledHead = (compiledHead ? compiledHead + '\n' : '') + `__hd += ${JSON.stringify(pageStyleBlock)};`;
  }
  const hasNamedSlots = /<slot\s+[^>]*\bname\s*=/.test(template);

  // === The client decision, from evidence ==================================
  // What this compile ACTUALLY generated decides. The source predicate above
  // is only the fallback: a match it cannot prove dead keeps the bundle (and
  // says so), so a shape the evidence pass cannot see never regresses.
  const heuristicReasonIsDead = (reason: string): boolean => {
    if (reason === 'event wiring (on:)') return !/\son:[a-z]+\s*=/.test(maskCommentsAndStrings(source));
    if (reason === 'a two-way binding (bind:)') return !/\sbind:(?:value|checked|group|open)\s*=/.test(maskCommentsAndStrings(source));
    if (reason.includes('client dispatch')) return !/\$action:/.test(source);
    if (reason === '{#defer} progressive content') return deferExpanded.count === 0;
    if (reason === '{#await} async block') return awaitExpanded.blocks.length === 0;
    const api = reason.replace(/\(\)$/, '');
    return !new RegExp(`(?<![\\w$])${reEscape(api)}\\s*\\(`).test(maskCommentsAndStrings(rawScript));
  };
  const evidence = clientEvidence({
    filePath,
    source,
    rawScript,
    template: finalTemplate,
    eventBindings: wired.bindings.length,
    inlineEachHandlers: wired.inlineCount,
    bindHandlers: bindBindings.length + bindRowHandlers,
    groupHandlers: groupBindings.length,
    deferCount: deferExpanded.count,
    awaitCount: awaitExpanded.blocks.length,
    compiledTemplate,
  });
  const clientReasons: string[] = [];
  const jsWarnings: string[] = [];
  let needsClient: boolean;
  if (evidence.length > 0) {
    needsClient = true;
    clientReasons.push(...evidence);
  } else {
    const stillPossible = heuristicReasons.filter((r) => !heuristicReasonIsDead(r));
    needsClient = stillPossible.length > 0;
    clientReasons.push(...stillPossible);
    if (stillPossible.length > 0) {
      jsWarnings.push(`the source predicate matched ${stillPossible.join(', ')} but the compiled output carries no client artifact - keeping the bundle conservatively (set csr = false to drop it)`);
    }
  }
  if (!needsClient) {
    const codeOnly = stripComments(source);
    const scriptCodeOnly = stripComments(rawScript);
    const scriptScannable = stripGuardedBranches(scriptCodeOnly);
    if (/\son[a-z]+\s*=\s*["'][^"']*["']/i.test(codeOnly)) {
      jsWarnings.push('an inline on* attribute (e.g. onclick="...") - it cannot fire without the bundle; use on:click or set csr = true');
    }
    if (/javascript:/i.test(codeOnly)) {
      jsWarnings.push('a javascript: URL - it needs the bundle to run; link to a real route');
    }
    if (/\b(?:eval|new Function)\s*\(/.test(scriptScannable)) {
      jsWarnings.push('eval()/new Function() - client code the predicate cannot see');
    }
    if (/\b(?:document|window|localStorage|sessionStorage)\s*\.|\b(?:add|remove)EventListener\s*\(|\brequestAnimationFrame\s*\(|\bMutationObserver\b|\bnavigator\s*\.|\blocation\s*\.\s*(?:href|assign|replace|reload|pathname|search|hash|origin)\b|\b(?:setTimeout|setInterval)\s*\(/.test(scriptScannable)) {
      jsWarnings.push('browser-only code (document./window./addEventListener/a timer/...) - a JS-free document never ships this script to the browser, so it throws on the server or runs there and never reaches the client; if the route needs the browser, set csr = true');
    }
  }

  const ssrExports = actions.length > 0 ? `${exportStmts}\n${actions.map((a) => a.stmt).join('\n')}` : exportStmts;
  const ssrGuard = guard ? `\n${guard}` : '';
  const isMiddleware = path.basename(filePath) === '_middleware.rose';
  const bootCode = deferBootCode(deferExpanded.count, deferExpanded.holds)
    + (awaitExpanded.blocks.length ? '\n' + awaitBootCode(awaitExpanded.blocks) : '');
  // The tags expression reads state (`post:` + id) and $data like any template
  // expression, so it goes through the same read-callification before it is
  // emitted inside render, after every declaration it may read.
  const cacheTagCode = cacheTagsExpr && !isMiddleware
    ? `$cacheTag(${callifyStateReads(cacheTagsExpr, callifyNames)});`
    : '';
  // Rule cache tags are metadata, not a page expression: emit them as a render-time
  // $cacheTag call so EVERY host sees them on the request's context bag (the same
  // channel `export const tags` uses) without changing itself.
  const ruleTagCode = ruleTagsExpr && !isMiddleware ? `$cacheTag(${JSON.stringify(ruleTagsExpr)});` : '';
  const ssr = isMiddleware
    ? `${RUNTIME_IMPORTS}\n${CACHE_RUNTIME_IMPORTS}\n${dataRuntimeImport(cleanScript, importStmts)}\n${importStmts}\n\n${ssrExports}\n${ssrGuard}\n\n${cleanScript}\n`
    : generateSSR(cleanScript + bootCode, compiledTemplate, stateDeclsCode, ssrExports, compiledHead, props, hasNamedSlots, importStmts, isComponent, ssrGuard, actions.length > 0, dataDeclsCode, hoistedConsts, inlineEachCount > 0, bindUsesPath, cacheTagCode + ruleTagCode);
  const client = generateClient(cleanScript + bootCode, compiledTemplate, stateDeclsCode, eventBindings, exportStmts, compiledHead, props, hasNamedSlots, importStmts, isComponent, dataDeclsCode, hoistedConsts, inlineEachCount > 0, bindUsesPath);

  return {
    ssr: rewriteRoseImports(ssr, 'ssr'),
    client: rewriteRoseImports(client, 'client'),
    stateKeys,
    actionNames: [...actionNames],
    guardName: guard ? 'beforeAction' : null,
    // A root layout may export onError(err, info): the client bootstrap then
    // installs window.onerror + unhandledrejection and hands it the failure.
    hasOnError: /(?:^|\n)\s*export\s+(?:async\s+)?function\s+onError\s*\(/.test(scriptNoImports)
      || /(?:^|\n)\s*export\s+(?:const|let|var)\s+onError\s*=/.test(scriptNoImports),
    sitemap: sitemapOff ? false : undefined,
    style: scopedStyle,
    hasParams,
    hasPrerender,
    ppr,
    pprOn: pprOn ? true : undefined,
    pprFallback,
    usesContext,
    usesStore,
    revalidate,
    cache: cacheSeconds,
    limit,
    hotVary,
    csr,
    shell,
    buffer,
    controlSignal,
    prefetch,
    lazyHydration,
    vitals,
    bundle,
    needsClient,
    clientReasons,
    jsWarnings,
    headers,
    render: renderMode as RenderMode | undefined,
    cacheTags: cacheTagsExpr ? staticTagsOf(cacheTagsExpr) : undefined,
    cspNonce,
    usesrosetackAuth,
    props,
    roseImports,
    isComponent,
  };
}

/**
 * Collapse a declaration block's whitespace outside strings. Every byte of
 * component CSS ships inside every document, so the source's formatting is a
 * tax paid on every route; collapsing it is free - declarations are not
 * whitespace-sensitive, and quoted strings (content: "a  b") are left
 * untouched by the alternation.
 */
/** rpx -> px for the WEB build: a browser drops a declaration carrying an
 *  unknown unit, so every size in this design system (icon width/height, radii,
 *  spacing) silently vanished and pages rendered un-styled. 750rpx is one
 *  design-canvas width = 375 CSS px on a standard phone, so 1rpx = 0.5px. */
function rpxToPx(css: string): string {
  return css.replace(/(-?\d*\.?\d+)rpx/g, (_m, n: string) => {
    const px = Number(n) / 2;
    return px === 0 ? '0' : `${Math.round(px * 100) / 100}px`;
  });
}

function minifyDecls(block: string): string {
  return block
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^"']+/g, (m) =>
      m[0] === '"' || m[0] === "'" ? m : m.replace(/\s+/g, ' ').replace(/\s*([:;{},])\s*/g, '$1').trim()
    )
    .trim();
}

/**
 * Scope a component's CSS to its own subtree: every selector is prefixed
 * with the component's scope attribute, recursing into @media/@supports.
 * Trade-off: no full CSS parser - comma lists only, and @keyframes blocks
 * pass through unscoped (their from/to/to selectors are not selectors).
 * Global element rules (:root/html/body) belong in the shell's STYLES.
 *
 * the scope attribute is stamped on the component's
 * top-level elements, so a rule for the component's OWN ROOT element
 * (`.admin-shell` on the root div) never matched - `[data-rosetack-c=x]
 * .admin-shell` is a descendant combinator and an element is not its own
 * descendant. Every scoped selector therefore emits TWO alternatives: the
 * subtree match and the self match. CSS cost is a few bytes per rule; the
 * alternative was a silently dead layout rule on exactly the elements most
 * likely to carry layout (flex/grid/position:fixed shells).
 *
 * `:global(...)` finally means what it says: a selector that is entirely
 * global is emitted bare (no scope prefix, so `:global(body)` styles the
 * document), and a mixed one keeps the prefix only for its scoped part.
 */
export function scopeCss(css: string, key: string): string {
  const attr = `[data-rosetack-c="${key}"]`;
  const scopeOneSelector = (s: string): string => {
    const t = s.trim();
    // `[data-c]h1` is invalid CSS (a type selector cannot follow an attribute selector in
    // the same compound), so the whole rule is dropped by browsers.
    const self = /^[a-zA-Z]/.test(t) ? `${t}${attr}` : `${attr}${t}`;
    if (!t.includes(':global')) return `${attr} ${t}, ${self}`;
    const stripped = t.replace(/:global\([^()]*\)/g, (m) => m.slice(8, -1)).trim();
    const outside = t.replace(/:global\([^()]*\)/g, '').trim();
    if (!outside) return stripped;
    // `:global(html[...]) .local`: the global prefix must stay bare and the scope attribute
    // belongs on the LOCAL half.
    const lead = /^:global\(([^()]*)\)/.exec(t);
    if (lead) {
      const globalPart = lead[1].trim();
      const rest = t.slice(lead[0].length).replace(/:global\([^()]*\)/g, (m) => m.slice(8, -1)).trim();
      if (!rest) return globalPart;
      return `${globalPart} ${attr}${rest}, ${globalPart} ${attr} ${rest}`;
    }
    return `${attr} ${stripped}, ${attr}${stripped}`;
  };
  const clean = rpxToPx(css.replace(/\/\*[\s\S]*?\*\//g, ''));
  let out = '';
  let prelude = '';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      while (j < clean.length && depth > 0) {
        if (clean[j] === '{') depth++;
        else if (clean[j] === '}') depth--;
        j++;
      }
      const block = clean.slice(i + 1, j - 1);
      const sel = prelude.trim();
      if (sel.startsWith('@')) {
        out += `${sel}{${/^@(?:-[\w]+-)?keyframes/.test(sel) ? minifyDecls(block) : scopeCss(block, key)}}`;
      } else if (sel) {
        const scoped = sel.split(',').map((s) => scopeOneSelector(s)).join(',');
        out += `${scoped}{${minifyDecls(block)}}`;
      }
      prelude = '';
      i = j;
      continue;
    }
    if (ch !== '}' && ch !== '\n' && ch !== '\r') prelude += ch;
    else if (ch === '}') prelude = '';
    i++;
  }
  return out.trim();
}

/**
 * Add the scope attribute to every top-level element of a template. Tag
 * depth is tracked with quoted-attribute awareness, so elements inside a
 * top-level {#if}/{#each} block are top-level at render time and get it too.
 */
function injectScopeAttr(template: string, key: string): string {
  const attr = ` data-rosetack-c="${key}"`;
  let out = '';
  let depth = 0;
  let i = 0;
  while (i < template.length) {
    const lt = template.indexOf('<', i);
    if (lt === -1) {
      out += template.slice(i);
      break;
    }
    out += template.slice(i, lt);
    let j = lt + 1;
    let quote = '';
    // quote awareness alone let `on:click={() => x({ top: 0 })}` end the tag at the `>` of
    // `=>` (the file's <style> is what turns this pass on) …
    let paren = 0;
    let brace = 0;
    while (j < template.length) {
      const c = template[j];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '(') paren++;
      else if (c === ')') paren = Math.max(0, paren - 1);
      else if (c === '{') brace++;
      else if (c === '}') brace = Math.max(0, brace - 1);
      else if (c === '>' && paren === 0 && brace === 0) break;
      j++;
    }
    const tagText = template.slice(lt, j + 1);
    const closing = /^<\//.test(tagText);
    const nameMatch = tagText.match(/^<\/?([a-zA-Z][\w-]*)/);
    const selfClosing = /\/>$/.test(tagText) || (nameMatch && VOID_TAGS.has(nameMatch[1].toLowerCase()));
    if (nameMatch && !closing && depth === 0 && !selfClosing) {
      const injectAt = tagText.endsWith('/>') ? tagText.length - 2 : tagText.length - 1;
      out += tagText.slice(0, injectAt) + attr + tagText.slice(injectAt);
      depth++;
    } else {
      out += tagText;
      if (nameMatch) depth += closing ? -1 : selfClosing ? 0 : 1;
    }
    i = j + 1;
  }
  return out;
}

const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'source', 'wbr']);

const EXPORT_RE = /^[ \t]*export\s+(?:(const|let|var)|(?:async\s+)?function)\s+(\w+)/gm;

/**
 * body. They must be self-contained (no references to state or template
 *
 * Every exported ASYNC function is a SERVER-ONLY action (server-action semantics:
 * posts to; any other name is reachable from an event handler
 * Action bodies reach the SSR module but NEVER the client bundle.
 */
/**
 * name, with a balanced-brace scan so nested values survive the capture.
 * Returns the raw literal text, or null when the export is absent.
 */
function extractObjectLiteral(script: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\n)\\s*export\\s+(?:const|let|var)\\s+${name}\\s*=\\s*`).exec(script);
  if (!m) return null;
  let i = m.index + m[0].length;
  if (script[i] !== '{') return null;
  const start = i;
  let depth = 0;
  for (; i < script.length; i++) {
    const ch = script[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }
  }
  return script.slice(start, i);
}

export function extractExports(script: string): { clean: string; exports: string; actions: Array<{ name: string; stmt: string }>; props: Array<{ name: string; def: string | null }>; guard: string } {
  const stmts: string[] = [];
  const actions: Array<{ name: string; stmt: string }> = [];
  const props: Array<{ name: string; def: string | null }> = [];
  const guards: string[] = [];
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  EXPORT_RE.lastIndex = 0;
  while ((m = EXPORT_RE.exec(script))) {
    const kind = m[1];
    const start = m.index + m[0].indexOf('export');
    let i = start + m[0].length - m[0].indexOf('export');
    if (kind) {
      // A TS type annotation may contain balanced brackets BEFORE the `=` (`export let on:
      // ((w: number) => void) | null = null;`). Those must NOT terminate the statement.
      let depth = 0;
      let initializerStarted = false;
      while (i < script.length) {
        const ch = script[i];
        if (ch === '(' || ch === '{' || ch === '[') depth++;
        else if (ch === ')' || ch === '}' || ch === ']') {
          depth--;
          if (depth === 0 && initializerStarted) {
            i++;
            break;
          }
        } else if (depth === 0 && ch === '=') {
          // Skip =>, ==, ===, >=, <=, != (and `=` inside a quoted string is
          // handled by the quote state below).
          const prev = i > 0 ? script[i - 1] : '';
          const next = i + 1 < script.length ? script[i + 1] : '';
          if (prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && next !== '=' && next !== '>') initializerStarted = true;
        } else if (depth === 0 && ch === ';') {
          i++;
          break;
        } else if (depth === 0 && ch === '\n') {
          const rest = script.slice(i + 1);
          if (!/^\s*[.([{+\-*/?:,=&|]/.test(rest)) {
            i++;
            break;
          }
        }
        i++;
      }
      if (script[i] === ';') i++;
    } else {
      while (i < script.length && script[i] !== '{') i++;
      let depth = 0;
      while (i < script.length) {
        const ch = script[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
    }
    out += script.slice(pos, start);
    const stmt = script.slice(start, i).trim();
    const asyncFn = stmt.match(/^export\s+async\s+function\s+(\w+)/);
    const anyFn = stmt.match(/^export\s+(?:async\s+)?function\s+(\w+)/);
    if (anyFn?.[1] === 'beforeAction') {
      guards.push(stmt);
    } else if (asyncFn) {
      actions.push({ name: asyncFn[1], stmt });
    } else if (kind === 'let') {
      // `export let name [: type] [= default] [;]` - a component prop. The type may contain
      // balanced brackets …
      const head = /^export\s+let\s+(\w+)/.exec(stmt);
      if (head) {
        let depth = 0;
        let quote = '';
        let eq = -1;
        for (let k = head[0].length; k < stmt.length; k++) {
          const c = stmt[k];
          if (quote) {
            if (c === '\\') k++;
            else if (c === quote) quote = '';
            continue;
          }
          if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
          if (c === '(' || c === '[' || c === '{') depth++;
          else if (c === ')' || c === ']' || c === '}') depth--;
          else if (depth === 0 && c === '=') {
            const prev = k > 0 ? stmt[k - 1] : '';
            const next = k + 1 < stmt.length ? stmt[k + 1] : '';
            if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || next === '=' || next === '>') continue;
            eq = k;
            break;
          }
        }
        const def = eq >= 0 ? stmt.slice(eq + 1).replace(/;\s*$/, '').trim() : '';
        props.push({ name: head[1], def: def === '' ? null : def });
      } else {
        stmts.push(stmt);
      }
    } else {
      stmts.push(stmt);
    }
    pos = i;
  }
  out += script.slice(pos);
  return { clean: out, exports: stmts.join('\n'), actions, props, guard: guards.join('\n') };
}

const REGEX_PRECEDERS = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
function isRegexStart(src: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return true;
  const p = src[j];
  if (REGEX_PRECEDERS.has(p)) return true;
  if (/[A-Za-z0-9_$]/.test(p)) {
    const w = wordBefore(src, j);
    if (!w) return false;
    return ['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else'].includes(w);
  }
  return false;
}

/**
 * The index just past the regex literal that begins at `i` (src[i] === '/').
 * The one skip rule every scanner shares - the brace counter, the masker and
 * callifyStateReads - so a `"` inside a character class can never flip the
 * quote state of any of them (BUG.md BI, F1).
 */
function skipRegexLiteral(src: string, i: number, limit = src.length): number {
  let j = i + 1;
  let inClass = false;
  while (j < limit) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (inClass) { if (c === ']') inClass = false; j++; continue; }
    if (c === '[') { inClass = true; j++; continue; }
    if (c === '/' || c === '\n') break;
    j++;
  }
  if (src[j] === '/') j++;
  while (j < limit && /[a-z]/.test(src[j])) j++;
  return j;
}

function extractDecls(script: string): Decl[] {
  const decls: Decl[] = [];
  // Match on the masked copy (comments and literals blanked) but slice every position out
  // of the original: a comment that reads like a declaration must not match …
  const masked = maskCommentsAndStrings(script);
  DECL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DECL_RE.exec(masked))) {
    let j = m.index + m[0].length;
    const skipSpace = () => { while (j < script.length && /\s/.test(script[j])) j++; };
    skipSpace();
    if (script[j] === '<') {
      let depth = 0;
      while (j < script.length) {
        const ch = script[j];
        if (ch === '<') depth++;
        else if (ch === '>' && script[j - 1] !== '=') {
          depth--;
          if (depth === 0) { j++; break; }
        } else if (ch === '=' && script[j + 1] === '>') j++;
        j++;
      }
      skipSpace();
    }
    // $state.raw(x) is plain state here (rosetack never deep-proxies) and
    // $derived.by(fn) is $derived(fn()) - the same rune with a variant, so
    // unwrap the variant instead of silently declaring nothing.
    let variant = '';
    if (script[j] === '.') {
      const vm = /^\.(\w+)\s*\(/.exec(script.slice(j));
      if (!vm) continue;
      variant = vm[1];
      if (!((m[2] === 'state' && variant === 'raw') || (m[2] === 'derived' && variant === 'by'))) continue;
      j += vm[0].length - 1;
    }
    if (script[j] !== '(') continue;
    const open = j + 1;
    let depth = 1;
    let i = open;
    while (i < script.length && depth > 0) {
      const ch = script[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    let end = i;
    const cast = DECL_CAST_RE.exec(script.slice(i));
    if (cast) end = i + cast[0].length;
    if (script[end] === ';') end++;
    let expr = script.slice(open, i - 1).trim();
    // $derived.by(() => expr) yields expr, not the function.
    if (variant === 'by') expr = `(${expr})()`;
    decls.push({
      name: m[1],
      kind: m[2] as 'state' | 'data' | 'persist' | 'kv' | 'derived',
      expr,
      start: m.index,
      end,
    });
  }
  return decls;
}

/**
 * skipped so their braces never count. A declaration at depth 0 is a
 * top-level statement of the script: it may be replaced where it stands
 * (BUG.md 2026.9.22 - the TDZ fix). Anything deeper lives inside a function
 * body (an onMount callback) and must keep its scope.
 */
function braceDepthAt(src: string, index: number): number {
  let depth = 0;
  let i = 0;
  while (i < index) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < index) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
          let d = 1;
          i += 2;
          while (i < index && d > 0) {
            if (src[i] === '{') d++;
            else if (src[i] === '}') d--;
            i++;
          }
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close === -1 ? src.length : close + 2;
      continue;
    }
    // Regex literal: /[&<>"']/g contains quote chars - a naive scan opens a "string" mid-regex.
    if (ch === '/' && isRegexStart(src, i)) {
      i = skipRegexLiteral(src, i, index);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return depth;
}


/**
 * A copy of `src` with every comment and string/template/regex literal
 * replaced by same-length whitespace (newlines preserved). DECL_RE runs on
 * this: a comment that READS like a declaration ("// a const whose
 * expression reads a signal") matches `const ... = $state` across lines,
 * and its [^=]* span swallows the real declaration that follows - the page
 * then compiles with a phantom binding and a missing one. Positions map 1:1
 * to the original, so match indexes stay exact and the decl's expression is
 * still sliced from the real source (a literal inside the expression keeps
 * its text).
 */
function maskCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < src.length; k++) out += src[k] === '\n' ? '\n' : ' ';
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === quote) { j++; break; }
        if (quote === '`' && src[j] === '$' && src[j + 1] === '{') {
          const end = scanExprEnd(src, j + 1);
          j = end < 0 ? src.length : end + 1;
          continue;
        }
        j++;
      }
      blank(i, Math.min(j, src.length));
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl === -1 ? src.length : nl;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? src.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    // Regex literal: /[&<>"']/g contains quote chars - a naive scan opens a "string" mid-regex.
    if (ch === '/' && isRegexStart(src, i)) {
      const j = skipRegexLiteral(src, i);
      blank(i, j);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * JS literals that are valid standalone expressions in a condition. A bare
 * name in a block condition is read as a SIGNAL and called - but these are
 * not signals, and calling one is a runtime TypeError ({#if true} used to
 * compile to ifMark(— () => (true())—). Kept beside autoCall because the
 * exclusion belongs to the one place that decides.
 */
const JS_LITERAL_NAMES = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);

/**
 * Rename an identifier in a piece of EXPRESSION SOURCE without touching the
 * text inside string literals.
 *
 * The {#each} item rename used a plain regex over the raw source, so the
 * item named `tab` also rewrote the string "doc-tab" into "doc-__s" - the
 * rendered class then matched no CSS rule at all and every conditional style
 * in the app silently died. Words inside quotes are
 * DATA, not identifiers.
 *
 * Scans character by character, tracking ' " ` quotes (template literals
 * included: their ${...} holes keep real code) and // /* comments.
 */
function renameOutsideStrings(src: string, re: RegExp, replacement: string): string {
  if (!re) return src;
  // A STICKY regex: it only matches exactly at the scan position, and it sees the WHOLE
  // string, so `\b` keeps its left context.
  const sticky = new RegExp(re.source, (re.flags.includes('g') ? re.flags.replace('g', '') : re.flags) + 'y');
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    // ── comments ──
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    // ── strings ──
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === ch) { j += 1; break; }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '`') {
      // Template literal: copy verbatim until the matching backtick,
      // but keep any ${ ... } hole as CODE (rename inside it).
      let j = i + 1;
      let hole = '';
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '`') { j += 1; break; }
        if (src[j] === '$' && src[j + 1] === '{') {
          // find the matching close brace (naive but balanced enough for
          // the expressions this compiler sees in templates)
          let depth = 1;
          let k = j + 2;
          while (k < n && depth > 0) {
            if (src[k] === '{') depth += 1;
            else if (src[k] === '}') depth -= 1;
            if (depth === 0) break;
            k += 1;
          }
          hole += renameOutsideStrings(src.slice(j + 2, k), re, replacement);
          j = k + 1;
          continue;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    // ── code ──
    sticky.lastIndex = i;
    const m = sticky.exec(src);
    if (m) {
      out += replacement;
      i += m[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}


function autoCall(expr: string): string {
  const e = expr.trim();
  // BUG.md AU: a plain top-level const (const FAQS = [...] - NOT a $state signal) reached
  // the each/if source bare and got callified into `FAQS()` …
  if (/^[A-Za-z_$][\w$]*$/.test(e) && plainConstNames.has(e)) return e;
  // __s is the each item parameter - a value, never a getter. A nested block whose source
  // is the enclosing item ({#each docs as doc} inside an each that bound docs) has that …
  return /^[A-Za-z_$][\w$]*$/.test(e) && e !== '__s' && !JS_LITERAL_NAMES.has(e) ? `${e}()` : e;
}

/**
 * ends the block is the one that BALANCES the opens inside it.
 *
 * A non-greedy regex cannot tell the two apart - it stops at the first
 * close tag, which is the INNER block's. The outer block then ends early,
 * its own close tag is left in the stream as prose, and the inner open
 * (now unclosed inside the truncated content) falls through to the
 * "Unexpected #if" esbuild error. The scan below counts same-kind opens
 *
 * Returns a RegExpExecArray-shaped value (index + capture groups in the
 * same order the old regexes produced) so the call sites are unchanged.
 */

const DEFER_ENABLED = true;

/**
 * (a form re-keyed by its subject, a chart re-keyed by its dataset).
 * the each's items closure reads expr, so any dependency change re-runs the
 * map and rebuilds every node, which IS key semantics. Zero runtime change.
 * Unclosed blocks fail loudly here instead of rendering as prose.
 */
function expandKeyBlocks(template: string, filePath: string): string {
  if (!template.includes('{#key')) return template;
  for (let pass = 0; pass < 10; pass++) {
    const OPEN_CAND = /\{#key\b/g;
    OPEN_CAND.lastIndex = 0;
    const openM = OPEN_CAND.exec(template);
    if (!openM) return template;
    const openEnd = blockOpenerEnd(template, openM.index);
    if (openEnd < 0) return template;
    const expr = template.slice(openM.index + '{#key'.length, openEnd - 1).trim();
    if (!expr) return template;
    const bodyStart = openEnd;
    // Bare candidates again: every nested opener is skipped by its true end,
    // so a head holding braces cannot mis-depth the walk.
    const TOK_RE = /\{[#\/](?:key|if|each|boundary|island|ppr)\b/g;
    TOK_RE.lastIndex = bodyStart;
    let depth = 1;
    let closeAt = -1;
    let tm: RegExpExecArray | null;
    while ((tm = TOK_RE.exec(template))) {
      if (tm[0].startsWith('{#')) {
        const innerEnd = blockOpenerEnd(template, tm.index);
        if (innerEnd >= 0) TOK_RE.lastIndex = innerEnd;
        depth++;
        continue;
      }
      depth--;
      if (depth === 0) { closeAt = tm.index; break; }
    }
    if (closeAt < 0) {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: {#key ${expr}} is never closed`,
        { hint: 'every {#key} needs its {/key}' },
      );
    }
    template =
      template.slice(0, openM.index) +
      `{#each [${expr}] as __rvkv}` +
      template.slice(bodyStart, closeAt) +
      '{/each}' +
      template.slice(closeAt + '{/key}'.length);
  }
  return template;
}

/**
 * branch syntax every other template language has, retracted here after the
 * author judged the earlier refusal over-strict. One pass walks every {#if}
 * theirs), and re-emits the block as complementary {#if}s:
 *   {#if A}a{:else}b{/if}   -> {#if A}a{/if}{#if !(A)}b{/if}
 *   {#if A}a{:else if B}b{:else}c{/if}
 *                           -> {#if A}a{/if}{#if !(A)}{#if B}b{/if}{#if !(B)}c{/if}{/if}
 * Zero new runtime, zero new marker kinds: wire()/ifMark already adopt and
 * flip both shapes, and each condition re-evaluates - free for the pure
 * state reads that are the only legal condition kind here. Runs BEFORE
 * defer expansion (so a {:else} inside a {#defer} body lands on expanded
 * ground) and repeated until stable, because nested ifs with their own
 * elses surface one level per pass. Defer bodies are transparent to the
 * depth walk on purpose: {#defer} is not a block kind, and every {#if}
 * inside it is balanced on its own.
 */
function expandIfElseOnce(template: string): { template: string; changed: boolean } {
  // Open tokens are bare candidates: the walk advances each past its TRUE end
  // (blockOpenerEnd) because a head may hold braces - {#each [{id: 1}] as row} …
  const TOK_RE = /\{#(?:if|each|boundary|island|ppr)\b|\{\/(?:if|each|boundary|island|ppr)\s*\}|\{:else(?:\s+if\s+[^}]*)?\}/g;
  let out = '';
  let pos = 0;
  let changed = false;
  for (;;) {
    const slice = template.slice(pos);
    const openCand = /\{#(if|each)\b/g;
    const openM = openCand.exec(slice);
    if (!openM) { out += template.slice(pos); break; }
    const kind = openM[1] as 'if' | 'each';
    const openEndRel = blockOpenerEnd(slice, openM.index);
    if (openEndRel < 0) { out += template.slice(pos); break; }
    const head = slice.slice(openM.index + 2 + kind.length, openEndRel - 1);
    const start = pos + openM.index;
    const bodyStart = pos + openEndRel;
    const parsed = parseBlockHead(kind, head);
    if (!parsed) {
      // Not a valid opener of this kind (an {#if} with no condition, an {#each} with no
      // `as`): leave the token as prose and resume after it …
      out += template.slice(pos, bodyStart);
      pos = bodyStart;
      continue;
    }
    const cond = kind === 'if' ? parsed[0].trim() : '';
    out += template.slice(pos, start);

    TOK_RE.lastIndex = bodyStart;
    let depth = 1;
    let closeAt = -1;
    let closeLen = 0;
    const elses: Array<{ at: number; len: number; cond: string | null }> = [];
    let tm: RegExpExecArray | null;
    while ((tm = TOK_RE.exec(template))) {
      const tok = tm[0];
      if (tok.startsWith('{:else')) {
        if (depth === 1) {
          const condM = /^\{:else\s+if\s+([^}]*)\}$/.exec(tok);
          elses.push({ at: tm.index, len: tok.length, cond: condM ? condM[1].trim() : null });
        }
        continue;
      }
      if (tok.startsWith('{#')) {
        const innerEnd = blockOpenerEnd(template, tm.index);
        if (innerEnd >= 0) TOK_RE.lastIndex = innerEnd;
        depth++;
        continue;
      }
      depth--;
      if (depth === 0) { closeAt = tm.index; closeLen = tok.length; break; }
    }
    if (closeAt < 0) {
      out += template.slice(start);
      break;
    }
    if (elses.length === 0) {
      // No else at THIS level. Emit only the opening tag and resume the scan inside the
      // body: emitting the whole block would leapfrog every nested block …
      out += template.slice(start, bodyStart);
      pos = bodyStart;
      changed = true;
      continue;
    }
    const body = template.slice(bodyStart, closeAt);
    if (kind === 'each') {
      const lastBare = [...elses].reverse().find((e) => e.cond === null);
      if (!lastBare) {
        out += template.slice(start, closeAt + closeLen);
        pos = closeAt + closeLen;
        continue;
      }
      const relLast = lastBare.at - bodyStart;
      const eachBody = body.slice(0, relLast);
      const elseBody = body.slice(relLast + lastBare.len);
      // parsed[0] is the each source with the `as item` part already split off - the old
      // head.replace could not survive a source holding braces ({#each [{id: 1}] as row}).
      const itemsExpr = parsed[0];
      out += template.slice(start, bodyStart) + eachBody + '{/each}'
        + `{#if !(${itemsExpr}.length)}${elseBody}{/if}`;
      pos = closeAt + closeLen;
      changed = true;
      continue;
    }
    const branches: Array<{ cond: string | null; body: string }> = [];
    let cursor = 0;
    for (let i = 0; i < elses.length; i++) {
      const e = elses[i];
      const rel = e.at - bodyStart;
      branches.push({ cond: i === 0 ? null : elses[i - 1].cond, body: body.slice(cursor, rel) });
      cursor = rel + e.len;
    }
    branches.push({ cond: elses[elses.length - 1].cond, body: body.slice(cursor) });
    const first = branches.shift()!;
    const build = (bs: Array<{ cond: string | null; body: string }>): string => {
      if (!bs.length) return '';
      const head = bs[0];
      const rest = bs.slice(1);
      if (head.cond == null) return head.body;
      let s = `{#if ${head.cond}}${head.body}{/if}`;
      if (rest.length) s += `{#if !(${head.cond})}` + build(rest) + `{/if}`;
      return s;
    };
    let emitted = `{#if ${cond}}${first.body}{/if}`;
    if (branches.length) emitted += `{#if !(${cond})}` + build(branches) + `{/if}`;
    out += emitted;
    pos = closeAt + closeLen;
    changed = true;
  }
  return { template: out, changed };
}

/**
 * F32: a static class and a reactive class={expr} on ONE tag are two writers
 * for a single attribute - the HTML parser keeps the first, so the reactive
 * half silently never renders and the first update wipes the static value.
 * Merge: the static value becomes the BASE of the expression's result via an
 * inline wrapper - object results are seeded with { "static": true, ...rest },
 * string results are prefixed, null keeps the base. Runs after the class:
 * directive pass (which already fails on static+directive+reactive conflicts
 * it cannot own).
 */
function mergeStaticClass(template: string): string {
  if (!/\sclass\s*=\s*"/.test(template) || !/\sclass\s*=\s*\{/.test(template)) return template;
  const TAG_RE = /<([a-zA-Z][^\s>/]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let out = '';
  let pos = 0;
  let m: RegExpExecArray | null;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(template))) {
    const [whole, tag, attrs, selfClose] = m;
    const sm = /\sclass\s*=\s*"([^"]*)"/.exec(attrs);
    if (!sm) continue;
    const rm = /\sclass\s*=\s*\{/.exec(attrs);
    if (!rm || rm.index === sm.index) continue;
    const open = attrs.indexOf('{', rm.index);
    let depth = 1;
    let j = open + 1;
    while (j < attrs.length && depth > 0) {
      const ch = attrs[j];
      if (ch === '"' || ch === "'") { j = skipQuoted(attrs, j); continue; }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    if (depth !== 0) continue;
    const expr = attrs.slice(open + 1, j - 1);
    const base = JSON.stringify(sm[1]);
    const merged = ` class={((v) => v == null ? ${base} : typeof v === 'object' ? ({ ${base}: true, ...v }) : (${base} + ' ' + v))(${expr})}`;
    const lo = Math.min(sm.index, rm.index);
    const hiEnd = Math.max(sm.index + sm[0].length, j);
    const newAttrs = attrs.slice(0, lo) + merged + attrs.slice(hiEnd);
    out += template.slice(pos, m.index) + `<${tag}${newAttrs}${selfClose}>`;
    pos = m.index + whole.length;
  }
  out += template.slice(pos);
  return out;
}

/**
 * One tag found by the directive passes. Attributes are captured with a
 * brace-aware scan: a `{` opens an expression whose `>` (arrow, comparison)
 * is NOT the tag end - `class:on={n > 1}` ends the attr segment there under a
 * quote-aware-only regex and the inner brace scan then runs off the tag's end,
 * throwing "class:on={...} is missing its closing brace" on a legal file.
 */
interface RoseTag {
  start: number;
  end: number;
  tag: string;
  attrs: string;
  selfClose: string;
}

function scanRoseTag(src: string, start: number): RoseTag | null {
  const nm = /^<([a-zA-Z][^\s>/]*)/.exec(src.slice(start));
  if (!nm) return null;
  let j = start + nm[0].length;
  let quote = '';
  let brace = 0;
  while (j < src.length) {
    const c = src[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{') brace++;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (c === '>' && brace === 0) {
      const raw = src.slice(start, j + 1);
      const selfClose = raw.endsWith('/>') ? '/' : '';
      const attrsEnd = selfClose ? j - 1 : j;
      return {
        start,
        end: j + 1,
        tag: nm[1],
        attrs: src.slice(start + nm[0].length, attrsEnd),
        selfClose,
      };
    }
    j++;
  }
  return null;
}

/**
 * Iterate every tag of a template with scanRoseTag. The callback edits the
 * tag's attrs; returning null leaves the tag untouched.
 */
function mapTemplateTags(template: string, fn: (t: RoseTag) => string | null): string {
  let out = '';
  let pos = 0;
  let i = 0;
  while (i < template.length) {
    const lt = template.indexOf('<', i);
    if (lt < 0) break;
    const t = scanRoseTag(template, lt);
    if (!t) { i = lt + 1; continue; }
    const attrs = fn(t);
    out += template.slice(pos, t.start) + (attrs === null ? template.slice(t.start, t.end) : `<${t.tag}${attrs}${t.selfClose}>`);
    pos = t.end;
    i = t.end;
  }
  out += template.slice(pos);
  return out;
}

/**
 * class into ONE reactive class attribute whose closure concatenates the
 * static value plus each conditional segment - one attrMark, one data-b
 * marker, all conditions re-evaluated together on every toggle. This runs
 * AFTER callifyTemplateExprs, so the expressions arrive pre-callified and
 * are re-emitted verbatim inside a template literal. A tag that already
 * carries a REACTIVE class={...} cannot merge (two writers, one attribute)
 * and fails here, at the .rose file.
 */
function expandClassDirectives(template: string, filePath: string): string {
  if (!template.includes('class:')) return template;
  // tags are matched with the brace-aware scanRoseTag - a quote-aware-only regex cut the
  // attrs at the `>` inside `class:on={n > 1}` and the inner brace scan then threw "missing …
  return mapTemplateTags(template, (t) => {
    const attrs = t.attrs;
    if (!attrs.includes('class:')) return null;
    const pairs: Array<{ name: string; expr: string; start: number; end: number }> = [];
    const NAME_RE = /\sclass:([\w-]+)\s*=\s*\{/g;
    let nm: RegExpExecArray | null;
    while ((nm = NAME_RE.exec(attrs))) {
      let i = nm.index + nm[0].length;
      let depth = 1;
      while (i < attrs.length && depth > 0) {
        const ch = attrs[i];
        if (ch === '"' || ch === "'") { i = skipQuoted(attrs, i); continue; }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
      if (depth !== 0) {
        throw new RoseError('E-TEMPLATE', `${filePath}: class:${nm[1]}={...} is missing its closing brace`, { file: filePath, hint: 'the binding expression needs a matching } before the tag ends' });
      }
      pairs.push({ name: nm[1], expr: attrs.slice(nm.index + nm[0].length, i - 1), start: nm.index, end: i });
    }
    const clsRe = /(\sclass\s*=\s*)("([^"]*)"|'([^']*)'|\{[^}]*\})/;
    const clsM = clsRe.exec(attrs);
    if (clsM && clsM[2].startsWith('{')) {
      throw new RoseError('E-TEMPLATE', `${filePath}: <${t.tag}> has both class={...} and class: directives`, { file: filePath, hint: 'merge them: move the dynamic part into a class:NAME={expr} and keep the rest in class="..."' });
    }
    const staticCls = clsM ? (clsM[3] ?? clsM[4] ?? '') : '';
    let closure = `(${JSON.stringify(staticCls)}`;
    for (const p of pairs) {
      closure += `+((${p.expr})?${JSON.stringify(' ' + p.name)}:'')`;
    }
    closure += `)`;
    let newAttrs = attrs;
    for (let k = pairs.length - 1; k >= 0; k--) {
      newAttrs = newAttrs.slice(0, pairs[k].start) + newAttrs.slice(pairs[k].end);
    }
    if (clsM) {
      newAttrs = newAttrs.replace(clsRe, ` class={${closure}}`);
    } else {
      newAttrs = ` class={${closure}}` + newAttrs;
    }
    return newAttrs;
  });
}

/**
 * style into ONE reactive style attribute - the overrides are appended AFTER
 * the static declarations, so CSS last-wins makes them authoritative, exactly
 * the expected precedence. Same quote-aware tag scanner and same
 * reactive-class={...} conflict rule as expandClassDirectives.
 */

/**
 *
 * in (on mount) and out (on unmount). The directive is parsed here at build
 * pick the transition effect. Built-in transitions (fade, slide, fly) are
 *
 *
 */
function expandTransitionDirectives(template: string, filePath: string): string {
  if (!/\s(?:transition|in|out):/.test(template)) return template;
  // brace-aware tag scan - `{...}` expressions may hold `>`.
  return mapTemplateTags(template, (t) => {
    const attrs = t.attrs;
    if (!attrs.includes('transition:') && !/\s(?:in|out):/.test(attrs)) return null;
    const pairs: Array<{ dir: string; name: string; params: string; start: number; end: number }> = [];
    const NAME_RE = /\s(transition|in|out):([\w-]+)(?:\s*=\s*\{)?/g;
    let nm: RegExpExecArray | null;
    while ((nm = NAME_RE.exec(attrs))) {
      let start = nm.index;
      let end = nm.index + nm[0].length;
      let params = '';
      if (nm[0].endsWith('{')) {
        let depth = 1;
        let i = end;
        while (i < attrs.length && depth > 0) {
          const ch = attrs[i];
          if (ch === '"' || ch === "'") { i = skipQuoted(attrs, i); continue; }
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          i++;
        }
        if (depth !== 0) {
          throw new RoseError('E-TEMPLATE', `${filePath}: transition:${nm[1]}={...} is missing its closing brace`, { file: filePath, hint: 'the transition params expression needs a matching } before the tag ends' });
        }
        params = attrs.slice(end, i - 1);
        end = i;
      }
      pairs.push({ dir: nm[1] === 'transition' ? '' : nm[1], name: nm[2], params, start, end });
    }
    if (pairs.length === 0) return null;
    let transitionValue = '';
    for (const p of pairs) {
      if (transitionValue) transitionValue += '|';
      transitionValue += (p.dir ? p.dir + ':' : '') + p.name + (p.params ? ':' + p.params : '');
    }
    let newAttrs = attrs;
    for (let k = pairs.length - 1; k >= 0; k--) {
      newAttrs = newAttrs.slice(0, pairs[k].start) + newAttrs.slice(pairs[k].end);
    }
    const transRe = /\sdata-transition\s*=\s*("([^"]*)"|'([^']*)'|\{[^}]*\})/;
    const tm = transRe.exec(newAttrs);
    if (tm) {
      const existing = tm[2] ?? tm[3] ?? '';
      newAttrs = newAttrs.replace(transRe, ` data-transition="${existing}${transitionValue ? (existing ? '|' : '') + transitionValue : ""}"`);
    } else {
      newAttrs = ` data-transition="${transitionValue}"` + newAttrs;
    }
    return newAttrs;
  });
}

/**
 *
 * when its position changes (e.g., list reordering). The directive is parsed
 * reads to pick the animation effect. Built-in animations (flip) are
 *
 *
 */
function expandAnimateDirectives(template: string, filePath: string): string {
  if (!template.includes('animate:')) return template;
  // brace-aware tag scan - `{...}` expressions may hold `>`.
  return mapTemplateTags(template, (t) => {
    const attrs = t.attrs;
    if (!attrs.includes('animate:')) return null;
    const pairs: Array<{ name: string; params: string; start: number; end: number }> = [];
    const NAME_RE = /\sanimate:([\w-]+)(?:\s*=\s*\{)?/g;
    let nm: RegExpExecArray | null;
    while ((nm = NAME_RE.exec(attrs))) {
      let start = nm.index;
      let end = nm.index + nm[0].length;
      let params = '';
      if (nm[0].endsWith('{')) {
        let depth = 1;
        let i = end;
        while (i < attrs.length && depth > 0) {
          const ch = attrs[i];
          if (ch === '"' || ch === "'") { i = skipQuoted(attrs, i); continue; }
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          i++;
        }
        if (depth !== 0) {
          throw new RoseError('E-TEMPLATE', `${filePath}: animate:${nm[1]}={...} is missing its closing brace`, { file: filePath, hint: 'the animate params expression needs a matching } before the tag ends' });
        }
        params = attrs.slice(end, i - 1);
        end = i;
      }
      pairs.push({ name: nm[1], params, start, end });
    }
    let animateValue = '';
    for (const p of pairs) {
      if (animateValue) animateValue += '|';
      animateValue += p.name + (p.params ? ':' + p.params : '');
    }
    let newAttrs = attrs;
    for (let k = pairs.length - 1; k >= 0; k--) {
      newAttrs = newAttrs.slice(0, pairs[k].start) + newAttrs.slice(pairs[k].end);
    }
    const animRe = /\sdata-animate\s*=\s*("([^"]*)"|'([^']*)'|\{[^}]*\})/;
    const am = animRe.exec(newAttrs);
    if (am) {
      const existing = am[2] ?? am[3] ?? '';
      newAttrs = newAttrs.replace(animRe, ` data-animate="${existing}${animateValue ? (existing ? '|' : '') + animateValue : ""}"`);
    } else {
      newAttrs = ` data-animate="${animateValue}"` + newAttrs;
    }
    return newAttrs;
  });
}

/** `style:PROP="{expr}px"` (or the unquoted `{expr}` form) -> one style
 *  attribute. A quoted value may mix literal text with `{...}` holes, so
 *  the unit suffix survives (`padding-left:{n}px` must not lose `px`).
 *  The old scan only recognised the unquoted brace form; a quoted value
 *  fell through and the template shipped an unknown `style:PROP` attribute
 *  the browser ignored. */
function styleDirectiveValue(body: string, filePath: string, prop: string): string {
  const parts: string[] = [];
  let lit = '';
  const flush = (): void => {
    if (lit) { parts.push(JSON.stringify(lit)); lit = ''; }
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{') {
      flush();
      let j = i + 1;
      let depth = 1;
      while (j < body.length && depth > 0) {
        if (body[j] === '"' || body[j] === "'") { j = skipQuoted(body, j); continue; }
        if (body[j] === '{') depth++;
        else if (body[j] === '}') depth--;
        j++;
      }
      if (depth !== 0) {
        throw new RoseError('E-TEMPLATE', `${filePath}: style:${prop}="{...}" is missing its closing brace`, { file: filePath, hint: 'the binding expression needs a matching } inside the quotes' });
      }
      parts.push(`(${body.slice(i + 1, j - 1)})`);
      i = j - 1;
    } else if (ch === '\\') {
      lit += body[i + 1] ?? '';
      i++;
    } else {
      lit += ch;
    }
  }
  flush();
  return parts.length ? parts.join('+') : '""';
}

function expandStyleDirectives(template: string, filePath: string): string {
  if (!template.includes('style:')) return template;
  // brace-aware tag scan - `style:opacity={n >= 1 ? 1 : 0}`
  // used to cut the attrs at `>=` and throw "missing its closing brace".
  return mapTemplateTags(template, (t) => {
    const attrs = t.attrs;
    if (!attrs.includes('style:')) return null;
    const pairs: Array<{ prop: string; value: string; start: number; end: number }> = [];
    const NAME_RE = /\sstyle:([\w-]+)\s*=\s*/g;
    let nm: RegExpExecArray | null;
    while ((nm = NAME_RE.exec(attrs))) {
      const prop = nm[1];
      const valStart = nm.index + nm[0].length;
      const opener = attrs[valStart];
      let end: number;
      let value: string;
      if (opener === '{') {
        let i = valStart + 1;
        let depth = 1;
        while (i < attrs.length && depth > 0) {
          const ch = attrs[i];
          if (ch === '"' || ch === "'") { i = skipQuoted(attrs, i); continue; }
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          i++;
        }
        if (depth !== 0) {
          throw new RoseError('E-TEMPLATE', `${filePath}: style:${prop}={...} is missing its closing brace`, { file: filePath, hint: 'the binding expression needs a matching } before the tag ends' });
        }
        value = `(${attrs.slice(valStart + 1, i - 1)})`;
        end = i;
      } else if (opener === '"' || opener === "'") {
        let i = valStart + 1;
        while (i < attrs.length) {
          if (attrs[i] === '\\') { i += 2; continue; }
          if (attrs[i] === opener) break;
          i++;
        }
        if (i >= attrs.length) {
          throw new RoseError('E-TEMPLATE', `${filePath}: style:${prop}=${opener}...${opener} is missing its closing quote`, { file: filePath, hint: 'close the quoted style value before the tag ends' });
        }
        value = styleDirectiveValue(attrs.slice(valStart + 1, i), filePath, prop);
        end = i + 1;
      } else {
        throw new RoseError('E-TEMPLATE', `${filePath}: style:${prop}= must be a {...} expression or a quoted value`, { file: filePath, hint: 'write style:padding-left={n} or style:padding-left="{n}px"' });
      }
      pairs.push({ prop, value, start: nm.index, end });
    }
    const styleRe = /(\sstyle\s*=\s*)("([^"]*)"|'([^']*)'|\{[^}]*\})/;
    const stM = styleRe.exec(attrs);
    if (stM && stM[2].startsWith('{')) {
      throw new RoseError('E-TEMPLATE', `${filePath}: <${t.tag}> has both style={...} and style: directives`, { file: filePath, hint: 'keep the static declarations in style="..." and move the dynamic ones to style:PROP={expr}' });
    }
    const staticStyle = stM ? (stM[3] ?? stM[4] ?? '') : '';
    let closure = `${JSON.stringify(staticStyle.endsWith(';') || staticStyle === '' ? staticStyle : staticStyle + ';')}`;
    for (const p of pairs) {
      closure += `+${JSON.stringify(p.prop + ':')}+${p.value}+';'`;
    }
    let newAttrs = attrs;
    for (let k = pairs.length - 1; k >= 0; k--) {
      newAttrs = newAttrs.slice(0, pairs[k].start) + newAttrs.slice(pairs[k].end);
    }
    if (stM) {
      newAttrs = newAttrs.replace(styleRe, ` style={${closure}}`);
    } else {
      newAttrs = ` style={${closure}}` + newAttrs;
    }
    return newAttrs;
  });
}

/**
 * F11 (boundary {:fallback}): extracts each {#boundary} block's top-level
 * attr scan downstream. The dispatch decodes it and compiles the fallback
 * like any block (reactive exprs supported). Nested boundaries surface one
 * level per pass; a stray {:fallback} is left for assertKnownDirectives.
 */
function expandBoundaryFallbacks(template: string, filePath: string): string {
  if (!template.includes('{:fallback')) return template;
  for (let pass = 0; pass < 10; pass++) {
    const TOK_RE = /\{#boundary\}|\{\/boundary\}|\{:fallback\}/g;
    let out = '';
    let pos = 0;
    let changed = false;
    let tm: RegExpExecArray | null;
    while ((tm = TOK_RE.exec(template))) {
      if (tm[0] !== '{#boundary}') continue;
      const start = tm.index;
      const bodyStart = start + tm[0].length;
      let depth = 1;
      let closeAt = -1;
      let tm2: RegExpExecArray | null;
      while ((tm2 = TOK_RE.exec(template))) {
        if (tm2[0] === '{#boundary}') { depth++; continue; }
        if (tm2[0] === '{/boundary}') { depth--; if (depth === 0) { closeAt = tm2.index; break; } }
      }
      if (closeAt < 0) break;
      const body = template.slice(bodyStart, closeAt);
      const BTOK2 = /\{#(boundary|if|each|key|island)(?:\s+[^}]*)?\}|\{\/(?:boundary|if|each|key|island)\s*\}|\{:fallback\}/g;
      const kindStack = ['boundary'];
      let d = 1;
      let fbAt = -1;
      let fbLen = 0;
      let tm3: RegExpExecArray | null;
      BTOK2.lastIndex = 0;
      while ((tm3 = BTOK2.exec(body))) {
        const tok = tm3[0];
        if (tok === '{:fallback}') {
          const top = kindStack[kindStack.length - 1];
          if (top !== 'boundary') {
            throw new RoseError(
              'E-TEMPLATE',
              `${filePath}: {:fallback} must sit directly inside a {#boundary} block`,
              { hint: 'move it out of the {#if}/{#each} it sits in, or keep the conditional fallback in the parent' },
            );
          }
          if (fbAt >= 0) {
            throw new RoseError('E-TEMPLATE', `${filePath}: a {#boundary} can carry only one {:fallback}`, { hint: 'remove the extra {:fallback} segment' });
          }
          fbAt = tm3.index;
          fbLen = tok.length;
          continue;
        }
        if (tok.startsWith('{#')) { d++; kindStack.push(tok.slice(2, tok.length - 1).trim().split(/\s/)[0]); continue; }
        d--; kindStack.pop();
      }
      if (fbAt < 0) continue;
      const custom = body.slice(0, fbAt);
      const fbMarkup = body.slice(fbAt + fbLen);
      const b64 = Buffer.from(fbMarkup, 'utf-8').toString('base64');
      out += template.slice(pos, start) + `{#boundary __fb="${b64}"}` + custom + '{/boundary}';
      pos = closeAt + '{/boundary}'.length;
      changed = true;
    }
    if (!changed) break;
    template = out + template.slice(pos);
  }
  return template;
}

function expandIfElse(template: string): string {  for (let pass = 0; pass < 40; pass++) {
    if (!/\{:else\b/.test(template)) return template;
    const r = expandIfElseOnce(template);
    template = r.template;
    if (!r.changed) return template;
  }
  return template;
}

function expandDeferBlocks(template: string): { template: string; count: number; holds: number[] } {

  if (!DEFER_ENABLED) {
    const openRe = /\{#defer(?:\s+hold=\\d+)?\}/g;
    let out = '';
    let dpos = 0;
    for (;;) {
      openRe.lastIndex = dpos;
      const openM = openRe.exec(template);
      if (!openM) break;
      const openAt = openM.index;
      const openLen = openM[0].length;
      const closeAt = template.indexOf('{/defer}', openAt + openLen);
      if (closeAt < 0) break;
      out += template.slice(dpos, openAt) + template.slice(openAt + openLen, closeAt);
      dpos = closeAt + 8;
    }
    return { template: dpos === 0 ? template : out, count: 0, holds: [] };
  }
  let count = 0;
  const holds: number[] = [];
  let out = '';
  let pos = 0;
  const openRe = /\{#defer(?:\s+hold=(\d+))?\}/g;
  for (;;) {
    openRe.lastIndex = pos;
    const openM = openRe.exec(template);
    if (!openM) break;
    const openAt = openM.index;
    const openLen = openM[0].length;
    const hold = openM[1] ? Number(openM[1]) : 0;
    let depth = 1;
    let i = openAt + openLen;
    let closeAt = -1;
    while (i < template.length) {
      openRe.lastIndex = i;
      const nextOpenM = openRe.exec(template);
      const nextOpen = nextOpenM ? nextOpenM.index : -1;
      const nextClose = template.indexOf('{/defer}', i);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) { depth++; i = nextOpen + nextOpenM![0].length; continue; }
      depth--;
      if (depth === 0) { closeAt = nextClose; break; }
      i = nextClose + 8;
    }
    if (closeAt < 0) break;
    const content = template.slice(openAt + openLen, closeAt);
    holds.push(hold);
    const n = ++count;
    out += template.slice(pos, openAt);
    out += '{#if __rvDefer' + n + '()}' + content + '{/if}' + '\n' +
           '{#if !__rvDefer' + n + '()}<div class="rv-defer-loading"></div>{/if}';
    pos = closeAt + 8;
  }
  if (count === 0) return { template, count: 0, holds: [] };
  out += template.slice(pos);
  return { template: out, count, holds };
}

function deferBootCode(count: number, holds: number[] = []): string {
  let code = '';
  for (let n = 1; n <= count; n++) {
    code += 'const [__rvDefer' + n + ', set__rvDefer' + n + '] = state("__rvdefer' + n + '", false);\n';
    const hold = holds[n - 1] || 0;
    code += hold > 0
      ? 'onMount(function () { setTimeout(function () { set__rvDefer' + n + '(true); }, ' + hold + '); });\n'
      : 'onMount(function () { requestAnimationFrame(function () { requestAnimationFrame(function () { set__rvDefer' + n + '(true); }); }); });\n';
  }
  return code;
}

interface AwaitBlock { n: number; expr: string; thenVar: string; catchVar: string }
function expandAwaitBlocks(template: string, filePath: string): { template: string; blocks: AwaitBlock[] } {
  let out = '';
  let pos = 0;
  let n = 0;
  const blocks: AwaitBlock[] = [];
  for (;;) {
    const openAt = template.indexOf('{#await', pos);
    if (openAt < 0) break;
    let i = openAt + 7;
    let brace = 1;
    while (i < template.length && brace > 0) {
      const c = template[i];
      if (c === '{') brace++;
      else if (c === '}') brace--;
      i++;
    }
    if (brace !== 0) break;
    const expr = template.slice(openAt + 7, i - 1).trim();
    if (!expr) {
      throw new RoseError('E-TEMPLATE', `${filePath}: {#await} needs a promise expression`, {
        file: filePath, hint: 'write {#await fetchUsers()}...{:then users}...{/await}' });
    }
    // `{#await p then users}` (the branch inline in the opener) is not the syntax -
    // RoseTack spells it with a {:then users} line inside the block.
    const inlineBranch = /\b(then|catch)\s+[A-Za-z_$][\w$]*\s*$/.exec(expr);
    if (inlineBranch) {
      throw new RoseError('E-TEMPLATE', `${filePath}: {#await ${expr}} puts the ${inlineBranch[1]} branch in the opener`, {
        file: filePath,
        hint: `write the branch on its own line inside the block:\n{#await ${expr.replace(/\s+(then|catch)\s+[A-Za-z_$][\w$]*\s*$/, '')}}\n  ...ending\n{:${inlineBranch[1]} ${inlineBranch[0].trim().split(/\s+/)[1]}}\n  ${inlineBranch[1] === 'then' ? 'fulfilled' : 'rejected'}\n{/await}`,
      });
    }
    // `{#await p as v}` is Svelte's shorthand: without this check it slips into
    // the expression and emits `(#await p() as v)`, which is not JavaScript.
    const asBranch = /\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(expr);
    if (asBranch) {
      const promise = expr.slice(0, asBranch.index).trim();
      throw new RoseError('E-TEMPLATE', `${filePath}: {#await ${expr}} uses the "as" shorthand`, {
        file: filePath,
        hint: `Rosetack spells the branches on their own lines:\n{#await ${promise}}\n  ...ending\n{:then ${asBranch[1]}}\n  fulfilled\n{:catch error}\n  rejected\n{/await}`,
      });
    }
    const blockOpenRe = /\{\#(if|each|boundary|island|await|ppr)\b/g;
    const blockCloseRe = /\{\/(if|each|boundary|island|await|ppr)\}/g;
    const thenRe = /\{:then\b([^}]*)\}/g;
    const catchRe = /\{:catch\b([^}]*)\}/g;
    let d = 1;
    let j = i;
    let thenAt = -1, catchAt = -1, closeAt = -1;
    let thenRaw = '', catchRaw = '';
    for (;;) {
      blockOpenRe.lastIndex = j;
      blockCloseRe.lastIndex = j;
      thenRe.lastIndex = j;
      catchRe.lastIndex = j;
      const nextOpen = blockOpenRe.exec(template);
      const nextClose = blockCloseRe.exec(template);
      const nextThen = thenRe.exec(template);
      const nextCatch = catchRe.exec(template);
      const candidates: Array<[RegExpExecArray | null, string]> = [
        [nextOpen, 'open'], [nextClose, 'close'], [nextThen, 'then'], [nextCatch, 'catch'],
      ];
      let nearestPos = Infinity, kind = '', m: RegExpExecArray | null = null;
      for (const [mm, k] of candidates) {
        if (mm && mm.index < nearestPos) { nearestPos = mm.index; kind = k; m = mm; }
      }
      if (!m) break;
      if (kind === 'open') { d++; j = m.index + m[0].length; continue; }
      if (kind === 'close') {
        if (d === 1 && m[1] === 'await') { closeAt = m.index; break; }
        d--; j = m.index + m[0].length; continue;
      }
      if (d === 1) {
        if (kind === 'then' && thenAt < 0) { thenAt = m.index; thenRaw = m[1]; }
        else if (kind === 'catch' && catchAt < 0) { catchAt = m.index; catchRaw = m[1]; }
      }
      j = m.index + m[0].length;
    }
    // A {:catch}-only block is legal: the pending body shows until the promise
    // rejects. Requiring {:then} used to leave such a block un-transformed.
    if (closeAt < 0) break;
    if (thenAt >= 0 && catchAt >= 0 && catchAt < thenAt) {
      throw new RoseError('E-TEMPLATE', `${filePath}: {:catch} comes before {:then} in an {#await} block`, {
        file: filePath,
        hint: 'order the branches {:then value} then {:catch error}, or keep only one',
      });
    }
    // '{:then' is 6 chars, '{:catch' is 7 - each token end is its opener,
    // the raw name, and the closing brace, so the offsets differ by one.
    const thenTokenEnd = thenAt >= 0 ? thenAt + 7 + thenRaw.length : -1;
    const catchTokenEnd = catchAt >= 0 ? catchAt + 8 + catchRaw.length : -1;
    // With no branch at all the whole body is the pending branch (shown until the
    // promise settles, then nothing) - still transformed, never leaked raw.
    const firstBranch = thenAt >= 0 ? thenAt : catchAt >= 0 ? catchAt : closeAt;
    const pending = template.slice(i, firstBranch);
    const thenBody = thenAt >= 0 ? template.slice(thenTokenEnd, catchAt >= 0 ? catchAt : closeAt) : '';
    const catchBody = catchAt >= 0 ? template.slice(catchTokenEnd, closeAt) : '';
    const thenVarRaw = thenRaw.trim();
    const catchVarRaw = catchRaw.trim();
    const thenVar = thenAt >= 0 ? (/^\w+$/.test(thenVarRaw) ? thenVarRaw : `__rvAwaitThen${n + 1}`) : '';
    const catchVar = catchAt >= 0 ? (/^\w+$/.test(catchVarRaw) ? catchVarRaw : `__rvAwaitCatch${n + 1}`) : '';
    n++;
    const nn = n;
    const stateName = `__rvAwait${nn}`;
    blocks.push({ n: nn, expr, thenVar, catchVar });
    out += template.slice(pos, openAt);
    out += `{#if ${stateName}().status === 'pending'}` + pending + '{/if}\n';
    if (thenAt >= 0) {
      out += `{#each (${stateName}().status === 'resolved' ? [${stateName}().value] : []) as ${thenVar}}` + thenBody + '{/each}\n';
    }
    if (catchAt >= 0) {
      out += `{#each (${stateName}().status === 'rejected' ? [${stateName}().error] : []) as ${catchVar}}` + catchBody + '{/each}\n';
    }
    pos = closeAt + 8;
  }
  if (n === 0) return { template, blocks };
  out += template.slice(pos);
  return { template: out, blocks };
}

function awaitBootCode(blocks: AwaitBlock[]): string {
  let code = '';
  for (const b of blocks) {
    const stateName = `__rvAwait${b.n}`;
    code += `const [${stateName}, set${stateName}] = state("__rvawait${b.n}", { status: 'pending', value: null, error: null });\n`;
    code += `onMount(function () {\n`;
    code += `  Promise.resolve(${b.expr}).then(function (__rvAwaitVal) {\n`;
    code += `    set${stateName}({ status: 'resolved', value: __rvAwaitVal });\n`;
    code += `  }).catch(function (__rvAwaitErr) {\n`;
    code += `    set${stateName}({ status: 'rejected', error: __rvAwaitErr });\n`;
    code += `  });\n`;
    code += `});\n`;
  }
  return code;
}

/**
 * `head` with every comment replaced by same-length whitespace (newlines
 * kept); strings, templates and regex literals stay verbatim. Block heads are
 * matched by shape regexes, and a comment is not part of the shape.
 */
function maskHeadComments(head: string): string {
  let out = '';
  let i = 0;
  while (i < head.length) {
    const comment = skipComment(head, i);
    if (comment !== null) {
      for (let k = i; k < comment; k++) out += head[k] === '\n' ? '\n' : ' ';
      i = comment;
      continue;
    }
    const lit = skipLiteral(head, i);
    if (lit !== null) {
      out += head.slice(i, lit);
      i = lit;
      continue;
    }
    out += head[i++];
  }
  return out;
}

/**
 * One island opener's directives: {#island name="x" hydrate="media"
 * media="(max-width: 600px)" fallback="Enable JS"} plus the Astro-style
 * client:* aliases (client:visible, client:idle, client:media="...",
 * client:only). Returns [name, mode, media, fallback] or null when the head
 * is not island directives at all.
 *
 * Precedence is explicit: only > media > visible > idle. A directive that
 * needs a value but has none (hydrate="media" without media=) is a compile
 * error naming the fix, not a silently-immediate island.
 */
function parseIslandHead(head: string): string[] | null {
  // A hand scanner, not a regex: a directive value is an EXPRESSION
  // (`props={{ post: id() }}`), whose braces must balance before the head's own
  // closing brace is read.
  const attrs = new Map<string, { kind: 'str' | 'expr' | 'bool'; value: string }>();
  let i = 0;
  const skipWs = () => { while (i < head.length && /\s/.test(head[i])) i++; };
  const scanValue = (): { kind: 'str' | 'expr'; value: string } | null => {
    if (head[i] === '"' || head[i] === "'") {
      const q = head[i++];
      let out = '';
      while (i < head.length && head[i] !== q) {
        if (head[i] === '\\') out += head[i++];
        out += head[i++] ?? '';
      }
      if (i >= head.length) return null;
      i++;
      return { kind: 'str', value: out };
    }
    if (head[i] === '{') {
      const start = i;
      let depth = 0;
      while (i < head.length) {
        const ch = head[i];
        if (ch === '"' || ch === "'") {
          i++;
          while (i < head.length && head[i] !== ch) { if (head[i] === '\\') i++; i++; }
          i++;
          continue;
        }
        if (ch === '`') {
          i++;
          while (i < head.length && head[i] !== '`') { if (head[i] === '\\') i++; i++; }
          i++;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { i++; return { kind: 'expr', value: head.slice(start + 1, i - 1) }; } }
        i++;
      }
      return null;
    }
    return null;
  };
  for (;;) {
    skipWs();
    if (i >= head.length) break;
    const nm = /^[A-Za-z_][\w:-]*/.exec(head.slice(i));
    if (!nm) return null;
    i += nm[0].length;
    skipWs();
    if (head[i] === '=') {
      i++;
      skipWs();
      const value = scanValue();
      if (value === null) return null;
      attrs.set(nm[0], value);
    } else {
      attrs.set(nm[0], { kind: 'bool', value: 'true' });
    }
  }

  const plain = (key: string): string => {
    const a = attrs.get(key);
    return a && a.kind !== 'expr' ? a.value : a?.kind === 'expr' ? `{${a.value}}` : '';
  };
  const hydrate = plain('hydrate');
  const known = new Set(['visible', 'idle', 'media', 'only', 'server']);
  if (hydrate && !known.has(hydrate)) {
    throw new RoseError(
      'E-TEMPLATE',
      `{#island ... hydrate="${hydrate}"} is not an island mode`,
      { file: sourceFilePath, hint: `use hydrate="visible" (scroll into view), "idle" (browser idle), "media" (with media="..."), "only" (client-mounted, no SSR body) or "server" (server-rendered, streamed content)` },
    );
  }
  for (const key of attrs.keys()) {
    if (!key.startsWith('client:')) continue;
    const mode = key.slice('client:'.length);
    if (!known.has(mode)) {
      throw new RoseError(
        'E-TEMPLATE',
        `{#island ... ${key}} is not an island directive`,
        { file: sourceFilePath, hint: `use client:visible, client:idle, client:media="..." or client:only` },
      );
    }
  }

  // A valueless directive parses as "true"; a media query is never that.
  const mediaRaw = plain('media') || plain('client:media');
  const media = mediaRaw === 'true' ? '' : mediaRaw;
  const wantsMedia = hydrate === 'media' || attrs.has('client:media') || mediaRaw !== '';
  const wantsOnly = hydrate === 'only' || attrs.has('client:only');
  // A SERVER island is a buffer/stream decision, not a hydration schedule: it
  // outranks every client mode (its content is server data by definition).
  const wantsServer = hydrate === 'server' || attrs.has('server');
  // only wins over every other mode; media wins over visible/idle.
  const mode = wantsServer ? 'server'
    : wantsOnly ? 'only'
      : wantsMedia ? 'media'
        : hydrate === 'idle' || attrs.has('client:idle') ? 'idle'
          : hydrate === 'visible' || attrs.has('client:visible') ? 'visible'
            : '';
  if (mode === 'media' && !media.trim()) {
    throw new RoseError(
      'E-TEMPLATE',
      `{#island ... hydrate="media"} needs a media query`,
      { file: sourceFilePath, hint: `write media="(max-width: 600px)" (or client:media="...") - the island's JS loads the first time the query matches` },
    );
  }
  const fallback = plain('fallback') || plain('noscript');
  // The props expression (`props={{ post: id() }}`) travels to the island body in
  // the server render, is validated as JSON data, and rides the wrapper to the
  // client, where `$island()` reads it inside the island body. A quoted props
  // value is plain string data, not an expression.
  const rawProps = attrs.get('props');
  let props = '';
  if (rawProps?.kind === 'expr') props = rawProps.value.trim();
  else if (rawProps?.kind === 'str') props = JSON.stringify(rawProps.value);
  else if (rawProps?.kind === 'bool') props = '';
  return [plain('name'), mode, media, fallback, props];
}

/**
 * Rewrite `<Island server ...>body</Island>` into the equivalent
 * `{#island name="..." hydrate="server" props={...}}body{/island}` block, before
 * the directive pipeline runs. The two spellings are the same construct; the
 * element form is the one the component story reads naturally
 * (`<Island server>` next to `<Comments/>`), and the block form lets a page
 * keep its markup inside a standard block.
 *
 * `server` may be bare (`<Island server>`) or `="true"`; `props={expr}` keeps
 * its expression. The inner content is returned verbatim - the block compiler
 * handles nesting.
 */
export function rewriteServerIslandElements(template: string, filePath = '<template>', componentNames: ReadonlySet<string> = new Set()): string {
  if (!/<Island\b/.test(template)) return template;
  // An app may import its own component named `Island`: that tag is a component
  // call, not this element, and must be left to the component machinery.
  if (componentNames.has('Island')) return template;
  let out = '';
  let pos = 0;
  for (;;) {
    const at = template.indexOf('<Island', pos);
    if (at < 0) break;
    // Only a real tag: `<Island>` or `<Island ` - not `<IslandX>`.
    const after = template[at + '<Island'.length];
    if (after !== undefined && !/[\s/>]/.test(after)) {
      out += template.slice(pos, at + '<Island'.length);
      pos = at + '<Island'.length;
      continue;
    }
    // The tag's end, with attribute values respected (`props={{...}}`).
    let i = at + '<Island'.length;
    let depth = 0;
    let quote: string | null = null;
    let selfClosing = false;
    for (; i < template.length; i++) {
      const ch = template[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) {
        selfClosing = template[i - 1] === '/';
        break;
      }
    }
    if (i >= template.length) {
      throw new RoseError('E-TEMPLATE', `${filePath}: unterminated <Island> tag`, { hint: 'close the tag with > or /> and, for content, a matching </Island>' });
    }
    const attrsSrc = template.slice(at + '<Island'.length, selfClosing ? i - 1 : i);
    // An `<Island>` tag that does NOT ask for the server spelling is not ours:
    // leave it for the component compiler (an imported `Island`, or a typo the
    // component error will name). This keeps the element rewrite opt-in.
    if (!/(?:^|\s)server(?:\s*=|\s|$)/.test(attrsSrc) && !/(?:^|\s)hydrate\s*=\s*["']server["']/.test(attrsSrc)) {
      out += template.slice(pos, i + 1);
      pos = i + 1;
      continue;
    }
    const closeAt = selfClosing ? i + 1 : template.indexOf('</Island>', i + 1);
    if (!selfClosing && closeAt < 0) {
      throw new RoseError('E-TEMPLATE', `${filePath}: <Island> has no matching </Island>`, { hint: 'close the island body with </Island>, or write <Island server /> when it takes no children' });
    }
    const content = selfClosing ? '' : template.slice(i + 1, closeAt);
    const bodyEnd = selfClosing ? i + 1 : closeAt + '</Island>'.length;

    // The attributes become island directives: server is REQUIRED (the element
    // spelling is the server island), name/fallback/props pass through.
    const attrs = new Map<string, string>();
    {
      let k = 0;
      const s = attrsSrc;
      const skip = () => { while (k < s.length && /\s/.test(s[k])) k++; };
      while (k < s.length) {
        skip();
        if (k >= s.length) break;
        const nm = /^[A-Za-z_][\w:-]*/.exec(s.slice(k));
        if (!nm) throw new RoseError('E-TEMPLATE', `${filePath}: <Island> has an attribute that is not a name`, { hint: 'island attributes are name="...", fallback="...", props={expr} and server' });
        k += nm[0].length;
        skip();
        let value = 'true';
        if (s[k] === '=') {
          k++;
          skip();
          if (s[k] === '"' || s[k] === "'") {
            const q = s[k++];
            const start = k;
            while (k < s.length && s[k] !== q) { if (s[k] === '\\') k++; k++; }
            value = `"${s.slice(start, k)}"`;
            k++;
          } else if (s[k] === '{') {
            const start = k;
            let d = 0;
            for (; k < s.length; k++) {
              if (s[k] === '{') d++;
              else if (s[k] === '}') { d--; if (d === 0) { k++; break; } }
            }
            value = `{${s.slice(start + 1, k - 1)}}`;
          }
        }
        attrs.set(nm[0], value);
      }
    }
    if (!attrs.has('server') && !attrs.has('hydrate')) {
      throw new RoseError('E-TEMPLATE', `${filePath}: <Island> must be a server island`, { hint: 'write <Island server>...</Island> (the element form only exists for server islands; use {#island ...} for client hydration modes)' });
    }
    if (componentNames.has('Island')) {
      out += template.slice(pos, bodyEnd);
      pos = bodyEnd;
      continue;
    }
    const name = attrs.get('name') ?? '';
    const fallback = attrs.get('fallback') ?? attrs.get('noscript') ?? '';
    const props = attrs.get('props') ?? '';
    const headParts = [
      name && name !== 'true' ? `name=${name}` : '',
      'hydrate="server"',
      fallback && fallback !== 'true' ? `fallback=${fallback}` : '',
      props && props !== 'true' ? `props=${props}` : '',
    ].filter(Boolean).join(' ');
    out += template.slice(pos, at) + `{#island ${headParts}}` + content + '{/island}';
    pos = bodyEnd;
  }
  out += template.slice(pos);
  return out;
}

/**
 * The capture groups of one block opener's head (everything between the
 * braces), in the order findBlock's callers destructure them, or null when
 * the head is not a valid opener of this kind (findBlock then moves on to
 * the next candidate). The head arrives already isolated by
 * blockOpenerEnd, so its patterns may span braces: {#each [{id: 1}] as row}
 * has a head of " [{id: 1}] as row ".
 */
function parseBlockHead(kind: 'if' | 'each' | 'boundary' | 'island' | 'snippet' | 'ppr', head: string): string[] | null {
  if (kind === 'ppr') return head.trim() === '' ? [''] : null;
  if (kind === 'if') {
    const m = /^\s*([\s\S]+?)\s*$/.exec(head);
    return m ? [m[1]] : null;
  }
  if (kind === 'each') {
    // The shape regex must not read a `}` inside a comment as the head's end,
    // nor a trailing comment as part of the item pattern:
    // {#each [1,2] as n /* } */}. Strings stay verbatim - they are data the
    // items expression keeps.
    const m = /^\s*([\s\S]+?)\s+as\s+(\{[^{}]*\}|\[[^[\]]*\]|\w+)(?:\s*,\s*(\w+))?(?:\s*\(([\s\S]+)\))?\s*$/.exec(maskHeadComments(head));
    return m ? [m[1], m[2], m[3] ?? '', m[4] ?? ''] : null;
  }
  if (kind === 'boundary') return [head];
  if (kind === 'island') return parseIslandHead(head);
  const m = /^\s*(\w+)(?:\s*\(([\s\S]+)\))?\s*$/.exec(head);
  return m ? [m[1], m[2] ?? ''] : null;
}

/**
 * The first `{#kind ...}...{/kind}` block at or after `from`, with absolute
 * positions and the same match shape the compile loop always used:
 * [full opener text, ...parsed head parts, body]. `index` and
 * `index + match[0].length` are therefore absolute - the caller uses the
 * latter as the new cursor without any further arithmetic.
 *
 * The `from` offset is what makes the loop linear: the loop keeps the
 * template whole and walks a cursor, and a caller-side cache reuses this
 * result until the cursor passes it, so a template is scanned once per level
 * instead of once per construct.
 */
function findBlockFrom(src: string, kind: 'if' | 'each' | 'boundary' | 'island' | 'snippet' | 'ppr', from: number): RegExpExecArray | null {
  const openCand = new RegExp(`\\{#${kind}\\b`, 'g');
  const closeRe = new RegExp(`\\{/${kind}\\}`, 'g');
  openCand.lastIndex = from;
  let open: RegExpExecArray | null;
  while ((open = openCand.exec(src))) {
    const start = open.index;
    const openEnd = blockOpenerEnd(src, start);
    if (openEnd < 0) continue;
    const parsed = parseBlockHead(kind, src.slice(start + 2 + kind.length, openEnd - 1));
    if (!parsed) continue;
    let depth = 1;
    let i = openEnd;
    for (;;) {
      openCand.lastIndex = i;
      closeRe.lastIndex = i;
      const nextOpen = openCand.exec(src);
      const nextClose = closeRe.exec(src);
      if (!nextClose) break;
      if (nextOpen && nextOpen.index < nextClose.index) {
        // Advance past the nested opener's TRUE end: its head may hold braces (an object
        // literal in the each source) …
        const innerEnd = blockOpenerEnd(src, nextOpen.index);
        depth++;
        i = innerEnd < 0 ? nextOpen.index + nextOpen[0].length : innerEnd;
        continue;
      }
      i = nextClose.index + nextClose[0].length;
      if (--depth === 0) {
        const content = src.slice(openEnd, nextClose.index);
        const arr = [src.slice(start, i), ...parsed, content] as unknown as RegExpExecArray;
        (arr as any).index = start;
        return arr;
      }
    }
    openCand.lastIndex = openEnd;
  }
  return null;
}

/**
 *
 *   TEXT, not template source. CSS braces are not rosetack expressions
 *   and broke the build the first time a route shipped a head-level style),
 *   emit a real URL, not literal braces.
 * - an HTML comment is a NOTE, not content: it is dropped. A note that
 *   the stylesheet starts, and the server's head merge reads this output.
 *
 * Each markup segment compiles with its own depth so the block helper names
 */
function compileHead(head: string): string {
  const RAW_OPEN = /<(style|script|noscript)\b[^>]*>/iy;
  let out = '';
  let buf = '';
  let seg = 0;
  let i = 0;
  const flush = () => {
    if (buf.trim()) out += compileTemplate(buf, '__hd', '__hc', null, seg++, false);
    buf = '';
  };
  while (i < head.length) {
    if (head.startsWith('<!--', i)) {
      const end = head.indexOf('-->', i + 4);
      i = end < 0 ? head.length : end + 3;
      continue;
    }
    RAW_OPEN.lastIndex = i;
    const open = RAW_OPEN.exec(head);
    if (open) {
      const tag = open[1].toLowerCase();
      const closeAt = head.toLowerCase().indexOf(`</${tag}`, i + open[0].length);
      const gt = closeAt < 0 ? -1 : head.indexOf('>', closeAt);
      const end = gt < 0 ? head.length : gt + 1;
      flush();
      out += emitOpenTag(open[0], '__hd', '__hc', null);
      // raw interiors still evaluate `{@html expr}` (the
      // literal marker shipped verbatim and the CSS was lost); see emitRawChunk.
      out += emitRawChunk(head.slice(i + open[0].length, end), '__hd', '__hc', null);
      i = end;
      continue;
    }
    buf += head[i++];
  }
  flush();
  return out;
}

/**
 * - "errors an agent can fix" - closed on a real
 * failure from the field. A template directive rosetack does not implement
 * used to reach esbuild as generated code and die THERE: the Oboext port
 * never wrote, a construct never named, a fix never suggested. An unknown
 * directive is now a build error at the .rose file, with the line, the
 * construct and the rosetack shape that replaces it.
 *
 * The same gate catches the two shapes findBlock cannot match at all - an
 * Adversarial probing found all three in one afternoon; a template compiler
 * that emits broken code silently is the worst failure mode it has.
 */
const KNOWN_CLOSERS = new Set(['if', 'each', 'boundary', 'island', 'await', 'snippet', 'ppr']);
const __blockResCache = new Map<string, { open: RegExp; close: RegExp }>();
function blockCloseRes(kind: string): { open: RegExp; close: RegExp } {
  let hit = __blockResCache.get(kind);
  if (!hit) {
    hit = {
      // A bare candidate: the opener's true end comes from blockOpenerEnd,
      // because the head is an expression and may hold braces.
      open: new RegExp(`\\{#${kind}\\b`, 'g'),
      close: new RegExp(`\\{/${kind}\\}`, 'g'),
    };
    __blockResCache.set(kind, hit);
  }
  return hit;
}
function assertKnownDirectives(template: string, filePath: string): void {
  const rawRanges: Array<[number, number]> = [];
  const RAW_OPEN = /<(style|script|noscript)\b[^>]*>/gi;
  let raw: RegExpExecArray | null;
  while ((raw = RAW_OPEN.exec(template))) {
    const tag = raw[1].toLowerCase();
    const closeAt = template.toLowerCase().indexOf(`</${tag}`, raw.index + raw[0].length);
    const gt = closeAt < 0 ? -1 : template.indexOf('>', closeAt);
    const end = gt < 0 ? template.length : gt + 1;
    rawRanges.push([raw.index, end]);
    RAW_OPEN.lastIndex = end;
  }
  const COMMENT_RE = /<!--[\s\S]*?-->/g;
  let note: RegExpExecArray | null;
  while ((note = COMMENT_RE.exec(template))) rawRanges.push([note.index, note.index + note[0].length]);
  rawRanges.sort((a, b) => a[0] - b[0]);
  const inRaw = (idx: number): boolean => rawRanges.some(([s, e]) => idx >= s && idx < e);
  // {@word ...} template directives: only the known four exist. An unknown
  // one used to slip through and produce a cryptic esbuild error.
  const AT_RE = /\{@(\w+)/g;
  let am: RegExpExecArray | null;
  while ((am = AT_RE.exec(template))) {
    if (inRaw(am.index)) continue;
    if (!['html', 'debug', 'const', 'render'].includes(am[1]!)) {
      throw new RoseError('E-TEMPLATE', `${filePath}: unknown directive {@${am[1]}}`, {
        file: filePath, line: lineAt(template, am),
        hint: 'the directives are {@html expr}, {@debug a, b}, {@const name = expr} and {@render snippet(args)}',
      });
    }
  }
  // {#if} with no condition compiles to `if ()` - a cryptic esbuild error.
  const emptyIf = /(?:\{#if|\{:else\s+if)\s*\}/.exec(template);
  if (emptyIf && !inRaw(emptyIf.index)) {
    throw new RoseError('E-TEMPLATE', `${filePath}: {#if} needs a condition`, {
      file: filePath, line: lineAt(template, emptyIf),
      hint: 'write {#if cond} ... {/if}',
    });
  }
  const DIRECTIVE_RE = /\{([:/])(\w+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = DIRECTIVE_RE.exec(template))) {
    if (inRaw(m.index)) continue;
    const [, sigil, word] = m;
    if (sigil === '/' && KNOWN_CLOSERS.has(word)) {
      // A known closer still has to close something: {/if} with no opener
      // used to pass silently and vanish from the output.
      const here = m.index;
      const count = (re: RegExp): number => {
        let n = 0, mm: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((mm = re.exec(template))) { if (mm.index >= here) break; if (!inRaw(mm.index)) n++; }
        return n;
      };
      if (count(new RegExp(`\\{#${word}\\b`, 'g')) - count(new RegExp(`\\{/${word}\\}`, 'g')) <= 0) {
        throw new RoseError('E-TEMPLATE', `${filePath}: {/${word}} closes nothing`, {
          file: filePath, line: lineAt(template, m),
          hint: `remove it, or open a matching {#${word}} block before it`,
        });
      }
      continue;
    }
    if (sigil === '/') {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: {/${word}} does not close anything`,
        { file: filePath, line: lineAt(template, m), hint: 'the closers are {/if}, {/each} and {/boundary} - one per block you opened' },
      );
    }
    if (word === 'else') {
      const netOpens = (re: RegExp, closer: string, at: number): number => {
        let n = 0, mm: RegExpExecArray | null;
        re.lastIndex = 0;
        while ((mm = re.exec(template))) { if (mm.index >= at) break; if (!inRaw(mm.index)) n++; }
        const cr = new RegExp(closer, 'g');
        let c = 0;
        while ((mm = cr.exec(template))) { if (mm.index >= at) break; if (!inRaw(mm.index)) c++; }
        return n - c;
      };
      const ifNet = netOpens(/\{#if\b/g, '\\{/if\\b', m.index);
      const eachNet = netOpens(/\{#each\b/g, '\\{/each\\b', m.index);
      if (ifNet <= 0 && eachNet <= 0) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: a stray {:else} with no {#if} or {#each} above it`,
          { file: filePath, line: lineAt(template, m), hint: '{:else} belongs inside an {#if} ... {/if} or {#each} ... {/each} block' },
        );
      }
      continue;
    }
    if (word === 'fallback') {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: a stray {:fallback} with no {#boundary} above it`,
        { file: filePath, line: lineAt(template, m), hint: '{:fallback} belongs directly inside a {#boundary} ... {/boundary} block' },
      );
    }
    if (word === 'then' || word === 'catch') {
      const opensBefore = (re: RegExp, at: number): number => {
        re.lastIndex = 0;
        let n = 0, mm: RegExpExecArray | null;
        while ((mm = re.exec(template))) { if (mm.index >= at) break; if (!inRaw(mm.index)) n++; }
        return n;
      };
      const open = opensBefore(/\{#await\b/g, m.index);
      const close = opensBefore(/\{\/await\b/g, m.index);
      if (open <= close) {
        throw new RoseError(
          'E-TEMPLATE',
          `${filePath}: a stray {:${word}} with no {#await} above it`,
          { file: filePath, line: lineAt(template, m), hint: '{:then} / {:catch} belong inside an {#await} ... {/await} block' },
        );
      }
      continue;
    }
    throw new RoseError(
      'E-TEMPLATE',
      `${filePath}: {:${word}} is not a rosetack directive`,
      { file: filePath, line: lineAt(template, m), hint: 'rosetack templates support {#if}/{:else}, {#each} and {#boundary}' },
    );
  }
  const OPENER_CAND = /\{#(if|each|boundary|island|await|ppr)\b/g;
  while ((m = OPENER_CAND.exec(template))) {
    if (inRaw(m.index)) continue;
    const kind = m[1];
    const openEnd = blockOpenerEnd(template, m.index);
    if (openEnd < 0) continue;
    const head = template.slice(m.index + 2 + kind.length, openEnd - 1);
    if (kind === 'each' && !parseBlockHead('each', head)) {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: {#each ${head.trim()}} is missing its item name`,
        { file: filePath, line: lineAt(template, m), hint: 'write {#each items() as item} - the name after `as` is what the block body reads (item.id, item.name)' },
      );
    }
    const { open: OPEN_RE, close: CLOSE_RE } = blockCloseRes(kind);
    let depth = 1;
    let i = openEnd;
    for (;;) {
      OPEN_RE.lastIndex = i;
      CLOSE_RE.lastIndex = i;
      const nextOpen = OPEN_RE.exec(template);
      const nextClose = CLOSE_RE.exec(template);
      if (!nextClose) break;
      if (nextOpen && nextOpen.index < nextClose.index) {
        // Past the nested opener's true end: a head holding braces (an object literal in an
        // each source) must not have its interior counted as this block's body.
        const innerEnd = blockOpenerEnd(template, nextOpen.index);
        i = innerEnd < 0 ? nextOpen.index + nextOpen[0].length : innerEnd;
        continue;
      }
      i = nextClose.index + nextClose[0].length;
      if (--depth === 0) break;
    }
    if (depth !== 0) {
      throw new RoseError(
        'E-TEMPLATE',
        `${filePath}: unclosed {#${kind}} - every block needs its {/${kind}}`,
        { file: filePath, line: lineAt(template, m), hint: `add the matching {/${kind}} (an inner {#if} or {#each} closes first, deepest first)` },
      );
    }
  }
}

/**
 * were body text: the reactive markers landed INSIDE the attribute
 * and no wire pass can repair it (markers inside an attribute value are not
 * always compiled correctly through attrMark(); this pass rewrites the quoted
 * attribute path in the compiler instead of two, one of them broken.
 *
 * Component tags keep their own attribute parser (a quoted value is a string
 * prop there, by design), and a value holding a template literal is left
 * alone: rewriting it would need the literal-aware scanner the value does not
 * have, and the old path was no better.
 */
function rewriteQuotedExprAttrs(template: string, comps: Map<string, unknown>): string {
  const TAG_RE = /<([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s"'>]+))?)*)\s*(\/?)>/g;
  return template.replace(TAG_RE, (tag: string, name: string, attrs: string, selfClose: string) => {
    if (comps.has(name) || !/\{/.test(attrs)) return tag;
    // All three quote styles are rewritten. Only `="..."` was handled first …
    const rewritten = attrs.replace(/([\w:-]+)=("([^"]*)"|'([^']*)'|`([^`]*)`)/g, (whole: string, attr: string, _quoted: string, dq: string | undefined, sq: string | undefined, bt: string | undefined) => {
      const value = dq ?? sq ?? bt ?? '';
      if (!/\{/.test(value) || (bt === undefined && value.includes('`'))) return whole;
      const spans = templateExprSpans(value);
      if (spans.length === 0) return whole;
      let expr = '';
      let last = 0;
      for (const s of spans) {
        if (last < s.start) expr += (expr ? ' + ' : '') + JSON.stringify(value.slice(last, s.start));
        expr += (expr ? ' + ' : '') + `(${s.expr})`;
        last = s.end + 1;
      }
      if (last < value.length) expr += (expr ? ' + ' : '') + JSON.stringify(value.slice(last));
      return `${attr}={${expr}}`;
    });
    return `<${name}${rewritten}${selfClose ? ' /' : ''}>`;
  });
}

/**
 * Per-file counter behind the internal {@const} thunk names. compileComponent
 * resets it so one file's names are stable and reviewable; compileTemplate is
 * recursive (blocks, slots, islands) but single-threaded, so a module-level
 * counter stays unique without threading a mutable through every recursion.
 */
let constUid = 0;
/**
 * A TOP-LEVEL {@const} thunk is hoisted out of __root into the render()
 * scope. Handlers are lifted into the handlers registry in that same scope,
 * so a handler expression can only see a const whose thunk sits there - and
 * the hoist is what makes {@const} usable inside on:click={—. Block-level
 * consts stay where they are compiled (they may read block bindings, which
 * the render scope does not have). compileComponent flips the flag around
 * the one depth-0 compileTemplate call, so compileHead's segments keep
 * emitting inline.
 */
let hoistTopLevelConsts = false;
let hoistedConstCode = '';
let hoistedConstRenames: Record<string, string> = {};
// Top-level {@const} names seen during the hoist pass. A name may shadow a
// $state/$derived/function, and a block may re-declare it …
let hoistedConstNames = new Set<string>();
// BUG.md AU: the page's plain (non-signal) top-level const names, set around the
// synchronous template walk and read by autoCall.
let plainConstNames = new Set<string>();
let hoistedConstDup: string | null = null;
// The file being compiled. compileTemplate has no filePath parameter, but one of its error
// paths (a keyed {#each} over a destructuring pattern) names the file …
let sourceFilePath = '';
/** The current file's structural scope key (mirrors sourceFilePath): a stable
 *  prefix for server-island body keys, identical in the SSR and client modules. */
let sourceScopeKey = '';

/**
 * Partial prerendering (PPR): the conservative hole analysis for a page that
 * exports `ppr = true` (or a route rule sets `ppr: true`).
 *
 * What is a hole: any part of the template whose value can differ per
 * request - a `$data` result, a `getContext()`/`$query()` read, a request
 * scoped `$store`, a component that reads any of those. The analysis is
 * conservative by design: when it cannot prove a request read lives in a
 * localisable place (a raw <style>/<script> block that reads it), the whole
 * page falls back to plain SSR with ONE build warning - the build never bakes
 * a page that would lie.
 *
 * Granularity: the nearest BLOCK (element, component, {#if}/{#each}) is the
 * hole. A block that reads request data anywhere becomes a hole whole (the
 * fill run never descends static blocks); inside a static element only the
 * dynamic child is wrapped, so a page's static chrome stays in the baked
 * shell. A hole compiles to `{#ppr}...{/ppr}`, which at runtime is the
 * existing if-marker adoption protocol pinned in place (see docs/ppr.md).
 */
const PPR_READ_RE = /\b(?:getContext|\$query|\$cookies|\$isLocal|\$sessionCookie|\$setCookie|\$store|\$data|\$db)\s*\(/;
const PPR_VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

interface PprNode {
  start: number;
  end: number;
  kind: 'text' | 'comment' | 'tag' | 'block' | 'ppr' | 'raw';
  name?: string;
  tagEnd?: number;
  closeStart?: number;
  broken?: boolean;
}

function pprMaskRaw(text: string): string {
  let out = '';
  let i = 0;
  const raw = /<(style|script|noscript)\b[^>]*>/gi;
  while (i < text.length) {
    raw.lastIndex = i;
    const m = raw.exec(text);
    if (!m) { out += text.slice(i); break; }
    out += text.slice(i, m.index);
    const tag = m[1].toLowerCase();
    const closeAt = text.toLowerCase().indexOf(`</${tag}`, m.index + m[0].length);
    const gt = closeAt < 0 ? -1 : text.indexOf('>', closeAt);
    const end = gt < 0 ? text.length : gt + 1;
    out += text.slice(m.index, m.index + m[0].length) + text.slice(m.index + m[0].length, end).replace(/[^\n]/g, ' ');
    i = end;
  }
  return out;
}

function pprMaskComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

/** Blank an explicit {#ppr}...{/ppr} range: those holes are already handled. */
function pprMaskNestedHoles(text: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = text.indexOf('{#ppr}', pos);
    if (open < 0) return out + text.slice(pos);
    const close = text.indexOf('{/ppr}', open + 6);
    if (close < 0) return out + text.slice(pos);
    out += text.slice(pos, open) + ' '.repeat(close + 6 - open);
    pos = close + 6;
  }
}

/** Blank client-only attribute values (on:/bind:/use:/transition:/animate:): their
 *  expressions wire the browser, they never contribute baked markup. */
function pprMaskClientAttrs(text: string): string {
  let out = '';
  let i = 0;
  const re = /\s(?:on:[a-z]+|bind:[a-z]+|use:[a-z-]+|transition:[a-z]+|animate:[a-z]+)\s*=\s*\{/g;
  while (i < text.length) {
    re.lastIndex = i;
    const m = re.exec(text);
    if (!m) { out += text.slice(i); break; }
    out += text.slice(i, m.index);
    const end = scanExprEnd(text, m.index + m[0].length - 1);
    if (end < 0) { out += text.slice(m.index); break; }
    out += m[0] + text.slice(m.index + m[0].length, end).replace(/[^\n]/g, ' ') + '}';
    i = end + 1;
  }
  return out.length ? out : text;
}

function findElementClose(src: string, from: number, name: string): number {
  const re = new RegExp(`<(/?)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s/>])`, 'gi');
  re.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const end = scanTagEnd(src, m.index);
    if (end < 0) return -1;
    if (m[1] === '/') {
      depth--;
      if (depth === 0) return m.index;
    } else if (!/\/>$/.test(src.slice(m.index, end))) {
      depth++;
    }
  }
  return -1;
}

function splitPprNodes(src: string): PprNode[] {
  const nodes: PprNode[] = [];
  let i = 0;
  const push = (node: PprNode) => { nodes.push(node); i = node.end; };
  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      push({ start: i, end: end < 0 ? src.length : end + 3, kind: 'comment' });
      continue;
    }
    if (src[i] === '<') {
      if (src[i + 1] === '/' || src[i + 1] === '!') {
        const gt = src.indexOf('>', i);
        push({ start: i, end: gt < 0 ? src.length : gt + 1, kind: 'text' });
        continue;
      }
      const nm = /^<([a-zA-Z][\w-]*)/.exec(src.slice(i, i + 80));
      if (!nm) { push({ start: i, end: i + 1, kind: 'text' }); continue; }
      const name = nm[1];
      const tagEnd = scanTagEnd(src, i);
      if (tagEnd < 0) { push({ start: i, end: src.length, kind: 'text', broken: true }); continue; }
      const openTag = src.slice(i, tagEnd);
      if (/^(?:style|script|noscript)$/i.test(name)) {
        const closeAt = src.toLowerCase().indexOf(`</${name.toLowerCase()}`, tagEnd);
        const gt = closeAt < 0 ? -1 : src.indexOf('>', closeAt);
        push({ start: i, end: gt < 0 ? src.length : gt + 1, kind: 'raw', name });
        continue;
      }
      if (/\/>$/.test(openTag) || PPR_VOID.has(name.toLowerCase())) {
        push({ start: i, end: tagEnd, kind: 'tag', name, tagEnd, closeStart: tagEnd });
        continue;
      }
      const close = findElementClose(src, tagEnd, name);
      if (close < 0) { push({ start: i, end: src.length, kind: 'tag', name, tagEnd, broken: true }); continue; }
      const closeGt = src.indexOf('>', close);
      push({ start: i, end: closeGt < 0 ? src.length : closeGt + 1, kind: 'tag', name, tagEnd, closeStart: close });
      continue;
    }
    if (src[i] === '{') {
      let block: PprNode | null = null;
      for (const kind of ['ppr', 'if', 'each', 'boundary', 'island'] as const) {
        if (!src.startsWith(`{#${kind}`, i)) continue;
        const nx = src[i + 2 + kind.length] ?? '';
        if (nx && !/[\s}]/.test(nx)) continue;
        const m = findBlockFrom(src, kind, i);
        if (!m || m.index !== i) continue;
        const openEnd = blockOpenerEnd(src, i);
        if (openEnd < 0) continue;
        const end = i + m[0].length;
        block = {
          start: i, end, kind: kind === 'ppr' ? 'ppr' : 'block', name: kind,
          tagEnd: openEnd, closeStart: end - (`{/${kind}}`).length,
        };
        break;
      }
      if (block) { push(block); continue; }
    }
    let j = i + 1;
    while (j < src.length && src[j] !== '<' && src[j] !== '{') j++;
    push({ start: i, end: j, kind: 'text' });
  }
  return nodes;
}

interface PprAnalysis {
  names: Set<string>;
  components: Set<string>;
}

/** Does this text read a request-scoped value, directly or through a dynamic name? */
function pprExprReads(text: string, names: Set<string>): boolean {
  const masked = pprMaskClientAttrs(pprMaskComments(pprMaskRaw(text)));
  if (PPR_READ_RE.test(masked)) return true;
  for (const span of templateExprSpans(masked)) {
    const expr = maskCommentsAndStrings(span.expr);
    if (PPR_READ_RE.test(expr)) return true;
    for (const n of names) {
      if (new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(expr)) return true;
    }
  }
  return false;
}

/** Ask the same question about the OUTER text: explicit {#ppr} holes are already holes. */
function pprNodeReads(src: string, names: Set<string>): boolean {
  return pprExprReads(pprMaskNestedHoles(src), names);
}

const pprWrap = (src: string): string => `{#ppr}${src}{/ppr}`;

function pprTransformRange(template: string, start: number, end: number, a: PprAnalysis): { text: string; fallback?: string } {
  if (start >= end) return { text: '' };
  const sub = splitPprNodes(template.slice(start, end));
  let out = '';
  let cursor = start;
  for (const rel of sub) {
    // Every offset a node carries is relative to the sliced text: shift the
    // start/end AND the tag/block boundaries by the slice's origin.
    const node: PprNode = {
      ...rel,
      start: rel.start + start,
      end: rel.end + start,
      ...(rel.tagEnd !== undefined ? { tagEnd: rel.tagEnd + start } : {}),
      ...(rel.closeStart !== undefined ? { closeStart: rel.closeStart + start } : {}),
    };
    if (node.start > cursor) out += template.slice(cursor, node.start);
    const r = pprTransformNode(template, node, a);
    if (r.fallback) return { text: '', fallback: r.fallback };
    out += r.text;
    cursor = node.end;
  }
  if (cursor < end) out += template.slice(cursor, end);
  return { text: out };
}

function pprTransformNode(template: string, node: PprNode, a: PprAnalysis): { text: string; fallback?: string } {
  const raw = template.slice(node.start, node.end);
  if (node.broken) return { text: raw, fallback: 'the template could not be split into blocks safely' };
  if (node.kind === 'comment' || node.kind === 'ppr') return { text: raw };
  if (node.kind === 'raw') {
    if (pprNodeReads(raw, a.names)) return { text: raw, fallback: `a raw <${node.name}> block reads request data` };
    return { text: raw };
  }
  if (node.kind === 'text') {
    return { text: pprNodeReads(raw, a.names) ? pprWrap(raw) : raw };
  }
  if (node.kind === 'block') {
    // A block is a fill-time skip boundary: anything dynamic inside makes the
    // WHOLE block the hole (the fill run never descends a static block).
    if (raw.includes('{#ppr}')) return { text: raw };
    const openEnd = node.tagEnd ?? node.end;
    const closeStart = node.closeStart ?? node.end;
    const own = template.slice(node.start, openEnd);
    if (pprNodeReads(raw, a.names) || pprNodeReads(own, a.names)) return { text: pprWrap(raw) };
    // Recurse for DETECTION only: a dynamic child (a component, a $data read in
    // text) under a static condition still forces the whole block to be a hole.
    const inner = pprTransformRange(template, openEnd, closeStart, a);
    if (inner.fallback) return { text: raw, fallback: inner.fallback };
    if (inner.text.includes('{#ppr}')) return { text: pprWrap(raw) };
    return { text: raw };
  }
  // tag: element or imported component
  if (node.name && a.components.has(node.name)) return { text: pprWrap(raw) };
  const openEnd = node.tagEnd ?? node.end;
  const closeStart = node.closeStart ?? node.end;
  // The element's OWN open tag reading request data is the nearest block for
  // that read; a dynamic child alone is not (the child becomes the hole, the
  // element's static content stays in the shell).
  const own = template.slice(node.start, openEnd);
  if (pprNodeReads(own, a.names)) return { text: pprWrap(raw) };
  const inner = pprTransformRange(template, openEnd, closeStart, a);
  if (inner.fallback) return { text: raw, fallback: inner.fallback };
  return { text: template.slice(node.start, openEnd) + inner.text + template.slice(closeStart, node.end) };
}

/** Does an imported component (transitively) read request-scoped data? */
const __pprDynamicComponents = new Map<string, boolean>();
function pprComponentReadsDynamic(filePath: string, registry: RoseRegistry, seen = new Set<string>()): boolean {
  const hit = __pprDynamicComponents.get(filePath);
  if (hit !== undefined) return hit;
  if (seen.has(filePath) || seen.size > 64) return true;
  seen.add(filePath);
  let source: string;
  try { source = fs.readFileSync(filePath, 'utf-8'); } catch { return true; }
  const parts = splitScriptBlocks(source);
  const script = maskCommentsAndStrings(parts.script);
  if (PPR_READ_RE.test(script)) { __pprDynamicComponents.set(filePath, true); return true; }
  // A template read (getContext() in a span, a $store name) is dynamic too: a
  // component renders synchronously inside its parent's render phase.
  const rest = parts.rest.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  if (pprExprReads(rest, new Set())) { __pprDynamicComponents.set(filePath, true); return true; }
  for (const m of script.matchAll(/import\s+(?:[\s\S]*?from\s*)?['"]([^'"]+\.rose)['"]/g)) {
    const abs = path.resolve(path.dirname(filePath), m[1]);
    const ent = registry.get(abs);
    if (!ent) continue;
    const target = [...registry.entries()].find(([, v]) => v === ent)?.[0];
    if (target && pprComponentReadsDynamic(target, registry, seen)) { __pprDynamicComponents.set(filePath, true); return true; }
  }
  __pprDynamicComponents.set(filePath, false);
  return false;
}

/**
 * The dynamic-name set of a page/component script: `$data` names are always
 * dynamic (their body fetches per render); other declarations are dynamic
 * when their initializer/body reads request data or names an already-dynamic
 * value (fixed point, so a derived value follows its source).
 */
function pprDynamicNames(rawScript: string, decls: Array<{ name: string; kind: string; expr: string }>): Set<string> {
  const masked = maskCommentsAndStrings(rawScript);
  const exprs = new Map<string, string[]>();
  const add = (name: string, body: string) => {
    const list = exprs.get(name) ?? [];
    list.push(body);
    exprs.set(name, list);
  };
  for (const d of decls) add(d.name, d.expr);
  for (const m of masked.matchAll(/(?:^|[;}{\n])[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
    const start = m.index + m[0].length;
    const semi = masked.indexOf(';', start);
    add(m[1], masked.slice(start, semi < 0 ? Math.min(masked.length, start + 2000) : semi));
  }
  for (const m of masked.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const open = masked.indexOf('{', m.index + m[0].length);
    if (open < 0) continue;
    const close = matchBracketMasked(masked, open);
    if (close < 0) continue;
    add(m[1], masked.slice(open, close + 1));
  }
  const names = new Set<string>();
  for (const d of decls) if (d.kind === 'data') names.add(d.name);
  for (let pass = 0; pass <= exprs.size + 1; pass++) {
    let moved = false;
    for (const [name, bodies] of exprs) {
      if (names.has(name)) continue;
      if (bodies.some((body) => PPR_READ_RE.test(body) || [...names].some((n) => new RegExp(`\\b${n}\\b`).test(body)))) {
        names.add(name);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return names;
}

function compileTemplate(
  template: string,
  acc: string,
  closes: string,
  scope: string | null,
  depth: number,
  markers = true,
  comps: Map<string, { index: number; slots: Array<{ name: string; props: string[] }> }> = new Map(),
  islandDepth = 0,
  // `iidBase` is the expression that evaluates to the accumulated instance-id prefix at
  // this template position …
  iidBase = '__iid',
  rowExpr = ''
): string {
  let result = '';
  // The template stays WHOLE and the loop walks a cursor. Every scan takes an absolute
  // `from` and every cached result stays valid until the cursor passes it …
  let src = template;
  let cursor = 0;
  let gen = 0;
  let blockId = 0;

  const islandsMode = /\{#island\b/.test(template);
  const effMarkers = markers && (!islandsMode || islandDepth > 0);

  const nextId = () => `${depth}_${blockId++}`;

  if (depth === 0) result += 'const __snip = {};\n';

  // CD (BUG.md): <svelte:window|body|head> used to pass through as an unknown element - the
  // build stayed green and the handler silently never bound.
  if (depth === 0) {
    const sv = /<svelte:(window|body|head|document)\b[^>]*>/i.exec(template);
    if (sv) {
      const tag = sv[1].toLowerCase();
      throw new RoseError(
        'E-TEMPLATE',
        `rosetack has no <svelte:${tag}> element - window-level events are a modifier on any host element (on:keydown|${tag === 'document' ? 'document' : 'window'}={fn})`,
        { hint: `use on:keydown|${tag === 'document' ? 'document' : 'window'}={fn}. Any element can carry it - the listener is attached to ${tag === 'document' ? 'document' : 'window'} at wire time, so no wrapper element is needed. See GOTCHAS.md: window/document level events.` },
      );
    }
  }

  // One pass renames every {@const} use of this scope to its internal thunk. The loop below
  // then only emits the declaration …
  const scopeConstIds = new Map<string, string>();
  const scopeConsts = scopeConstNames(template, comps);
  // A name declared twice in ONE scope maps to two thunks, and a flat name -> id map cannot
  // tell them apart …
  const uniqueConsts = new Set(scopeConsts).size === scopeConsts.length;
  if (scopeConsts.length > 0 && uniqueConsts) {
    const renames: Record<string, string> = {};
    for (const name of scopeConsts) {
      const internal = `__rvct${constUid++}`;
      scopeConstIds.set(name, internal);
      renames[name] = internal;
    }
    src = callifyTemplateExprs(template, [], renames, { ownScope: true, comps });
  }

  // One look-ahead per construct kind. Each scans the template from the cursor the first
  // time it is asked …
  const ahead = <T extends { index: number }>(find: (from: number) => T | null): () => T | null => {
    let cache: T | null | undefined;
    let cacheGen = -1;
    return () => {
      if (cacheGen !== gen || cache === undefined || (cache !== null && cache.index < cursor)) {
        cache = find(cursor);
        cacheGen = gen;
      }
      return cache;
    };
  };
  const rawRe = /<(style|script|noscript)\b[^>]*>/g;
  let lowerSrc: string | null = null;
  const nextIf = ahead((from) => findBlockFrom(src, 'if', from));
  const nextEach = ahead((from) => findBlockFrom(src, 'each', from));
  const nextBoundary = ahead((from) => findBlockFrom(src, 'boundary', from));
  const nextIsland = ahead((from) => findBlockFrom(src, 'island', from));
  const nextSnippet = ahead((from) => findBlockFrom(src, 'snippet', from));
  const nextPpr = ahead((from) => findBlockFrom(src, 'ppr', from));
  const nextExpr = ahead((from) => firstExprSpanFrom(src, from));
  const nextComp = ahead<{ index: number; tag: CompTag }>((from) => {
    const t = comps.size > 0 ? findCompTagFrom(src, from, comps) : null;
    return t ? { index: t.start, tag: t } : null;
  });
  const nextRaw = ahead((from) => {
    rawRe.lastIndex = from;
    const m = rawRe.exec(src);
    return m ? { index: m.index, tag: m[0], name: m[1].toLowerCase() } : null;
  });
  const nextNote = ahead((from) => {
    const at = src.indexOf('<!--', from);
    if (at < 0) return null;
    const close = src.indexOf('-->', at + 4);
    return { index: at, end: close < 0 ? src.length : close + 3 };
  });

  while (cursor < src.length) {
    const ifMatch = nextIf();
    const eachMatch = nextEach();
    const boundaryMatch = nextBoundary();
    const firstExpr = nextExpr();
    const exprMatch = firstExpr
      ? Object.assign([src.slice(firstExpr.index, firstExpr.end + 1), firstExpr.expr], { index: firstExpr.index }) as unknown as RegExpExecArray
      : null;
    const compTag = nextComp()?.tag ?? null;
    const islandMatch = nextIsland();
    const snippetMatch = nextSnippet();
    const pprMatch = nextPpr();

    const candidates: Array<{ type: string; match: RegExpExecArray; index: number; tag?: CompTag }> = [];
    if (ifMatch?.index !== undefined) candidates.push({ type: 'if', match: ifMatch, index: ifMatch.index });
    if (eachMatch?.index !== undefined) candidates.push({ type: 'each', match: eachMatch, index: eachMatch.index });
    if (boundaryMatch?.index !== undefined) candidates.push({ type: 'boundary', match: boundaryMatch, index: boundaryMatch.index });
    if (pprMatch?.index !== undefined) candidates.push({ type: 'ppr', match: pprMatch, index: pprMatch.index });
    if (islandMatch?.index !== undefined) candidates.push({ type: 'island', match: islandMatch, index: islandMatch.index });
    if (snippetMatch?.index !== undefined) candidates.push({ type: 'snippet', match: snippetMatch, index: snippetMatch.index });
    if (exprMatch?.index !== undefined) candidates.push({ type: 'expr', match: exprMatch, index: exprMatch.index });
    if (compTag) candidates.push({ type: 'comp', match: exprMatch!, index: compTag.start, tag: compTag });
    const earliest = candidates.length > 0
      ? candidates.reduce((a, b) => (a.index <= b.index ? a : b))
      : null;

    const rawHit = nextRaw();
    if (rawHit && earliest && rawHit.index < earliest.index) {
      // One lowercase copy per level, only when a raw block actually exists: the close-tag
      // search is case-insensitive by construction (HTML) and re-lowering the whole …
      if (lowerSrc === null) lowerSrc = src.toLowerCase();
      const closeAt = lowerSrc.indexOf(`</${rawHit.name}`, rawHit.index + rawHit.tag.length);
      const gt = closeAt < 0 ? -1 : src.indexOf('>', closeAt);
      const end = gt < 0 ? src.length : gt + 1;
      result += emitChunk(src.slice(cursor, rawHit.index), acc, closes, scope);
      result += emitOpenTag(rawHit.tag, acc, closes, scope);
      result += emitChunk(src.slice(rawHit.index + rawHit.tag.length, end), acc, closes, scope);
      cursor = end;
      continue;
    }

    const note = nextNote();
    if (note && (!earliest || note.index < earliest.index)) {
      result += emitChunk(src.slice(cursor, note.end), acc, closes, scope);
      cursor = note.end;
      continue;
    }

    if (!earliest) {
      result += emitChunk(src.slice(cursor), acc, closes, scope);
      break;
    }

    if (earliest.type === 'if') {
      const [, cond, content] = earliest.match;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      const call = autoCall(cond);
      const id = nextId();
      const innerScope = scope ?? '__s';
      const inner = compileTemplate(content.trim(), 'h', '__c', innerScope, depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr);
      result += `const __b${id} = (__s, __c) => { let h = ''; ${inner} return h; };\n`;
      if (effMarkers) {
        result += `${acc} += ifMark(${closes}, () => (${call}), __b${id}${scope ? `, ${scope}` : ''});\n`;
      } else {
        result += `${acc} += (${call}) ? __b${id}(${scope ?? 'undefined'}, []) : '';\n`;
      }
      cursor = earliest.index + earliest.match[0].length;
    } else if (earliest.type === 'each') {
      const [, items, item, index, key, content] = earliest.match;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      const call = autoCall(items);
      const id = nextId();
      // A UNIQUE scope per each: reusing __s at depth 2+ shadowed the outer item …
      const itemScope = scope ? `__s${id}` : '__s';
      const indexScope = index ? `__i${id}` : '__i';
      const isDestructure = /^[{[]/.test(item);
      const itemRe = isDestructure ? null : new RegExp(`\\b${item}\\b`, 'g');
      const indexRe = index ? new RegExp(`\\b${index}\\b`, 'g') : null;
      let scoped = '';
      let lastSpan = 0;
      for (const s of templateExprSpans(content.trim())) {
        // The rename must skip string literals: an item named `tab` used to rewrite the
        // class "doc-tab" into "doc-__s", killing every rule that matched it.
        let expr = itemRe ? renameOutsideStrings(s.expr, itemRe, itemScope) : s.expr;
        if (indexRe) expr = renameOutsideStrings(expr, indexRe, indexScope);
        scoped += content.trim().slice(lastSpan, s.start) + '{' + expr + '}';
        lastSpan = s.end + 1;
      }
      scoped += content.trim().slice(lastSpan);
      // a component instance inside an {#each} row binds its state to the row's identity,
      // so removing a middle row never shifts another row's state onto it.
      const innerRow = key
        ? (() => {
            let k = key.trim();
            if (itemRe) k = renameOutsideStrings(k, itemRe, itemScope);
            if (indexRe) k = renameOutsideStrings(k, indexRe, indexScope);
            return k;
          })()
        : indexScope;
      const innerRowExpr = `${rowExpr ? `(${rowExpr}) + "/" + ` : ''}String(${innerRow})`;
      const inner = compileTemplate(scoped, 'h', '__c', itemScope, depth + 1, effMarkers, comps, islandDepth, iidBase, innerRowExpr);
      const body = isDestructure ? `const ${item} = ${itemScope}; ${inner}` : inner;
      let keyFn = '';
      if (key) {
        if (isDestructure) {
          throw new RoseError(
            'E-TEMPLATE',
            `${sourceFilePath}: a keyed {#each} keys on a named item's property - write {#each xs as x (x.id)}, not a destructuring pattern`,
            { file: sourceFilePath, hint: 'name the item first, then key on one of its properties' },
          );
        }
        let k = key.trim();
        if (itemRe) k = renameOutsideStrings(k, itemRe, itemScope);
        if (indexRe) k = renameOutsideStrings(k, indexRe, indexScope);
        keyFn = `, (${itemScope}, ${indexScope}) => (${k})`;
      }
      // `__i` is ALWAYS declared: a component call site inside the body reads it as the
      // row's identity even when the user never named an index variable.
      result += `const __b${id} = (${itemScope}, __c, ${indexScope}) => { let h = ''; ${body} return h; };\n`;
      if (effMarkers) {
        result += `${acc} += eachMark(${closes}, () => (${call}), __b${id}${keyFn});\n`;
      } else {
        // No markers: the surrounding content of an islands page compiles to plain
        // concatenation - the each renders once per pass with no patching machinery.
        const param = isDestructure ? itemScope : item;
        result += `${acc} += (${call}).map((${param}, ${indexScope}) => __b${id}(${param}, [], ${indexScope})).join('');\n`;
      }
      cursor = earliest.index + earliest.match[0].length;
    } else if (earliest.type === 'boundary') {
      const [, fbAttr, content] = earliest.match;
      let fallbackSrc = '';
      if (fbAttr) {
        const fbM = /__fb="([A-Za-z0-9+/=]*)"/.exec(fbAttr);
        if (fbM) fallbackSrc = Buffer.from(fbM[1], 'base64').toString('utf-8');
      }
      const custom = content;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      const id = nextId();
      const catchesAction = /\$action:|<form[\s>]/.test(custom);
      const inner = compileTemplate(custom.trim(), 'h', closes, scope, depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr);
      result += `const __b${id} = (__c) => { let h = ''; ${inner} return h; };\n`;
      let fbBlock = '';
      if (fallbackSrc.trim()) {
        const fbInner = compileTemplate(fallbackSrc.trim(), 'h', closes, scope, depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr);
        fbBlock = `const __bf${id} = (__c) => { let h = ''; ${fbInner} return h; };\n`;
      }
      result += fbBlock;
      result += `let __bd${id} = '';\n`;
      result += catchesAction
        ? `try { $actionErrorOrThrow(); __bd${id} = __b${id}(${closes}); } catch (e) { $setBoundaryError(e); __bd${id} = ${fbBlock ? `__bf${id}(${closes})` : '$boundaryFallback(e)'}; }\n`
        : `try { __bd${id} = __b${id}(${closes}); } catch (e) { $setBoundaryError(e); __bd${id} = ${fbBlock ? `__bf${id}(${closes})` : JSON.stringify(BOUNDARY_FALLBACK)}; }\n`;
      result += `${acc} += __bd${id};\n`;
      cursor = earliest.index + earliest.match[0].length;
    } else if (earliest.type === 'ppr') {
      // {#ppr}...{/ppr}: an explicit dynamic hole for a `ppr = true` page. The
      // body compiles into a closure with its OWN closes array, so the hole's
      // internal marker indices never join the outer sequence - the shell bake
      // emits a marker PAIR here (placeholder between), and pprHole() at
      // runtime decides: empty pair for the bake, the rendered body for a
      // request, an adoptable if-marker pair on the client.
      const [, , content] = earliest.match;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      const id = nextId();
      const inner = compileTemplate(content.trim(), 'h', '__c', scope, depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr);
      result += `const __ph${id} = (__c) => { let h = ''; ${inner} return h; };\n`;
      result += `${acc} += pprHole(${closes}, __ph${id});\n`;
      cursor = earliest.index + earliest.match[0].length;
    } else if (earliest.type === 'snippet') {
      const [, name, params, content] = earliest.match;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      nextId();
      const paramList = params ? params.split(',').map(p => p.trim()).filter(Boolean).join(',') : '';
      const inner = compileTemplate(content.trim(), 'h', '__c', '__s', depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr);
      result += `__snip.${name} = (__s, __c${paramList ? ',' + paramList : ''}) => { let h = ''; ${inner} return h; };\n`;
      cursor = earliest.index + earliest.match[0].length;
    } else if (earliest.type === 'comp') {
      const tag = earliest.tag!;
      if (tag.start > cursor) result += emitChunk(src.slice(cursor, tag.start), acc, closes, scope);
      const entry = comps.get(tag.name)!;
      const id = nextId();
      let childrenSrc = '';
      if (tag.selfClosing) {
        cursor = tag.end;
      } else {
        const closeIdx = findClose(src, tag.end, tag.name);
        if (closeIdx < 0) throw new RoseError('E-TEMPLATE', `unclosed <${tag.name}> - every component tag needs its matching close tag`, { hint: `add the matching </${tag.name}> (or close the tag with /> when it takes no children)` });
        childrenSrc = src.slice(tag.end, closeIdx);
        cursor = closeIdx + tag.name.length + 3;
      }
      const { def, named } = splitSlots(childrenSrc);
      const hasChildren = def.trim().length > 0;
      if (hasChildren) {
        result += `const __ch${id} = (__s, __c) => { let h = ''; ${compileTemplate(def, 'h', '__c', scope, depth + 1, effMarkers, comps, islandDepth, iidBase, rowExpr)} return h; };\n`;
      }
      const slotFns = named.map(([nm, src]) => {
        const decl = entry.slots.find((s) => s.name === nm);
        let content = src;
        for (const p of decl?.props ?? []) {
          const pRe = new RegExp(`\\b${p}\\b`, 'g');
          let out = '';
          let lastSpan = 0;
          for (const s of templateExprSpans(content)) {
            out += content.slice(lastSpan, s.start) + '{' + renameOutsideStrings(s.expr, pRe, `__s.${p}`) + '}';
            lastSpan = s.end + 1;
          }
          content = out + content.slice(lastSpan);
        }
        // the child may invoke a named slot once per row of its own {#each}. The closure
        // takes a third parameter - the suffix the CHILD's context contributes …
        const slotIidBase = `(${iidBase}${rowExpr ? ` + "/" + (${rowExpr})` : ''} + (__si || ''))`;
        return `${JSON.stringify(nm)}: (__s, __c, __si) => { let h = ''; ${compileTemplate(content, 'h', '__c', scope, depth + 1, effMarkers, comps, islandDepth, slotIidBase, '')} return h; }`;
      });
      const propsObj = parseCompAttrs(tag.attrs)
        .filter((a) => a.name !== 'slot')
        .map((a) => {
          if (a.kind === 'spread') return `...(${a.value})`;
          const key = a.name.startsWith('on:') ? `on${capitalize(a.name.slice(3))}` : a.name;
          const val = a.kind === 'expr' ? `(${a.value})` : a.kind === 'str' ? JSON.stringify(a.value) : 'true';
          return `${JSON.stringify(key)}: ${val}`;
        })
        .join(', ');
      const childrenArg = hasChildren ? `__ch${id}(${scope ?? 'undefined'}, ${closes})` : `''`;
      // the instance id is structural - the call site's template offset plus the enclosing
      // row identity - so server and client mint the SAME sequence for the same document …
      const iidExpr = `(${iidBase} + ${JSON.stringify('/c' + tag.start)}${rowExpr ? ` + (${rowExpr})` : ''})`;
      result += `${acc} += ${tag.name}(${closes}, ${childrenArg}, { ${propsObj} }, { ${slotFns.join(', ')} }, ${iidExpr});\n`;
    } else if (earliest.type === 'island') {
      const [, name, mode, media, fallback, propsExpr, content] = earliest.match;
      const before = src.slice(cursor, earliest.index);
      if (before) result += emitChunk(before, acc, closes, scope);
      if (mode === 'only') {
        // client:only - the SSR document carries the wrapper, the noscript
        // fallback and nothing else; the body is a closure the client mounts.
        const id = nextId();
        const inner = compileTemplate(content.trim(), 'h', '__c', '__s', depth + 1, markers, comps, islandDepth + 1, iidBase, rowExpr);
        result += `const __ib${id} = (__c, __s) => { let h = ''; ${inner} return h; };\n`;
        result += `${acc} += onlyIsland(${closes}, ${JSON.stringify(name || '')}, __ib${id}, ${scope ?? 'undefined'}, ${JSON.stringify(fallback)});\n`;
      } else if (mode === 'server') {
        // SERVER island: the body is a server-only fragment whose content is
        // buffered or streamed by the host. The body compiles to its own close
        // list (markers are local to the island), so the client can adopt the
        // server's DOM and re-mint the SAME closures for wire().
        if (propsExpr && /=>|\bfunction\b|\bnew\s+[A-Za-z_$]|\bundefined\b|\bSymbol\s*\(|\bBigInt\s*\(|\bNaN\b|\bInfinity\b/.test(propsExpr)) {
          throw new RoseError(
            'E-TEMPLATE',
            `{#island ... props={${propsExpr}}} is not JSON data`,
            { file: sourceFilePath, hint: 'a server island\'s props are serialized to the document: use plain data (strings, numbers, booleans, arrays, plain objects) - pass functions or class instances as normal island props instead' },
          );
        }
        const id = nextId();
        const key = `${sourceScopeKey}/${id}`;
        // The island body declares its OWN two params (never `__s`, which is the
        // enclosing block's scope variable - an island inside an {#each} closes
        // over the row and a same-named param would shadow it).
        const inner = compileTemplate(content.trim(), 'h', '__ic', scope, depth + 1, markers, comps, islandDepth + 1, iidBase, rowExpr);
        result += `const __ib${id} = (__ic, __ip) => { let h = ''; ${inner} return { html: h, closes: __ic }; };\n`;
        result += `${acc} += serverIsland(${JSON.stringify(name || '')}, ${JSON.stringify(fallback)}, () => (${propsExpr || 'null'}), ${JSON.stringify(key)}, __ib${id});\n`;
      } else {
        const hydrateAttr = mode === 'visible' || mode === 'idle'
          ? ` data-rv-island-hydrate="${mode}"`
          : mode === 'media'
            ? ` data-rv-island-hydrate="media" data-rv-island-media="${media}"`
            : '';
        result += `${acc} += ${JSON.stringify(`<div data-rv-island="${name || ''}"${hydrateAttr}>`)};\n`;
        const inner = compileTemplate(content.trim(), 'h', '__c', scope, depth + 1, markers, comps, islandDepth + 1, iidBase, rowExpr);
        result += inner;
        result += `${acc} += '</div>';\n`;
      }
      cursor = earliest.index + earliest.match[0].length;
    } else {
      const [, expr] = earliest.match;
      const trimmed = expr.trim();
      const before = src.slice(cursor, earliest.index);
      const constMatch = /^@const\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(trimmed);
      if (constMatch) {
        if (before) result += emitChunk(before, acc, closes, scope);
        const constName = constMatch[1];
        const rest = src.slice(earliest.index + earliest.match[0].length);
        // A const compiles to a THUNK, exactly like $derived: its expression may read
        // signals …
        let internal = scopeConstIds.get(constName);
        // The declaration is consumed either way. In the normal path the upfront pass
        // already renamed every use, so the plain rest is what is left …
        cursor = earliest.index + earliest.match[0].length;
        if (internal === undefined) {
          // Guard for a construct the expanders left in place that the pre-scan counts as a
          // block boundary: fall back to the old per-declaration pass so such a template …
          internal = `__rvct${constUid++}`;
          src = callifyTemplateExprs(rest, [], { [constName]: internal });
          cursor = 0;
          gen++;
        }
        const decl = `const ${internal} = () => (${constMatch[2].trim()});\n`;
        if (hoistTopLevelConsts && depth === 0) {
          // Hoisted to the render() scope: the handlers registry lives there, so an
          // on:click={— expression can call this thunk.
          if (hoistedConstNames.has(constName)) {
            hoistedConstDup = constName;
          } else {
            hoistedConstNames.add(constName);
          }
          hoistedConstCode += decl;
          hoistedConstRenames[constName] = internal;
        } else {
          result += decl;
        }
        continue;
      }
      if (trimmed === '__slot__') {
        if (before) result += emitChunk(before, acc, closes, scope);
        result += compileSlot(acc);
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      const slotDefault = /^__slotDefault\(("(?:[^"\\]|\\.)*")\)$/.exec(trimmed);
      if (slotDefault) {
        if (before) result += emitChunk(before, acc, closes, scope);
        result += `${acc} += __slotDefault(children, ${slotDefault[1]});\n`;
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      const slotCall = /^__slot\((['"])(\w+)\1, \[([\s\S]*?)\](?:,\s*("(?:[^"\\]|\\.)*"))?\)$/.exec(trimmed);
      if (slotCall) {
        if (before) result += emitChunk(before, acc, closes, scope);
        const fb = slotCall[4] ? `, ${slotCall[4]}` : '';
        // the child's render context rides along as the last argument - the parent's slot
        // closure appends it to its own instance-id base …
        const slotSuffix = `(__iid + ${JSON.stringify('/s' + earliest.index)}${rowExpr ? ` + "/" + (${rowExpr})` : ''})`;
        result += `${acc} += __slotBlock(${closes}, __sl, ${JSON.stringify(slotCall[2])}, [${slotCall[3]}]${fb}, ${slotSuffix});\n`;
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      const rawMatch = /^@html\s+([\s\S]+)$/.exec(trimmed);
      if (rawMatch) {
        if (before) result += emitChunk(before, acc, closes, scope);
        const expr = rawMatch[1].trim();
        if (!effMarkers) {
          result += `${acc} += String(${expr} ?? '');\n`;
        } else {
          const fn = scope ? `(${scope}) => (${expr})` : `() => (${expr})`;
          result += `${acc} += rawMark(${closes}, ${fn}${scope ? `, ${scope}` : ''});\n`;
        }
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      // F19: {@debug a, b} - the devtool that costs nothing to leave in the source: it logs the named values under one tag.
      const dbgMatch = /^@debug\b([\s\S]*)$/.exec(trimmed);
      if (dbgMatch) {
        if (before) result += emitChunk(before, acc, closes, scope);
        const names = dbgMatch[1].trim().replace(/,$/, '');
        // An array, not an object: `{ a, b }` is object shorthand, and the
        // signal rewrite turns a bare read into `a()` - which in key position
        // becomes a METHOD shorthand `{ a() }`, a syntax error. In array
        // position each name is a plain value, so `a` correctly becomes `a()`.
        result += names
          ? `console.log('[rosetack:debug]', [${names}]);\n`
          : `console.log('[rosetack:debug]'); debugger;\n`;
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      const renderMatch = /^@render\s+([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)\s*$/.exec(trimmed);
      if (renderMatch) {
        const ahead = new RegExp(`\\{#snippet\\s+${renderMatch[1]}\\b`).test(src.slice(earliest.index + earliest.match[0].length));
        if (ahead) {
          throw new RoseError(
            'E-TEMPLATE',
            `${sourceFilePath}: {@render ${renderMatch[1]}} runs before its {#snippet ${renderMatch[1]}} is defined`,
            { file: sourceFilePath, hint: 'move the {#snippet} definition above the {@render} call - definitions register as the statement stream reaches them' },
          );
        }
        if (before) result += emitChunk(before, acc, closes, scope);
        const renderArgs = renderMatch[2].trim();
        result += `${acc} += ((__snip && __snip.${renderMatch[1]}) ? __snip.${renderMatch[1]}(${scope ?? 'null'}, ${closes}${renderArgs ? ', ' + renderArgs : ''}) : '');\n`;
        cursor = earliest.index + earliest.match[0].length;
        continue;
      }
      // `<input value={x}>` - the expression is an ATTRIBUTE value, so the text before it
      // ends with `name=`.
      const attrMatch = openTagAt(src, earliest.index) ? (/([\w-]+)=\s*$/.exec(before) ?? null) : null;
      // `{...props}` on an HTML element: the attribute names are unknown at
      // compile time, so no marker can hydrate them. Components accept it.
      if (!attrMatch && openTagAt(src, earliest.index) && trimmed.startsWith('...')) {
        throw new RoseError('E-TEMPLATE', `${sourceFilePath}: spread attributes ({...props}) are not supported on HTML elements`, {
          file: sourceFilePath,
          hint: 'list the attributes (<div id={p.id} class={p.cls}>), or pass the object to a component: <Card {...props} />',
        });
      }
      if (attrMatch) {
        const lit = before.slice(0, before.length - attrMatch[0].length);
        if (lit) result += emitChunk(lit, acc, closes, scope);
        result += emitAttr(attrMatch[1], trimmed, acc, closes, scope, effMarkers);
      } else {
        if (before) result += emitChunk(before, acc, closes, scope);
        const after = src.slice(earliest.index + earliest.match[0].length);
        // An interpolation INSIDE a quoted attribute value (`style="... {x} ..."`) is not a
        // text node: emitting it as one wraps the value in text markers …
        const insideQuotedAttr = /=[\"'][^\"']*$/.test(before);
        if (insideQuotedAttr) {
          result += `${acc} += esc(${trimmed});
`;
        } else {
          const pair = after.length > 0 && !/^<[a-zA-Z/!]/.test(after) && !after.startsWith('{');
          result += emitText(trimmed, acc, closes, scope, effMarkers, pair);
        }
      }
      cursor = earliest.index + earliest.match[0].length;
    }
  }

  // An attribute written as `attr="..."` around an interpolation compiles to `acc += "
  // attr=";` followed by a textMark() call …
  result = result.replace(
    /\+= "\s*([a-zA-Z][\w-]*)=";\r?\n\s*\w+\s*\+=\s*textMark\((\w+), (.+?), 1, ([^;]+?)\);/g,
    (_m, name, closes, fn, arg) => `+= attrMark(${closes}, ${fn}, '${name}', ${arg});`,
  );
  return result;
}

/** One component tag found in a template . */
interface CompTag {
  start: number;
  end: number;
  name: string;
  attrs: string;
  selfClosing: boolean;
}

/**
 */
function scanTagEnd(src: string, start: number): number {
  let j = start + 1;
  let quote = '';
  let brace = 0;
  while (j < src.length) {
    const c = src[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{') brace++;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (c === '>' && brace === 0) return j + 1;
    j++;
  }
  return -1;
}

/** The earliest open tag whose name is an imported component . */
function findCompTagFrom(src: string, from: number, comps: Map<string, unknown>): CompTag | null {
  let i = from;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) return null;
    const nm = /^<([a-zA-Z][\w-]*)/.exec(src.slice(lt, lt + 64));
    if (nm && comps.has(nm[1])) {
      const end = scanTagEnd(src, lt);
      if (end > 0) {
        const raw = src.slice(lt, end);
        const selfClosing = /\/>$/.test(raw);
        return { start: lt, end, name: nm[1], attrs: raw.slice(1 + nm[1].length, selfClosing ? -2 : -1), selfClosing };
      }
    }
    i = lt + 1;
  }
  return null;
}

function findCompTag(src: string, comps: Map<string, unknown>): CompTag | null {
  return findCompTagFrom(src, 0, comps);
}

function findClose(src: string, from: number, name: string): number {
  const re = new RegExp(`<(/?)${name}(?=[\\s/>])`, 'g');
  re.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const end = scanTagEnd(src, m.index);
    if (end < 0) return -1;
    if (m[1] === '/') {
      depth--;
      if (depth === 0) return m.index;
    } else if (!/\/>$/.test(src.slice(m.index, end))) depth++;
  }
  return -1;
}

interface CompAttr { name: string; kind: 'expr' | 'str' | 'bool' | 'spread'; value: string }

/** Parse a component tag's attributes into prop={expr} / prop="lit" / bool. */
function parseCompAttrs(attrs: string): CompAttr[] {
  const out: CompAttr[] = [];
  let i = 0;
  while (i < attrs.length) {
    const spread = /^\s*\{\.\.\.([^}]*)\}/.exec(attrs.slice(i));
    if (spread) {
      out.push({ name: '...', kind: 'spread', value: spread[1].trim() });
      i += spread[0].length;
      continue;
    }
    const nm = /^\s*([\w:.-]+)/.exec(attrs.slice(i));
    if (!nm) break;
    i += nm[0].length;
    const eq = /^\s*=\s*/.exec(attrs.slice(i));
    if (!eq) {
      out.push({ name: nm[1], kind: 'bool', value: '' });
      continue;
    }
    i += eq[0].length;
    const ch = attrs[i];
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      while (j < attrs.length && depth > 0) {
        if (attrs[j] === '{') depth++;
        else if (attrs[j] === '}') depth--;
        j++;
      }
      out.push({ name: nm[1], kind: 'expr', value: attrs.slice(i + 1, j - 1).trim() });
      i = j;
    } else if (ch === '"' || ch === "'") {
      const j = attrs.indexOf(ch, i + 1);
      out.push({ name: nm[1], kind: 'str', value: attrs.slice(i + 1, j < 0 ? attrs.length : j) });
      i = j < 0 ? attrs.length : j + 1;
    } else break;
  }
  return out;
}

/**
 * Reject a slot= that hides inside a named slot's content. The child only
 * would silently drop the inner one - say it at build time instead. The walk
 * is quote-aware (scanTagEnd), so an attribute value containing '>' cannot
 * fake a tag.
 */
function rejectNestedSlot(src: string, outer: string): void {
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) return;
    const nm = /^<(\/?)([a-zA-Z][\w-]*)/.exec(src.slice(lt, lt + 64));
    if (!nm) { i = lt + 1; continue; }
    const end = scanTagEnd(src, lt);
    if (end < 0) return;
    const hit = /\bslot\s*=\s*["'](\w+)["']/.exec(src.slice(lt, end));
    if (hit && nm[1] !== '/') {
      throw new RoseError('E-TEMPLATE', `slot="${hit[1]}" on <${nm[2]}> is nested inside slot="${outer}" - a slot must be a direct child of the component`, { hint: 'move the inner <slot> out of the outer one - a slot is a direct child of the component tag, never nested in another slot' });
    }
    i = end;
  }
}

/**
 * Split a component's children into the default slot and the named slots
 * element out of another element, or out of an {#if}/{#each} block, would
 * break the template around it - so that is a build error, not a silent
 * mis-render.
 */
function splitSlots(src: string): { def: string; named: Array<[string, string]> } {
  let def = '';
  const named = new Map<string, string>();
  let i = 0;
  let elemDepth = 0;
  let blockDepth = 0;
  const blockStack: Array<{ header: string; type: string }> = [];
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const ob = src.indexOf('{#', i);
    const cb = src.indexOf('{/', i);
    const cands = [lt, ob, cb].filter((x) => x >= 0);
    if (cands.length === 0) {
      def += src.slice(i);
      break;
    }
    const next = Math.min(...cands);
    if (next > i) def += src.slice(i, next);
    if (next === ob || next === cb) {
      const close = src.indexOf('}', next);
      const token = src.slice(next, close < 0 ? src.length : close + 1);
      if (next === ob) {
        const m = /^\{#(\w+)/.exec(token);
        blockStack.push({ header: token, type: m ? m[1] : '' });
        blockDepth++;
      } else {
        blockDepth = Math.max(0, blockDepth - 1);
        if (blockStack.length) blockStack.pop();
      }
      def += token;
      i = next + token.length;
      continue;
    }
    const nm = /^<(\/?)([a-zA-Z][\w-]*)/.exec(src.slice(next, next + 64));
    if (!nm) {
      def += '<';
      i = next + 1;
      continue;
    }
    const end = scanTagEnd(src, next);
    if (end < 0) {
      def += src.slice(next);
      break;
    }
    const tagText = src.slice(next, end);
    const selfClosing = /\/>$/.test(tagText);
    const isVoid = VOID_TAGS.has(nm[2].toLowerCase());
    if (nm[1] === '/') {
      elemDepth = Math.max(0, elemDepth - 1);
      def += tagText;
      i = end;
      continue;
    }
    if (!selfClosing && !isVoid) elemDepth++;
    const slotName = /\bslot\s*=\s*["'](\w+)["']/.exec(tagText)?.[1];
    if (slotName && elemDepth === 1 && blockDepth === 0) {
      if (selfClosing || isVoid) {
        named.set(slotName, (named.get(slotName) ?? '') + tagText.replace(/\s*slot\s*=\s*["']\w+["']/, ''));
      } else {
        const closeIdx = findClose(src, end, nm[2]);
        if (closeIdx < 0) throw new RoseError('E-TEMPLATE', `unclosed <${nm[2]}> inside slot="${slotName}"`, { hint: `add the matching </${nm[2]}>` });
        const tail = `</${nm[2]}>`;
        const inner = src.slice(end, closeIdx);
        rejectNestedSlot(inner, slotName);
        named.set(slotName, (named.get(slotName) ?? '') + tagText.replace(/\s*slot\s*=\s*["']\w+["']/, '') + inner + tail);
        elemDepth = Math.max(0, elemDepth - 1);
        i = closeIdx + tail.length;
        continue;
      }
      i = end;
      continue;
    }
    if (slotName && blockDepth > 0) {
      const stripped = tagText.replace(/\s*slot\s*=\s*["']\w+["']/, '');
      let lifted = '';
      for (const b of blockStack) lifted += b.header;
      lifted += stripped;
      if (selfClosing || isVoid) {
        for (let k = blockStack.length - 1; k >= 0; k--) lifted += `{/${blockStack[k].type}}`;
        named.set(slotName, (named.get(slotName) ?? '') + lifted);
        i = end;
        continue;
      }
      const closeIdx = findClose(src, end, nm[2]);
      if (closeIdx < 0) throw new RoseError('E-TEMPLATE', `unclosed <${nm[2]}> inside slot="${slotName}"`, { hint: `add the matching </${nm[2]}>` });
      const tail = `</${nm[2]}>`;
      lifted += src.slice(end, closeIdx) + tail;
      for (let k = blockStack.length - 1; k >= 0; k--) lifted += `{/${blockStack[k].type}}`;
      named.set(slotName, (named.get(slotName) ?? '') + lifted);
      elemDepth = Math.max(0, elemDepth - 1);
      i = closeIdx + tail.length;
      continue;
    }
    if (slotName) {
      throw new RoseError('E-TEMPLATE', `slot="${slotName}" on <${nm[2]}> must be a direct child of the component, or wrapped only by an {#if}/{#each}/{#boundary} block - it is nested inside another element`, {
        hint: 'place the element with slot="..." directly inside the component tag, or inside a single {#if}/{#each} block - wrapping it in another element is not yet supported',
      });
    }
    def += tagText;
    i = end;
  }
  return { def, named: [...named.entries()] };
}

/**
 * Is the position `at` inside an OPEN TAG's interior (so a `{expr}` there is an
 * attribute value)?
 *
 * The test that matters is not "does the text before it end with `name=`" -
 * plain body text like `total={n()}` and `x= {n()}` ends that way too, and
 * reading those as attributes drops the visible text and emits a stray
 * attribute in its place. It also cannot look only at the text since the last
 * span, because `<a href={x} title={y}>` has a second span whose preceding text
 * is just ` title=` with no `<a` in it. So: scan backwards from `at` for the
 * last `<` that starts a tag, and check that no `>` follows it.
 */
function openTagAt(src: string, at: number): boolean {
  const before = src.slice(0, at);
  const lt = before.lastIndexOf('<');
  if (lt < 0) return false;
  // `<` must begin a tag name (not `</`, `<!--`, or a stray less-than).
  if (!/^<[a-zA-Z]/.test(src.slice(lt))) return false;
  // A `>` that belongs to a template expression (an arrow `=>`, a comparison, a `>` inside
  // a quoted attr value) does NOT close the tag.
  let j = lt + 1;
  let quote = '';
  let brace = 0;
  while (j < at) {
    const c = src[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{') brace++;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (c === '>' && brace === 0) return false;
    j++;
  }
  return true;
}

/** Emit a static chunk (attributes are handled by the expr branch). */
function emitChunk(text: string, acc: string, closes: string, scope: string | null): string {
  if (!text) return '';
  return `${acc} += ${JSON.stringify(text)};\n`;
}

/**
 * The interior of a head raw element (<style>/<script>/<noscript>) with one
 * exception: `{@html expr}` evaluates and splices its value
 * as RAW text (the literal marker used to ship verbatim and the whole
 * stylesheet was silently dropped). Every other brace - CSS rule bodies
 * included - stays literal text; only spans starting `{@html` are scanned.
 */
function emitRawChunk(text: string, acc: string, closes: string, scope: string | null): string {
  if (!text.includes('{@html')) return emitChunk(text, acc, closes, scope);
  let code = '';
  let last = 0;
  let i = text.indexOf('{@html');
  while (i !== -1) {
    const end = scanExprEnd(text, i);
    if (end < 0) break; // unterminated: literal through the end
    const m = /^@html\s+([\s\S]+)$/.exec(text.slice(i + 1, end));
    if (m) {
      const lit = text.slice(last, i);
      if (lit) code += `${acc} += ${JSON.stringify(lit)};\n`;
      code += `${acc} += String(${m[1].trim()} ?? '');\n`;
      last = end + 1;
    }
    i = text.indexOf('{@html', end + 1);
  }
  if (last === 0) return emitChunk(text, acc, closes, scope);
  const tail = text.slice(last);
  if (tail) code += `${acc} += ${JSON.stringify(tail)};\n`;
  return code;
}

/**
 * The interior of a raw element (<script>/<style>/<noscript>) stays raw text,
 * but the OPEN tag is normal template source: a head-level
 * whole attribute value emits as a quoted, escaped attribute; one embedded
 * inside a quoted value splices in escaped text.
 */
function emitOpenTag(openTag: string, acc: string, closes: string, scope: string | null): string {
  // `{...props}` is a component-props feature. On a plain HTML element the
  // attribute names are unknown at compile time, so no marker can be minted for
  // them and the value cannot hydrate - reject it with a real message instead
  // of emitting `esc(...props)`, which is not JavaScript.
  if (/\{\s*\.\.\./.test(openTag)) {
    throw new RoseError('E-TEMPLATE', 'spread attributes ({...props}) are not supported on HTML elements', {
      hint: 'list the attributes (<div id={p.id} class={p.cls}>), or pass the object to a component: <Card {...props} />',
    });
  }
  const spans = templateExprSpans(openTag);
  if (spans.length === 0) return emitChunk(openTag, acc, closes, scope);
  let code = `${acc} += `;
  let last = 0;
  spans.forEach((s, k) => {
    const lit = openTag.slice(last, s.start);
    const fullValue = lit.endsWith('=');
    if (k > 0) code += ' + ';
    code += JSON.stringify(fullValue ? lit + '"' : lit);
    code += ` + esc(${s.expr})`;
    if (fullValue) code += ` + '"'`;
    last = s.end + 1;
  });
  if (last < openTag.length) code += ' + ' + JSON.stringify(openTag.slice(last));
  return code + ';\n';
}

const IMG_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
// 8192 = the Next.js default: a 4-8 KB icon is a round-trip on the wire or +33% base64
// inline, and the round-trip is the worse half on a cold mobile link.
const INLINE_IMG_MAX = 8192;
const INLINE_SVG_MAX = 16384;

import { readImageSize } from "../cli/image-size";
import { scanContentDir, contentTypeDeclarations } from "../cli/content";

/**
 * in public/) become a sorted srcset on the URL-kept <img>. Zero-dependency
 * by design - the variants themselves are plain files, generated by whatever
 * resizer the app prefers (Oboext ships tools/make-variants.mjs). Author-set
 * srcset/sizes always win; no variants means no attribute, byte-identical.
 */
function listImageVariants(publicDir: string, url: string): Array<{ url: string; width: number }> {
  const ext = path.extname(url);
  const base = path.basename(url, ext);
  const dirUrl = url.slice(0, url.length - (base + ext).length);
  let entries: string[];
  try {
    entries = fs.readdirSync(path.join(publicDir, path.dirname(url)));
  } catch {
    return [];
  }
  const re = new RegExp(
    '^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.w(\\d+)' + ext.replace('.', '\\.') + '$',
    'i',
  );
  const out: Array<{ url: string; width: number }> = [];
  for (const e of entries) {
    const m = re.exec(e);
    const width = m ? Number(m[1]) : 0;
    if (width > 0) out.push({ url: `${dirUrl}${base}.w${width}${ext}`, width });
  }
  return out.sort((a, b) => a.width - b.width);
}

const __imgReadCache = new Map<string, { mtime: number; size: number; buffer: Buffer; dims: { width: number; height: number } | null }>();
function cachedImageRead(filePath: string): { buffer: Buffer; dims: { width: number; height: number } | null } | null {
  let st: fs.Stats;
  try { st = fs.statSync(filePath); } catch { return null; }
  const hit = __imgReadCache.get(filePath);
  // size too: an atomic replace can keep the mtime's coarse resolution.
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return { buffer: hit.buffer, dims: hit.dims };
  let buffer: Buffer;
  try { buffer = fs.readFileSync(filePath); } catch { return null; }
  const dims = readImageSize(filePath);
  const entry = { mtime: st.mtimeMs, size: st.size, buffer, dims };
  __imgReadCache.set(filePath, entry);
  return { buffer, dims: entry.dims };
}

function inlineImages(template: string, publicDir: string, images: Required<ImagesConfig> | null, manifest: ImageVariant[] | undefined, opts: { firstScreenEager?: boolean; builtinImg?: boolean } = {}): string {
  // Walk tag ranges from the quote/brace-aware scanner: an attribute like
  // alt="a > b" or on:click={() => go('}')} keeps its tag intact.
  const ranges = scanImageTagRanges(template);
  let out = "";
  let last = 0;
  for (const range of ranges) {
    const tag = template.slice(range.start, range.end);
    out += template.slice(last, range.start) + inlineOne(tag, publicDir, images);
    last = range.end;
  }
  out += template.slice(last);
  // Compile-time image optimization (web target): srcset/sizes from the build
  // manifest, width/height, loading/decoding/fetchpriority. Non-web targets and
  // disabled config keep the tag byte-identical (the <Img> element still lowers).
  if (images && images.enabled) {
    out = rewriteImgTags(out, { publicDir, config: images, manifest, firstScreenEager: opts.firstScreenEager, builtinImg: opts.builtinImg });
  } else if (opts.builtinImg !== false) {
    out = lowerImgTags(out, true);
  }
  return out;
}

/** Resolve a public URL to a file inside publicDir; null when it escapes it. */
function resolvePublicFile(publicDir: string, url: string): string | null {
  return resolveInside(publicDir, url.replace(/^\/public(?=\/)/, "").replace(/^\//, ""));
}

function inlineOne(tag: string, publicDir: string, images: Required<ImagesConfig> | null): string {
  const parsed = parseImgTag(tag);
  if (!parsed || !parsed.valid) return tag;
  const srcAttr = parsed.attrs.find((a) => a.name.toLowerCase() === "src");
  // Only a static root-relative URL names a public file; `{expr}`, a relative
  // path or a remote URL is not ours to read.
  if (!srcAttr || !srcAttr.value || !srcAttr.value.startsWith("/") || srcAttr.value.startsWith("//") ||
    /[{}]/.test(srcAttr.value)) return tag;
  const srcUrl = srcAttr.value;
  // `/../../secret.png` must never resolve (and inline) a file outside public/.
  const filePath = resolvePublicFile(publicDir, srcUrl);
  if (!filePath) return tag;
  const ext = path.extname(srcUrl).toLowerCase();
  const mime = IMG_MIME[ext];
  if (!mime) return tag;
  const rel = srcUrl.replace(/^\/public(?=\/)/, "");
  const read = cachedImageRead(filePath);
  if (!read) return tag;
  const file = read.buffer;
  const authorDims = parsed.attrs.some((a) => /^(width|height)$/i.test(a.name));
  const dims = authorDims ? null : read.dims;
  // The tag may be <Img> (lowered later), so reopen it by its parsed name.
  const withDims = (t: string): string =>
    dims ? t.replace(new RegExp(`^<${parsed.name}\\b`), `<${parsed.name} width="${dims.width}" height="${dims.height}"`) : t;
  const inlineMax = ext === '.svg' ? INLINE_SVG_MAX : (images?.inlineMax ?? INLINE_IMG_MAX);
  if (file.length > inlineMax) {
    const hasSS = parsed.attrs.some((a) => /^(srcset|sizes)$/i.test(a.name));
    const variants = hasSS ? [] : listImageVariants(publicDir, rel);
    if (!variants.length) return withDims(tag);
    const srcset = variants.map((v) => `${v.url} ${v.width}w`).join(', ');
    return withDims(tag.replace(new RegExp(`^<${parsed.name}\\b`), `<${parsed.name} srcset="${srcset}"`));
  }
  const uri = ext === '.svg'
    ? `data:image/svg+xml,${file.toString('utf-8').replace(/%/g, '%25').replace(/#/g, '%23').replace(/\{/g, '%7B').replace(/\}/g, '%7D').replace(/"/g, '%22').replace(/&/g, '%26')}`
    : `data:${mime};base64,${file.toString('base64')}`;
  const replacement = `src="${uri}"`;
  return withDims(tag.slice(0, srcAttr.start) + replacement + tag.slice(srcAttr.end));
}

/**
 * Emit a reactive text marker through the runtime's textMark(): the helper
 * pushes the closure and returns the marker pair around the escaped value.
 * A marker whose value is followed by literal text passes pair, so the wire
 * can bound exactly the value and leave the prose alone.
 */
function emitText(expr: string, acc: string, closes: string, scope: string | null, markers = true, pair = false): string {
  if (!markers) {
    return `${acc} += esc(${expr});\n`;
  }
  const fn = scope ? `(${scope}) => (${expr})` : `() => (${expr})`;
  let extra = pair ? ', 1' : scope ? ', 0' : '';
  if (scope) extra += `, ${scope}`;
  return `${acc} += textMark(${closes}, ${fn}${extra});\n`;
}

/** Emit a reactive attribute through the runtime's attrMark(). */
const BOOLEAN_ATTRS = new Set(['checked', 'disabled', 'readonly', 'required', 'selected', 'multiple', 'autofocus', 'open']);

function emitAttr(attr: string, expr: string, acc: string, closes: string, scope: string | null, markers = true): string {
  if (!markers) {
    return `${acc} += '${attr}="' + esc(${expr}) + '"';\n`;
  }
  const fn = scope ? `(${scope}) => (${expr})` : `() => (${expr})`;
  const arg = scope ? `, ${scope}` : '';
  if (BOOLEAN_ATTRS.has(attr)) {
    return `${acc} += boolAttrMark(${closes}, ${fn}, '${attr}'${arg});\n`;
  }
  return `${acc} += attrMark(${closes}, ${fn}, '${attr}'${arg});\n`;
}

/**
 * <slot /> -> inline the children html. The page rendered first with the same
 * shared closes array, so the top-level wire() pass resolves its markers.
 */
function compileSlot(acc: string): string {
  return `${acc} += String(children);\n`;
}

const RUNTIME_IMPORTS = `import { state, setState, persistState, $data, hasState, isSeeded, markSeeded, esc, refresh, onMount, onCleanup, $effect, $debounce, $throttle, $interval, $timeout, $matchMedia, untrack, getContext, $query, $t, $num, $plural, $slugify, $truncate, $list, __inspect, $date, $rel, bestLocale, localeDir, ensureLocale, loadLocale, handlers, directives, $cookies, $sessionCookie, $setCookie, $clearCookie, $navigate, $sealCookie, $unsealCookie, $seal, $sse, $job, $dispatch, $cron, $isLocal, serializeRequestCookies, $store, $shared, $push, $udp, $tcp, $listen, $websocket, $mqtt, parseLoRaWAN, ActionError, $actionError, $actionErrorOrThrow, $actionPending, $boundaryFallback, $setBoundaryError, $boundaryError, $append, $prepend, $merge, applyStateDeltas, textMark, attrMark, boolAttrMark, ifMark, eachMark, headMark, rawMark, slotBlockMark, onlyIsland, serverIsland, $island, beginServerIslands, pprHole, redirect, notFound, aggregate, loader, encodeSdui, decodeSdui, setPath as __rvsetpath, writeRowField as __rvrow } from './runtime.js';`;
// Server-only cache invalidation helpers: kept out of RUNTIME_IMPORTS so the
// client bundle never carries the tag machinery. Pages, middleware and API
// routes all import them.
const CACHE_RUNTIME_IMPORTS = `import { $cacheTag, takeCacheTags, revalidateTag, revalidatePath } from './runtime.js';`;
/** The data layer is server-only, so it has its own entry (buildDir/data.js)
 *  instead of riding the isomorphic runtime: that keeps $db - and node:sqlite -
 *  out of every client bundle by construction. Imported only when the code
 *  mentions $db/$schema. */
const DATA_RUNTIME_NAMES = ['$db', '$schema'] as const;

function mentionsRuntimeName(code: string, name: string): boolean {
  return new RegExp(`${name.replace(/\$/g, '\\$')}(?![A-Za-z0-9_$])`).test(code);
}

function dataRuntimeImport(code: string, imports = ''): string {
  const wanted = DATA_RUNTIME_NAMES.filter((name) => mentionsRuntimeName(code, name) && !mentionsRuntimeName(imports, name));
  return wanted.length > 0 ? `import { ${wanted.join(', ')} } from './data.js';\n` : '';
}

// BUG.md BF: a page's $state named like one of these makes esbuild alias the import to the
// same short name as the local destructuring …
const RESERVED_RUNTIME_NAMES: ReadonlySet<string> = new Set([
  ...RUNTIME_IMPORTS.replace(/^import\s*\{/, '').replace(/\}\s*from[\s\S]*$/, '').split(',').map((s) => s.trim()).filter(Boolean),
  ...DATA_RUNTIME_NAMES,
]);

const API_RUNTIME_HELPERS = RUNTIME_IMPORTS
  .replace(/^import\s*\{/, '')
  .replace(/\}\s*from[\s\S]*$/, '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * caller's props object, defaulting to the declared value. Emitted at the top
 * of render(), BEFORE the state declarations: a prop may seed one
 */
function propsCode(props: Array<{ name: string; def: string | null }>): string {
  if (props.length === 0) return '';
  return props
    .map((p) => `const ${p.name} = __p.${p.name}${p.def ? ` ?? (${p.def})` : ''};`)
    .join('\n');
}


// A default <slot>fallback</slot> uses __slotDefault even when there is no
// NAMED slot, so the helper is injected on its own rather than only as part of
// SLOT_HELPER (which used to leave it undefined and throw at render).
const SLOT_DEFAULT_HELPER = `const __slotDefault = (children, fallback) => {
  const c = children == null ? '' : String(children);
  if (c.trim()) return c;
  return fallback || '';
};`;
const SLOT_HELPER = `const __slot = (sl, name, pairs) => {
  const fn = sl[name];
  if (typeof fn !== 'function') return null;
  const o = {};
  for (let i = 0; i < pairs.length; i++) o[pairs[i][0]] = pairs[i][1];
  return { o, fn };
};
const __slotBlock = (closes, sl, name, pairs, fallback, suffix) => {
  const hit = __slot(sl, name, pairs);
  if (hit) return slotBlockMark(closes, hit, suffix);
  return fallback || '';
};
const __slotDefault = (children, fallback) => {
  const c = children == null ? '' : String(children);
  if (c.trim()) return c;
  return fallback || '';
};`;

/**
 * the registration helper an inlined {#each}
 * handler evaluates at render time, emitted inside `render()` so it closes
 * over THIS document's `closes` array. The array is shared by every
 * layout/page/component instance of one render and is fresh per document (the
 * adopt-by-index contract runs the same sequence on server and client), so
 * the key is unique per row and per instance, and the attribute value the
 * dispatch reads names the closure BOTH halves registered. Both halves emit
 * it: the SSR module evaluates the expression while building the html too.
 */
/**
 * The raw value of an input event: a number input's number, an empty field's
 * empty string, a checkbox its boolean. The two-way binding on a member path
 * writes it back into the state that owns the path.
 */
const RAW_VALUE_CODE = `
const __rvraw = (e) => {
  const t = e.target;
  const raw = t.type === 'number' || t.type === 'range' ? t.valueAsNumber : t.value;
  return typeof raw === 'number' && Number.isNaN(raw) ? null : raw;
};
`;

// The request fingerprint a compiled $kv memo key appends. The API is a
// server-entry global, so a bundle without it (the client) degrades to empty.
const KV_HELPER_CODE = `
const __rn = () => (globalThis.__rosetackKvApi ? globalThis.__rosetackKvApi.requestDimensions() : '');
`;

const RH_REG_CODE = `
// An inline handler inside {#each} registers HERE, inside the render
// closure - the arrow captures the row's \`__s\` (the item), which module
// scope never had (BUG.md BE). The key is prefix + this document's shared
// closes-array counter: one array per document render, shared by every
// layout/page/component instance, so rows and instances never collide and
// the FIRST render's sequence matches the server's (adopt-by-index contract)
// - which is the key wire()'s direct listener captures at bind time. A
// closure mints once and re-evaluations (wire's attribute pass) reuse the
// minted key, so nothing re-mints and the registry does not grow per pass.
const __rhreg = (prefix, fn) => {
  if (typeof fn === 'function' && fn.__rhk) return fn.__rhk;
  const n = (closes.__rhn = (closes.__rhn || 0) + 1) - 1;
  const k = prefix + n;
  handlers[k] = fn;
  if (typeof fn === 'function') fn.__rhk = k;
  return k;
};
`;

function generateSSR(script: string, templateFn: string, stateDeclsCode: string, exports = '', headFn = '', props: Array<{ name: string; def: string | null }> = [], namedSlots = false, imports = '', isComponent = false, guard = '', hasActions = false, dataDeclsCode = '', hoistedConsts = '', inlineEach = false, bindPath = false, cacheTagCode = ''): string {
  // The head block renders to a clean html string (no markers) and is wrapped in an h marker pair: renderPage extracts it for <head> injection.
  const headCode = headFn
    ? `
const __head = () => { let __hd = ''; ${headFn} return __hd; };
__html += headMark(closes, __head);`
    : '';
  // An inlined handler body may write state ($setState('k', v)); the
  // expression evaluates on the server too, so the alias has to exist there.
  const actionState = (hasActions || inlineEach) ? `
const $setState = (key, value) => setState(key, value);` : '';
  const rhReg = inlineEach ? RH_REG_CODE : '';
  const rawValue = bindPath ? RAW_VALUE_CODE : '';
  return `
${RUNTIME_IMPORTS}
${CACHE_RUNTIME_IMPORTS}
${dataRuntimeImport(script + templateFn, imports)}
${imports}

${exports}
${guard}
${KV_HELPER_CODE}
${actionState}

${namedSlots ? SLOT_HELPER : templateFn.includes('__slotDefault(') ? SLOT_DEFAULT_HELPER : ''}

export ${isComponent ? 'function' : 'async function'} render(closes, children, __props, __slots, __iid = '') {
  ${isComponent ? `// the call site's instance id suffixes every state key and
  // handler name this render registers - two instances of one component get
  // two disjoint scopes instead of overwriting each other.
  const __ik = (k) => __iid ? k + '#' + __iid : k;
  const __hk = __ik;` : ''}
  ${props.length > 0 ? 'const __p = __props || {};' : ''}
  ${namedSlots ? 'const __sl = __slots || {};' : ''}
  ${propsCode(props)}
  ${props.length > 0 ? `const __rvlive = (k, v) => { const g = __p['__live-' + k]; return typeof g === 'function' ? g() : v; };` : ''}
  ${script}
  ${stateDeclsCode}
  ${dataDeclsCode}
  ${hoistedConsts}
  ${cacheTagCode}
  ${rhReg}
  ${rawValue}

  ${isComponent ? '' : 'applyStateDeltas();'}
  const __root = (__c, children) => { let h = ''; ${templateFn} return h; };
  let __html = ${isComponent ? '' : 'await '}__root(closes, children);${headCode}
  return __html;
}
`;
}

function generateClient(
  script: string,
  templateFn: string,
  stateDeclsCode: string,
  eventBindings: Array<{ event: string; fn: string }>,
  exports = '',
  headFn = '',
  props: Array<{ name: string; def: string | null }> = [],
  namedSlots = false,
  imports = '',
  isComponent = false,
  dataDeclsCode = '',
  hoistedConsts = '',
  inlineEach = false,
  bindPath = false
): string {
  // The same handler bound in several places (a close button reused by two modals …
  const seenHandlers = new Set<string>();
  const uniqueBindings = eventBindings.filter((b) => {
    if (seenHandlers.has(b.fn)) return false;
    seenHandlers.add(b.fn);
    return true;
  });
  // a component's registry entries are keyed per INSTANCE - `handlers[__hk(name)]` …
  const handlerRegistry = uniqueBindings.length > 0
    ? isComponent
      ? uniqueBindings.map((b) => {
          // Two shapes arrive here: `name: code` (hoisted inline handlers, bind:two-way
          // closures) and the bare function name itself …
          const ci = b.fn.indexOf(': ');
          return ci < 0
            ? `handlers[__hk(${JSON.stringify(b.fn)})] = ${b.fn};`
            : `handlers[__hk(${JSON.stringify(b.fn.slice(0, ci))})] = ${b.fn.slice(ci + 2)};`;
        }).join('\n')
      : `Object.assign(handlers, { ${uniqueBindings.map((b) => b.fn).join(', ')} });`
    : '';
  // An inlined {#each} handler may write state too, and its registry
  // entry is created inside render() - the alias has to exist either way.
  const clientSetState = (uniqueBindings.length > 0 || inlineEach)
    ? `const $setState = (key, value) => setState(key, value);`
    : '';
  const rhReg = inlineEach ? RH_REG_CODE : '';
  const rawValue = bindPath ? RAW_VALUE_CODE : '';
  const headCode = headFn
    ? `
const __head = () => { let __hd = ''; ${headFn} return __hd; };
__html += headMark(closes, __head);`
    : '';

  return `
${RUNTIME_IMPORTS}

${imports}

${exports}
${clientSetState ? `\n${clientSetState}\n` : ''}
${namedSlots ? SLOT_HELPER : templateFn.includes('__slotDefault(') ? SLOT_DEFAULT_HELPER : ''}

export ${isComponent ? 'function' : 'async function'} render(closes, children, __props, __slots, __iid = '') {
  ${isComponent ? `// see generateSSR - the instance id scopes state and handlers.
  const __ik = (k) => __iid ? k + '#' + __iid : k;
  const __hk = __ik;` : ''}
  ${props.length > 0 ? 'const __p = __props || {};' : ''}
  ${namedSlots ? 'const __sl = __slots || {};' : ''}
  ${propsCode(props)}
  ${props.length > 0 ? `const __rvlive = (k, v) => { const g = __p['__live-' + k]; return typeof g === 'function' ? g() : v; };` : ''}
  ${script}
  ${stateDeclsCode}
  ${dataDeclsCode}
  ${hoistedConsts}
  ${rawValue}
  ${handlerRegistry}
  ${rhReg}
  const __root = (__c, children) => { let h = ''; ${templateFn} return h; };
  let __html = ${isComponent ? '' : 'await '}__root(closes, children);${headCode}
  return __html;
}
`;
}

/** The layout chain for a component (deepest first): every layout file in an
 *  ancestor directory. Shared by compose(), the zero-JS decision (#29) and
 *  the build report (#31). */
const layoutsOf = (infos: RouteInfo[], idx: number): number[] => {
  const merged = (info: RouteInfo): string => info.mergedPath ?? info.filePath;
  return infos
    .map((li, i) => ({ li, i }))
    .filter(({ li }) => li.isLayout && isAncestorDir(merged(li), merged(infos[idx])))
    .sort((a, b) => merged(b.li).length - merged(a.li).length)
    .map(({ i }) => i);
};

/**
 * 's decision as a pure function: does this route's document
 * ship without the client bundle? Shared by the route table (csr: false) and
 * the build report (#31), so the report can never disagree with the build.
 */
const routeShipsNoJs = (infos: RouteInfo[], compiled: CompileResult[], i: number): boolean => {
  if (compiled[i].csr === true) return false;
  if (compiled[i].needsClient) return false;
  // shell = false is an explicit "the client router paints this document" contract: the
  // bootstrap wraps the shell-less SSR content into #app at boot and every later path …
  if (routeShellOff(infos, compiled, i)) return false;
  return !layoutsOf(infos, i).some((li) => compiled[li].needsClient);
};

const routeShellOff = (infos: RouteInfo[], compiled: CompileResult[], i: number): boolean =>
  compiled[i].shell === false || layoutsOf(infos, i).some((li) => compiled[li].shell === false);

/**
 * The build's zero-JS lint report: one line per route with
 * its verdict and the exact reason - which component in the chain needs the
 * client bundle and why, or that nothing does. Pure: the same inputs the
 * route table is built from.
 */
export function buildReport(infos: RouteInfo[], compiled: CompileResult[]): string[] {
  return infos
    .map((info, i) => ({ info, i }))
    .filter(({ info }) => !info.isLayout && !info.isNotFound && !info.isError && !info.isApi && !info.isMiddleware && !info.isComponent)
     .map(({ info, i }) => {
      if (routeShipsNoJs(infos, compiled, i)) {
        return `${info.routePath}  zero-JS  nothing in the chain needs the client`;
      }
      const why = [i, ...layoutsOf(infos, i)]
        .filter((ci) => compiled[ci].needsClient)
        .map((ci) => `${(compiled[ci].clientReasons ?? ['needs the client']).join(' + ')} in ${path.basename(infos[ci].filePath)}`)
        .join('; ');
      const forced = compiled[i].csr === true ? ' (csr = true forces the bundle)' : '';
      return `${info.routePath}  client JS  ${why}${forced}`;
    });
}

/**
 * The mount entry - the migration door. A foreign
 * page (the legacy half of a micro-frontend, or an old app adopting rosetack
 * one route at a time) marks containers and includes this one file:
 *
 *   <div data-rosetack="/checkout"></div>
 *   <script type="module" src="/mount.js"></script>
 *
 * Each container fetches its route's own document - the same one-request,
 * zero-hydration shape a standalone page gets - adopts the server's DOM in
 * place, and navigates inside itself: the host page keeps its URL, its
 * history, its <head> and every node outside the container. It imports the
 * same /client.js the documents use (mode B's entry, or the inline build's
 * bundle), so there is no second runtime and no hydration.
 *
 * Written verbatim, not minified: it ships once per app (not once per
 * document) and the servers compress it like any other asset. The cost to a
 * normal rosetack document is zero bytes - nothing references it unless the
 * host page does.
 */
const MOUNT_ENTRY = `

import { start, postForm } from '/client.js';

for (const el of document.querySelectorAll('[data-rosetack]')) {
  const route = el.getAttribute('data-rosetack');
  const doc = await fetch(route).then((r) => (r.ok ? r.text() : ''));
  const parsed = new DOMParser().parseFromString(doc, 'text/html');
  // A JS-shipping document wraps its content in #app; a zero-JS route's content is the body's own (no wrapper).
  const app = parsed.getElementById('app');
  if (app) {
    el.innerHTML = app.innerHTML;
  } else {
    for (const node of Array.from(parsed.body.children)) {
      if (!/^(?:SCRIPT|LINK|STYLE)$/.test(node.tagName)) el.appendChild(node);
    }
  }
  // start() resumes from #__rosetack_state (zero hydration), so the state
  const state = parsed.getElementById('__rosetack_state');
  if (state) el.appendChild(state);
  
  const rendered = state ? JSON.parse(state.textContent || '{}').__route : null;
  await start(el, route, rendered === route);
  if (state) state.remove();
  
  el.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href^="/"]');
    if (!a || !el.contains(a)) return;
    e.preventDefault();
    el.setAttribute('data-rosetack', a.getAttribute('href'));
    start(el, a.getAttribute('href'), false);
  });
  // Progressive-enhancement forms work inside a mount too: the native POST would replace the HOST page.
  el.addEventListener('submit', (e) => {
    const f = e.target;
    if (!f || f.tagName !== 'FORM' || f.hasAttribute('data-on-submit')) return;
    if ((f.getAttribute('method') || '').toLowerCase() !== 'post') return;
    e.preventDefault();
    postForm(new FormData(f), el, el.getAttribute('data-rosetack'));
  });
}
`;

const __writtenContent = new Map<string, string>();
let __writtenFor: string | null = null;

/** Every emitted JS file has to PARSE as JavaScript. A type annotation that
 *  leaks through a source rewrite (the reported case: an assignment whose right
 *  side is a bare parameter left `Record<string, string>>` in the bundle)
 *  parses as TypeScript but not as JavaScript, and Node then fails at import
 *  time - every route a 500, with the build having said it was fine. One parse
 *  turns that into a build error naming the file and the first bad token. */
export async function assertJsParseable(file: string): Promise<void> {
  let code = '';
  try { code = await fs.promises.readFile(file, 'utf8'); } catch { return; }
  try {
    await esbuild.transform(code, { loader: 'js', format: 'esm' });
  } catch (err) {
    const detail = err instanceof Error ? err.message.split('\n').filter(Boolean).slice(0, 2).join(' ') : String(err);
    throw new RoseError('E-BUILD-PARSE', `the emitted ${path.basename(file)} is not valid JavaScript: ${detail}`, {
      hint: 'this is a compiler bug, not a page bug - please report the page that produced it',
    });
  }
}

/** The same parse gate over every JavaScript artifact a build emits: the server
 *  bundle, the client bundle, the split-mode chunks, `mount.js` and
 *  `prod.mjs`. A type that leaks into ANY of them is a 500 at import time, so
 *  the check walks the output tree instead of naming two files. */
export async function assertEmittedJsParseable(outDir: string, warnings: string[] = []): Promise<void> {
  const walk = async (dir: string): Promise<string[]> => {
    let entries: import('node:fs').Dirent[] = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
    const files: string[] = [];
    for (const e of entries) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) files.push(...(await walk(p)));
      else if (/\.(?:js|mjs)$/.test(e.name)) files.push(p);
    }
    return files;
  };
  // Sorted so a failure names the same file on every machine.
  for (const file of (await walk(outDir)).sort()) await assertJsParseable(file);
}

export async function buildProject(rootArg: string, outDirArg: string, opts: { minify?: boolean; incremental?: boolean; quiet?: boolean; pages?: string[]; cjs?: boolean; sourcemap?: boolean; cache?: boolean; cacheDir?: string; mode?: PluginMode; onWarning?: (message: string) => void } = {}): Promise<{ routes: RouteInfo[]; bundle: string; config: rosetackConfig }> {
  // The scans below return paths joined onto `root`, and every import is resolved with
  // `path.resolve` (absolute).
  const root = path.resolve(rootArg);
  const outDir = path.resolve(outDirArg);
  // The persistent compile cache lives in the project (never node_modules), so a build
  // reuses the memo the previous one left. `cache: false` (the CLI's --no-cache) and the
  // env switch turn it off; cacheDir is the test seam that points it elsewhere.
  __compileCacheOn = opts.cache !== false
    && process.env.ROSETACK_NO_COMPILE_CACHE !== '1'
    && process.env.rosetack_NO_DISK_CACHE !== '1';
  __compileCacheDir = __compileCacheOn
    ? path.resolve(opts.cacheDir ?? path.join(root, '.rosetack', 'cache', 'compile'))
    : null;
  __cacheHits = 0;
  __cacheMisses = 0;
  __cacheWrites = 0;
  __cacheBytes = -1;
  const minify = opts.minify !== false;
  const incremental = opts.incremental === true;
  // BUG-009's open layer: under VERCEL the platform hands every request to dist/server.js
  // by filename …
  const isVercel = process.env.VERCEL === '1' || process.env.VERCEL === 'true';
  await fs.promises.mkdir(outDir, { recursive: true });

  const stale = (await fs.promises.readdir(outDir)).filter((f) =>
    /^(?:comp-\d+\.(?:ssr|client)|runtime|(?:server|client)-entry)\.js$/.test(f));
  await Promise.all(stale.map((f) => fs.promises.rm(path.join(outDir, f), { force: true })));

  const layers = await resolveProjectLayers(root);
  const pageEntries = layers.list('src/pages').filter((entry) => entry.rel.endsWith('.rose'));
  const compEntries = layers.list('src/components').filter((entry) => entry.rel.endsWith('.rose'));
  let entries: LayerFile[] = [...pageEntries, ...compEntries];
  if (pageEntries.length === 0) {
    throw new RoseError(
      'E-ROUTE',
      `no .rose pages found under ${path.join(root, 'src', 'pages')} - run rosetack from a project root, or pass one: rosetack build <dir>`,
      { file: path.join(root, 'src', 'pages'), hint: 'create src/pages/index.rose in that directory (or run the command from the project root)' },
    );
  }
  let infos = entries.map((entry) => {
    // Route metadata is derived from the MERGED path (src/pages/...), while
    // filePath stays the real layer path so every error names its layer.
    const info = { ...getRouteInfo(path.join(root, entry.rel), root), filePath: entry.abs, mergedPath: path.join(root, entry.rel) };
    if (layers.hasLayers) info.layer = entry.label;
    return info;
  });
  // `--pages` prunes the build to a route subset: a desktop client ships no /admin
  // document, no admin render function, no admin JS.
  if (opts.pages?.length) {
    const isPageInfo = (i: (typeof infos)[number]): boolean =>
      !i.isComponent && !i.isLayout && !i.isNotFound && !i.isError && !i.isApi && !i.isMiddleware;
    const wanted = new Set(opts.pages.map((r) => r.replace(/\/+$/, '') || '/'));
    const patterns = infos.filter(isPageInfo).map((i) => i.pattern);
    const missing = [...wanted].filter((w) => !patterns.includes(w as never));
    if (missing.length) {
      throw new RoseError(
        'E-ROUTE',
        `--pages names ${missing.join(', ')} - no such route`,
        { hint: `routes: ${patterns.join(', ')}` },
      );
    }
    const keep = infos.map((i) => !isPageInfo(i) || wanted.has(i.pattern));
    infos = infos.filter((_, i) => keep[i]);
    entries = entries.filter((_, i) => keep[i]);
  }
  const mode: PluginMode = opts.mode ?? 'production';
  let config: rosetackConfig;
  try {
    config = await loadConfig(root, mode);
  } catch (err) {
    if (err instanceof PluginCapabilityError) {
      throw new RoseError('E-PLUGIN', err.message, {
        hint: 'declare the capability on that plugin in rosetack.config.js; docs/plugin-capabilities.md lists every capability and the API it unlocks',
      });
    }
    throw err;
  }
  const files = entries.map((entry) => entry.abs);
  const rels = entries.map((entry) => entry.rel);
  // Build-time image optimization: hash + responsive variants for public/
  // (web target only; non-web exporters never run this pipeline).
  const imagesCfg = resolveImagesConfig(config.images);
  let imageManifest: ImageVariant[] | undefined;
  if (imagesCfg.enabled) {
    // processPublicImages reads `<srcDir>/public`. With layers that directory is
    // the materialized merged tree under .rosetack/layers, so point srcDir at
    // its parent; a base layer's public images then get variants too. Without
    // layers publicDir() is `<root>/public` and this is simply root.
    const mergedPublic = layers.publicDir();
    const imageSrcRoot = mergedPublic ? path.dirname(mergedPublic) : root;
    imageManifest = await processPublicImages(imageSrcRoot, path.join(outDir, 'public'), imagesCfg, detectEncoders(root));
  }
  const imageCtx = imagesCfg.enabled ? { config: imagesCfg, manifest: imageManifest } : null;
  __imagesKey = imageCtx
    ? JSON.stringify(imageCtx.config) + '|' + (imageManifest ?? []).map((v) => `${v.url}@${v.width}`).join(',')
    : '';
  if (!imageCtx) {
    // A project that turns the pipeline off must not keep a manifest that claims variants.
    try { await fs.promises.rm(path.join(outDir, 'images.json'), { force: true }); } catch { /* none */ }
  }
  // The data layer's connection config is a BUILD input: the server bundle
  // cannot read data.config.ts at runtime, so its JSON-safe half (driver and
  // file) is inlined here. ROSETACK_DB is deliberately not baked - it is a
  // deployment override and the runtime reads it first anyway.
  let dataConfigGlobal = '';
  try {
    const dataConfig = await loadDataConfig(root);
    if (dataConfig.source !== 'defaults' && dataConfig.source !== 'ROSETACK_DB') {
      dataConfigGlobal = `globalThis.__rosetackDataConfig = ${JSON.stringify(runtimeDataConfig(dataConfig))};`;
    }
  } catch (err) {
    console.warn(`rosetack: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The streaming shell hold: an app-level default, overridable per process at render time.
  const configShellDelay = Number(config.stream?.shellDelayMs);
  const streamShellDelayDefault = Number.isFinite(configShellDelay) && configShellDelay >= 0 ? configShellDelay : 60;
  // The config's watch paths are resolved against the layer that declared them
  // in loadConfig(); the merged list is already absolute.
  __watchList = config.watch ?? [];
  const plugins = config.plugins;
  // The merged public tree: a base layer's assets are visible to image
  // inlining, the PWA manifest check and the dist copy alike.
  const mergedPublicDir = layers.publicDir();
  const compilePublicDir = mergedPublicDir ?? path.join(root, 'public');
  const contentDir = layers.contentDir() ?? path.join(root, 'src', 'content');
  // The build hook: once per build, after the config loads and before compilation.
  // It runs with the same capability-scoped context every other hook gets.
  for (const p of plugins) {
    if (!p.onBuild) continue;
    try {
      await p.onBuild({ root, outDir, mode }, createPluginContext(p, { mode }));
    } catch (err) {
      if (err instanceof PluginCapabilityError) {
        throw new RoseError('E-PLUGIN', err.message, { hint: `declare the missing capability on the "${p.name}" plugin in rosetack.config.js` });
      }
      throw new RoseError(
        'E-PLUGIN',
        `plugin ${p.name} onBuild failed: ${err instanceof Error ? err.message : String(err)}`,
        { hint: 'the error above came from inside the plugin - fix its onBuild() (or remove the plugin from rosetack.config.js)' },
      );
    }
  }
  const scopeKeys = files.map((_, i) => {
    const base = infos[i].isComponent ? path.join(root, 'src') : path.join(root, 'src', 'pages');
    return path.relative(base, path.join(root, rels[i])).replace(/\\/g, '/').replace(/\.rose$/, '');
  });
  const registry: RoseRegistry = new Map(
    files.map((f, i) => [f, { index: i, scopeKey: scopeKeys[i], slots: scanSlotDecls(f) }])
  );
  // Every file is also reachable by its MERGED path: a base page importing
  // `../components/Card.rose` resolves inside the merged tree, so it picks up
  // the project's override rather than the copy beside the base file.
  const mergedPaths = files.map((_, i) => path.join(root, rels[i]));
  files.forEach((f, i) => {
    const alias = mergedPaths[i];
    if (!registry.has(alias)) registry.set(alias, registry.get(f)!);
  });
  // The first esbuild call of a process pays a service spawn (~20ms warm, ~90ms cold on
  // Windows/AV) and every later call is sub-millisecond.
  const esbuildWarm = esbuild.transform('export default 0', { loader: 'js' }).catch(() => {});
  // Route-rule tag expressions are a compile input: fold the tags that can hit
  // each file into its memo key so a config edit never reuses stale compiled code.
  const ruleTagsForFile = (i: number): string[] => {
    const info = infos[i];
    const rules = (config.routeRules ?? []).filter((r) => ruleMatches(r, info.pattern) || ruleMatches(r, info.routePath));
    return [...new Set(rules.flatMap((r) => r.cache?.tags ?? []))];
  };
  const pprRuleForFile = (i: number): boolean => {
    if (infos[i].isComponent || infos[i].isApi || infos[i].isLayout || infos[i].isMiddleware) return false;
    const info = infos[i];
    return (config.routeRules ?? []).some((r) => r.ppr === true && (ruleMatches(r, info.pattern) || ruleMatches(r, info.routePath)));
  };
  const compiled = await Promise.all(
    files.map((f, i) => compileComponentMemo(f, compilePublicDir, scopeKeys[i], infos[i].isApi, plugins, registry, mergedPaths[i], imageCtx, ruleTagsForFile(i), pprRuleForFile(i)))
  );
  // A ppr page's LAYOUT chain is replayed on every render too: a layout that
  // reads request data would bake one visitor's chrome into the shell. The
  // conservative answer is a fallback to plain SSR (the build warns once).
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i];
    if (info.isLayout || info.isNotFound || info.isError || info.isApi || info.isMiddleware || info.isComponent) continue;
    if (!compiled[i].pprOn || compiled[i].pprFallback) continue;
    const dynamicLayout = layoutsOf(infos, i).find((li) => PPR_READ_RE.test(compiled[li].ssr || ''));
    if (dynamicLayout !== undefined) {
      compiled[i].pprFallback = `its layout ${path.basename(infos[dynamicLayout].filePath)} reads request data`;
    }
  }
  await esbuildWarm;
  // The convention, stated where it is decided: the table carries exactly the
  // rosetack_PUBLIC_* names that ARE SET.
  {
    const exposed = new Set(publicEnvEntries().map(([k]) => k));
    const warned: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < compiled.length; i++) {
      for (const name of [...envReadsOf(compiled[i].ssr), ...envReadsOf(compiled[i].client)]) {
        if (exposed.has(name) || seen.has(name)) continue;
        seen.add(name);
        const where = `${rels[i]} reads import.meta.env.${name}`;
        warned.push(name.startsWith(PUBLIC_ENV_PREFIX)
          ? `  ${where}\n    -> it has the public prefix but is not set in this build's environment (an unset public var is undefined in the bundle; the server render does not fall back to it)`
          : `  ${where}\n    -> only ${PUBLIC_ENV_PREFIX}* is exposed to the client; rename it to ${PUBLIC_ENV_PREFIX}${name} if it is public config, or keep it server-only (it stays undefined here, in dev and in the bundle)`);
      }
    }
    if (warned.length > 0) {
      console.warn(`rosetack warning: import.meta.env.<name> carries only ${PUBLIC_ENV_PREFIX}* variables:\n${warned.join('\n')}`);
    }
  }
  const importsOf = new Map<number, number[]>();
  files.forEach((_, i) => {
    // The index the compiler resolved (merged path first) - re-resolving the
    // specifier here would lose the layer override.
    const list = (compiled[i].roseImports ?? []).map((r) => r.index);
    importsOf.set(i, list);
  });
  const needyDep = (i: number, seen = new Set<number>()): string | null => {
    if (compiled[i].needsClient) return path.basename(files[i]);
    if (seen.has(i)) return null;
    seen.add(i);
    for (const dep of importsOf.get(i) ?? []) {
      const hit = needyDep(dep, seen);
      if (hit) return hit;
    }
    return null;
  };
  compiled.forEach((c, i) => {
    if (c.needsClient) return;
    const who = needyDep(i);
    if (who) {
      c.needsClient = true;
      c.clientReasons = [...(c.clientReasons ?? []), `imported component ${who} needs the client`];
    }
  });

  // A component may export server actions (`export async function submit(form)`). A page
  // that renders it must dispatch them too …
  const componentActionsOf = (i: number): Array<{ name: string; j: number }> => {
    const out: Array<{ name: string; j: number }> = [];
    const seen = new Set<number>([i]);
    const walk = (from: number) => {
      for (const dep of importsOf.get(from) ?? []) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (infos[dep].isComponent) for (const n of compiled[dep].actionNames) out.push({ name: n, j: dep });
        walk(dep);
      }
    };
    walk(i);
    return out;
  };

  const reachable = new Set<number>();
  const visit = (i: number) => {
    if (reachable.has(i)) return;
    reachable.add(i);
    for (const r of compiled[i].roseImports ?? []) visit(r.index);
  };
  files.forEach((_, i) => {
    if (!infos[i].isComponent) visit(i);
  });

  // styles.css carries ONLY component CSS. Component styles are global by nature - the same
  // component renders identically on every route it appears on …
  const styles = compiled
    .map((c, i) => (reachable.has(i) && infos[i].isComponent ? c.style : ''))
    .filter(Boolean).join('\n');
  if (styles) await fs.promises.writeFile(path.join(outDir, 'styles.css'), styles);
  else await fs.promises.rm(path.join(outDir, 'styles.css'), { force: true });

  let locales: Record<string, Record<string, string>> = {};
  try {
    const localeFiles = layers.list('src/locales').filter((f) => f.rel.endsWith('.json'));
    const loaded = await Promise.all(localeFiles.map(async (f) => [path.posix.basename(f.rel).slice(0, -5), JSON.parse(await fs.promises.readFile(f.abs, 'utf-8'))] as const));
    locales = Object.fromEntries(loaded);
  } catch {
    locales = {};
  }
  const defaultLocale = locales.en ? 'en' : Object.keys(locales).sort()[0] ?? 'en';
  const localesJson = JSON.stringify(locales).replace(/</g, '\\u003c');

  const preload: string[] = config.i18n.preload ?? Object.keys(locales);
  const packed = Object.keys(locales).filter((l) => !preload.includes(l));
  for (const l of preload) {
    if (!locales[l]) console.warn(`rosetack: i18n.preload lists '${l}' but there is no src/locales/${l}.json - ignored`);
  }
  await fs.promises.rm(path.join(outDir, 'locales'), { recursive: true, force: true });
  if (packed.length > 0) {
    const packDir = path.join(outDir, 'locales');
    await fs.promises.mkdir(packDir, { recursive: true });
    for (const l of packed) await fs.promises.writeFile(path.join(packDir, `${l}.json`), JSON.stringify(locales[l]));
  }
  const clientLocales = Object.fromEntries(Object.keys(locales).filter((l) => !packed.includes(l)).map((l) => [l, locales[l]]));
  const clientLocalesJson = JSON.stringify(clientLocales).replace(/</g, '\\u003c');

  // Build intermediates live in a per-build dir under the project, never in dist: they are
  // pure esbuild inputs …
  const buildRoot = path.join(root, '.rosetack-build');
  const buildDir = path.join(buildRoot, `${process.pid}-${__fnv1a(path.resolve(root))}`);
  // Stable across this process's builds of this project: intermediates whose content is
  // unchanged stay on disk instead of being rewritten …
  const dirExisted = fs.existsSync(buildDir);
  await fs.promises.mkdir(buildDir, { recursive: true });
  const stamp = new Date();
  await fs.promises.utimes(buildDir, stamp, stamp);
  if (!dirExisted || __writtenFor !== buildDir) { __writtenContent.clear(); __writtenFor = buildDir; }
  sweepStaleBuildDirs(buildRoot);
  const contentSrcCands = [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'content.ts'), path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'content.ts')];
  const contentSrc = contentSrcCands.find((c) => fs.existsSync(c)) ?? contentSrcCands[0];
  fs.copyFileSync(contentSrc, path.join(buildDir, 'content-md.ts'));
  // content.ts imports its schema builder; the copied pair must stay together.
  const schemaSrc = path.join(path.dirname(contentSrc), 'content-schema.ts');
  if (fs.existsSync(schemaSrc)) fs.copyFileSync(schemaSrc, path.join(buildDir, 'content-schema.ts'));

  const runtimePlugins = plugins.filter((p) => p && (p.onRequest || p.onResponse));
  if (runtimePlugins.length > 0) {
    // The bundled server enforces the same capability rules as the build: the
    // helper is copied next to the generated entry instead of imported from
    // the framework install (the config is never bundled, but this is).
    const pluginCapsSrc = [
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'plugin-caps.ts'),
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'plugin-caps.ts'),
    ].find((c) => fs.existsSync(c));
    if (!pluginCapsSrc) throw new RoseError('E-INTERNAL', 'rosetack: src/cli/plugin-caps.ts was not found next to the compiler', { hint: 'the published package ships src/ beside dist-cli/ - reinstall it' });
    fs.copyFileSync(pluginCapsSrc, path.join(buildDir, 'plugin-caps.ts'));
    const configRel = path.relative(buildDir, path.join(root, 'rosetack.config.js')).replace(/\\/g, '/');
    await fs.promises.writeFile(path.join(buildDir, 'plugins.js'), `
import config from ${JSON.stringify(configRel)};
import { createPluginContext } from './plugin-caps.ts';

const list = Array.isArray(config) ? config : [];
export const hooks = list
  .filter((p) => p && (p.onRequest || p.onResponse))
  .map((p) => ({ name: p.name, ctx: createPluginContext(p, { mode: '${mode}' }), onRequest: p.onRequest ? p.onRequest.bind(p) : null, onResponse: p.onResponse ? p.onResponse.bind(p) : null }));

export const hasRequestHooks = hooks.some((p) => p.onRequest);
export const hasResponseHooks = hooks.some((p) => p.onResponse);
`);
  }

  const runtimeEntry = ['../runtime/index.ts', '../src/runtime/index.ts']
    .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
    .find((p) => fs.existsSync(p));
  if (!runtimeEntry) throw new RoseError('E-INTERNAL', 'rosetack: the runtime source (src/runtime/index.ts) was not found next to the compiler', { hint: 'the published package ships src/ beside dist-cli/ - reinstall it, or run from a checkout' });
  // Both bundle framework sources only - neither reads anything this build generates (the
  // prod server imports dist/server.js at runtime; the runtime entry is self-contained) …
  const runtimeBuild = runEsbuild(runtimeEntry, {
    entryPoints: [runtimeEntry],
    bundle: true,
    outfile: path.join(buildDir, 'runtime.js'),
    format: 'esm',
    platform: 'browser',
    write: true,
  }, incremental);
  // The data layer's server-only entry, beside runtime.js. Platform 'browser' on purpose:
  // it proves the module graph stays free of static Node imports (node:sqlite is reached
  // through process.getBuiltinModule), and it is only ever imported by server code.
  const dataEntry = ['../data/runtime.ts', '../src/data/runtime.ts']
    .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
    .find((p) => fs.existsSync(p));
  if (!dataEntry) throw new RoseError('E-INTERNAL', 'rosetack: the data runtime source (src/data/runtime.ts) was not found next to the compiler', { hint: 'the published package ships src/ beside dist-cli/ - reinstall it, or run from a checkout' });
  const dataBuild = runEsbuild(dataEntry, {
    entryPoints: [dataEntry],
    bundle: true,
    outfile: path.join(buildDir, 'data.js'),
    format: 'esm',
    platform: 'browser',
    write: true,
  }, incremental);
  const prodEntry = (() => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const cand of [path.join(here, '..', 'cli', 'prod-server.ts'), path.join(here, '..', 'src', 'cli', 'prod-server.ts')]) {
      if (fs.existsSync(cand)) return cand;
    }
    return path.join(here, '..', 'cli', 'prod-server.ts');
  })();
  // The createRequire shim, injected into a bundle that really calls require() (a CJS
  // dependency doing a dynamic require of a node builtin).
  const REQUIRE_SHIM = "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __f2p } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __f2p(import.meta.url); const __dirname = __dn(__filename);";
  // --sourcemap: esbuild writes <out>.map beside every emitted bundle and appends
  // //# sourceMappingURL to it. Off by default - a deploy that ships maps also
  // ships its sources to anyone who opens devtools.
  const maps = opts.sourcemap ? { sourcemap: 'linked' as const } : {};
  // prod.mjs is the serverless/Vercel entry - the dev server and `rosetack serve`
  // run server.js, so a dev hot-rebuild never needs it.
  const prodBuild: Promise<esbuild.BuildResult> = incremental
    ? Promise.resolve({} as esbuild.BuildResult)
    : runEsbuild(prodEntry, {
      entryPoints: [prodEntry],
      bundle: true,
      outfile: path.join(outDir, 'prod.mjs'),
      format: 'esm',
      platform: 'node',
      write: true,
      banner: {
        js: REQUIRE_SHIM
      },
      ...TS_LOADER,
      ...(minify ? { minify: true, keepNames: true } : {}),
      ...maps,
    }, incremental);
  runtimeBuild.catch(() => {});
  dataBuild.catch(() => {});
  prodBuild.catch(() => {});
  // --cjs: the same server half as CommonJS (server.cjs) plus a CJS production entry
  // (prod.cjs).
  const cjsBuilds: Promise<esbuild.BuildResult>[] = [];
  if (opts.cjs) {
    cjsBuilds.push(runEsbuild(prodEntry, {
      entryPoints: [prodEntry],
      bundle: true,
      outfile: path.join(outDir, 'prod.cjs'),
      format: 'cjs',
      platform: 'node',
      write: true,
      define: { 'import.meta.url': '__rosetackMetaUrl' },
      banner: { js: "const __rosetackMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
      ...TS_LOADER,
      ...(minify ? { minify: true, keepNames: true } : {}),
      ...maps,
    }, incremental));
    for (const b of cjsBuilds) b.catch(() => {});
  }


  const compWrites: Promise<void>[] = [];
  const writeIfChanged = (name: string, content: string): void => {
    // A memo hit hands back the very string references the previous build wrote, so ===
    // proves the bytes already on disk are these bytes.
    if (__writtenContent.get(name) === content) return;
    __writtenContent.set(name, content);
    compWrites.push(fs.promises.writeFile(path.join(buildDir, name), content));
  };
  for (let i = 0; i < compiled.length; i++) {
    const src = compiled[i].api ?? compiled[i].ssr;
    writeIfChanged(`comp-${i}.ssr.js`, src);
    if (!infos[i].isApi) {
      writeIfChanged(`comp-${i}.client.js`, compiled[i].client);
    }
  }
  for (let c = 0; c < compWrites.length; c += 64) {
    await Promise.all(compWrites.slice(c, c + 64));
  }

  const pages = infos
    .map((info, i) => ({ info, i }))
    .filter(({ info }) => !info.isLayout && !info.isNotFound && !info.isError && !info.isApi && !info.isMiddleware && !info.isComponent)
    // Specificity order, by route specificity: a literal segment
    // beats a param, a param beats a catch-all, and an optional catch-all
    // (which also matches the parent path) goes last. Without this a root
    // match EVERY pathname first and shadow every real route. The order is
    // stable within a class, so an app without catch-alls is unchanged.
    .sort((a, b) => {
      const rank = (pattern: string): number[] => {
        const segs = pattern.split('/');
        return [
          segs.filter((s) => s.startsWith('**')).length,
          segs.filter((s) => s.startsWith('*')).length,
          segs.filter((s) => s.startsWith(':')).length,
        ];
      };
      const ra = rank(a.info.pattern);
      const rb = rank(b.info.pattern);
      for (let k = 0; k < 3; k++) if (ra[k] !== rb[k]) return ra[k] - rb[k];
      return a.info.filePath < b.info.filePath ? -1 : 1;
    });

  const apiRoutes = infos
    .map((info, i) => ({ info, i }))
    .filter(({ info }) => info.isApi)
    .sort((a, b) => {
      const rank = (pattern: string): number[] => {
        const segs = pattern.split('/');
        return [
          segs.filter((s) => s.startsWith('**')).length,
          segs.filter((s) => s.startsWith('*')).length,
          segs.filter((s) => s.startsWith(':')).length,
        ];
      };
      const ra = rank(a.info.pattern);
      const rb = rank(b.info.pattern);
      for (let k = 0; k < 3; k++) if (ra[k] !== rb[k]) return ra[k] - rb[k];
      return a.info.filePath < b.info.filePath ? -1 : 1;
    });

  const compose = (idx: number): string => {
    let expr = `render_${idx}`;
    for (const i of layoutsOf(infos, idx)) {
      expr = `(async (closes, children) => await render_${i}(closes, await (${expr})(closes, children)))`;
    }
    return expr;
  };

  // The bundle mode is an APP-level switch, so only the root layout may set it:
  // `compiled.find(...)` used to let the first file that exported it win …
  const rootLayout = layers.resolve('src/pages/_layout.rose') ?? path.join(root, 'src', 'pages', '_layout.rose');
  const misplaced = files.findIndex((f, i) => compiled[i].bundle && f !== rootLayout);
  if (misplaced >= 0) {
    throw new RoseError(
      'E-BUNDLE',
      `${path.basename(files[misplaced])}: export const bundle switches the whole app's bundle mode, so it belongs in the root layout (src/pages/_layout.rose)`,
      { file: files[misplaced], hint: "move `export const bundle = 'split'` (or 'inline') to src/pages/_layout.rose - the mode is per-app, not per-page" },
    );
  }
  const bundleMode = compiled[files.indexOf(rootLayout)]?.bundle ?? 'inline';
  // A root layout that exports onError(err, info) opts the client into global
  // error reporting; without the export the bootstrap stays exactly as small
  // as it was.
  const rootLayoutIdx = files.indexOf(rootLayout);
  const onErrorIdx = rootLayoutIdx >= 0 && compiled[rootLayoutIdx].hasOnError ? rootLayoutIdx : -1;
  const onErrorBlock = onErrorIdx >= 0 ? `
import { onError as __rosetackOnError } from './comp-${onErrorIdx}.client.js';
function __rosetackReportError(reason, source) {
  const err = reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : String(reason));
  try {
    __rosetackOnError(err, { message: err.message, stack: err.stack || '', route: location.pathname + location.search, source });
  } catch { /* a broken hook must not break reporting */ }
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => __rosetackReportError(e.error || e.message, 'window'));
  window.addEventListener('unhandledrejection', (e) => __rosetackReportError(e.reason, 'promise'));
}
` : '';
  const split = bundleMode === 'split';
  // Sliced inline: every interactive document inlines the runtime plus ITS OWN route's
  // render chain only …
  const sliced = bundleMode === 'sliced';
  // One file per route PATTERN (params share a slice), named by a stable hash of the
  // pattern: dist/slices/<key>.js.
  const sliceKey = (pattern: string): string => 's' + fnv1a32(pattern);
  // The names the app's components actually reference out of the runtime's export surface.
  const RT_EXPORT_NAMES = RUNTIME_IMPORTS
    .replace(/^import\s*\{/, '')
    .replace(/\}\s*from[\s\S]*$/, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const usedRtNames: string[] = (() => {
    const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const used = new Set<string>();
    for (const c of compiled) {
      if (!c.client) continue;
      const src = c.client.replace(/^import\s*\{[^}]*\}\s*from\s*'\.\/runtime\.js';/m, '');
      for (const n of RT_EXPORT_NAMES) {
        if (used.has(n)) continue;
        if (new RegExp(`(?<![\\w$])${escRe(n)}(?![\\w$])`).test(src)) used.add(n);
      }
    }
    return RT_EXPORT_NAMES.filter((n) => used.has(n));
  })();
  const chainOf = (idx: number): number[] => [idx, ...layoutsOf(infos, idx)];
  const loaderInner = (idx: number): string =>
    `load: () => loadChain([${chainOf(idx).map((i) => `() => import('./comp-${i}.client.js')`).join(', ')}])`;

  const routeNoJs = (i: number): boolean => routeShipsNoJs(infos, compiled, i);

  // Route rules: a page-level `export const render` wins; otherwise the first
  // config rule matching that page's pattern or a concrete path it serves wins.
  // Rule order is preserved (declaration order), with pattern/parameter
  // specificity only as a tie-break inside the same declaration slot.
  const RENDER_MODES = ['ssr', 'ssg', 'isr', 'stream', 'buffered', 'csp', 'zero-js'] as const;
  const ruleRank = (pattern: string): number => {
    const segs = pattern.split('/').filter(Boolean);
    return segs.reduce((n, s) => n + (s.startsWith(':') || s.startsWith('*') ? 1 : 0), 0);
  };
  // Hoisted declarations: the compile pass below needs ruleMatches before this block runs.
  function globToRegExp(pattern: string): RegExp {
    const parts = pattern.replace(/\/+$/, '').split('/').filter(Boolean).map((seg) => {
      if (seg === '**') return '(?:.*)';
      if (seg.startsWith('**')) return '(?:.*)';
      if (seg === '*' || seg.startsWith(':')) return '[^/]+';
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    });
    return new RegExp('^/' + parts.join('/') + '/?$');
  }
  function ruleMatches(rule: RouteRule, str: string): boolean {
    if (rule.pattern === str || rule.pattern.replace(/\/+$/, '') === str) return true;
    if (/[*:]/.test(rule.pattern)) return globToRegExp(rule.pattern).test(str);
    return false;
  }
  const ruleFor = (info: RouteInfo): RouteRule | null => {
    const candidates = (config.routeRules ?? []).filter((r) => ruleMatches(r, info.pattern) || ruleMatches(r, info.routePath));
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    // One rule per declaration: pick the most specific match among those that
    // share the earliest declaration index in the config array.
    const firstIndex = (config.routeRules ?? []).findIndex((r) => candidates.includes(r));
    const sameSlot = candidates.filter((r) => (config.routeRules ?? []).indexOf(r) === firstIndex);
    return sameSlot.sort((a, b) => ruleRank(a.pattern) - ruleRank(b.pattern))[0] ?? null;
  };
  const validateRouteRule = (rule: RouteRule, source: string): void => {
    if (!rule || typeof rule !== 'object' || typeof rule.pattern !== 'string' || !rule.pattern.startsWith('/')) {
      throw new RoseError('E-CONFIG-ROUTE', `${source}: every routeRules entry needs a pattern starting with '/'`, { file: 'rosetack.config.js' });
    }
    if (rule.render !== undefined && !RENDER_MODES.includes(rule.render as never)) {
      throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' has invalid render '${String(rule.render)}' (expected ${RENDER_MODES.join(', ')})`, { file: 'rosetack.config.js' });
    }
    if (rule.headers !== undefined && (!rule.headers || typeof rule.headers !== 'object' || Object.values(rule.headers).some((v) => typeof v !== 'string'))) {
      throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' headers must be a flat string -> string map`, { file: 'rosetack.config.js' });
    }
    if (rule.cache !== undefined) {
      const c = rule.cache as { maxAge?: unknown; tags?: unknown };
      if (!c || typeof c !== 'object' || (c.maxAge !== undefined && (!Number.isInteger(c.maxAge) || (c.maxAge as number) < 0))
        || (c.tags !== undefined && (!Array.isArray(c.tags) || c.tags.some((t) => typeof t !== 'string')))) {
        throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' cache needs { maxAge: integer >= 0, tags: string[] }`, { file: 'rosetack.config.js' });
      }
    }
    if (rule.redirect !== undefined) {
      const to = typeof rule.redirect === 'string' ? rule.redirect : rule.redirect?.to;
      if (typeof to !== 'string' || !to) {
        throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' redirect needs a target string or { to, status }`, { file: 'rosetack.config.js' });
      }
      const status = typeof rule.redirect === 'object' ? rule.redirect.status : undefined;
      if (status !== undefined && ![301, 302, 303, 307, 308].includes(status)) {
        throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' redirect status must be 301, 302, 303, 307 or 308`, { file: 'rosetack.config.js' });
      }
    }
    if (rule.ppr !== undefined && typeof rule.ppr !== 'boolean') {
      throw new RoseError('E-CONFIG-ROUTE', `${source}: route rule '${rule.pattern}' ppr must be true or false`, { file: 'rosetack.config.js', hint: 'ppr: true bakes the page shell at build time and renders its dynamic holes per request' });
    }
    if (rule.ppr === true && rule.render === 'ssg') {
      throw new RoseError('E-ROUTE-RULES', `${source}: ppr conflicts with render = 'ssg' on '${rule.pattern}'`, { file: 'rosetack.config.js', hint: "ppr bakes the static shell and renders holes per request; ssg bakes the whole document - keep one, or use render = 'isr' if the page is fully static" });
    }
  };
  for (let k = 0; k < (config.routeRules ?? []).length; k++) validateRouteRule(config.routeRules![k]!, `rosetack.config.js routeRules[${k}]`);
  // A page-level `export const render` outranks a config rule for the MODE;
  // the rule's headers/cache/redirect still apply to that page.
  const ruleOf = (i: number): RouteRule | null => ruleFor(infos[i]);
  const modeOf = (i: number): RenderMode | undefined => compiled[i].render ?? ruleOf(i)?.render;
  const assertNoConflict = (i: number, mode: RenderMode | undefined): void => {
    const info = infos[i];
    const c = compiled[i];
    if (!mode) return;
    if (c.hasPrerender && mode !== 'ssg' && mode !== 'isr') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const prerender = true conflicts with render = '${mode}'`, { file: info.filePath, hint: "use render = 'ssg' or 'isr' for a baked route, or drop prerender" });
    }
    if (c.revalidate !== undefined && mode !== 'isr' && mode !== 'ssg') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const revalidate conflicts with render = '${mode}'`, { file: info.filePath, hint: "use render = 'isr' for a revalidated route, or drop revalidate" });
    }
    if (c.csr === false && mode !== 'zero-js') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const csr = false conflicts with render = '${mode}'`, { file: info.filePath, hint: "use render = 'zero-js' for a document without the client bundle, or drop csr = false" });
    }
    if (c.csr === true && mode === 'zero-js') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const csr = true conflicts with render = 'zero-js'`, { file: info.filePath, hint: 'drop csr = true, or choose another render mode' });
    }
    if (c.buffer && !['buffered', 'ssr', 'csp', 'zero-js'].includes(mode)) {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const buffer = true conflicts with render = '${mode}'`, { file: info.filePath, hint: "use render = 'buffered' for an explicitly buffered route, or drop buffer = true" });
    }
    if (c.controlSignal && mode === 'stream') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: redirect()/notFound() needs a real status, so it conflicts with render = 'stream'`, { file: info.filePath, hint: "use render = 'buffered' or 'ssr' for a route that throws a control-flow signal" });
    }
    if (c.cspNonce && mode !== 'csp') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: csp = { nonce: true } conflicts with render = '${mode}'`, { file: info.filePath, hint: "use render = 'csp' for a per-request nonce, or drop the nonce" });
    }
    if ((c.usesContext || c.buffer || c.controlSignal || c.cspNonce) && (mode === 'ssg' || mode === 'isr')) {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: render = '${mode}' cannot carry per-request state (getContext/$store/$query/$db, csp.nonce, buffer, redirect/notFound)`, { file: info.filePath, hint: 'a baked route must be deterministic at build time - use ssr/stream/buffered/csp instead' });
    }
    if (c.needsClient && mode === 'zero-js') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: render = 'zero-js' conflicts with client-only code (${(c.clientReasons ?? ['needs the client']).join(' + ')})`, { file: info.filePath, hint: 'remove the client-only code, or choose another render mode' });
    }
    // PPR: partial prerendering bakes the static shell and renders dynamic
    // holes per request. That is incompatible with a mode that bakes the WHOLE
    // document (ssg), and with a mode that has no per-request renderer at all.
    // zero-js is allowed: the holes ship as plain HTML, no script needed.
    if (c.pprOn && mode === 'ssg') {
      throw new RoseError('E-ROUTE-RULES', `${info.filePath}: export const ppr = true conflicts with render = 'ssg'`, { file: info.filePath, hint: "ppr bakes only the static shell and renders the dynamic holes per request; ssg bakes the whole document - keep one, or use render = 'isr' if the page needs no per-request content" });
    }
  };
  pages.forEach(({ i }) => assertNoConflict(i, modeOf(i)));

  const serverImports = compiled
    .map((_, i) => {
      if (!reachable.has(i)) return '';
      if (infos[i].isMiddleware) {
        return `import * as middlewareMod from './comp-${i}.ssr.js';`;
      }
      if (infos[i].isApi) {
        const names = compiled[i].apiMethods ?? [];
        const handlerImports = names.map((n) => `${n} as ${n}_${i}`).join(', ');
        return handlerImports
          ? `import { ${handlerImports} } from './comp-${i}.ssr.js';`
          : `import './comp-${i}.ssr.js';`;
      }
      const isPage = !infos[i].isLayout && !infos[i].isNotFound;
      const names = isPage ? compiled[i].actionNames : [];
      const actionImports = names.map((n) => `${n} as ${n}_${i}`).join(', ');
      // Component actions dispatch through the same table: import each one from
      // the component's own server module (deduped by the component index).
      const compActionImport = isPage ? (() => {
        const own = new Set(names);
        const parts: string[] = [];
        const seenComp = new Set<number>();
        for (const a of componentActionsOf(i)) {
          if (own.has(a.name) || seenComp.has(a.j)) continue;
          seenComp.add(a.j);
          for (const n of compiled[a.j].actionNames) parts.push(`${n} as ${n}_${a.j}`);
        }
        return parts.join(', ');
      })() : '';
      const guardImport = isPage && compiled[i].guardName ? `beforeAction as beforeAction_${i}` : '';
      const named = [actionImports, guardImport].filter(Boolean).join(', ');
      const compImports = compActionImport
        ? compActionImport.split(', ').reduce((acc: string[], part) => {
            const alias = part.split(' as ')[1];
            const compIdx = Number(alias.slice(alias.lastIndexOf('_') + 1));
            const at = acc.findIndex((line) => line.endsWith(`comp-${compIdx}.ssr.js';`));
            if (at >= 0) acc[at] = acc[at].replace(' };', `, ${part} };`);
            else acc.push(`import { ${part} } from './comp-${compIdx}.ssr.js';`);
            return acc;
          }, [] as string[])
        : [];
      const plusComp = compImports.length ? `\n${compImports.join('\n')}` : '';
      return (named
        ? `import { render as render_${i}, ${named} } from './comp-${i}.ssr.js';`
        : `import { render as render_${i} } from './comp-${i}.ssr.js';`) + plusComp;
    })
    .join('\n');

  const notFoundEntries = infos
    .map((info, i) => ({ info, i }))
    .filter(({ info }) => info.isNotFound)
    .map(({ info, i }) => {
      const rel = rels[i].startsWith('src/pages/') ? rels[i].slice('src/pages/'.length) : path.relative(path.join(root, 'src', 'pages'), info.filePath).replace(/\\/g, '/');
      const dir = path.posix.dirname(rel);
      const prefix = dir === '.' ? '/' : '/' + dir;
      const f: string[] = [];
      const shellOff = routeShellOff(infos, compiled, i);
      if (shellOff) f.push('shell: false');
      // A shell-less document keeps the bundle: the bootstrap wraps its SSR
      // content into #app at boot, so it cannot be zero-JS.
      if (!shellOff && routeShipsNoJs(infos, compiled, i)) f.push('csr: false');
      const flags = f.length ? `, { ${f.join(', ')} }` : '';
      return { prefix, render: compose(i), flags };
    })
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const notFoundTable = `[\n${notFoundEntries.map((e) => `  ['${e.prefix}', ${e.render}${e.flags}],`).join('\n')}\n]`;

  // Pages/500.rose renders for routes whose render throws (a dead $data source).
  const errIdx = infos.findIndex((info) => info.isError);
  const errorRender = errIdx >= 0 ? compose(errIdx) : 'null';
  // The same routeShipsNoJs decision the not-found table carries, made here for the 500 page against its OWN chain: a zero-JS site's 500 must not //.
  const errorNoJs = errIdx >= 0 ? routeShipsNoJs(infos, compiled, errIdx) : false;

  
  const middlewareIdx = infos.findIndex((info) => info.isMiddleware);

  // The middleware's declared walls: `export const gated = ['/admin']` in
  // pages/_middleware.rose.
  let mwGatedPrefixes: string[] = [];
  if (middlewareIdx >= 0) {
    const mwRaw = await fs.promises.readFile(files[middlewareIdx], 'utf8');
    const script = splitScriptBlocks(mwRaw).script;
    const masked = maskCommentsAndStrings(script);
    const at = masked.search(/\bexport\s+const\s+gated\s*=\s*\[/);
    if (at >= 0) {
      const open = script.indexOf('[', at);
      const close = matchBracketMasked(masked, masked.indexOf('[', at));
      if (close < 0) {
        throw new RoseError('E-EXPORT', `${files[middlewareIdx]}: export const gated is not a closed array`, {
          file: files[middlewareIdx],
          hint: 'the value must be an array of string prefixes, e.g. export const gated = [\'/admin\']',
        });
      }
      const body = script.slice(open + 1, close);
      const items = [...body.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((x) => x[2]);
      const junk = body.replace(/(['"])((?:\\.|(?!\1).)*)\1/g, '').replace(/,/g, '');
      if (junk.trim() || items.some((s) => !s.startsWith('/'))) {
        throw new RoseError('E-EXPORT', `${files[middlewareIdx]}: export const gated accepts string path prefixes only`, {
          file: files[middlewareIdx],
          hint: `got ${JSON.stringify(body.trim())} - e.g. export const gated = ['/admin', '/vault']`,
        });
      }
      mwGatedPrefixes = items;
    }
  }

  // App-level lifecycle on the web (uniapp's App.vue parity, the mp exports already consume
  // it): src/app.rose's onLaunch/onShow/onHide/onError and globalData are stripped of …
  const appRosePath = layers.resolve('src/app.rose') ?? path.join(root, 'src', 'app.rose');
  let appClientBlock = '';
  if (fs.existsSync(appRosePath)) {
    const appRaw = await fs.promises.readFile(appRosePath, 'utf8');
    const script = splitScriptBlocks(appRaw).script;
    if (!script.trim()) {
      throw new RoseError('E-EXPORT', `${appRosePath}: an app.rose needs a <script> block with its lifecycle exports`, {
        file: appRosePath,
        hint: 'export function onLaunch() {...} (and optionally onShow/onHide/onError and a globalData object)',
      });
    }
    const plain = esbuild.transformSync(script, { loader: 'ts', format: 'esm', target: 'es2020' }).code;
    const findFn = (name: string): string | null => {
      const m = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(plain);
      if (!m) return null;
      let depth = 0;
      for (let i = m.index + m[0].length - 1; i < plain.length; i++) {
        if (plain[i] === '{') depth++;
        else if (plain[i] === '}') { depth--; if (depth === 0) {
          const head = /(?:export\s+)?((?:async\s+)?function\s+\w+\s*\([^)]*\))/.exec(m[0])![1];
          return `${head} {${plain.slice(m.index + m[0].length, i + 1)}`;
        } }
      }
      return null;
    };
    const launch = findFn('onLaunch');
    const show = findFn('onShow');
    const hide = findFn('onHide');
    const err = findFn('onError');
    const gd = /(?:export\s+)?const\s+globalData\s*=\s*(\{[\s\S]*?\n?\})\s*;?/.exec(plain)?.[1] ?? null;
    if (!launch && !show && !hide && !err && !gd) {
      throw new RoseError('E-EXPORT', `${appRosePath}: no lifecycle exports found in the script`, {
        file: appRosePath,
        hint: 'export function onLaunch() {...} (and optionally onShow/onHide/onError and a globalData object)',
      });
    }
    appClientBlock = `
// App-level lifecycle from src/app.rose: onLaunch once at boot, onShow/onHide
// on visibilitychange, onError on window.onerror, globalData on window.__rosetackApp.
// Guarded on window: the same bundle also runs in Node for SSR, where none of
// this exists (the same guard the lazy-hydration flag below uses).
if (typeof window !== 'undefined') {
window.__rosetackApp = ${gd ? `(${gd})` : '{}'};
${launch ? `var __appLaunch = ${launch};` : ''}
${show ? `var __appShow = ${show};` : ''}
${hide ? `var __appHide = ${hide};` : ''}
${err ? `var __appErr = ${err};` : ''}
var __appLaunched = false;
window.addEventListener('error', function (e) { if (typeof __appErr === 'function') { try { __appErr(e.error || new Error(e.message)); } catch (x) {} } });
window.addEventListener('unhandledrejection', function (e) { if (typeof __appErr === 'function') { try { __appErr(e.reason instanceof Error ? e.reason : new Error(String(e.reason))); } catch (x) {} } });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible' && typeof __appShow === 'function') { try { __appShow(); } catch (x) {} }
  if (document.visibilityState === 'hidden' && typeof __appHide === 'function') { try { __appHide(); } catch (x) {} }
});
}`;
  }


  const serverRoutes = pages
    .map(({ info, i }) => {
      
      const ownActions = new Set(compiled[i].actionNames);
      const compActions = componentActionsOf(i).filter((a) => !ownActions.has(a.name));
      const actionMap = [
        ...compiled[i].actionNames.map((n) => `${n}: ${n}_${i}`),
        ...compActions.map((a) => `${a.name}: ${a.name}_${a.j}`),
      ].join(', ');
      if (compiled[i].csr === false && compiled[i].needsClient) {
        throw new RoseError(
          'E-EXPORT',
          `${info.filePath}: csr = false but this route needs the client bundle ` +
          `(${(compiled[i].clientReasons ?? ['needs the client']).join(' + ')}).`,
          { file: info.filePath, hint: 'remove csr = false (the compiler decides zero-JS by itself), or remove the client-only code listed above' },
        );
      }
      if (compiled[i].csr === false) {
        const needy = layoutsOf(infos, i).find((li) => compiled[li].needsClient);
        if (needy !== undefined) {
          throw new RoseError(
            'E-EXPORT',
            `${info.filePath}: csr = false cannot ship under ${infos[needy].filePath} - the layout needs the client bundle ` +
            `(event wiring, onMount/onCleanup, refresh() or a server action).`,
            { file: info.filePath, hint: 'a layout needing the runtime bundles every route under it - drop csr = false here, or make the layout content-only' },
          );
        }
      }
      const mode = modeOf(i);
      const rule = ruleOf(i);
      const noJs = mode === 'zero-js' ? true : mode ? false : routeNoJs(i);
      const csrFlag = noJs ? ', csr: false' : '';
      const shellFlag = routeShellOff(infos, compiled, i) ? ', shell: false' : '';
      const bufferFlag = compiled[i].buffer || mode === 'buffered' ? ', buffer: true' : '';
      const signalFlag = compiled[i].controlSignal ? ', signal: true' : '';
      const guardFlag = compiled[i].guardName ? `, guard: beforeAction_${i}` : '';
      const modeFlag = mode ? `, mode: '${mode}'` : '';
      const ruleHeaders = rule?.headers ? `, ruleHeaders: ${JSON.stringify(rule.headers)}` : '';
      const ruleCache = rule?.cache?.maxAge !== undefined ? `, ruleCache: ${rule.cache.maxAge}` : '';
      const ruleTags = rule?.cache?.tags?.length ? `, ruleTags: ${JSON.stringify(rule.cache.tags)}` : '';
      const pprFlag = compiled[i].pprOn && !compiled[i].pprFallback ? ', ppr: true' : '';
      const ruleRedirect = rule?.redirect ? `, ruleRedirect: ${JSON.stringify(typeof rule.redirect === 'string' ? { to: rule.redirect, status: 308 } : { status: 308, ...rule.redirect })}` : '';
      // Sliced mode: the pattern's inline-bundle file. A zero-JS route ships no
      // script at all, so it has no slice (its document boots nothing).
      const sliceFlag = sliced && !noJs ? `, slice: '${sliceKey(info.pattern)}'` : '';
      return `{ pattern: '${info.pattern}', path: '${info.routePath}', render: ${compose(i)}, actions: ${actionMap ? `{ ${actionMap} }` : 'null'}${guardFlag}${csrFlag}${shellFlag}${bufferFlag}${signalFlag}${modeFlag}${pprFlag}${ruleHeaders}${ruleCache}${ruleTags}${ruleRedirect}${sliceFlag} }`;
    })
    .join(',\n  ');

  const appUsesAuth = compiled.some((c) => c.usesrosetackAuth);
  const appUsesNet = compiled.some((c) => /(?:^|[^\w$])\$(?:udp|tcp|listen|mqtt)\s*\(/.test((c.ssr || '') + (c.client || '') + (c.api || '')));
  const appUsesWs = compiled.some((c) => /(?:^|[^\w$])\$websocket\s*\(/.test((c.ssr || '') + (c.client || '') + (c.api || '')));

  const serverEntry = `
${serverImports}
import { renderMarkdown } from './content-md.ts';
${appUsesAuth ? "import crypto from 'node:crypto';" : "// no route references __rosetackAuth: the node:crypto auth helpers are omitted, keeping the bundle edge-loadable"}
${appUsesNet ? "import * as __rosetackDgram from 'node:dgram';\nimport * as __rosetackNet from 'node:net';" : "// no route opens a network listener ($udp/$tcp/$listen): the node:dgram/node:net imports are omitted, keeping the bundle edge-loadable"}
${appUsesWs ? "import * as __rosetackHttp from 'node:http';\nimport * as __rosetackCrypto from 'node:crypto';" : "// no route opens a WebSocket server ($websocket): the node:http/node:crypto imports are omitted, keeping the bundle edge-loadable"}
import { setState, persistState, clearRequestState, isolateRender, serializeState, resetRequestContext, runWithContext, clientAddress, installContextStore, setRequestQuery, getRequestQuery, getContext, takeCacheTags, serializeRequestCookies, isLocale, setLocales, localeList, localeDir, setStoreTransport, applyStorePatch, ActionError, StateDelta, setStateDelta, esc, beginServerIslands, resolveServerIslandsInline, flushServerIslands, pprBakeRun, pprFillRun, __startNetwork, __stopNetwork, $udp, $tcp, $listen, $websocket, $mqtt } from './runtime.js';

export { __startNetwork, __stopNetwork };
${runtimePlugins.length > 0
    ? `import { hooks as __pluginHooks, hasRequestHooks as __hasRequestHooks, hasResponseHooks as __hasResponseHooks } from './plugins.js';`
: `// no plugin declares a runtime hook, so there is no plugins
// module to import - the runners below stay no-ops and the servers call them
// unconditionally (one code path, no flags to keep in sync).
const __pluginHooks = [];
const __hasRequestHooks = false;
const __hasResponseHooks = false;`}


export async function runRequestHooks(ctx) {
  for (const p of __pluginHooks) {
    if (!p.onRequest) continue;
    try {
      const r = await p.onRequest(ctx, p.ctx);
      if (r instanceof Response) return r;
    } catch (err) {
      console.error('rosetack: plugin', p.name, 'onRequest failed:', err instanceof Error ? err.message : err);
    }
  }
  return null;
}

export async function runResponseHooks(ctx, res) {
  let out = res;
  for (const p of __pluginHooks) {
    if (!p.onResponse) continue;
    try {
      const r = await p.onResponse(ctx, out, p.ctx);
      if (r instanceof Response) out = r;
    } catch (err) {
      console.error('rosetack: plugin', p.name, 'onResponse failed:', err instanceof Error ? err.message : err);
    }
  }
  return out;
}


export const hasRequestHooks = __hasRequestHooks;
export const hasResponseHooks = __hasResponseHooks;

// P0-1: the query of the request being rendered, for $query().
export function setQuery(query) {
  setRequestQuery(query || {});
}


setLocales(${localesJson}, '${defaultLocale}');


// Live store channel: every $store write fans out to the browsers holding an open
// SSE connection AND (when forked) to sibling workers. The client set lives on
// globalThis so a dev hot-re-import (a fresh module instance) keeps serving the
// same live connections. __addStoreClient/__removeStoreClient are called by the
// host (cli serve worker / devWrap) as SSE connections open and close.
const __storeClients: Set<any> = (globalThis as any).__rosetack_storeClients || ((globalThis as any).__rosetack_storeClients = new Set());
function __broadcastStore(name: string, value: unknown): void {
  if (__storeClients.size === 0) return;
  const frame = 'event: store\\ndata: ' + JSON.stringify({ name: name, value: value }) + '\\n\\n';
  for (const res of __storeClients) {
    try { res.write(frame); } catch { __storeClients.delete(res); }
  }
}
setStoreTransport((name, value) => {
  __broadcastStore(name, value);
  if (typeof process !== 'undefined' && typeof process.send === 'function') process.send({ type: 'rosetack:store', name, value });
});
if (typeof process !== 'undefined' && typeof process.send === 'function') {
  process.on('message', (msg) => {
    if (msg && msg.type === 'rosetack:store') {
      applyStorePatch(msg.name, msg.value);
      __broadcastStore(msg.name, msg.value);
    }
  });
}
export function __addStoreClient(res: any): void { __storeClients.add(res); }
export function __removeStoreClient(res: any): void { __storeClients.delete(res); }


// (the cross-machine seam): the cluster relay above covers ONE machine.
export function __installStoreTransport(send: (name: string, value: unknown) => void): void {
  // Wrap, not replace: a cross-machine transport (a plugin's LISTEN/NOTIFY bus)
  // still fans out to this machine's live browsers on every patch.
  setStoreTransport((name, value) => { __broadcastStore(name, value); send(name, value); });
}
export function __deliverStorePatch(name: string, value: unknown): void {
  applyStorePatch(name, value);
  __broadcastStore(name, value);
}

// === Server islands === The page render writes each island's placeholder
// inline; the host then either splices the buffered content into it
// (renderPage, prerender, every non-web target) or streams each island's
// <template> after the shell (renderPageStream). beginServerIslands selects
// which, and resets the per-render queue.

export { localeList };
export const defaultLocale = '${defaultLocale}';

// Route params maps, re-exported for the build's prerender step: routePath -> the component's exported params (a static map or a function).
${pages.filter(({ i }) => compiled[i].hasParams).map(({ i }) => `import * as comp_${i} from './comp-${i}.ssr.js';`).join('\n')}

export const routeParams = {
  ${pages.filter(({ info, i }) => compiled[i].hasParams).map(({ info, i }) => `'${info.routePath}': comp_${i}.params`).join(',\n  ')}
};

// Routes whose component reads the request context (getContext()), mutates a shared store ($store()), reads the query ($query(), P0-1)
export const dynamicRoutes = [
  ${pages.filter(({ i }) => compiled[i].usesContext || compiled[i].cspNonce || compiled[i].buffer || compiled[i].controlSignal || compiled[i].needsClient || (compiled[i].pprOn && !compiled[i].pprFallback)).map(({ info }) => `'${info.routePath}'`).join(',\n  ')}
];

// Routes that the prerender function should skip (not bake into static files).
export const prerenderSkipRoutes = [
  ${pages.filter(({ i }) => compiled[i].usesContext || compiled[i].cspNonce || compiled[i].buffer || compiled[i].controlSignal || ['ssr', 'stream', 'buffered', 'csp'].includes(modeOf(i) ?? '')).map(({ info }) => `'${info.routePath}'`).join(',\n  ')}
];
// Partial prerendering: routePath -> true for pages whose STATIC SHELL bakes.
// Such a route is in prerenderSkipRoutes too (its dynamic half is per-request),
// and the host serves the baked shell and fills its holes - it must not full
// render the route or skip the bake because of the request reads.
export const pprRoutes = [
  ${pages.filter(({ i }) => compiled[i].pprOn && !compiled[i].pprFallback).map(({ info }) => `'${info.routePath}'`).join(',\n  ')}
];
// ppr pages the conservative hole analysis refused: plain SSR + one build warning.
export const pprFallbacks = [
  ${pages.filter(({ i }) => compiled[i].pprOn && compiled[i].pprFallback).map(({ info, i }) => `{ path: '${info.routePath}', why: ${JSON.stringify(compiled[i].pprFallback)} }`).join(',\n  ')}
];
// Render-mode map and rule metadata (headers, tags, redirect) used by the hosts.
export const routeModes = [
  ${pages.filter(({ i }) => modeOf(i) !== undefined).map(({ info, i }) => `{ pattern: '${info.pattern}', mode: '${modeOf(i)}' }`).join(',\n  ')}
];
export const ruleMetadata = [
  ${pages.filter(({ i }) => { const r = ruleOf(i); return !!r && (!!r.headers || !!r.cache || !!r.redirect); }).map(({ info, i }) => {
    const r = ruleOf(i)!;
    return `{ pattern: '${info.pattern}', headers: ${JSON.stringify(r.headers ?? {})}, tags: ${JSON.stringify(r.cache?.tags ?? [])}, redirect: ${JSON.stringify(r.redirect ?? null)} }`;
  }).join(',\n  ')}
];

// Which api routes opt into build-time baking (export const prerender = true): routePath -> boolean.
${apiRoutes.filter(({ i }) => compiled[i].hasPrerender).map(({ i }) => `import * as api_${i} from './comp-${i}.ssr.js';`).join('\n')}

export const apiPrerender = {
  ${apiRoutes.map(({ info, i }) => `'${info.routePath}': ${compiled[i].hasPrerender ? `api_${i}.prerender === true` : 'false'}`).join(',\n  ')}
};


export const revalidate = [
  ${pages.filter(({ i }) => (compiled[i].revalidate !== undefined || modeOf(i) === 'isr') && !compiled[i].usesContext && !compiled[i].pprOn).map(({ info, i }) => `{ pattern: '${info.pattern}', seconds: ${compiled[i].revalidate ?? (ruleOf(i)?.cache?.maxAge ?? 60)} }`).join(',\n  ')}
];

// Per-request render memo (export const cache = N): a dynamic route's whole renderPage result is memoized for N seconds.
// A page that reads getContext() holds per-request state (the middleware
// put the caller's identity there), so its render must not be memoized: the
// second request in the window replayed the FIRST request's whole page -
// another user's context, in the same slot. The revalidate list above
// already refuses such a page; the memo did not, and now it does too.
export const routeCaches = [
  ${pages.filter(({ i }) => (compiled[i].cache !== undefined || modeOf(i) === 'ssr' || modeOf(i) === 'isr') && !compiled[i].usesContext && !compiled[i].pprOn).map(({ info, i }) => `{ pattern: '${info.pattern}', seconds: ${compiled[i].cache ?? (ruleOf(i)?.cache?.maxAge ?? 60)}, tags: ${JSON.stringify(ruleOf(i)?.cache?.tags ?? [])} }`).join(',\n  ')}
];

// Opt-in rate limits (export const limit = { window, max }): enforced before a
// page action or an api handler runs, per caller address, fixed window.
export const routeLimits = [
  ${[...pages, ...apiRoutes].filter(({ i }) => compiled[i].limit).map(({ info, i }) => `{ pattern: '${info.pattern}', window: ${compiled[i].limit!.window}, max: ${compiled[i].limit!.max} }`).join(',\n  ')}
];

// Hot-cache key dimensions (export const hotVary = ['x-locale']): the shared
// server caches key on URL + cookie + accept-language only, so a route whose
// representation is negotiated on its own private header had one client's
// bytes replayed to another for a whole TTL (BUG.md AB) - and the app's only
// exits were a query tag (?l=, ?rv=) or no-store, which switches the cache off
// for the route entirely. Naming the headers here folds them into the key AND
// into the warm render that fills it, so every value gets its own entry and
// the cache keeps working.
export const routeHotVary = [
  ${[...pages, ...apiRoutes].filter(({ i }) => compiled[i].hotVary).map(({ info, i }) => `{ pattern: '${info.pattern}', dims: ${JSON.stringify(compiled[i].hotVary)} }`).join(',\n  ')}
];
export function hotVaryFor(pathname: string): string[] | null {
  for (const r of routeHotVary) if (matchRoute(r.pattern, pathname)) return r.dims;
  return null;
}
const __dynCache = new Map();
export function invalidateRenderCache(): void {
  __dynCache.clear();
}


// Application KV cache primitive (server-side, per-worker in-memory): a zero-dependency store for expensive computations.
const __kvStore = new Map<string, { v: unknown; exp: number }>();
// Content collections: src/content/<coll>/*.md scanned once at build time,
const contentCollections = ${JSON.stringify(scanContentDir(contentDir))};
export const kv = {
  get(key: string): unknown {
    const e = __kvStore.get(key);
    if (!e) return undefined;
    // Keep the original public contract: get() answers only a FRESH value.
    // The stale-while-revalidate path reads the expired entry through peek(),
    // so a caller using get() as a cache-hit check never sees old data.
    if (e.exp < Date.now()) return undefined;
    return e.v;
  },
  /** The entry regardless of expiry, for the stale-read path. */
  peek(key: string): { v: unknown; exp: number; stale?: boolean } | undefined {
    return __kvStore.get(key) as { v: unknown; exp: number; stale?: boolean } | undefined;
  },
  set(key: string, value: unknown, ttlSeconds = 300): void {
    if (__kvStore.size > 1000) {
      const cutoff = Date.now();
      for (const [k, e] of __kvStore) { if (e.exp < cutoff) __kvStore.delete(k); }
      if (__kvStore.size > 2000) __kvStore.clear(); 
    }
    __kvStore.set(key, { v: value, exp: Date.now() + ttlSeconds * 1000 });
  },
  del(key: string): void { __kvStore.delete(key); },
  has(key: string): boolean {
    const e = __kvStore.get(key);
    return !!e && e.exp >= Date.now();
  },
};
globalThis.__rosetackKvApi = { kv, kvMemo: $kv, requestDimensions: () => __kvRequestDimensions() };
globalThis.__rosetackContent = {
  list: (coll: string, filter?: { tag: string }) => {
    let items = contentCollections[coll] ?? [];
    if (filter?.tag) items = items.filter((e) => ((e.frontmatter.tags as string[] | undefined) ?? []).includes(filter.tag));
    return items.map((e) => ({ slug: e.slug, ...e.frontmatter }));
  },
  rss: (coll: string, opts: { title: string; origin: string; description?: string }) => {
    return buildRss(contentCollections[coll] ?? [], opts);
  },
  get: (coll: string, slug: string, vars?: Record<string, unknown>) => {
    const e = (contentCollections[coll] ?? []).find((x) => x.slug === slug);
    if (!e) return null;
    return { slug: e.slug, ...e.frontmatter, html: renderMarkdown(e.body, vars), toc: e.toc, readingTime: e.readingTime, wordCount: e.wordCount, excerpt: e.excerpt };
  },
};

const v = {
  validate(body: Record<string, unknown>, rules: Record<string, string[]>): { ok: boolean; errors: Record<string, string>; values: Record<string, unknown> } {
    const errors: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    for (const [field, ruleList] of Object.entries(rules)) {
      let val = body[field];
      for (const rule of ruleList) {
        if (val === undefined || val === null || val === "") {
          if (rule === "required") errors[field] = field + " is required";
          else if (rule.startsWith("default:")) val = rule.slice(8);
          continue;
        }
        if (rule === "string") val = String(val);
        else if (rule === "trim") val = String(val).trim();
        else if (rule === "number") {
          const num = Number(val);
          if (Number.isNaN(num)) errors[field] = field + " must be a number";
          else val = num;
        } else if (rule === "email") {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val))) errors[field] = field + " must be a valid email";
        } else if (rule.startsWith("min:")) {
          const min = Number(rule.slice(4));
          if (typeof val === "number" ? val < min : String(val).length < min) errors[field] = field + " must be at least " + min;
        } else if (rule.startsWith("max:")) {
          const max = Number(rule.slice(4));
          if (typeof val === "number" ? val > max : String(val).length > max) errors[field] = field + " must be at most " + max;
        }
      }
      values[field] = val;
    }
    return { ok: Object.keys(errors).length === 0, errors, values };
  },
};

// The background job scheduler. Kept in src/runtime/jobs.ts as the
// human-readable, independently tested source; embedded here so the generated
// server entry needs no extra module on disk.
type JobFn = () => void | Promise<void> | boolean | Promise<boolean>;

interface JobOptions {
  every?: number;
  cron?: string;
  once?: number;
  onError?: (err: unknown) => void;
}

interface JobStatus {
  name: string;
  kind: 'every' | 'cron' | 'once';
  running: boolean;
  runs: number;
  errors: number;
  lastRun?: number;
  lastError?: string;
}

interface JobRecord extends JobRecordStatus {
  fn: JobFn;
  everyMs?: number;
  expression?: string;
  due?: number;
  timer?: ReturnType<typeof setTimeout>;
  onError?: (err: unknown) => void;
  stopped: boolean;
}

interface JobRecordStatus {
  name: string;
  kind: 'every' | 'cron' | 'once';
  running: boolean;
  runs: number;
  errors: number;
  lastRun?: number;
  lastError?: string;
}

function cronFieldMatches(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    const step = part.split('/');
    const base = step[0]!;
    const stride = step.length > 1 ? Number(step[1]) : 1;
    if (!Number.isFinite(stride) || stride <= 0) continue;
    let lo = min;
    let hi = max;
    if (base !== '*') {
      const range = base.split('-');
      if (range.length > 1) {
        lo = Number(range[0]);
        hi = Number(range[1]);
      } else lo = hi = Number(base);
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    if (value >= lo && value <= hi && (value - lo) % stride === 0) return true;
  }
  return false;
}

function cronIsValid(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  return parts.length === 5 && parts.every((p) => /^[\d*,\-/]+$/.test(p));
}

function cronMatches(expression: string, at: Date): boolean {
  const [mi, hr, dom, mon, dow] = expression.trim().split(/\s+/) as string[];
  return cronFieldMatches(dom!, at.getDate(), 1, 31)
    && cronFieldMatches(mon!, at.getMonth() + 1, 1, 12)
    && (cronFieldMatches(dow!, at.getDay(), 0, 6) || (at.getDay() === 0 && cronFieldMatches(dow!, 7, 0, 7)))
    && cronFieldMatches(mi!, at.getMinutes(), 0, 59)
    && cronFieldMatches(hr!, at.getHours(), 0, 23);
}

function msUntilCron(expression: string, from: number): number {
  // A cron fires at most once per minute, so look only at minute boundaries.
  // Scanning from one second past the start used to match the CURRENT minute and re-fire the
  // job every second until the minute rolled over.
  const start = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let t = start; t <= start + 3_660_000; t += 60_000) {
    if (cronMatches(expression, new Date(t))) return Math.max(0, t - from);
  }
  return 60_000;
}

class JobScheduler {
  private jobs = new Map<string, JobRecord>();
  private started = false;
  private warned = new Set<string>();
  /** Injectable clock for deterministic tests; defaults to the wall clock. */
  now: () => Date = () => new Date();

  register(name: string, fn: JobFn, opts: JobOptions = {}): boolean {
    if (this.jobs.has(name) || !name || typeof fn !== 'function') return false;
    const spec = opts.every !== undefined ? 'every'
      : opts.cron !== undefined ? 'cron'
      : opts.once !== undefined ? 'once' : '';
    if (!spec) return false;
    const rec: JobRecord = {
      name, fn, kind: spec, running: false, stopped: false,
      runs: 0, errors: 0, onError: opts.onError,
    } as JobRecord;
    if (spec === 'every') {
      const ms = Number(opts.every) * 1000;
      if (!Number.isFinite(ms) || ms <= 0) return false;
      rec.everyMs = ms;
    } else if (spec === 'cron') {
      if (!cronIsValid(String(opts.cron))) return false;
      rec.expression = String(opts.cron);
    } else {
      const due = Number(opts.once) * 1000;
      if (!Number.isFinite(due) || due < 0) return false;
      rec.due = Date.now() + due;
    }
    this.jobs.set(name, rec);
    if (this.started) this.arm(rec);
    return true;
  }

  every(name: string, seconds: number, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { every: seconds, onError });
  }

  cron(name: string, expression: string, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { cron: expression, onError });
  }

  once(name: string, delaySeconds: number, fn: JobFn, onError?: (err: unknown) => void): void {
    this.register(name, fn, { once: delaySeconds, onError });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const rec of this.jobs.values()) {
      rec.stopped = false;
      this.arm(rec);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    const pending: Promise<void>[] = [];
    for (const rec of this.jobs.values()) {
      rec.stopped = true;
      if (rec.timer !== undefined) {
        clearTimeout(rec.timer);
        rec.timer = undefined;
      }
      if (rec.running) {
        pending.push(new Promise<void>((resolve) => {
          const wait = (): void => { if (rec.running) setTimeout(wait, 5); else resolve(); };
          wait();
        }));
      }
    }
    await Promise.all(pending);
  }

  cancel(name: string): void {
    const rec = this.jobs.get(name);
    if (!rec) return;
    rec.stopped = true;
    if (rec.timer !== undefined) {
      clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    this.jobs.delete(name);
  }

  cancelAll(): void {
    for (const name of [...this.jobs.keys()]) this.cancel(name);
  }

  status(): JobStatus[] {
    return [...this.jobs.values()].map((r) => ({
      name: r.name, kind: r.kind, running: r.running, runs: r.runs,
      errors: r.errors, lastRun: r.lastRun, lastError: r.lastError,
    }));
  }

  private arm(rec: JobRecord): void {
    if (rec.stopped || rec.timer !== undefined) return;
    let delay: number;
    if (rec.kind === 'every') delay = rec.everyMs!;
    else if (rec.kind === 'once') delay = Math.max(0, rec.due! - Date.now());
    else delay = msUntilCron(rec.expression!, Date.now());
    if (!Number.isFinite(delay) || delay < 0) return;
    rec.timer = setTimeout(() => {
      rec.timer = undefined;
      // A cron timer is a WAKEUP, not a permission to run. A busy event loop
      // can deliver it late, and msUntilCron's safety fallback can wake on a
      // non-matching minute; both must re-check before running the callback.
      if (rec.kind === 'cron' && !cronMatches(rec.expression!, this.now())) {
        if (!rec.stopped) this.arm(rec);
        return;
      }
      void this.fire(rec);
      if (rec.kind !== 'once' && !rec.stopped) this.arm(rec);
    }, Math.min(delay, 2 ** 31 - 1));
  }

  private async fire(rec: JobRecord): Promise<void> {
    if (rec.stopped || rec.running) return; // overlap guard
    rec.running = true;
    rec.runs++;
    rec.lastRun = Date.now();
    try {
      const result = await rec.fn();
      if (result === false) rec.stopped = true; // a job can ask to stop itself
    } catch (err) {
      rec.errors++;
      rec.lastError = err instanceof Error ? err.message : String(err);
      if (rec.onError) {
        try { rec.onError(err); } catch { /* an error hook cannot break the scheduler */ }
      } else if (!this.warned.has(rec.name)) {
        this.warned.add(rec.name);
        console.error('rosetack: job ' + rec.name + ' failed: ' + rec.lastError);
      }
    } finally {
      rec.running = false;
      if (rec.kind === 'once') this.jobs.delete(rec.name);
    }
  }
}

const jobs = new JobScheduler();

function installJobs(): void {
  const g = globalThis as unknown as { __rosetackJobs?: JobScheduler };
  g.__rosetackJobs = jobs;
}

function sse(handler: (send: (event: string, data: unknown) => void) => Promise<void> | void): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode("event: " + event + "\\ndata: " + JSON.stringify(data) + "\\n\\n"));
      };
      try {
        await handler(send);
      } finally {
        closed = true;
        try { controller.close(); } catch {  }
      }
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "connection": "keep-alive" },
  });
}
${appUsesNet ? `// The isomorphic runtime's $udp/$tcp reach Node's dgram/net only through these globals; injecting them at server boot is what lets __startNetwork() turn a registered spec into a bound socket.\n(globalThis as any).__rosetack_dgram = __rosetackDgram;\n(globalThis as any).__rosetack_net = __rosetackNet;` : ''}
${appUsesWs ? `// The isomorphic runtime's $websocket performs the RFC 6455 handshake (sha1) on a node:http upgrade socket; both reach it only through these globals.\n(globalThis as any).__rosetack_http = __rosetackHttp;\n(globalThis as any).__rosetack_crypto = __rosetackCrypto;` : ''}
globalThis.__rosetackExtras = { v, jobs, sse, udp: $udp, tcp: $tcp, listen: $listen, websocket: $websocket, mqtt: $mqtt };
globalThis.__rosetackJobs = jobs;
jobs.start();
${dataConfigGlobal}
${appUsesAuth ? `
const auth = {
  hashPassword(password: string): string {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(password, salt, 32).toString("hex");
    return salt + ":" + hash;
  },
  verifyPassword(password: string, stored: string): boolean {
    const [salt, hash] = stored.split(":");
    if (!salt || !hash) return false;
    const storedHash = Buffer.from(hash, "hex");
    const computed = crypto.scryptSync(password, salt, 32);
    if (storedHash.length !== computed.length) return false;
    return crypto.timingSafeEqual(storedHash, computed);
  },
  signSession(data: Record<string, unknown>, secret: string, ttlSeconds = 86400): string {
    const payload = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + ttlSeconds * 1000 })).toString("base64url");
    const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    return payload + "." + sig;
  },
  verifySession<T = Record<string, unknown>>(token: string, secret: string): T | null {
    const dot = token.lastIndexOf(".");
    if (dot < 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expect = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    try {
      if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    } catch { return null; }
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (data.exp < Date.now()) return null;
      return data as T;
    } catch { return null; }
  },
  csrfToken(secret: string, sessionId: string): string {
    return crypto.createHmac("sha256", secret).update(sessionId).digest("hex");
  },
  verifyCsrf(token: string, secret: string, sessionId: string): boolean {
    try {
      return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.csrfToken(secret, sessionId)));
    } catch { return false; }
  },
};
globalThis.__rosetackAuth = auth;
` : "// __rosetackAuth helpers omitted: no route references them (keeps the bundle free of node:crypto and edge-loadable)"}

// Concurrent missers on a cold key share ONE compute through this inflight map - the check-then-set shape alone lets N simultaneous cold readers hammer.
const __kvInflight = new Map<string, Promise<unknown>>();
/**
 * Cached computation. Three behaviours:
 *   - a fresh entry answers at once;
 *   - an EXPIRED entry answers with its stale value while ONE background
 *     recompute refreshes it (stale-while-revalidate) - a hot key whose TTL runs
 *     out must not make every concurrent reader wait on compute;
 *   - a cold key computes, and concurrent cold readers share that one compute
 *     through the inflight map (no thundering herd).
 *
 * fresh: true skips the stale answer and waits for the recompute.
 */
export async function $kv(
  key: string,
  compute: () => unknown | Promise<unknown>,
  ttlSeconds = 300,
  opts: { fresh?: boolean } = {},
): Promise<unknown> {
  const now = Date.now();
  const entry = kv.peek(key);
  if (entry && !opts.fresh) {
    if (entry.exp >= now) return entry.v;
    // Stale: refresh in the background, answer with the old value now.
    if (!__kvInflight.has(key)) {
      const refresh = (async () => {
        try {
          const v = await compute();
          if (v !== undefined) kv.set(key, v, ttlSeconds);
          return v;
        } catch (err) {
          // A failed refresh leaves the stale value serving; the TTL keeps it
          // from serving forever because the next reader retries.
          throw err;
        }
      })();
      __kvInflight.set(key, refresh);
      refresh.finally(() => { __kvInflight.delete(key); }).catch(() => {});
    }
    return entry.v;
  }
  if (entry && entry.exp >= now && opts.fresh) return entry.v;
  let p = __kvInflight.get(key);
  if (!p) {
    p = (async () => {
      const v = await compute();
      if (v !== undefined) kv.set(key, v, ttlSeconds);
      return v;
    })();
    __kvInflight.set(key, p);
    p.finally(() => { __kvInflight.delete(key); }).catch(() => {});
  }
  return p;
}
// Compiler-generated $kv declaration keys are memoized ACROSS requests, so the
// key has to name the request dimensions the compute body can read: cookie,
// query and accept-language. runMiddleware records them on the render context;
// a request without them (prerender, the client) folds in empty strings and
// the key stays stable. FNV-1a/32 - short, synchronous and dependency-free.
function __kvSearchOf(s) {
  s = String(s || '');
  return s.charAt(0) === '?' ? s.slice(1) : s;
}
function __kvFnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
/** The fingerprint a compiled $kv key appends to its scope/name. */
function __kvRequestDimensions() {
  const ctx = getContext();
  return __kvFnv1a(
    String(ctx.__rosetackCookie || '') + '\\u0000'
    + String(ctx.__rosetackSearch || '') + '\\u0000'
    + String(ctx.__rosetackLang || ''),
  );
}
export function isCachedRoute(pathname: string): boolean {
  return routeClass(pathname).cache !== null;
}
export function invalidatePath(pathname: string): number {
  let n = 0;
  for (const key of [...__dynCache.keys()]) {
    if (key.startsWith(pathname + '|')) { __dynCache.delete(key); n++; }
  }
  return n;
}
// The render memo is a shared store, so its key has to name the whole
// representation: URL + cookie alone let one visitor's render be replayed to
// another for the entire memo TTL whenever the route negotiates on a request
// header - accept-language first (BUG.md AB), then whatever the route itself
// declared with export const hotVary. dims is the caller-built negotiation
// fingerprint (accept-language plus the declared headers); it folds in here.
function __dynKey(pathname: string, cookieHeader: string, search: string, dims: string): string {
  let h = 0x811c9dc5;
  const c = (cookieHeader || '') + '\\u0000' + (dims || '');
  for (let i = 0; i < c.length; i++) {
    h ^= c.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // The query string is part of the cache key: routes like /search?q= or /archives?year= render different documents per query.
  return pathname + '|' + (search || '') + '|' + h.toString(16);
}
export function peekRenderCache(pathname: string, cookieHeader: string, search = '', dims = ''): ReturnType<typeof renderPage> | null {
  const cfg = routeClass(pathname).cache;
  if (!cfg) return null;
  const hit = __dynCache.get(__dynKey(pathname, cookieHeader, search, dims));
  return hit && hit.expires > Date.now() ? hit.page : null;
}
// NOTE : this memo caches renderPage's RETURN VALUE - pure HTML/state, NO
// set-cookie header (see the { html, state, head, status, ... } object at
// compiler/index.ts:5756). Set-Cookie is read only at the exit layer from the
// full Response ( list-header fix) and guarded at fillHot/refetchHot in
// , NOT here - there is nothing to guard in this layer. Do NOT add a
// set-cookie guard to this memo.
export async function renderPageCached(pathname: string, cookieHeader: string, search = '', dims = ''): Promise<ReturnType<typeof renderPage>> {
  const cfg = routeClass(pathname).cache;
  if (!cfg) return renderPage(pathname);
  const key = __dynKey(pathname, cookieHeader, search, dims);
  const hit = __dynCache.get(key);
  if (hit && hit.expires > Date.now()) {
    __dynCache.delete(key);
    __dynCache.set(key, hit);
    return hit.page;
  }
  // Stale-while-revalidate: an EXPIRED entry still answers instantly while one background render refreshes it - the TTL boundary never spikes.
  if (hit && !hit.refreshing) {
    hit.refreshing = true;
    // BUG.md A: this refresh runs AFTER the live response returned, so the module-global
    // requestQuery may already belong to a later request. Run the whole refresh inside its
    // OWN context (runWithContext) so seeding this entry's query and rendering never touch
    // the caller's request scope - the foreground request keeps its query/context untouched.
    const __q: Record<string, string> = {};
    new URLSearchParams(search || '').forEach((v, k) => { __q[k] = v; });
    runWithContext(() => {
      // Without a context store the query is a module-level value that runWithContext does
      // not swap, so snapshot and restore it HERE (inside the isolated scope) - the restore
      // is part of the background task and never runs in the caller's scope.
      const __prevQ = getRequestQuery();
      try {
        setRequestQuery(__q);
        return renderPage(pathname).then((fresh: any) => {
          // stale-if-error: a failing refresh keeps the last good page serving
          // for a short retry window instead of deleting it, which would make
          // the next request block on a render that is already failing.
          const e = __dynCache.get(key);
          if (e) {
            if (fresh.status === 200 && !fresh.redirect) {
              e.page = fresh;
              e.expires = Date.now() + cfg.seconds * 1000;
            } else {
              e.expires = Date.now() + 1000;
            }
            e.refreshing = false;
          }
        }).catch(() => {
          const e = __dynCache.get(key);
          if (e) { e.expires = Date.now() + 1000; e.refreshing = false; }
        })
          .finally(() => { setRequestQuery(__prevQ); });
      } catch (err) {
        setRequestQuery(__prevQ);
        __dynCache.delete(key);
        throw err;
      }
    });
    return hit.page;
  }
  // Miss: render with this request's query. The caller (edge/cli) already seeded
  // requestQuery; re-seed from the key's search so the cached entry stays self-consistent
  // even if a concurrent request overwrote the global during the await.
  const __q0: Record<string, string> = {};
  new URLSearchParams(search || '').forEach((v, k) => { __q0[k] = v; });
  setRequestQuery(__q0);
  const page = await renderPage(pathname);
  if (page.status === 200 && !page.redirect) {
    __dynCache.set(key, { page, expires: Date.now() + cfg.seconds * 1000 });
    if (__dynCache.size > 300) {
      __dynCache.delete(__dynCache.keys().next().value as string);
    }
  }
  return page;
}

// Pages/_middleware.rose: a Web-standard request handler that runs before every render on the server (pages, POSTs, api calls alike).
// Always a function, even when no _middleware exists: the hosts only call
// runMiddleware when this export is truthy, and runMiddleware records the
// request dimensions the compiler-generated $kv memo keys fold in.
const __appMiddleware = ${middlewareIdx >= 0 ? 'middlewareMod.handle ?? null' : 'null'};
export const middleware = __appMiddleware ?? (() => null);

// Routes whose DOCUMENTS ship without the client bundle ( decided by the compiler since #29): HTML + CSS only - no runtime, no state script.
export const noJsRoutes = [
  ${pages.filter(({ i }) => modeOf(i) === 'zero-js' || (modeOf(i) === undefined && routeNoJs(i))).map(({ info }) => `'${info.pattern}'`).join(',\n  ')}
];

export function isNoJs(pathname) {
  return routeClass(pathname).noJs;
}

// P0-2 (bug report): routes that exported "buffer = true".
export function isBuffered(pathname) {
  return routeClass(pathname).buffered;
}

export function renderModeFor(pathname) {
  return routeClass(pathname).mode;
}
export function redirectFor(pathname) {
  return routeClass(pathname).redirect;
}
export function cacheTagsFor(pathname) {
  return routeClass(pathname).cache?.tags ?? [];
}


export const routeHeaders = [
  ${pages.filter(({ i }) => compiled[i].headers || ruleOf(i)?.headers || modeOf(i) === 'ssr' || modeOf(i) === 'isr' || modeOf(i) === 'stream').map(({ info, i }) => {
    const cache = ruleOf(i)?.cache?.maxAge;
    const extra: Record<string, string> = {};
    // A ppr document's body differs per request: never publish a max-age.
    if (cache !== undefined && modeOf(i) !== 'ssg' && modeOf(i) !== 'isr' && !compiled[i].pprOn) extra['cache-control'] = `public, max-age=${cache}`;
    return `{ pattern: '${info.pattern}', headers: ${JSON.stringify({ ...(ruleOf(i)?.headers ?? {}), ...(compiled[i].headers ?? {}), ...extra })} }`;
  }).join(',\n  ')}
];

export function headersFor(pathname) {
  return routeClass(pathname).headers;
}


export const cspNonceRoutes = [
  ${pages.filter(({ i }) => compiled[i].cspNonce).map(({ info }) => `'${info.routePath}'`).join(',\n  ')}
];

export function cspNonce(pathname) {
  return routeClass(pathname).nonce;
}

// A Web-standard Request from whatever the host provides: the edge adapter passes one already; the Node server passes its IncomingMessage (plus).
function toWebRequest(raw, form) {
  if (raw instanceof Request) return raw;
  const init = { method: raw.method || 'GET', headers: new Headers(raw.headers || {}) };
  if (form) init.body = form;
  let u = raw.url || '/';
  if (u.startsWith('http://') || u.startsWith('https://')) {
    try { const p = new URL(u); u = p.pathname + p.search; } catch { u = '/'; }
  }
  return new Request('http://' + (raw.headers?.host || 'localhost') + u, init);
}


// The visitor's address, resolved once per request: a Node socket peer, or the
// platform header an edge runtime leaves (see clientAddress in the runtime).
export { clientAddress, getContext };

// Record the request dimensions a compiler-generated $kv memo key folds in.
// The hosts call runMiddleware for every request (the middleware export is
// always a function), so a page's $kv never serves one visitor's
// cookie/query/language-scoped value to another.
function __captureRequestDims(rawReq) {
  if (!rawReq) return;
  const h = rawReq.headers;
  const header = (name) => {
    if (!h) return '';
    if (typeof h.get === 'function') return h.get(name) || '';
    return String(h[name] ?? h[name.toLowerCase()] ?? '');
  };
  let search = '';
  try { search = __kvSearchOf(new URL(String(rawReq.url || '/'), 'http://localhost').search); } catch { /* a malformed url names no query */ }
  const ctx = getContext();
  ctx.__rosetackCookie = header('cookie');
  ctx.__rosetackSearch = search;
  ctx.__rosetackLang = header('accept-language').trim().toLowerCase();
  // One id per request, echoed on the response and readable in the page, a
  // middleware or a log line. An upstream id is reused only when it is a sane
  // token, so a client cannot inject log-breaking characters.
  const incoming = header('x-request-id').trim();
  ctx.requestId = /^[A-Za-z0-9._-]{1,200}$/.test(incoming) ? incoming : __newRequestId();
  // Mirror onto the raw request so the server can echo it without importing
  // the context store (the id must reach the response header).
  try { rawReq.__rosetackRequestId = ctx.requestId; } catch { /* a frozen request object still has the ctx copy */ }
}

/** A short, collision-resistant request id: time in base36 + random tail. */
function __newRequestId() {
  const rnd = Math.random().toString(36).slice(2, 10);
  return Date.now().toString(36) + '-' + rnd;
}

export async function runMiddleware(rawReq, form, fresh = true) {
  // fresh=false: a second call for the same request (the edge gate/data branches after
  // the initial middleware) must NOT wipe the query/context the first call set up.
  if (fresh) resetRequestContext();
  if (!rawReq) return null;
  __captureRequestDims(rawReq);
  if (!middleware) return null;
  const remote = clientAddress(rawReq);
  if (remote) getContext().remoteAddress = remote;
  const res = await middleware(toWebRequest(rawReq, form));
  return res || null;
}

const routes = [
  ${serverRoutes}
];

// API routes (pages/api/*.rose): pattern -> HTTP-method handlers. They never render HTML and never reach the client bundle.
const apiRoutes = [
  ${apiRoutes.map(({ info, i }) => {
    const handlers = (compiled[i].apiMethods ?? []).map((n) => `${n}: ${n}_${i}`).join(', ');
    return `{ pattern: '${info.pattern}', path: '${info.routePath}', handlers: { ${handlers} } }`;
  }).join(',\n  ')}
];

// Not-found pages, deepest segment first: the root 404.rose ('/') and any
// pages/<seg>/_notfound.rose, each already composed with its layout chain.
// notFoundFor picks the nearest one up the path - an /admin miss answers
// the admin 404, a public miss the site's - and notFoundPage is the whole
// answer (real 404 status, or the built-in plain 404 when the app has none).
const notFoundRoutes = ${notFoundTable};
const notFoundFor = (pathname) => {
  for (const [prefix, render] of notFoundRoutes) {
    if (prefix === '/' || pathname === prefix || pathname.startsWith(prefix + '/')) return render;
  }
  return null;
};

const notFoundFlags = (pathname) => {
  for (const [prefix, render, flags] of notFoundRoutes) {
    if (prefix === '/' || pathname === prefix || pathname.startsWith(prefix + '/')) return flags || null;
  }
  return null;
};
const notFoundPage = async (pathname) => {
  const nf = notFoundFor(pathname);
  if (nf) {
    const flags = notFoundFlags(pathname) || {};
    // A zero-JS not-found document carries no state script (the shell drops it)
    const noJs = flags.csr === false;
    const page = await renderFallback(pathname, nf, noJs);
    // __notFound stamps the document so the client boot paints THIS route instead of re-rendering the matched one: a catch-all whose resolver threw.
    // The shell drops the state script for a zero-JS document, so keeping the
  // stamp in the returned state costs nothing and lets renderPage() (and the
  // client boot) still see __notFound / __route.
  return { ...page, ...flags, status: 404, setCookies: serializeRequestCookies() ?? [], state: JSON.stringify({ ...(noJs ? {} : JSON.parse(page.state)), __route: pathname, __notFound: true }) };
  }
  // A cookie set before notFound() must survive the 404, exactly like a redirect.
  return { html: '<h1>404</h1><p>Page not found</p>', state: JSON.stringify({ __route: pathname, __notFound: true }), head: [], status: 404, setCookies: serializeRequestCookies() ?? [], ...docAttrs(pathname) };
};


const errorPage = ${errorRender};


export function docAttrs(pathname) {
  const c = routeClass(pathname);
  return { lang: c.lang, dir: c.dir };
}

// Paint a fallback page (404/500) and serialize its state.
async function renderFallback(pathname, render, noJs = false) {
  // Split mode: the not-found entry's render is a loader object —resolve it through getRender (which memoizes the composed function) exactly like.
  let fn = render;
  if (typeof fn !== 'function' && fn && typeof fn.load === 'function') {
    
    fn = (await fn.load()).render;
  }
  const { html, head } = extractHead(await fn([], ''));
  // The shell omits the state script for a zero-JS route, so keep the real state
  // here: renderPage() still needs __route and the route params, and the
  // document stays script-free because the shell (not this string) decides.
  const state = JSON.stringify({ __route: pathname, ...JSON.parse(serializeState()) });
  return { html, state, head, ...docAttrs(pathname) };
}

export function matchRoute(pattern, pathname) {
  // Q0 (bug report): one canonical URL per route.
  pathname = pathname.replace(/\\/+$/, '') || '/';
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  
  const last = patternParts[patternParts.length - 1];
  if (last && (last.startsWith('*') || last.startsWith('**'))) {
    const fixed = patternParts.slice(0, -1);
    if (pathParts.length < fixed.length) return false;
    if (last.startsWith('*') && !last.startsWith('**') && pathParts.length === fixed.length) return false;
    for (let i = 0; i < fixed.length; i++) {
      if (fixed[i].startsWith(':')) continue;
      if (fixed[i] !== pathParts[i]) return false;
    }
    return true;
  }
  if (patternParts.length !== pathParts.length) return false;
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) continue;
    if (patternParts[i] !== pathParts[i]) return false;
  }
  return true;
}

// Every predicate the servers ask before a render - canStream, isNoJs, isBuffered, shellOff, cspNonce, headersFor, docAttrs.
function routeClass(pathname) {
  let c = __routeClass.get(pathname);
  if (c) return c;
  let route = null;
  let ruleMode = null;
  for (const r of routeModes) if (matchRoute(r.pattern, pathname)) { ruleMode = r.mode; break; }
  let ruleTags = [];
  let ruleRedirect = null;
  for (const r of ruleMetadata) if (matchRoute(r.pattern, pathname)) {
    ruleTags = r.tags ?? [];
    ruleRedirect = r.redirect ?? null;
    break;
  }
  let stream = ruleMode === 'stream';
  if (ruleMode && ruleMode !== 'stream') stream = false;
  let buffered = ruleMode === 'buffered';
  let shell = false;
  let lang = defaultLocale;
  let dir = localeDir(defaultLocale);
  let first = true;
  for (const r of routes) {
    if (!matchRoute(r.pattern, pathname)) continue;
    if (route === null) route = r;
    if (r.shell === false) shell = true;
    if (r.buffer || r.signal || (!ruleMode && r.mode === 'buffered')) buffered = true;
    const langIdx = r.pattern.split('/').indexOf(':lang');
    if (!ruleMode && langIdx < 0) {
      stream = true;
    } else if (!ruleMode && isLocale(pathname.split('/')[langIdx])) {
      stream = true;
      // docAttrs answers from the FIRST matching route alone: its locale, or
      if (first) {
        const l = pathname.split('/')[langIdx];
        lang = l;
        dir = localeDir(l);
      }
    }
    first = false;
  }
  let noJs = false;
  for (const p of noJsRoutes) if (matchRoute(p, pathname)) { noJs = true; break; }
  let nonce = false;
  for (const p of cspNonceRoutes) if (matchRoute(p, pathname)) { nonce = true; break; }
  let headers = null;
  for (const r of routeHeaders) if (matchRoute(r.pattern, pathname)) { headers = r.headers; break; }
  let cache = null;
  for (const r of routeCaches) if (matchRoute(r.pattern, pathname)) { cache = r; break; }
  if (cache && ruleTags.length) cache = { ...cache, tags: ruleTags };
  if (ruleMode === 'csp') nonce = true;
  c = { route, mode: ruleMode, redirect: ruleRedirect, stream, buffered, shell, noJs, nonce, headers, cache, lang, dir, slice: route ? (route.slice ?? null) : null, ppr: route ? (route.ppr === true) : false };
  if (__routeClass.size >= 2000) {
    const oldest = __routeClass.keys().next().value;
    if (oldest !== undefined) __routeClass.delete(oldest);
  }
  __routeClass.set(pathname, c);
  return c;
}
const __routeClass = new Map();

// Sliced inline: which dist/slices/<key>.js this pathname's document inlines.
// null for a path that matches no route (the 404 document inlines the
// runtime-only core) and for a zero-JS route (no script at all). The CLI and
// the edge adapter ask this instead of re-deriving pattern -> file; the
// export's existence is also how the edge adapter detects sliced mode.
${sliced ? `export function sliceKeyFor(pathname) {
  return routeClass(pathname).slice;
}` : '// inline/split mode: no per-route bundle files exist'}

// Head blocks (one per component in the route chain) are pulled out of the page html: the shell injects them into <head>.
function extractHead(rendered) {
  const head = [];
  const html = rendered.replace(/<!--\u27e6h:(\\d+)\u27e7-->([\\s\\S]*?)<!--\u27e6\\/h:\\1\u27e7-->/g, (_, id, content) => {
    head.push(content);
    return '<!--\u27e6h:' + id + '\u27e7--><!--\u27e6/h:' + id + '\u27e7-->';
  });
  return { html, head };
}

// Form: the submitted FormData of a progressive-enhancement POST.
export async function renderPage(pathname, form, options) {
  // Renders DO overlap in one process: prod-server warms every route in the background at startup.
  return isolateRender(() => renderPageIsolated(pathname, form, options));
}

async function renderPageIsolated(pathname, form, options) {
  clearRequestState();
  // The buffered island mode: a server island's body is rendered here, inline,
  // in declaration order - no streaming machinery on this path.
  beginServerIslands('buffer');
  // Cold-start readiness gate (Oboext #8): await the app's published DB-ready promise before any $data() read.
  const appReady = globalThis.__rosetackAppReady;
  if (appReady) await appReady;
  const route = routeClass(pathname).route;
  if (route) {
      const patternParts = route.pattern.split('/');
      const pathParts = pathname.split('/');
      for (let i = 0; i < patternParts.length; i++) {
        const seg = patternParts[i];
        if (seg.startsWith(':')) setState(seg.slice(1), pathParts[i]);
        
        else if (seg.startsWith('*')) setState(seg.replace(/^\\*+/, ''), pathParts.slice(i));
      }
 // I18n: a [lang] segment naming no dictionary is a 404 - the URL is the contract.
      const langIdx = patternParts.indexOf(':lang');
      if (langIdx >= 0 && !isLocale(pathParts[langIdx])) {
  
        return await notFoundPage(pathname);
      }
 
      const docLang = langIdx >= 0 ? pathParts[langIdx] : defaultLocale;
 // The action dispatch. The page's guard (exported beforeAction) runs FIRST and vetoes with an ActionError - the action-level permission check.
      let actionStatus = 0;
      if (form && route.actions) {
        const actionName = form.get('__action') || 'action';
        const fn = route.actions[actionName];
        if (fn) {
          try {
            if (route.guard) await route.guard(actionName, form);
            const patch = await fn(form);
            if (patch && typeof patch === 'object') {
              for (const key of Object.keys(patch)) {
                const v = patch[key];
                // An incremental patch is RECORDED, not applied: the render's own state declarations apply.
                if (v instanceof StateDelta) setStateDelta(key, v);
                else setState(key, v);
              }
            }
          } catch (err) {
            if (err instanceof ActionError) {
              setState('actionError', { action: actionName, message: err.message, code: err.code, field: err.field });
              actionStatus = err.code;
            } else if (err && err.__rosetack === 'redirect') {
              
              return { redirect: err.path, status: err.status ?? 303, setCookies: serializeRequestCookies() ?? [], ...docAttrs(pathname) };
            } else if (err && err.__rosetack === 'notFound') {
  
              return await notFoundPage(pathname);
            } else {
              throw err;
            }
          }
        }
      }
      let rendered;
      try {
        rendered = extractHead(await resolveServerIslandsInline(await route.render([], '')));
      } catch (err) {
        // The control-flow pair: redirect() and notFound() are THROWN from inside the render (a $data body resolving a slug that no longer exists).
        const signal = err && err.__rosetack;
        if (signal === 'redirect') {
          return { redirect: err.path, status: err.status ?? 307, setCookies: serializeRequestCookies() ?? [], ...docAttrs(pathname) };
        }
        if (signal === 'notFound') {
          return await notFoundPage(pathname);
        }
        
        console.error('rosetack: render failed for', pathname, err instanceof Error ? err.message : err);
        // F10: in dev the response body carries the real error —message, file:line and the fix hint.
        let devDetail = '';
        if (process.env.rosetack_DEV === '1' && err) {
          const msg = esc(err instanceof Error ? err.message : String(err));
          const file = esc(String(err.file || ''));
          const line = err.line != null ? esc(String(err.line)) : '';
          const hint = esc(String(err.hint || ''));
          const stack = esc(err instanceof Error ? (err.stack || '').split('\\n').slice(1, 7).join('\\n') : '');
          devDetail = '<div style="margin:24px auto;max-width:860px;font:13px/1.6 ui-monospace,monospace;background:#1b1b1f;color:#e6e6ea;border:1px solid #3a3a42;border-radius:10px;padding:20px 24px;text-align:left;white-space:pre-wrap;word-break:break-word">'
            + '<div style="font:600 15px/1.4 system-ui,sans-serif;color:#ff8b8b">Render failed: ' + esc(pathname) + '</div>'
            + '<div style="margin:10px 0 0;color:#ffd479">' + msg + '</div>'
            + (file ? '<div style="margin:6px 0 0;color:#9ad1ff">' + file + (line ? ':' + line : '') + '</div>' : '')
            + (hint ? '<div style="margin:10px 0 0;color:#9fe8b0">Fix: ' + hint + '</div>' : '')
            + (stack ? '<pre style="margin:12px 0 0;color:#8f8f9a">' + stack + '</pre>' : '')
            + '</div>';
        }
        if (errorPage) {
          // ErrorNoJs is a compile-time constant (see the errorNoJs declaration beside errorRender): a zero-JS site's 500 carries no state script.
          const fb = await renderFallback(pathname, errorPage, ${errorNoJs});
          return { ...fb, html: fb.html + devDetail, status: 500${errorNoJs ? ', csr: false' : ''} };
        }
        return { html: '<h1>500</h1><p>Something went wrong rendering this page.</p>' + devDetail, state: '{}', head: [], status: 500, ...docAttrs(pathname) };
      }
      // __route tells the bootstrap which route this document was rendered for.
      // A zero-JS document ships no state script (the shell drops it), so its
      // buffered state stays empty; the params are already in the rendered html.
      const noJs = route.csr === false;
      let state = '{}';
      // A zero-JS document ships no state script (the shell drops it), so its
      // buffered state stays empty - UNLESS the caller asked for the state
      // itself: the native data channel (/__rosetack/data) serves clients that
      // cannot run the render, so withState must serialize even a zero-JS
      // route's $data output (the params alone are not enough there).
      if (!noJs || actionStatus !== 0 || options?.withState) {
        const s = serializeState();
        state = '{"__route":' + JSON.stringify(pathname) + (s.length > 2 ? ',' + s.slice(1) : '}');
      }
 // Csr ( auto since #29): false when the compiler found nothing in the route's chain that needs the client (or the route asserted csr = false) .
      // AR (BUG.md): cookies a middleware or page collected via $setCookie ride
      // the render result so every server can merge them into the final
      // response headers - the seam that makes sliding session expiry work
      // without short-circuiting the render.
      const setCookies = (serializeRequestCookies() ?? []) as string[];
      return { html: rendered.html, state, head: rendered.head, setCookies, status: actionStatus || 200, csr: route.csr !== false, shell: route.shell !== false, lang: docLang, dir: localeDir(docLang) };
  }
  return await notFoundPage(pathname);
}

// === PPR (partial prerendering) === The build bakes a ppr page's static shell
// through renderPprShell; the request path calls renderPprFill, which
// renders ONLY the hole content against the live request. The shell bytes are
// the baked document itself (dist/<route>/index.html), so the static half is
// never re-rendered at request time.
/** The shell bake: holes become ⟦ppr⟧ placeholders. */
export async function renderPprShell(pathname, form, options) {
  const bake = await pprBakeRun(() => renderPage(pathname, form, options));
  const page = bake.result;
  // holes counts the placeholders: the same number every fill must supply.
  return { ...page, pprHoles: bake.holes.length, pprBody: page.html };
}

/** Does this pathname match a route whose empty shell can be filled? */
export function pprFor(pathname) {
  const c = routeClass(pathname);
  return c.ppr ? { ppr: true } : null;
}

/**
 * The request-time half: render only the holes and report them in order.
 * emit receives each hole's html as it renders (the server streams it into
 * the baked shell); the returned STATE is request-accurate for the tail script.
 */
export async function renderPprFill(pathname, emit) {
  const fill = await pprFillRun(() => renderPage(pathname), emit);
  return { ...fill.result, pprHoles: fill.holes };
}

// Would renderPageStream handle this path? (matched route = stream, anything
export function canStream(pathname) {
  return routeClass(pathname).stream;
}


export function shellOff(pathname) {
  return routeClass(pathname).shell;
}

// === API routes === The /api namespace answers JSON, never HTML: an API client that hits an unknown path must not receive the SPA shell.
export function isApi(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function toResponse(out) {
  if (out instanceof Response) return out;
  if (out === undefined || out === null) return new Response(null, { status: 204 });
  return new Response(JSON.stringify(out), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

export async function handleApi(method, pathname, request) {
  for (const route of apiRoutes) {
    if (matchRoute(route.pattern, pathname)) {
      // HEAD answers like GET with the body dropped by the host, which is the
      // HTTP contract every static server here already honors. It used to 405
      // on every route that only exported GET - the one method a health
      // check, an uptime monitor or a head-of-request probe actually sends.
      const verb = method === 'HEAD' && !route.handlers.HEAD ? 'GET' : method;
      // hasOwn, not a bare index: the handlers table is an object literal, so a
      // request line naming constructor, toString or valueOf used to find
      // Object.prototype's member and CALL it as the handler - a 200 whose
      // body was the prototype's return value, or a TypeError from the
      // dispatch. Not reachable through Node's HTTP parser (it rejects those
      // methods), but the edge adapter and rosetack/test pass the method through.
      const fn = Object.prototype.hasOwnProperty.call(route.handlers, verb) ? route.handlers[verb] : null;
      if (!fn) {
        return new Response(JSON.stringify({ error: 'method not allowed' }), {
          status: 405,
          headers: { 'content-type': 'application/json', allow: Object.keys(route.handlers).join(', ') },
        });
      }
      // A dynamic segment's value reaches the handler through the request
      // context: getContext().params.id for pages/api/posts/[id].rose. The
      // pattern MATCHED before, but the captured value went nowhere - the
      // docs promised "dynamic segments work", and a handler that cannot
      // read its own param is a 200-shaped lie. The bag is per-request
      // (the servers run each request in its own context scope), so this
      // cannot leak across requests.
      try {
        const patternParts = route.pattern.split('/');
        const pathParts = pathname.split('/');
        const params = {};
        for (let i = 0; i < patternParts.length && i < pathParts.length; i++) {
          const seg = patternParts[i];
          if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(pathParts[i]);
          else if (seg.startsWith('*')) params[seg.replace(/^\\*+/, '')] = pathParts.slice(i).map(decodeURIComponent);
        }
        // The bag must describe THIS request: a host without a context store
        // (the edge adapter, rosetack/test) reuses one module-level object, so a
        // static route used to inherit the previous request's params - a
        // /api/posts/42 call made /api/health report an id it was never sent.
        // Assigning (rather than only when non-empty) drops the stale value.
        getContext().params = params;
        getContext().url = pathname + (new URL(request.url).search || '');
      } catch { /* a malformed segment must not kill the dispatch */ }
      try {
        // HEAD runs the GET handler and returns its Response untouched: the
        // host drops the body, and the headers a HEAD must report (the app's
        // own, plus the framework ETag the exit derives from the bytes) stay
        // exactly those of the GET. Returning an empty body here instead would
        // hand the caller a response with no validator at all.
        return toResponse(await fn(request));
      } catch (err) {
        
        const signal = err && err.__rosetack;
        if (signal === 'redirect') {
          return new Response(JSON.stringify({ error: 'redirect', location: err.path }), {
            status: err.status ?? 307,
            headers: { 'content-type': 'application/json', location: err.path },
          });
        }
        if (signal === 'notFound') {
          return new Response(JSON.stringify({ error: 'not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw err;
      }
    }
  }
  return new Response(JSON.stringify({ error: 'not found' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}

// BC: $data (and any server code) may call fetch('/api/...') with a RELATIVE
// url. Node's fetch needs an absolute one, so every such call used to throw
// and push pages into middleware-preload workarounds. Route the relative call
// to this bundle's own handleApi: same process, the calling request's context
// (its bag rides along), zero network. An absolute url keeps the platform
// fetch. The context's params/url are saved around the dispatch - the api
// handler writes its own, and the page's must still be there when the await
// returns. Symbol.for keeps a dev hot-reload from stacking the wrapper: every
// reload re-patches onto the one true native fetch, never onto the last patch.
const __NATIVE_FETCH = Symbol.for('rosetack.nativeFetch');
if (!globalThis[__NATIVE_FETCH]) globalThis[__NATIVE_FETCH] = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : '';
  if (!raw.startsWith('/api/') && raw !== '/api') return globalThis[__NATIVE_FETCH](input, init);
  let req;
  try {
    req = new Request('http://rosetack.internal' + raw, init);
  } catch {
    return globalThis[__NATIVE_FETCH](input, init);
  }
  const u = new URL(req.url);
  let ctx = null;
  try { ctx = getContext(); } catch { /* no context store (edge/test) - fine */ }
  const savedParams = ctx?.params;
  const savedUrl = ctx?.url;
  try {
    return await handleApi((init?.method ?? 'GET').toUpperCase(), u.pathname, req);
  } finally {
    if (ctx) { ctx.params = savedParams; ctx.url = savedUrl; }
  }
};

// A default export the platform runtimes accept. Vercel's Node runtime scans
// the bundle and refuses an entry whose default is not a function or an
// http.Server (BUG-009: the refusal named /var/task/server.js - THIS file).
// The floor answers GET documents through the same render the Node server
// uses; the full protocol - streaming, server actions, api dispatch, per-route
// headers - remains prod.mjs / rosetack serve, or the deploy/api entry, which
// wraps this bundle's named exports through the edge adapter.
export default async function rosetackNodeEntry(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('allow', 'GET, HEAD');
      res.end('<h1>405</h1><p>This bare entry answers documents only - run rosetack serve for the full protocol.</p>');
      return;
    }
    const page = await renderPage(url.pathname);
    if (page.redirect) {
      res.statusCode = page.status ?? 302;
      res.setHeader('location', page.redirect);
      res.end();
      return;
    }
    res.statusCode = page.status ?? 200;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const attrs = (page.lang ? ' lang="' + page.lang + '"' : '') + (page.dir ? ' dir="' + page.dir + '"' : '');
    res.end('<!DOCTYPE html><html' + attrs + '><head>' + (page.head ?? []).join('') + '</head><body><div id="app">' + page.html + '</div><script id="__rosetack_state" type="application/json">' + (page.state ?? '{}').replace(/</g, '\\u003c') + '</script></body></html>');
  } catch {
    res.statusCode = 500;
    res.end('<h1>500</h1><p>Page not rendered</p>');
  }
}

// === Streaming SSR === The static shell (doctype, <head>, body + container open) flushes BEFORE the - possibly slow - render completes: the first byte.
// Trade-off: waiting the whole render before the shell would turn streaming into buffered rendering (no first byte until $data returns); writing the shell
// up front would commit a 200 before a fast-failing render can report 500. So the shell is held for at most this long: a render that finishes (or fails)
// inside the window decides the status first, a slower one flushes the shell and gets its failure reported in-band. An app tunes the window with
// rosetack.config.js stream.shellDelayMs (the baked default), ROSETACK_STREAM_SHELL_DELAY_MS or globalThis.__rosetackStreamShellDelayMs at runtime;
// 0 flushes the shell immediately - a render that fails synchronously still reports 500 first, because its rejection beats the 0ms timer.
const STREAM_SHELL_DELAY_DEFAULT_MS = ${streamShellDelayDefault};
function streamShellDelayMs() {
  const globalOverride = typeof globalThis !== 'undefined' ? globalThis.__rosetackStreamShellDelayMs : undefined;
  const envOverride = typeof process !== 'undefined' && process.env ? process.env.ROSETACK_STREAM_SHELL_DELAY_MS : undefined;
  const raw = globalOverride != null ? globalOverride : envOverride;
  const n = Number(raw);
  return raw != null && raw !== '' && Number.isFinite(n) && n >= 0 ? n : STREAM_SHELL_DELAY_DEFAULT_MS;
}

export async function renderPageStream(pathname, write, shellOpen, clientTag, onError) {
  // Isolated for the same reason as renderPage: a streaming render awaits inside route.render()
  return isolateRender(() => renderPageStreamIsolated(pathname, write, shellOpen, clientTag, onError));
}

async function renderPageStreamIsolated(pathname, write, shellOpen, clientTag, onError) {
  clearRequestState();
  // Cold-start readiness gate (Oboext #8): same contract as renderPage —await the app's published DB-ready promise before streaming the shell.
  const appReady = globalThis.__rosetackAppReady;
  if (appReady) await appReady;
  const route = routeClass(pathname).route;
  if (route) {
      // A zero-JS document has no client to adopt a streamed template: its
      // islands resolve inline like any buffered render. Every other route
      // streams each island's template after the shell.
      beginServerIslands(route.csr === false ? 'buffer' : 'stream');
      const patternParts = route.pattern.split('/');
      const pathParts = pathname.split('/');
      for (let i = 0; i < patternParts.length; i++) {
        const seg = patternParts[i];
        if (seg.startsWith(':')) setState(seg.slice(1), pathParts[i]);
        
        else if (seg.startsWith('*')) setState(seg.replace(/^\\*+/, ''), pathParts.slice(i));
      }
      // i18n: an unknown locale must 404 BEFORE the shell flushes - a
      const langIdx = patternParts.indexOf(':lang');
      if (langIdx >= 0 && !isLocale(pathParts[langIdx])) return 404;
      // F10: dev carries the real error in the body here too - the shell is already out.
      let devDetail = '';
      const detail = (err) => {
        if (process.env.rosetack_DEV !== '1' || !err) return '';
        const msg = esc(err instanceof Error ? err.message : String(err));
        const file = esc(String(err.file || ''));
        const line = err.line != null ? esc(String(err.line)) : '';
        const hint = esc(String(err.hint || ''));
        const stack = esc(err instanceof Error ? (err.stack || '').split('\\n').slice(1, 7).join('\\n') : '');
        return '<div style="margin:24px auto;max-width:860px;font:13px/1.6 ui-monospace,monospace;background:#1b1b1f;color:#e6e6ea;border:1px solid #3a3a42;border-radius:10px;padding:20px 24px;text-align:left;white-space:pre-wrap;word-break:break-word">'
          + '<div style="font:600 15px/1.4 system-ui,sans-serif;color:#ff8b8b">Render failed: ' + esc(pathname) + '</div>'
          + '<div style="margin:10px 0 0;color:#ffd479">' + msg + '</div>'
          + (file ? '<div style="margin:6px 0 0;color:#9ad1ff">' + file + (line ? ':' + line : '') + '</div>' : '')
          + (hint ? '<div style="margin:10px 0 0;color:#9fe8b0">Fix: ' + hint + '</div>' : '')
          + (stack ? '<pre style="margin:12px 0 0;color:#8f8f9a">' + stack + '</pre>' : '')
          + '</div>';
      };
      const nonce = routeClass(pathname).nonce;
      // The head content rides in the streamed body (page/layout <style> applies on first paint, no FOUC); a nonce route
      // strips to markers because applyHead re-injects it under the nonce.
      const finish = (html) => nonce ? extractHead(html).html : html;
      let shellWritten = false;
      let html;
      const renderP = route.render([], '');
      let holdTimer;
      const timedOut = await Promise.race([
        renderP.then(() => false, () => false),
        new Promise((r) => { holdTimer = setTimeout(() => r(true), streamShellDelayMs()); }),
      ]);
      clearTimeout(holdTimer);
      if (timedOut) {
        // The render is still running: flush the shell now (the first byte) and await it below.
        shellWritten = true;
        write(shellOpen);
      }
      try {
        html = finish(await renderP);
        // A zero-JS document has no client to adopt a streamed template: resolve
        // its islands inline, exactly like a buffered render.
        if (route.csr === false) html = await resolveServerIslandsInline(html);
      } catch (err) {
        console.error('rosetack: render failed for', pathname, err instanceof Error ? err.message : err);
        devDetail = detail(err);
        if (!shellWritten) {
          // Nothing has been written: the caller can still answer a real 500 - hand it the error so
          // its document can carry the dev detail.
          if (onError) { try { onError(err); } catch { /* a reporting callback must not mask the failure */ } }
          return 500;
        }
        // The shell is out (status already 200): render the error in-band. The error page and the
        // dev detail stay in the document - a script that replaced the body would erase both (and
        // move the closing tags out of body). The script only flags the failure; the bar shows it.
        const errHtml = errorPage ? finish(await errorPage([], '')) : '<h1>500</h1><p>Something went wrong rendering this page.</p>';
        const bar = '<div style="margin:0;padding:8px 14px;background:#7f1d1d;color:#fff;font:13px/1.5 system-ui,sans-serif">500 - Render failed</div>';
        const script = '<script>document.documentElement.dataset.renderError=\\'1\\';</script>';
        write(bar + errHtml + devDetail + script + '</div>\\n</body>\\n</html>');
        return 500;
      }
      if (!shellWritten) write(shellOpen);
      write(html);
      if (route.csr === false) {
        // A zero-JS document has no client to adopt a template: its islands
        // resolved inline above.
        write('</div>\\n</body>\\n</html>');
        return 200;
      }
      // Server islands: each body renders now, in declaration order, and its
      // template rides its own chunk - genuinely after the page's placeholder.
      // Written BEFORE the client tag, so the bootstrap can adopt it in place.
      await flushServerIslands(write);
      const state = JSON.stringify({ __route: pathname, ...JSON.parse(serializeState()) });
      // P1-6 (bug report): the JSON data block is embedded in the document.
      const stateSafe = state.replace(/</g, '\\\\u003c');
      write('</div>\\n  <script type="application/json" id="__rosetack_state">' + stateSafe + '</script>\\n  ' + clientTag + '\\n</body>\\n</html>');
      return 200;
  }
  return 404;
}
// Prevent tree-shaking of invalidateRenderCache (called from prod-server.ts / edge.ts on non-GET writes).
void invalidateRenderCache;

// Same reason, for the per-request context store: prod-server.ts installs an AsyncLocalStorage adapter.
// takeCacheTags reads the tags a render collected on that store's bag (the cache index writer
// asks it after the render, when the request scope is no longer the current one).
export { installContextStore, takeCacheTags };
`;
  try {
    const patterns = [...pages, ...apiRoutes].map(({ info }) => info.pattern);
    const uniq = [...new Set(patterns)].sort();
    const lit = uniq.map((p) => JSON.stringify(p)).join(" | ") || "'/'";
    const paramsOf = (pattern: string): string[] =>
      (pattern.match(/:[\w]+|\*\*[\w]+|\*[\w]+/g) ?? []).map((m) => m.replace(/^[*:]+/, ""));
    const paramSig = uniq
      .map((p) => {
        const ps = paramsOf(p);
        if (!ps.length) return "";
        return "  " + JSON.stringify(p) + ": { " + ps.map((n) => n + ": string | number").join("; ") + " };\n";
      })
      .join("");
    const outDirTs = path.join(root, "src", ".rosetack");
    await fs.promises.mkdir(outDirTs, { recursive: true });
    const srcLines = [
      "// GENERATED by rosetack build - do not edit.",
      "export type RoutePath = " + lit + ";",
      "export const routePatterns = " + JSON.stringify(uniq) + " as const;",
      "export type RouteParams = {",
      paramSig,
      "};",
      "/** Build a URL from a route pattern and its params. */",
      "export function url(",
      "  path: RoutePath,",
      "  params: RouteParams[keyof RouteParams] = {} as never,",
      "): string {",
      "  let out = path as string;",
      "  for (const [k, v] of Object.entries(params as Record<string, string | number>)) {",
      "    out = out.replace(new RegExp('[:*]+' + k, 'g'), String(v));",
      "  }",
      "  return out;",
      "}",
    ].join("\n") + "\n";
    // Write only when the bytes changed: an unchanged mtime raises no watch
    // event, so a rebuild cannot retrigger itself off its own output.
    const routesPath = path.join(outDirTs, "routes.ts");
    try {
      if (await fs.promises.readFile(routesPath, "utf8") !== srcLines) {
        await fs.promises.writeFile(routesPath, srcLines);
      }
    } catch {
      await fs.promises.writeFile(routesPath, srcLines);
    }
    // Content collection types from each _schema.ts (a global augmentation, so
    // pages get __rosetackContent.list('posts') typed without an import).
    const contentPath = path.join(outDirTs, "content.ts");
    const contentTypes = contentTypeDeclarations(contentDir);
    try {
      if (contentTypes) {
        try {
          if (await fs.promises.readFile(contentPath, "utf8") !== contentTypes) {
            await fs.promises.writeFile(contentPath, contentTypes);
          }
        } catch {
          await fs.promises.writeFile(contentPath, contentTypes);
        }
      } else {
        await fs.promises.rm(contentPath, { force: true });
      }
    } catch { /* stale declarations are harmless; never fail the build over them */ }
  } catch { /* types are a convenience: never fail the build over them */ }

  await fs.promises.writeFile(path.join(buildDir, 'server-entry.js'), serverEntry);
  await runtimeBuild;
  await dataBuild;
  const bundleBuilds = runEsbuild(path.join(buildDir, 'server-entry.js'), {
    entryPoints: [path.join(buildDir, 'server-entry.js')],
    bundle: true,
    outfile: path.join(outDir, isVercel ? 'engine.js' : 'server.js'),
    format: 'esm',
    platform: 'node',
    write: true,
    // The createRequire shim is injected AFTER the bundle, and only when the bundle really
    // calls require().
    ...TS_LOADER,
    ...(minify ? { minify: true, keepNames: true } : {}),
    ...maps,
  }, incremental);
  bundleBuilds.catch(() => {}); // an esbuild failure in the window before the await below must surface there, not as a fatal unhandled rejection
  if (opts.cjs) {
    cjsBuilds.push(runEsbuild(path.join(buildDir, 'server-entry.js'), {
      entryPoints: [path.join(buildDir, 'server-entry.js')],
      bundle: true,
      outfile: path.join(outDir, 'server.cjs'),
      format: 'cjs',
      platform: 'node',
      write: true,
      ...TS_LOADER,
      ...(minify ? { minify: true, keepNames: true } : {}),
      ...maps,
    }, incremental));
    cjsBuilds[cjsBuilds.length - 1].catch(() => {});
  }

  const allClientImports = compiled
    .map((_, i) => ({ i }))
    .filter(({ i }) => !infos[i].isApi && !infos[i].isMiddleware && reachable.has(i))
    .map(({ i }) => `import { render as render_${i} } from './comp-${i}.client.js';`)
    .join('\n');
  const clientImports = split || sliced ? '' : allClientImports;

  const clientRoutes = split
    ? pages.map(({ info, i }) => `{ pattern: '${info.pattern}', ${loaderInner(i)} }`).join(',\n  ')
    : pages.map(({ info, i }) => `{ pattern: '${info.pattern}', render: ${compose(i)} }`).join(',\n  ');

  // Sliced variants of the same registry. `own` = the route index whose chain this document
  // inlines (null = the runtime-only core: every route rides the nav chunk).
  const slicedNavLoader = (pattern: string): string => `load: () => __navRoute(${JSON.stringify(pattern)})`;
  const slicedVariant = (own: number | null): { imports: string; routes: string } => {
    const chain = own === null ? null : new Set(chainOf(own));
    const imports = [
      // The bridge publish needs these bindings in scope; the own chain's
      // statics follow. Unused names are tree-shaken by esbuild.
      sliced ? `import { ${usedRtNames.join(', ')} } from './runtime.js';` : '',
      chain
        ? compiled
            .map((_, i) => ({ i }))
            .filter(({ i }) => chain.has(i) && !infos[i].isApi && !infos[i].isMiddleware && reachable.has(i))
            .map(({ i }) => `import { render as render_${i} } from './comp-${i}.client.js';`)
            .join('\n')
        : '',
    ].filter(Boolean).join('\n');
    const routes = pages
      .map(({ info, i }) => (own !== null && i === own
        ? `{ pattern: '${info.pattern}', render: ${compose(i)} }`
        : `{ pattern: '${info.pattern}', ${slicedNavLoader(info.pattern)} }`))
      .join(',\n  ');
    return { imports, routes };
  };
  // Sliced: the not-found and error renders ride the nav chunk like any other route's.
  const notFoundTableSliced = `[\n${notFoundEntries.map((e) => `  ['${e.prefix}', { load: () => __navNotFound(${JSON.stringify(e.prefix)}) }${e.flags}],`).join('\n')}\n]`;
  const errorRenderSliced = errIdx >= 0 ? '{ load: () => __navError() }' : 'null';

  const prefetchMode = compiled.find((c) => c.prefetch)?.prefetch ?? 'all';
  const lazyHydrationFlag = compiled.find((c) => c.lazyHydration)?.lazyHydration ?? false;
  const vitalsOn = compiled.some((c) => c.vitals === true);
  const vitalsBlock = vitalsOn
    ? `


reportVitals();
`
    : '';

  // The <html lang dir> tracker only exists when the app has a [lang] route - an app without i18n pays nothing for it.
  const hasLang = infos.some((i) => i.pattern.includes(':lang'));
  const langDirBlock = hasLang
    ? `      
      
      
      
      
 
      // (dist/mount.js) renders into a foreign page, whose language and
      
      const seg = langIdx >= 0 ? pathname.split('/')[langIdx] : '';
      const known = !seg || isLocale(seg);
      if (container === document.getElementById('app')) {
        const docLang = known && seg ? seg : __defLocale;
        document.documentElement.lang = docLang;
        const docDir = localeDir(docLang);
        if (docDir) document.documentElement.setAttribute('dir', docDir);
        else document.documentElement.removeAttribute('dir');
      }
      if (!known) {`
    : `      if (langIdx >= 0 && !isLocale(pathname.split('/')[langIdx])) {`;

  // One template, three entry shapes: the all-inline bundle (inline mode), the external
  // runtime (split mode), and - sliced mode …
  const clientEntryFor = (v: { imports: string; routes: string; publish: string; nav: string; notFoundTable: string; errorRender: string; prefetchDoor?: string }): string => `
${v.imports}
${onErrorBlock}
import { state, setState, resumeState, clearRequestState, resetEffects, wire, islandActive, isolateStateAsync, restoreState, setRefreshHook, clearMounts, flushMounts, adoptCleanups, handlers, setActionDispatcher, setLocales, setLocalePacks, ensureLocale, isLocale, localeDir, setPrefetchOverride, serializeState, setFxOwner, resetContainerFx, clearHead, esc, applyStorePatch, beginServerIslands } from './runtime.js';
${v.publish}
${compiled.some((c) => c.usesStore) ? `
// Live store channel: an app that reads a shared $store() keeps one EventSource to
// /__rosetack_store. A server-side write ($store.set/update from a network listener,
// a job, or an action) is pushed here as an {name,value} patch; applyStorePatch
// writes it into the reactive store box, re-running the wire() effects that render
// {store.get()} / {#each store.get()}. No store in the app - no connection.
if (typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
  try {
    var __storeEs = new EventSource('/__rosetack_store');
    __storeEs.addEventListener('store', function (m) {
      try { var p = JSON.parse(m.data); applyStorePatch(p.name, p.value); } catch (e) {}
    });
  } catch (e) {}
}` : ''}

// I18n: the dictionaries baked at build time - the client renders any PRELOADED locale from the bundle.
setLocales(${clientLocalesJson}, '${defaultLocale}');
setLocalePacks(${JSON.stringify(packed)});
${hasLang ? `// the default locale, kept beside setLocales' own copy so <html lang> can
// follow a route that carries no [lang] segment (a non-i18n page)
const __defLocale = '${defaultLocale}';` : ''}
${vitalsOn ? `// the app asked for web-vitals. The import is what keeps\n// reportVitals alive through minification and tree-shaking; the call is one\n// statement at boot, before the first render.\nimport { reportVitals } from './runtime.js';`: ''}
// Lazy hydration: when the app opts in (export const lazyHydration = true in\n// the root _layout.rose), the bootstrap defers the initial wire() to\n// requestIdleCallback. The flag is set here (module eval runs before the\n// bootstrap's start() call) so the bootstrap can read it without a second channel.
if (typeof window !== 'undefined') window.__rosetackLazy = ${JSON.stringify(lazyHydrationFlag)};
${appClientBlock}
// The two pack doors, re-exported for an app that wants to warm a language before its visitor asks for it (ensureLocale) or to feed a dictionary.
export { ensureLocale, loadLocale } from './runtime.js';
${v.prefetchDoor}
${vitalsBlock}
${v.nav}
// BL: a _middleware.rose only ran on the server, so a wall (an auth check
// answering 302) vanished the moment a visitor navigated CLIENT-SIDE - the
// admin shell painted right there in the browser. When the app HAS a
// middleware, start() asks the server's gate for the target route first: one
// few-byte JSON request, no render, and a redirect is honoured by a full
// navigation (where the middleware fires for real). Apps without a middleware
// get false and keep the old path - no extra request.
const __hasMiddleware = ${middlewareIdx >= 0 ? 'true' : 'false'};
// The middleware's declared walls (export const gated = [...] in
// _middleware.rose), baked at build time. Empty = the middleware can wall
// anything and only it knows - the client asks the gate on every navigation.
const __gatedPrefixes = ${JSON.stringify(mwGatedPrefixes)};
const routes = [
  ${v.routes}
];
// The route table as plain patterns: the devtools seam and the panel read this,
// and split mode imports it through the bundle's export list.
export const routePatterns = routes.map((r) => r.pattern);

// === Mode B: lazy route chunks === Split mode's registry entries arrive without a render function: loadChain loads the route's module graph (the page).
const loadChain = async (loaders) => {
  const mods = await Promise.all(loaders.map((load) => load()));
  let expr = (closes, children) => mods[0].render(closes, children);
  for (let k = 1; k < mods.length; k++) {
    const inner = expr;
    const outer = mods[k].render;
    expr = async (closes, children) => await outer(closes, await inner(closes, children));
  }
  return { render: expr };
};
const getRender = async (route) => {
  if (typeof route === 'function') return route; 
  // inline mode: the render itself
  return (route.render ??= (await route.load()).render);
};

// Not-found pages, deepest segment first (the server's table, client half): the root 404.rose ('/') and any pages/<seg>/_notfound.rose.
const notFoundRoutes = ${v.notFoundTable};
const notFoundFor = (pathname) => {
  for (const [prefix, render] of notFoundRoutes) {
    if (prefix === '/' || pathname === prefix || pathname.startsWith(prefix + '/')) return render;
  }
  return null;
};

// whose render throws degrades to this instead of failing the response.
const errorPage = ${v.errorRender};

// Paint a fallback page (404/500) into the container, wired like any render.
async function paintFallback(container, page, builtin, keepState = false) {
  if (!keepState) __navReset(container);
  clearMounts(); 
  // a failed render leaves stale mounts behind
  const render = page ? await getRender(page) : null;
  if (render) {
        // a packed locale's dictionary lands before the render
    const closes = [];
    await __withOwner(container, async () => {
        
      const html = await render(closes, '');
      container.innerHTML = html;
      wire(container, closes);
      bindEvents(container);
      flushMounts();
    });
        
    return;
  }
  container.innerHTML = builtin;
}


export async function startNotFound(container, pathname) {
  const el = document.getElementById('__rosetack_state');
  if (el) resumeState(el.textContent);
  await paintFallback(container, notFoundFor(pathname), '<h1>404</h1><p>Page not found</p>', true);
}

export function matchRoute(pattern, pathname) {
  // Q0 (bug report): one canonical URL per route.
  pathname = pathname.replace(/\\/+$/, '') || '/';
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  
  const last = patternParts[patternParts.length - 1];
  if (last && (last.startsWith('*') || last.startsWith('**'))) {
    const fixed = patternParts.slice(0, -1);
    if (pathParts.length < fixed.length) return false;
    if (last.startsWith('*') && !last.startsWith('**') && pathParts.length === fixed.length) return false;
    for (let i = 0; i < fixed.length; i++) {
      if (fixed[i].startsWith(':')) continue;
      if (fixed[i] !== pathParts[i]) return false;
    }
    return true;
  }
  if (patternParts.length !== pathParts.length) return false;
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) continue;
    if (patternParts[i] !== pathParts[i]) return false;
  }
  return true;
}

// === Link prefetch === Hover / focus / touch an internal link and the target route renders NOW - $data included - against a throwaway signal map.
let prefetchMode = ${JSON.stringify(prefetchMode)};
export function setPrefetchMode(mode) { prefetchMode = mode; }
const PREFETCH_BUDGET = 8;
const PREFETCH_MAX_CACHED = 4;
// A hover that is clicked ten minutes later must not paint a ten-minute-old
// $data snapshot. The entry expires; the click then renders for real.
const PREFETCH_TTL_MS = 30000;
const prefetchCache = new Map(); 

let prefetchQueue = Promise.resolve();
let prefetchPending = 0;


async function applyParams(route, pathname) {
  const patternParts = route.pattern.split('/');
  const pathParts = pathname.split('/');
  for (let i = 0; i < patternParts.length; i++) {
    const seg = patternParts[i];
    if (seg.startsWith(':')) setState(seg.slice(1), pathParts[i]);
        
    else if (seg.startsWith('*')) setState(seg.replace(/^\\*+/, ''), pathParts.slice(i));
  }
      // streamed response cannot change its status afterwards
  const langIdx = patternParts.indexOf(':lang');
  if (langIdx >= 0) await ensureLocale(pathParts[langIdx]);
}


function __netOk() {
  const c = navigator.connection;
  if (!c) return true;
  if (c.saveData) return false;
  const t = c.effectiveType;
  return t !== 'slow-2g' && t !== '2g';
}

export function prefetch(pathname, source = 'hover') {
  if (prefetchMode === 'off') return;
  if (prefetchMode === 'hover' && source !== 'hover') return;
  if (prefetchMode === 'viewport' && source !== 'viewport') return;
  if (!__netOk()) return; 
  // save-data / 2g: no bytes before the click
  const prev = prefetchCache.get(pathname);
  if (prev) {
    if (typeof prev.then === 'function') return; // already rendering
    if (Date.now() - (prev.at || 0) < PREFETCH_TTL_MS) return;
    prefetchCache.delete(pathname);
  }
  if (pathname === location.pathname) return; 
  
  const route = routes.find((r) => matchRoute(r.pattern, pathname));
  if (!route) return;
  if (prefetchPending >= PREFETCH_BUDGET) return; 
  // Budget spent: drop it, a later hover retries P0-1: the link may carry a query (/search?q=cats).
  const qi = pathname.indexOf('?');
  const qOverride = qi >= 0 ? Object.fromEntries(new URLSearchParams(pathname.slice(qi))) : null;
  const p = prefetchQueue.then(async () => {
    try {
      setPrefetchOverride(qOverride);
      // The isolated render also captures the onMount callbacks the route queued and the onCleanup disposers it registered: the paint that consumes.
      const { result, state, mounts, cleanups } = await isolateStateAsync(async () => {
        await applyParams(route, pathname); 
        const closes = [];
        const render = await getRender(route); 
        const html = await render(closes, '');
        return { html, closes };
      });
      const entry = { ...result, state, mounts, cleanups, at: Date.now() };
      prefetchCache.set(pathname, entry); 
      // Promise -> result evict oldest-first; in-flight promises are never evicted (evicting one would only force a duplicate render)
      while (prefetchCache.size > PREFETCH_MAX_CACHED) {
        const oldest = prefetchCache.keys().next().value;
        if (prefetchCache.get(oldest) instanceof Promise) break;
        prefetchCache.delete(oldest);
      }
      return entry;
    } catch {
      prefetchCache.delete(pathname); 
      return null;
    } finally {
      setPrefetchOverride(null);
      prefetchPending--;
    }
  });
  prefetchPending++;
  prefetchCache.set(pathname, p);
  prefetchQueue = p;
}

export function prefetchStats() {
  return { cached: prefetchCache.size, pending: prefetchPending, mode: prefetchMode, network: __netOk(), entries: [...prefetchCache.keys()] };
}

// One delegated listener per event type on the app container: survives DOM swaps and cloned blocks, so handlers never need re-binding.
const DELEGATED = ['click', 'input', 'change', 'submit'];
function bindEvents(container) {
  if (container.__rosetack_bound) return;
  container.__rosetack_bound = true;
  for (const ev of DELEGATED) {
    container.addEventListener(ev, (e) => {
      const bound = '[data-on-' + ev + ']';
      const inInnerContainer = (el) => {
        if (el !== container && el.__rosetack_bound) return true;
        let p = el.parentNode;
        while (p && p !== container) {
          if (p.__rosetack_bound) return true;
          p = p.parentNode;
        }
        return false;
      };
      // Bubbling reaches every handler on the path, not just the innermost one. A
      // nested app container owns its own handlers, so skip that subtree here.
      let node = e.target && e.target.closest ? e.target.closest(bound) : null;
      let stopped = false;
      const stop = e.stopPropagation.bind(e);
      e.stopPropagation = () => { stopped = true; stop(); };
      try {
        while (node && container.contains(node) && !inInnerContainer(node)) {
          const fn = node.getAttribute('data-on-' + ev);
          // A deferred island is inert until it fires; the delegated listener is
          // document-level and must not bypass the island's schedule.
          if (fn && islandActive(node)) {
            Object.defineProperty(e, 'currentTarget', { value: node, configurable: true });
            if (fn.startsWith('$action:')) {
              $action(fn.slice(8), e);
              break;
            }
            const h = handlers[fn];
            if (h) h(e);
          }
          if (stopped) break;
          const parent = node.parentNode;
          node = parent && parent.closest ? parent.closest(bound) : null;
        }
      } finally {
        delete e.currentTarget;
        e.stopPropagation = stop;
      }
    });
  }
}

// === Server actions from any event === POST the body to the current route and adopt the response in place: the server runs the selected action.
async function postForm(body, container, pathname, submitUrl) {
 
  const box = container || document.getElementById('app');
  // A mount owns its slice of the host page, not the host's URL or history:
  // the container swaps in place and the address bar stays put.
  const mounted = box !== document.getElementById('app') && !!(box && box.hasAttribute && box.hasAttribute('data-rosetack'));
  const route = pathname || location.pathname;
  // A form that names an action URL posts THERE, exactly as the browser would
  // without JavaScript: fetch the named document, adopt it, and move the
  // address bar. An empty action (a server-action form) stays on the route.
  let url = route;
  let target = route;
  if (submitUrl) {
    try {
      const u = new URL(submitUrl, location.href);
      url = u.pathname + u.search;
      target = u.pathname;
    } catch (err) { /* an unresolvable action keeps the current route */ }
  }
  const res = await fetch(url, { method: 'POST', body });
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const next = doc.getElementById('app');
  const st = doc.getElementById('__rosetack_state');
  // A followed redirect states the document that actually answered.
  let finalUrl = url;
  try { if (res.url) { const f = new URL(res.url); finalUrl = f.pathname + f.search; target = f.pathname; } } catch (err) { /* keep the requested URL */ }
  const paint = () => {
    adopt(box, next ? next.innerHTML : '', st ? st.textContent : '{}', target);
  };
  if (document.startViewTransition) document.startViewTransition(paint);
  else paint();
  if (!mounted && finalUrl !== location.pathname + location.search) {
    try { history.pushState(null, '', finalUrl + location.hash); } catch (err) { /* file:// */ }
  }
}

// Call a page's server action by name from any event handler: <button on:click={like}> compiles to $action('like').
let __rvPendingCount = 0;
export async function $action(name, e) {
  if (e && e.preventDefault) e.preventDefault();
  // F34: the pending flag is ordinary signal state - {#if $actionPending()}.
  // A COUNT, not a flag: two actions in flight are two pending requests, and
  // the first one to settle must not re-enable a button whose other request is
  // still running.
  const [, __rvSetPending] = state('actionPending', false);
  __rvPendingCount += 1;
  __rvSetPending(true);
  const body = new FormData();
  body.append('__action', name);
 // An event inside a mount belongs to that mount - the attribute is kept in step with what is currently mounted.
  const box = e && e.target && e.target.closest ? e.target.closest('[data-rosetack]') : null;
  try {
    return await postForm(body, box || undefined, box ? box.getAttribute('data-rosetack') : undefined);
  } finally {
    __rvPendingCount = __rvPendingCount > 0 ? __rvPendingCount - 1 : 0;
    if (__rvPendingCount === 0) __rvSetPending(false);
  }
}
// F17: hand the dispatcher to the runtime, so wire() can serve a server action bound to a non-delegated event (on:keydown="$action:save") the same way.
setActionDispatcher($action);

export { postForm };

// The live signal graph as JSON - the same serializeState the zero-hydration resume uses.
export { serializeState };


// Initial=true: adopt the SSR DOM (zero hydration) - wire reactive markers to the existing nodes and bind events.
function __ownsDoc(container) {
  return container === document.getElementById('app');
}
function __navReset(container) {
  if (__ownsDoc(container)) {
    resetEffects();
    clearRequestState();
    // BH : the head being cleared here belongs to the route we are
    // leaving. wire() no longer clears on a route with no head markers - on
    // first paint those markers may be absent while the head is real.
    clearHead();
  } else {
    resetContainerFx(container);
  }
}
// Attribute everything a render creates (state keys, effects, onCleanups) to
async function __withOwner(container, fn) {
  if (__ownsDoc(container)) return fn();
  setFxOwner(container);
  try {
    return await fn();
  } finally {
    setFxOwner(null);
  }
}
// View Transition on SPA swaps (B9): the DOM swap rides one cross-fade when the browser supports it; reduced-motion users and environments without.
async function __swap(container, html) {
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof document.startViewTransition === 'function' && !reduce) {
    const vt = document.startViewTransition(() => { container.innerHTML = html; });
    await vt.updateCallbackDone.catch(() => {});
  } else {
    container.innerHTML = html;
  }
}

export async function start(container, pathname, initial, skipGate) {
  beginServerIslands('client');
  clearMounts(); 
  // stale mounts from a failed render never fire
  // App-level onLaunch (src/app.rose): exactly once per page load, after the
  // state resumes but before the first render of any route.
  if (typeof __appLaunch === 'function' && !__appLaunched) {
    __appLaunched = true;
    try { await __appLaunch({ path: pathname }); } catch (e) { console.error('rosetack: app onLaunch failed', e); }
  }
  if (initial) {
    const el = document.getElementById('__rosetack_state');
    if (el) resumeState(el.textContent);
  }
  // The server is the only place a middleware runs, so a client-side
  // navigation asks its gate before painting anything. The answer is tiny
  // ({"redirect":...} or 204) - the gate never renders a document.
  // A middleware that declares its walls ('export const gated = ["/admin"]'
  // in _middleware.rose) lets a target OUTSIDE every prefix skip the request
  // entirely - the zero-request navigation, restored. Inside one, or with no
  // list at all, the gate is asked as before.
  if (__hasMiddleware && !initial && !skipGate) {
    const needsGate = !__gatedPrefixes.length || __gatedPrefixes.some((p) => p === '/' || pathname === p || pathname.startsWith(p + '/'));
    if (needsGate) {
    let gate = null;
    try {
      const r = await fetch('/__rosetack/gate?path=' + encodeURIComponent(pathname), { headers: { accept: 'application/json' } });
      // A static deploy has no middleware and answers 404 here: nothing to
      // gate, render from the bundle exactly as before.
      if (r.ok) gate = await r.json().catch(() => null);
      else if (r.status === 401 || r.status === 403) { location.href = pathname; return; }
    } catch { /* offline or the server is gone: render locally */ }
    if (gate && typeof gate.redirect === 'string' && gate.redirect) { location.href = gate.redirect; return; }
    // A wall that answers a bare status (no Location) still refused: let the
    // server paint its own answer instead of rendering the gated route here.
    if (gate && (gate.status === 401 || gate.status === 403)) { location.href = pathname; return; }
    }
  }
  for (const route of routes) {
    if (matchRoute(route.pattern, pathname)) {
      // I18n: an unknown locale paints the 404 page, same as the server (before the prefetch check: a cached entry for a bogus locale is discarded).
      const langIdx = route.pattern.split('/').indexOf(':lang');
${langDirBlock}
        
        await paintFallback(container, notFoundFor(pathname), '<h1>404</h1><p>Page not found</p>');
          
        return;
      }
      // Prefetched on hover/focus/touch: the render already ran, so paint its HTML and adopt its signal entries - events then patch the very nodes we.
      let hit = initial ? undefined : prefetchCache.get(pathname);
      if (hit && typeof hit.then === 'function') hit = await hit; 
      // in-flight: land it first
      if (hit && Date.now() - (hit.at || 0) > PREFETCH_TTL_MS) {
        // Hovered, then the visitor read the page for a minute before clicking.
        prefetchCache.delete(pathname);
        hit = undefined;
      }
      if (hit) {
        prefetchCache.delete(pathname); 
        
        __navReset(container);
        restoreState(hit.state);
        await __swap(container, hit.html);
        await __withOwner(container, () => {
          wire(container, hit.closes);
          bindEvents(container);
          hit.mounts.forEach((fn) => fn()); 
          adoptCleanups(hit.cleanups); 
        });
          
        return;
      }
      if (!initial) __navReset(container);
      let broken = false;
      let signal = null;
      await __withOwner(container, async () => {
        await applyParams(route, pathname);
        const closes = [];
        let html;
        try {
          const render = await getRender(route); 
          
          html = await render(closes, '');
        } catch (err) {
          
          if (err && err.__rosetack === 'notFound') { signal = 'notFound'; return; }
          if (err && err.__rosetack === 'redirect') { signal = err.path; return; }
          
          console.error('rosetack: client render failed for', pathname, err instanceof Error ? err.message : err);
          broken = true;
          return;
        }
        if (!initial) await __swap(container, html);
        wire(container, closes);
        bindEvents(container);
        flushMounts();
      });
      if (signal === 'notFound') {
        if (!initial) { try { location.assign(pathname); return; } catch {  } }
        await paintFallback(container, notFoundFor(pathname), '<h1>404</h1><p>Page not found</p>');
        return;
      }
      if (signal) {
        location.href = signal; 
        return;
      }
      if (broken) {
        await paintFallback(container, errorPage, '<h1>500</h1><p>Something went wrong rendering this page.</p>');
      }
      return;
    }
  }
  // Unmatched route: the nearest not-found page renders (with its head + interactivity) - a segment's _notfound.rose or the root 404.rose - else //.
${hasLang ? ` // the same app-root gate as above - a mount never touches the
  // host document's language or direction.
  if (container === document.getElementById('app')) {
    document.documentElement.lang = __defLocale;
    document.documentElement.removeAttribute('dir');
  }` : ''}
  await paintFallback(container, notFoundFor(pathname), '<h1>404</h1><p>Page not found</p>');
}

// Adopt a server-rendered response in place - the JS-enabled half of progressive-enhancement forms: the bootstrap POSTs a <form method="POST">.
export async function adopt(container, html, stateJson, pathname) {
 
  const route0 = pathname || location.pathname;
  beginServerIslands('client');
  __navReset(container);
  clearMounts(); 
  // stale mounts from a failed render never fire
  resumeState(stateJson);
  container.innerHTML = html;
  
  const st = document.getElementById('__rosetack_state');
  if (st) st.textContent = stateJson;
  for (const route of routes) {
    if (matchRoute(route.pattern, route0)) {
      await __withOwner(container, async () => {
        await applyParams(route, route0);
        const closes = [];
        try {
          const render = await getRender(route); 
          
          await render(closes, '');
        } catch {
          return;
        }
        wire(container, closes);
        bindEvents(container);
        flushMounts();
      });
      return;
    }
  }
}
// === refresh() implementation === Re-render the current route in place: the client half of router.refresh() (a router refresh) / (a full invalidation).
setRefreshHook(async () => {
  prefetchCache.delete(location.pathname);
  // skipGate: this route is the one the document already passed the gate for -
  // a refresh must cost zero requests (the render runs in the page).
  await start(document.getElementById('app'), location.pathname, false, true);
});
`;
  // === Sliced mode's two generated pieces === The publish: the slice hands the runtime's
  // used surface to the nav chunk through one global.
  const slicedPublish = sliced ? `
// === Sliced mode: the runtime bridge === The routes this document did NOT
// inline ride the shared nav chunk, whose components resolve the runtime
// through this object instead of bundling a second copy. Published before any
// render runs; the chunk's shim throws if it loads first.
globalThis.__rosetack_rt = { ${usedRtNames.join(', ')} };` : '';
  const slicedNavBlock = (navUrl: string): string => sliced ? `
// === Sliced mode: the shared nav chunk === One file holds every route's
// render chain this document did not inline, fetched on the first cross-route
// navigation (or a hover prefetch). __rosetack_navImport is the override seam
// (tests, or a host page with its own loader); the browser default is a plain
// dynamic import of the versioned URL, which 'self' in the CSP allows.
const __navUrl = ${JSON.stringify(navUrl)};
const __navImport = globalThis.__rosetack_navImport || ((u) => import(u));
let __navMod = null;
const __nav = async () => (__navMod ??= await __navImport(__navUrl));
const __navRoute = async (pattern) => (await __nav()).navRenders[pattern];
const __navNotFound = async (prefix) => (await __nav()).navNotFound[prefix];
const __navError = async () => (await __nav()).navError;
` : '';

  // Non-sliced modes write one entry here. Sliced mode writes the runtime-only core inside
  // buildSliced (mount.js and 404 documents import it) and builds the per-route slices …
  // PWA: the generated service worker registers from the app's own bundle, so the
  // strict CSP hash covers it (an injected inline script would be blocked) and every
  // assembly path - baked document, Node server, edge - carries it. Production web
  // builds only (incremental is the dev/hot build), and `pwa.register: false` opts out.
  const pwaCfg = config.pwa ?? (
    layers.resolve('public/manifest.webmanifest') || layers.resolve('public/manifest.json')
      ? true : null
  );
  const pwaRegister = !!pwaCfg && !incremental && !(typeof pwaCfg === 'object' && pwaCfg.register === false);
  const pwaClientBlock = pwaRegister
    ? `
// PWA: register the generated service worker (production web build; pwa.register: false opts out).
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
}`
    : '';
  const coreEntrySrc = clientEntryFor({
    imports: sliced ? slicedVariant(null).imports : clientImports,
    routes: sliced ? slicedVariant(null).routes : clientRoutes,
    publish: '',
    nav: '',
    notFoundTable: sliced ? notFoundTableSliced : notFoundTable,
    errorRender: sliced ? errorRenderSliced : errorRender,
    prefetchDoor: '',
  });
  if (!sliced) await fs.promises.writeFile(path.join(buildDir, 'client-entry.js'), coreEntrySrc + pwaClientBlock);

  const buildSliced = async (): Promise<esbuild.BuildResult> => {
    // The bridge shim, plus per-component copies that import IT: esbuild resolves
    // './runtime.js' inside the comp files …
    writeIfChanged('runtime-global.js', [
      '// Sliced-mode bridge (generated): the nav chunk resolves the runtime',
      '// through the copy the route slice published, so a page runs exactly one',
      '// runtime. Exports are tree-shaken to what the chunk references.',
      'const __rt = globalThis.__rosetack_rt;',
      "if (!__rt) throw new Error('rosetack: the sliced bundle bridge is missing - the route slice did not publish the runtime before the nav chunk loaded');",
      ...RT_EXPORT_NAMES.map((entry) => {
        // `setPath as __rvsetpath` re-exports the ALIASED binding: the plain name form is
        // `export const ${name} = __rt.${name};` …
        const m = /^(\S+)\s+as\s+(\S+)$/.exec(entry);
        if (m) return `export const ${m[2]} = __rt.${m[1]};`;
        return `export const ${entry} = __rt.${entry};`;
      }),
    ].join('\n') + '\n');
    const navCompWrites: Promise<void>[] = [];
    for (let i = 0; i < compiled.length; i++) {
      if (infos[i].isApi || !reachable.has(i) || !compiled[i].client) continue;
      navCompWrites.push(fs.promises.writeFile(
        path.join(buildDir, `nav-comp-${i}.client.js`),
        compiled[i].client
          .replace(/from '\.\/runtime\.js'/g, "from './runtime-global.js'")
          .replace(/from '\.\/comp-(\d+)\.client\.js'/g, "from './nav-comp-$1.client.js'"),
      ));
    }
    // The nav entry: every route's render chain (pages, not-found, error) as
    // { render } entries the slices resolve by pattern / prefix.
    const navEntrySrc = `
${allClientImports.replace(/from '\.\/comp-(\d+)\.client\.js'/g, "from './nav-comp-$1.client.js'")}
export const navRenders = {
  ${pages.map(({ info, i }) => `'${info.pattern}': { render: ${compose(i)} },`).join('\n  ')}
};
export const navNotFound = {
  ${notFoundEntries.map((e) => `'${e.prefix}': { render: ${e.render} },`).join('\n  ')}
};
export const navError = ${errIdx >= 0 ? `{ render: ${compose(errIdx)} }` : 'null'};
`;
    await Promise.all([...navCompWrites, fs.promises.writeFile(path.join(buildDir, 'nav-entry.js'), navEntrySrc)]);
    await runEsbuild(path.join(buildDir, 'nav-entry.js'), {
      entryPoints: [path.join(buildDir, 'nav-entry.js')],
      bundle: true,
      outfile: path.join(outDir, 'nav.js'),
      format: 'esm',
      platform: 'browser',
      minify: true,
      ...maps,
      write: true,
      ...TS_LOADER,
    }, incremental);
    const navBytes = await fs.promises.readFile(path.join(outDir, 'nav.js'));
    const navUrl = '/nav.js?v=' + fnv1a32(navBytes);
    await rmTreeParallel(path.join(outDir, 'slices'));
    await fs.promises.mkdir(path.join(outDir, 'slices'), { recursive: true });
    const variants: Array<{ entryFile: string; outFile: string; own: number | null }> = [
      { entryFile: 'client-entry.js', outFile: path.join(outDir, 'client.js'), own: null },
      ...pages.map(({ i }) => {
        const key = sliceKey(infos[i].pattern);
        return { entryFile: `slice-entry-${key}.js`, outFile: path.join(outDir, 'slices', `${key}.js`), own: i };
      }),
    ];
    const builds: Promise<esbuild.BuildResult>[] = [];
    for (const { entryFile, outFile, own } of variants) {
      const v = slicedVariant(own);
      const entryPath = path.join(buildDir, entryFile);
      await fs.promises.writeFile(entryPath, clientEntryFor({
        imports: v.imports,
        routes: v.routes,
        publish: slicedPublish,
        nav: slicedNavBlock(navUrl),
        notFoundTable: notFoundTableSliced,
        errorRender: errorRenderSliced,
        // The test seam (and any host page) drives $query-dependent renders through this
        // door; it ships only in sliced mode, where the bridge makes it meaningful.
        prefetchDoor: "\nexport { setPrefetchOverride } from './runtime.js';",
      }) + pwaClientBlock);
      builds.push(runEsbuild(entryPath + ':slice', {
        entryPoints: [entryPath],
        bundle: true,
        outfile: outFile,
        format: 'esm',
        platform: 'browser',
        minify: true,
        ...maps,
        write: true,
        ...TS_LOADER,
      }, incremental));
    }
    await Promise.all(builds);
    return {} as esbuild.BuildResult;
  };

  const clientBuild: Promise<esbuild.BuildResult> = sliced
    ? buildSliced()
    : split
    ? (async () => {
        await rmTreeParallel(path.join(outDir, 'chunks'));
        return runEsbuild(path.join(buildDir, 'client-entry.js') + ':split', {
          entryPoints: [path.join(buildDir, 'client-entry.js')],
          bundle: true,
          format: 'esm',
          platform: 'browser',
          minify: true,
          ...maps,
          splitting: true,
          outdir: outDir,
          entryNames: 'client',
          chunkNames: 'chunks/[name]-[hash]',
          write: true,
          ...TS_LOADER,
        }, incremental);
      })()
    : runEsbuild(path.join(buildDir, 'client-entry.js'), {
        entryPoints: [path.join(buildDir, 'client-entry.js')],
        bundle: true,
        outfile: path.join(outDir, 'client.js'),
        format: 'esm',
        platform: 'browser',
        minify: true,
        ...maps,
        write: true,
        ...TS_LOADER,
      }, incremental);
  await Promise.all([bundleBuilds, clientBuild, prodBuild]);
  // VERCEL: the platform picks dist/server.js by FILENAME as its root entrypoint …
  if (isVercel) {
    await fs.promises.writeFile(path.join(outDir, 'server.js'), [
      '// VERCEL root entrypoint (BUG-009): the platform hands every request to',
      '// this file by name. The named exports are the engine (the edge adapter',
      "// imports them); the default is the full prod server (http.Server, which",
      '// does not listen when VERCEL is set - the platform drives it).',
      "export * from './engine.js';",
      "export { default } from './prod.mjs';",
      '',
    ].join('\n'), 'utf8');
  }
  // The createRequire shim goes into a bundle that really calls require() (a CJS dependency
  // doing a dynamic require of a node builtin).
  for (const f of [path.join(outDir, isVercel ? 'engine.js' : 'server.js'), path.join(outDir, 'prod.mjs')]) {
    try {
      if (!fs.existsSync(f)) continue;
      const src = await fs.promises.readFile(f, 'utf8');
      if (src.startsWith(REQUIRE_SHIM)) continue;
      // esbuild rewrites a dynamic require into its own __require helper (a bare require …
      if (/Dynamic require of/.test(src) || /(?<![\w$])require\s*\(/.test(src)) {
        await fs.promises.writeFile(f, REQUIRE_SHIM + src, 'utf8');
      }
    } catch { /* a failed bundle surfaces through its own build */ }
  }

  // mount.js shares the document's runtime module: its import carries the same content-hash
  // URL the shell emits, so a host page using both loads the runtime exactly once.
  let mountEntry = MOUNT_ENTRY;
  try {
    const cb = fs.readFileSync(path.join(outDir, 'client.js'));
    mountEntry = MOUNT_ENTRY.replace("from '/client.js'", `from '/client.js?v=${fnv1a32(cb)}'`);
  } catch { /* no client bundle: keep the unversioned import */ }
  await fs.promises.writeFile(path.join(outDir, 'mount.js'), mountEntry);

  const publicDir = mergedPublicDir;
  if (publicDir && fs.existsSync(publicDir)) {
    await fs.promises.cp(publicDir, path.join(outDir, 'public'), { recursive: true });
    // Browsers ask for /favicon.ico without being told to: an app that ships one in public/
    // gets it at the root of the build too, so every server …
    const favicon = path.join(publicDir, 'favicon.ico');
    if (fs.existsSync(favicon)) await fs.promises.copyFile(favicon, path.join(outDir, 'favicon.ico'));
  }

  // A build that only stages the site for a shell (the desktop targets) has no console of
  // its own, and `export all --json` promises its envelope is the ONLY thing on stdout …
  if (!opts.quiet) {
    console.log('zero-JS report:');
    for (const line of buildReport(infos, compiled)) console.log('  ' + line);
  }
  const warnGroups = new Map<string, { why: string; files: Map<string, Set<string>> }>();
  for (const { info, i } of pages) {
    if (!routeShipsNoJs(infos, compiled, i)) continue;
    for (const ci of [i, ...layoutsOf(infos, i)]) {
      for (const w of compiled[ci].jsWarnings ?? []) {
        let g = warnGroups.get(w);
        if (!g) {
          g = { why: w, files: new Map() };
          warnGroups.set(w, g);
        }
        const file = rels[ci];
        let routes = g.files.get(file);
        if (!routes) {
          routes = new Set();
          g.files.set(file, routes);
        }
        routes.add(info.routePath);
      }
    }
  }
  for (const g of warnGroups.values()) {
    const allRoutes = new Set<string>();
    for (const routes of g.files.values()) for (const r of routes) allRoutes.add(r);
    const parts = [...g.files.entries()]
      .sort((a, b) => b[1].size - a[1].size)
      .map(([file, routes]) => `${file} (${routes.size === 1 ? [...routes][0] : `${routes.size} routes`})`);
    const shown = parts.slice(0, 4).join(', ');
    const more = parts.length > 4 ? `, +${parts.length - 4} more files` : '';
    const message = `rosetack warning: ${allRoutes.size} routes ship zero JavaScript while their chain contains ${g.why} - ${shown}${more}`;
    if (!opts.quiet) console.warn(message);
    opts.onWarning?.(message);
  }
  // PPR fallbacks: the conservative hole analysis refused a ppr page, so it
  // serves plain SSR. ONE warning names every such route (never a silent lie).
  for (const { info, i } of pages) {
    if (!compiled[i].pprOn || !compiled[i].pprFallback) continue;
    const message = `rosetack warning: ${info.routePath} asked for ppr but its hole analysis could not prove the page safe (${compiled[i].pprFallback}) - the route serves plain SSR`;
    if (!opts.quiet) console.warn(message);
    opts.onWarning?.(message);
  }

  // `rosetack routes` reads this: the per-route facts a build already knows -
  // bundle mode, whether the route ships JS, its chain's JS bytes, bake params,
  // revalidate and any rate limit. It lives in the cache dir, so it never ships
  // to a deploy and every rebuild refreshes it. The render facts below are
  // derived from the same `modeOf`/`ruleOf` inputs routeModes and routeHeaders
  // are generated from, so `routes --json` can never disagree with the server.
  try {
    const routesReport = [...pages, ...apiRoutes].map(({ info, i }) => {
      const c = compiled[i];
      const chain = info.isApi ? [i] : chainOf(i);
      const csr = c.csr !== false && !info.isApi;
      const jsBytes = csr ? chain.reduce((n, idx) => n + Buffer.byteLength(compiled[idx].client || '', 'utf8'), 0) : 0;
      const baked = info.paramNames.length === 0 && fs.existsSync(path.join(outDir, info.routePath === '/' ? 'index.html' : `${info.routePath.replace(/^\//, '')}/index.html`));
      const rule = ruleOf(i);
      const mode = modeOf(i);
      // The declared mode is route rule / page export. Without one, the
      // prerender pass's own predicate decides: a route it will not skip and
      // can enumerate bakes (ssg), one that ships no runtime is zero-js, and
      // everything else renders live.
      const prerenderSkipped = !!(c.usesContext || c.cspNonce || c.buffer || c.controlSignal || ['ssr', 'stream', 'buffered', 'csp'].includes(mode ?? ''));
      const isNoJs = !info.isApi && (mode === 'zero-js' || (!mode && routeShipsNoJs(infos, compiled, i)));
      const willBake = !prerenderSkipped && (!info.paramNames.length || !!c.hasParams);
      const renderMode = info.isApi
        ? null
        : mode ?? (isNoJs ? 'zero-js' : willBake ? 'ssg' : 'ssr');
      const isBuffered = mode === 'buffered' || !!c.buffer || !!c.controlSignal;
      // Mirrors routeClass(): a declared mode of anything but 'stream' turns
      // streaming off; a rule-free live route streams; no-JS and buffered
      // routes never do.
      const canStream = !info.isApi && !isNoJs && !isBuffered && (mode === 'stream' || mode === undefined);
      const headers: Record<string, string> = { ...(rule?.headers ?? {}), ...(c.headers ?? {}) };
      if (rule?.cache?.maxAge !== undefined && mode !== 'ssg' && mode !== 'isr') headers['cache-control'] = `public, max-age=${rule.cache.maxAge}`;
      const revalidate = c.revalidate ?? (mode === 'isr' ? (rule?.cache?.maxAge ?? 60) : null);
      return {
        pattern: info.pattern,
        routePath: info.routePath,
        file: rels[i],
        layer: info.layer ?? null,
        renderMode,
        isApi: info.isApi,
        isNoJs,
        isBuffered,
        canStream,
        prerender: !!c.hasPrerender,
        revalidate,
        headers,
        cacheTags: [...new Set([...(c.cacheTags ?? []), ...(rule?.cache?.tags ?? [])])],
        api: info.isApi,
        mode: bundleMode,
        csr,
        jsBytes,
        params: info.paramNames,
        baked,
        ...(c.limit ? { limit: c.limit } : {}),
        ...(c.sitemap === false ? { sitemap: false } : {}),
      };
    });
    fs.mkdirSync(path.join(root, '.rosetack-build'), { recursive: true });
    fs.writeFileSync(path.join(root, '.rosetack-build', 'routes.json'), JSON.stringify({ bundle: bundleMode, generatedAt: new Date().toISOString(), routes: routesReport }, null, 2));
  } catch {
    // A read-only tree still builds; only the report is best-effort.
  }

  // Every cache write started during the compile phase is settled before the build claims
  // to be done - a caller that exits right after buildProject must not lose the entries.
  await __flushCompileCache();
  return { routes: pages.map(({ info }) => info), bundle: bundleMode, config };
}

/** Every .rose file under <root>/src/pages, recursively (layouts and api included), merged through the project's layers. */
export async function scanRoseFiles(root: string): Promise<string[]> {
  const layers = await resolveProjectLayers(root);
  return layers.list('src/pages').filter((entry) => entry.rel.endsWith('.rose')).map((entry) => entry.abs);
}

/** Every .rose file under <root>/src/components, recursively - not routes, but compiled into the same module index space as pages. */
export async function scanComponentFiles(root: string): Promise<string[]> {
  const layers = await resolveProjectLayers(root);
  return layers.list('src/components').filter((entry) => entry.rel.endsWith('.rose')).map((entry) => entry.abs);
}

function isAncestorDir(layoutPath: string, pagePath: string): boolean {
  const layoutDir = path.dirname(layoutPath);
  const pageDir = path.dirname(pagePath);
  return pageDir === layoutDir || pageDir.startsWith(layoutDir + path.sep);
}

function getRouteInfo(filePath: string, root: string): RouteInfo {
  const pagesDir = path.join(root, 'src', 'pages');
  const relative = path.relative(pagesDir, filePath).replace(/\\/g, '/');
  const withoutExt = relative.replace(/\.rose$/, '');
  const base = path.posix.basename(withoutExt);
  const isComponent = filePath.replace(/\\/g, '/').includes('/src/components/');
  const isLayout = !isComponent && base === '_layout';
  const isNotFound = !isComponent && (base === '404' || base === '_notfound');
  const isError = !isComponent && base === '500';
  const isApi = !isComponent && (withoutExt === 'api' || withoutExt.startsWith('api/'));
  const isMiddleware = !isComponent && withoutExt === '_middleware';

  let parts = withoutExt.split('/').filter((p) => p !== '_layout' && p !== '_notfound');
  if (parts.length > 1 && parts[parts.length - 1] === 'index') parts = parts.slice(0, -1);
  const CATCH_ALL = /^\[\.\.\.(\w+)\]$/;
  const OPTIONAL_CATCH_ALL = /^\[\[\.\.\.(\w+)\]\]$/;
  const routeParts = parts.map((part) => {
    const optional = OPTIONAL_CATCH_ALL.exec(part);
    if (optional) return `**${optional[1]}`;
    const catchAll = CATCH_ALL.exec(part);
    if (catchAll) return `*${catchAll[1]}`;
    return part.startsWith('[') && part.endsWith(']') ? `:${part.slice(1, -1)}` : part;
  });

  let routePath: string;
  if (routeParts.length === 0 || (routeParts.length === 1 && routeParts[0] === 'index')) {
    routePath = '/';
  } else {
    routePath = '/' + routeParts.join('/');
  }

  return {
    filePath,
    routePath,
    pattern: routePath,
    paramNames: parts.flatMap((p) => {
      const optional = OPTIONAL_CATCH_ALL.exec(p);
      if (optional) return [optional[1]];
      const catchAll = CATCH_ALL.exec(p);
      if (catchAll) return [catchAll[1]];
      return p.startsWith('[') && p.endsWith(']') ? [p.slice(1, -1)] : [];
    }),
    isLayout,
    isNotFound,
    isError,
    isApi,
    isMiddleware,
    isComponent,
  };
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
