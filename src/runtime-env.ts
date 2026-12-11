// Runtime detection and capability probing for the Node / Bun / Deno presets.
//
// The CLI and the servers are written against Node's standard library. Bun and
// Deno run them through their Node-compat layers, but a few capabilities are
// missing or partial: `node:cluster` is not usable outside Node, `node:sqlite`
// is Node-only in practice, and recursive `fs.watch` is platform-limited in
// Deno. Everything in this module is pure (no Node imports) and injectable, so
// the tests can pretend to be any runtime without installing it.

export type RuntimeName = 'node' | 'bun' | 'deno';

export interface RuntimeVersions {
  node?: string;
  bun?: string;
  deno?: string;
}

/** The globals a runtime exposes (Bun and Deno both set one). */
export interface RuntimeGlobals {
  Bun?: unknown;
  Deno?: unknown;
}

/**
 * What a runtime can actually do for this codebase. A `false` entry means the
 * caller must degrade (single process instead of a cluster, polling instead of
 * a recursive watch) or refuse the feature with a clear message.
 */
export interface RuntimeCapabilities {
  /** node:http createServer + listen */
  httpServer: boolean;
  /** node:https with TLS options */
  httpsServer: boolean;
  /** node:fs / node:path and friends */
  fileSystem: boolean;
  /** fs.watch(dir, { recursive: true }) */
  recursiveWatch: boolean;
  /** node:cluster primary/fork */
  cluster: boolean;
  /** node:worker_threads */
  workerThreads: boolean;
  /** node:sqlite DatabaseSync */
  sqlite: boolean;
  /** The Buffer global (supplied by the node-compat layer) */
  buffer: boolean;
  /** process.on('SIGINT' / 'SIGTERM') */
  signals: boolean;
  /** A native serve entry: Bun.serve / Deno.serve */
  serveEntry: boolean;
}

export const RUNTIME_NAMES: readonly RuntimeName[] = ['node', 'bun', 'deno'];

/**
 * Capabilities per runtime. These describe the node-compat surface this
 * project relies on, not everything the runtime can do: Bun's server APIs are
 * solid, its cluster is not; Deno's fetch handler is native, its recursive
 * watch is not portable.
 */
export const RUNTIME_CAPABILITIES: Record<RuntimeName, RuntimeCapabilities> = {
  node: {
    httpServer: true,
    httpsServer: true,
    fileSystem: true,
    recursiveWatch: true,
    cluster: true,
    workerThreads: true,
    sqlite: true,
    buffer: true,
    signals: true,
    serveEntry: false,
  },
  bun: {
    httpServer: true,
    httpsServer: true,
    fileSystem: true,
    recursiveWatch: true,
    cluster: false,
    workerThreads: true,
    sqlite: false,
    buffer: true,
    signals: true,
    serveEntry: true,
  },
  deno: {
    httpServer: true,
    httpsServer: true,
    fileSystem: true,
    recursiveWatch: false,
    cluster: false,
    workerThreads: true,
    sqlite: false,
    buffer: true,
    signals: true,
    serveEntry: true,
  },
};

export function isRuntimeName(value: unknown): value is RuntimeName {
  return value === 'node' || value === 'bun' || value === 'deno';
}

function processVersions(): RuntimeVersions {
  const proc = (globalThis as { process?: { versions?: RuntimeVersions } }).process;
  return proc?.versions ?? {};
}

function defaultGlobals(): RuntimeGlobals {
  return globalThis as RuntimeGlobals;
}

/**
 * Which runtime is running this code. Bun and Deno both expose a marker on
 * process.versions (Bun also carries the Node version it emulates, so the Bun
 * check must come first); the globals are the fallback for a compat layer that
 * hides the versions entry.
 */
export function detectRuntime(
  versions?: RuntimeVersions | null,
  globals: RuntimeGlobals = defaultGlobals(),
): RuntimeName {
  const v = versions ?? processVersions();
  if (v.bun) return 'bun';
  if (v.deno) return 'deno';
  if (globals.Deno) return 'deno';
  if (globals.Bun) return 'bun';
  return 'node';
}

/** The runtime's own version string (Bun's, not the Node version it emulates). */
export function runtimeVersion(runtime: RuntimeName, versions: RuntimeVersions = processVersions()): string {
  if (runtime === 'bun') return versions.bun ?? '';
  if (runtime === 'deno') return versions.deno ?? '';
  return versions.node ?? '';
}

/** The static capability table, with test/target overrides on top. */
export function probeCapabilities(
  runtime: RuntimeName,
  overrides: Partial<RuntimeCapabilities> = {},
): RuntimeCapabilities {
  return { ...RUNTIME_CAPABILITIES[runtime], ...overrides };
}

export interface RuntimeEnv {
  runtime: RuntimeName;
  version: string;
  capabilities: RuntimeCapabilities;
}

export interface RuntimeEnvInput {
  versions?: RuntimeVersions | null;
  globals?: RuntimeGlobals;
  capabilities?: Partial<RuntimeCapabilities>;
}

/** Detect once and bundle the answer: what the CLI banner and callers use. */
export function runtimeEnv(input: RuntimeEnvInput = {}): RuntimeEnv {
  const runtime = detectRuntime(input.versions, input.globals ?? defaultGlobals());
  return {
    runtime,
    version: runtimeVersion(runtime, input.versions ?? processVersions()),
    capabilities: probeCapabilities(runtime, input.capabilities),
  };
}

