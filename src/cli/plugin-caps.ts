/**
 * plugin-caps.ts - the capability model for rosetack.config.js plugins.
 *
 * A plugin is least-privilege by default: it starts with NO capabilities. It
 * declares what it needs on its own object, and the framework only hands it
 * the matching APIs:
 *
 *   export default [{
 *     name: 'thorn',
 *     capabilities: ['compiler:transform'],
 *     transform(code, filePath, ctx) { return code.replaceAll('@thorn', '🌹'); },
 *   }];
 *
 * Capabilities:
 *   fs:read             ctx.fs read methods (readFile, readdir, stat, ...)
 *   fs:write            ctx.fs write methods (writeFile, mkdir, rm, ...)
 *   net                 ctx.fetch
 *   compiler:transform  transform(code, filePath, ctx)
 *   hooks:build         onBuild(info, ctx)
 *   hooks:serve         onServe(meta, ctx) / onShutdown(ctx)
 *   hooks:request       onRequest(reqCtx, ctx) / onResponse(reqCtx, res, ctx)
 *
 * The model is cooperative, not a sandbox: rosetack.config.js is ordinary
 * Node code and can import node:fs itself. What it guarantees is that the
 * framework never hands a plugin an API it did not declare, and that a
 * mistake fails loudly with the plugin name, the missing capability and the
 * exact declaration that fixes it.
 *
 * This file is also copied next to the generated server entry so the request
 * hooks enforce the same rules inside the bundled server. It must therefore
 * stay edge-loadable: node:fs is reached lazily through
 * process.getBuiltinModule, never through a static import.
 */
import type * as NodeFs from 'node:fs';

type FsModule = typeof NodeFs;

let fsCache: FsModule | null = null;
/** node:fs, reached with no static import so a bundled server keeps its edge-loadable shape. */
function nodeFs(): FsModule {
  if (fsCache) return fsCache;
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const mod = proc?.getBuiltinModule?.('node:fs') as FsModule | undefined;
  if (!mod) throw new PluginCapabilityError('the plugin fs API needs Node 22.3+ (process.getBuiltinModule("node:fs"))', 'framework');
  fsCache = mod;
  return mod;
}

export const PLUGIN_CAPABILITIES = [
  'fs:read',
  'fs:write',
  'net',
  'compiler:transform',
  'hooks:build',
  'hooks:serve',
  'hooks:request',
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
export type PluginMode = 'development' | 'production';

/** The hook each capability unlocks. A hook without its capability is a config error. */
export const HOOK_CAPABILITIES: Readonly<Record<string, PluginCapability>> = Object.freeze({
  transform: 'compiler:transform',
  onBuild: 'hooks:build',
  onServe: 'hooks:serve',
  onShutdown: 'hooks:serve',
  onRequest: 'hooks:request',
  onResponse: 'hooks:request',
});

export interface PluginLike {
  name?: string;
  capabilities?: readonly string[];
}

export interface PluginContext {
  readonly name: string;
  readonly capabilities: readonly PluginCapability[];
  /** Writing to or reading from ctx.fs without its capability throws, naming the plugin and the fix. */
  readonly fs: PluginFs;
  /** Outbound network; reading it without `net` throws the same way. */
  readonly fetch: typeof globalThis.fetch;
}

/** The fs surface is dynamic (a proxy over node:fs), so callers type-check method by method. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PluginFs = Record<string, any>;

export class PluginCapabilityError extends Error {
  readonly plugin: string;
  readonly capability?: PluginCapability;

  constructor(message: string, plugin: string, capability?: PluginCapability) {
    super(message);
    this.name = 'PluginCapabilityError';
    this.plugin = plugin;
    if (capability) this.capability = capability;
  }
}

function pluginName(plugin: PluginLike): string {
  return plugin && typeof plugin.name === 'string' && plugin.name.trim() ? plugin.name.trim() : 'anonymous';
}

function knownList(): string {
  return PLUGIN_CAPABILITIES.join(', ');
}

function devHint(mode: PluginMode): string {
  return mode === 'development'
    ? '\n  development hint: docs/plugin-capabilities.md lists every capability, the API it unlocks and a working example.'
    : '';
}

function missingApi(plugin: string, capability: PluginCapability, used: string, mode: PluginMode): PluginCapabilityError {
  return new PluginCapabilityError(
    `plugin "${plugin}" tried to use ${used} but does not declare the "${capability}" capability. `
    + `Declare it in rosetack.config.js: capabilities: ['${capability}'] (keep the capabilities the plugin already declares).`
    + devHint(mode),
    plugin,
    capability,
  );
}

/** The capabilities a plugin declares, validated: a known, de-duplicated list. No field means none. */
export function declaredCapabilities(plugin: PluginLike): PluginCapability[] {
  const name = pluginName(plugin);
  const raw = plugin.capabilities;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new PluginCapabilityError(
      `plugin "${name}" has a capabilities field that is not an array. `
      + `Declare it in rosetack.config.js as an array of strings: capabilities: ['compiler:transform'].`,
      name,
    );
  }
  const out: PluginCapability[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !(PLUGIN_CAPABILITIES as readonly string[]).includes(value)) {
      throw new PluginCapabilityError(
        `plugin "${name}" declares the unknown capability ${JSON.stringify(value)}. Known capabilities: ${knownList()}.`,
        name,
      );
    }
    const capability = value as PluginCapability;
    if (!out.includes(capability)) out.push(capability);
  }
  return out;
}

