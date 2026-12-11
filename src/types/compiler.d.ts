/// <reference types="node" />
/**
 * Types for `rosetack/compiler` - the programmatic compile surface a plugin or
 * a build tool drives: compileComponent, the config loaders, the file
 * scanners and the shared CSS scoper.
 *
 * Declared locally (they are build-time APIs, not runtime page APIs, and the
 * package-level rosetack.d.ts covers the page surface). BUG.md CE.
 */

export interface CompileResult {
  ssr: string;
  client: string;
  stateKeys: string[];
  actionNames: string[];
  guardName: string | null;
  style: string;
  hasParams: boolean;
  api?: string;
  apiMethods?: string[];
  hasPrerender?: boolean;
  usesContext?: boolean;
}

export type PluginCapability = 'fs:read' | 'fs:write' | 'net' | 'compiler:transform' | 'hooks:build' | 'hooks:serve' | 'hooks:request';
export type PluginMode = 'development' | 'production';

export interface PluginContext {
  readonly name: string;
  readonly capabilities: readonly PluginCapability[];
  /** Capability-scoped node:fs: read methods need fs:read, write methods fs:write. */
  readonly fs: Record<string, any>;
  /** Outbound network. Only usable when the plugin declares `net`. */
  readonly fetch: typeof fetch;
}

export interface Plugin {
  name: string;
  /** Least privilege by default: no field means no capabilities. */
  capabilities?: PluginCapability[];
  transform?: (code: string, filePath: string, ctx: PluginContext) => string | Promise<string> | { code: string; deps?: string[] } | Promise<{ code: string; deps?: string[] }>;
  onBuild?: (info: { root: string; outDir: string; mode: PluginMode }, ctx: PluginContext) => void | Promise<void>;
  deps?: string[];
  onRequest?: (ctx: { request: Request; url: URL; method: string; pathname: string; state: Record<string, unknown> }, pluginCtx: PluginContext) => Response | void | Promise<Response | void>;
  onResponse?: (ctx: { request: Request; url: URL; method: string; pathname: string; state: Record<string, unknown> }, res: Response, pluginCtx: PluginContext) => Response | void | Promise<Response | void>;
  onServe?: (app: { port: number; workers: number; store: unknown }, ctx: PluginContext) => void | Promise<void>;
  onShutdown?: (ctx: PluginContext) => void | Promise<void>;
}

export declare function compileComponent(
  filePath: string,
  publicDir: string,
  scopeKey: string,
  isApi?: boolean,
  plugins?: Plugin[],
  registry?: Map<string, unknown>,
): Promise<CompileResult>;

export declare function loadConfig(root: string, mode?: PluginMode): Promise<{ plugins?: Plugin[]; watch?: string[]; [k: string]: unknown }>;
export declare function loadPlugins(root: string, mode?: PluginMode): Promise<Plugin[]>;
export declare function scanRoseFiles(root: string): Promise<string[]>;
export declare function scanComponentFiles(root: string): Promise<string[]>;
export declare function scopeCss(css: string, key: string, rootSel?: string): string;
export declare function extractExports(script: string): { clean: string; exports: string; actions: Array<{ name: string; stmt: string }>; props: Array<{ name: string; def: string | null }>; guard: string };
export declare class RoseError extends Error {
  code: string;
  hint?: string;
  file?: string;
  line?: number;
  column?: number;
  constructor(code: string, message: string, detail?: { hint?: string; file?: string; line?: number; column?: number });
}