export interface ResolvedRuntimePreset {
  /** The runtime the preset targets (the running one when nothing is set). */
  preset: RuntimeName;
  /** A preset was explicitly configured (flag or rosetack.config.js). */
  configured: boolean;
  /** The configured preset is not the runtime actually running. */
  mismatch: boolean;
}

/**
 * Resolve `--preset` / `rosetack.config.js` `runtime` against the running
 * runtime. `undefined`, null, '' and 'auto' mean "use the running runtime".
 * An unknown name is refused loudly - a typo must not silently select Node.
 */
export function resolveRuntimePreset(value: unknown, runtime: RuntimeName): ResolvedRuntimePreset {
  if (value === undefined || value === null || value === '' || value === 'auto') {
    return { preset: runtime, configured: false, mismatch: false };
  }
  if (!isRuntimeName(value)) {
    throw new Error(`rosetack: unknown runtime '${String(value)}' (expected node, bun, deno or auto)`);
  }
  return { preset: value, configured: true, mismatch: value !== runtime };
}

/**
 * What a preset can rely on: only capabilities the running runtime HAS and the
 * target runtime PROMISES. Running Node with `--preset bun` therefore disables
 * the cluster (Bun does not support it), and `--preset node` under Bun cannot
 * promise a cluster Bun lacks.
 */
export function effectiveCapabilities(
  actual: RuntimeCapabilities,
  preset?: RuntimeCapabilities,
): RuntimeCapabilities {
  if (!preset) return { ...actual };
  const out = {} as RuntimeCapabilities;
  for (const key of Object.keys(actual) as Array<keyof RuntimeCapabilities>) {
    out[key] = actual[key] && preset[key];
  }
  return out;
}

/** `bun 1.2.3` (or just `bun` when the version is unknown). */
export function runtimeLabel(env: RuntimeEnv): string {
  return env.version ? `${env.runtime} ${env.version}` : env.runtime;
}

/** The warning a preset mismatch deserves, or null when there is nothing to say. */
export function runtimeNotice(preset: ResolvedRuntimePreset, env: RuntimeEnv): string | null {
  if (!preset.mismatch) return null;
  return `rosetack: runtime is ${env.runtime} but the preset targets ${preset.preset} - using only the capabilities both provide`;
}

/** Refuse a feature with a message that names the runtime and what to do. */
export function requireCapability(
  env: RuntimeEnv,
  key: keyof RuntimeCapabilities,
  feature: string,
  hint?: string,
): void {
  if (env.capabilities[key]) return;
  throw new Error(`rosetack: ${feature} is not available on ${env.runtime}${hint ? ` - ${hint}` : ''}`);
}

/** The clear message the data layer gives when node:sqlite is out of reach. */
export function sqliteUnavailableHint(runtime: RuntimeName): string {
  return `the SQLite driver needs node:sqlite (Node 22.5+), which ${runtime} does not provide; ` +
    'use the memory driver instead (ROSETACK_DB=:memory: or data.config.js driver: "memory"), or run on Node';
}

/**
 * A monotonic-enough clock in nanoseconds. process.hrtime is present in every
 * node-compat layer we target, but performance.now is the portable fallback.
 */
export function highResNow(): bigint {
  const hrtime = (globalThis as { process?: { hrtime?: { bigint?: () => bigint } } }).process?.hrtime;
  if (typeof hrtime?.bigint === 'function') return hrtime.bigint();
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return BigInt(Math.round((perf?.now?.() ?? Date.now()) * 1e6));
}

export interface DenoServerOptions {
  /** Port the generated wrapper listens on when PORT is not set. */
  port?: number;
  /** Interface the generated wrapper binds when ROSETACK_HOST is not set. */
  hostname?: string;
}

/**
 * The Deno preset's server entry. Deno runs the same Web-standard edge
 * handler the Cloudflare/Netlify adapters use, plus a small static file lane
 * for dist/; it does not run the Node cluster or the CLI's dev watcher.
 *
 * The wrapper is written beside dist/server.js, so `root` is its own
 * directory. It imports the public `rosetack/edge` entry, which a project
 * already resolves through its own node_modules.
 */
export function denoServerSource(options: DenoServerOptions = {}): string {
  const port = options.port ?? 3000;
  const hostname = options.hostname ?? '127.0.0.1';
  return `// Generated by \`rosetack serve --preset deno\` - rosetack rewrites this file.
// Deno preset: the Web-standard edge handler plus the static files in this directory.
import { createEdgeHandler } from 'rosetack/edge';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const handle = await createEdgeHandler(root);
const port = Number(Deno.env.get('PORT') || ${port});
const hostname = Deno.env.get('ROSETACK_HOST') || '${hostname}';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
};

async function asset(pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return null; }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(root, rel));
  const base = normalize(root.endsWith(sep) ? root : root + sep);
  if (!file.startsWith(base)) return null;
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    return { file, size: info.size };
  } catch {
    return null;
  }
}

Deno.serve({ hostname, port }, async (request) => {
  const url = new URL(request.url);
  if (request.method === 'GET' || request.method === 'HEAD') {
    const found = await asset(url.pathname);
    if (found) {
      const body = request.method === 'HEAD' ? null : await readFile(found.file);
      return new Response(body, {
        headers: {
          'content-type': MIME[extname(found.file)] || 'application/octet-stream',
          'content-length': String(found.size),
          'cache-control': 'no-cache',
        },
      });
    }
  }
  return handle(request);
});
`;
}