/** Validate a plugin: known capabilities only, and every hook it defines has its capability. */
export function assertPluginCapabilities(plugin: PluginLike, opts: { mode?: PluginMode } = {}): PluginCapability[] {
  const mode = opts.mode ?? 'production';
  const name = pluginName(plugin);
  const capabilities = declaredCapabilities(plugin);
  for (const [hook, capability] of Object.entries(HOOK_CAPABILITIES)) {
    if (typeof (plugin as Record<string, unknown>)[hook] !== 'function') continue;
    if (capabilities.includes(capability)) continue;
    throw new PluginCapabilityError(
      `plugin "${name}" defines ${hook}() but does not declare the "${capability}" capability. `
      + `Plugins start with no capabilities; declare what this one needs in rosetack.config.js: `
      + `export default [{ name: '${name}', capabilities: ['${capability}'], ${hook}(...) { ... } }].`
      + devHint(mode),
      name,
      capability,
    );
  }
  return capabilities;
}

const FS_READ_METHODS = new Set([
  'existsSync', 'lstat', 'lstatSync', 'readFile', 'readFileSync', 'readdir', 'readdirSync',
  'readlink', 'readlinkSync', 'realpath', 'realpathSync', 'stat', 'statSync', 'createReadStream', 'watch',
]);

const FS_WRITE_METHODS = new Set([
  'appendFile', 'appendFileSync', 'chmod', 'chmodSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'createWriteStream', 'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'rename', 'renameSync',
  'rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync', 'utimes', 'utimesSync', 'writeFile', 'writeFileSync',
]);

function scopedFs(
  name: string,
  capabilities: Set<PluginCapability>,
  mode: PluginMode,
  surface: Record<string, unknown>,
  prefix: string,
): PluginFs {
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'then') return undefined;
      const method = String(prop);
      if (method === 'promises' && prefix === 'fs') {
        return scopedFs(name, capabilities, mode, nodeFs().promises as unknown as Record<string, unknown>, 'fs.promises');
      }
      const used = `${prefix}.${method}`;
      const fn = surface[method];
      if (typeof fn !== 'function') {
        throw new PluginCapabilityError(
          `plugin "${name}" cannot use ${used}: the plugin fs API exposes only node:fs methods `
          + '(for example readFile, readdir, stat with fs:read; writeFile, mkdir, rm with fs:write).',
          name,
        );
      }
      if (FS_READ_METHODS.has(method)) {
        if (!capabilities.has('fs:read')) throw missingApi(name, 'fs:read', used, mode);
        return fn.bind(surface);
      }
      if (FS_WRITE_METHODS.has(method)) {
        if (!capabilities.has('fs:write')) throw missingApi(name, 'fs:write', used, mode);
        return fn.bind(surface);
      }
      throw new PluginCapabilityError(
        `plugin "${name}" cannot use ${used}: it is not part of the plugin fs API. `
        + `Read methods (fs:read): ${[...FS_READ_METHODS].sort().join(', ')}. `
        + `Write methods (fs:write): ${[...FS_WRITE_METHODS].sort().join(', ')}.`,
        name,
      );
    },
  }) as PluginFs;
}

/**
 * The capability-scoped context every hook receives as its last argument.
 * Undeclared APIs are not silently undefined: reading one throws with the
 * plugin name, the missing capability and the declaration that fixes it.
 */
export function createPluginContext(plugin: PluginLike, opts: { mode?: PluginMode } = {}): PluginContext {
  const mode = opts.mode ?? 'production';
  const name = pluginName(plugin);
  const capabilities = assertPluginCapabilities(plugin, { mode });
  const granted = new Set(capabilities);
  const fsApi = () => scopedFs(name, granted, mode, nodeFs() as unknown as Record<string, unknown>, 'fs');
  let lazyFs: PluginFs | null = null;
  const base = { name, capabilities: Object.freeze([...capabilities]) as readonly PluginCapability[] };
  return new Proxy(base as unknown as PluginContext, {
    get(target, prop, receiver) {
      if (prop === 'fs') return (lazyFs ??= fsApi());
      if (prop === 'fetch') {
        if (!granted.has('net')) throw missingApi(name, 'net', 'fetch()', mode);
        return globalThis.fetch;
      }
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
      if (prop === 'name' || prop === 'capabilities') return Reflect.get(target, prop, receiver);
      const available = [
        ...(granted.has('fs:read') || granted.has('fs:write') ? ['fs'] : []),
        ...(granted.has('net') ? ['fetch'] : []),
      ];
      throw new PluginCapabilityError(
        `plugin "${name}" has no plugin API named "${String(prop)}". `
        + `This plugin declares: ${capabilities.join(', ') || 'no capabilities'}. `
        + `Available APIs: ${available.join(', ') || 'none'} (fs needs fs:read or fs:write, fetch needs net).`
        + devHint(mode),
        name,
      );
    },
  });
}
