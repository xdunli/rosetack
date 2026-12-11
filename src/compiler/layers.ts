// Project layers: one project can extend one or more base layers, and the
// merged view is resolved by relative path (later layer overrides earlier,
// the project itself wins). Pages, components, layouts, content, public
// assets and rosetack.config.js all come from the same merged tree, so a
// build still compiles a single source tree - no bundling step, no runtime
// layer lookup.
//
// The project files keep their REAL paths: a page from ../shared-base is
// compiled at ../shared-base/src/pages/index.rose, so an error names the
// layer it came from. Only public/ and src/content/ are materialized (a
// compiled component's image inlining and the content scanner need one
// directory); those copies live under .rosetack/layers and are derived -
// never inherited, never committed.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RoseError } from './errors.js';

/** One `layers` entry, after normalization. */
export interface LayerSpec {
  path: string;
  only: OnlyRule[] | null;
}

export type OnlyRule = { kind: 'prefix'; value: string } | { kind: 'layouts' };

/** A loaded rosetack.config.js module of one layer (priority order, project first). */
export interface LayerConfig {
  root: string;
  label: string;
  mod: Record<string, unknown>;
  contributesConfig: boolean;
}

/** One layer in the resolved priority order (project first, highest priority). */
export interface LayerRoot {
  root: string;
  label: string;
  only: OnlyRule[] | null;
  declaredBy: string;
}

/** A file in the merged view, with the layer that actually provides it. */
export interface LayerFile {
  abs: string;
  /** Project-relative path in the merged view (posix separators). */
  rel: string;
  root: string;
  label: string;
}

export interface ProjectLayers {
  projectRoot: string;
  roots: LayerRoot[];
  configs: LayerConfig[];
  hasLayers: boolean;
  /** The winning file for a project-relative path, or null. */
  resolve(rel: string): string | null;
  /** The winning file plus its layer, or null. */
  resolveFile(rel: string): LayerFile | null;
  /** Every winning file under a project-relative directory. */
  list(relDir: string): LayerFile[];
  /** The layer that provides an absolute file path. */
  origin(abs: string): LayerRoot | null;
  /** Materialize a merged directory (public/, src/content/) and return it, or null when empty. */
  materialize(relDir: string, outDir: string): string | null;
  /** The merged public directory (a base layer's assets included), or null. */
  publicDir(): string | null;
  /** The merged src/content directory, or null when no layer has content. */
  contentDir(): string | null;
}

const CATEGORY_PREFIX: Record<string, string> = {
  pages: 'src/pages',
  components: 'src/components',
  content: 'src/content',
  assets: 'public',
  config: 'rosetack.config.js',
};

const LAYER_KEYS = new Set(['layers', 'extends']);

// Output and dependency trees are never inherited: a base layer's dist/ or
// .rosetack cache is not source. They are listed in docs/layers.md too.
const NON_INHERITED = ['dist', '.rosetack', '.rosetack-build', '.rosetack-dev', 'node_modules', '.git'];

function inheritedPath(rel: string): boolean {
  return !NON_INHERITED.some((p) => rel === p || rel.startsWith(p + '/'));
}

/** A display label for a layer root: project-relative, posix, '.' for the project. */
export function layerLabel(projectRoot: string, root: string): string {
  const rel = path.relative(path.resolve(projectRoot), path.resolve(root)).replace(/\\/g, '/');
  return rel === '' ? '.' : rel;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** A project-relative path, normalized: no drive/leading slash, no '..' escape. */
function normalizeRel(rel: string): string {
  let out = toPosix(rel).replace(/^\.\//, '').replace(/\/+$/, '');
  if (/^[a-zA-Z]:\//.test(out) || out.startsWith('/')) {
    throw new RoseError('E-LAYERS', `layer path '${rel}' must be relative to the project`, {
      hint: 'write a project-relative path such as src/pages or public/logo.svg',
    });
  }
  const parts = out.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new RoseError('E-LAYERS', `layer path '${rel}' escapes the layer root`, {
      hint: 'only paths inside the layer are filtered; use the layer root itself to include everything',
    });
  }
  out = parts.join('/');
  return out;
}

function parseOnlyEntry(entry: string): OnlyRule {
  const value = normalizeRel(entry);
  if (value === 'layouts') return { kind: 'layouts' };
  if (CATEGORY_PREFIX[value]) return { kind: 'prefix', value: CATEGORY_PREFIX[value] };
  return { kind: 'prefix', value };
}

function parseOnly(raw: unknown, from: string, index: number): OnlyRule[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) {
    throw new RoseError('E-LAYERS', `${from}: layers[${index}].only must be an array of strings`, {
      hint: "e.g. only: ['pages', 'content', 'assets'] - a category (pages, components, content, assets, config, layouts) or a project-relative path prefix",
    });
  }
  return (raw as string[]).map(parseOnlyEntry);
}

function allows(only: OnlyRule[] | null, rel: string): boolean {
  if (!inheritedPath(rel)) return false;
  if (!only) return true;
  return only.some((rule) => rule.kind === 'layouts'
    ? (rel === 'src/pages' || rel.startsWith('src/pages/')) && path.posix.basename(rel) === '_layout.rose'
    : rel === rule.value || rel.startsWith(rule.value + '/'));
}

function normalizeSpec(raw: unknown, from: string, index: number): LayerSpec {
  if (typeof raw === 'string') {
    if (!raw.trim()) throw new RoseError('E-LAYERS', `${from}: layers[${index}] is an empty path`);
    return { path: raw, only: null };
  }
  if (raw && typeof raw === 'object' && typeof (raw as { path?: unknown }).path === 'string') {
    const entry = raw as { path: string; only?: unknown };
    if (!entry.path.trim()) throw new RoseError('E-LAYERS', `${from}: layers[${index}].path is empty`);
    return { path: entry.path, only: parseOnly(entry.only, from, index) };
  }
  throw new RoseError('E-LAYERS', `${from}: layers[${index}] must be a string or { path, only? }`, {
    hint: "e.g. layers: ['../shared-base', { path: './brand', only: ['pages', 'public'] }]",
  });
}

/** `layers` accepts a string, a spec object or an array of either. */
export function normalizeLayerSpecs(raw: unknown, from = 'rosetack.config.js'): LayerSpec[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((entry, index) => normalizeSpec(entry, from, index));
}

let configImportNonce = 0;
async function importConfig(root: string): Promise<Record<string, unknown> | null> {
  const file = path.join(root, 'rosetack.config.js');
  if (!fs.existsSync(file)) return null;
  try {
    // A monotonically increasing nonce: two layer configs loaded in the same
    // millisecond must not resolve to the same cached ESM module.
    return await import(pathToFileURL(file).href + `?t=${++configImportNonce}`) as Record<string, unknown>;
  } catch (err) {
    throw new RoseError('E-LAYERS-CONFIG', `${file}: rosetack.config.js failed to load: ${err instanceof Error ? err.message : String(err)}`, {
      file,
      hint: 'fix the config or remove it; a layer config is loaded exactly like the project one',
    });
  }
}

function realpathOf(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function walkFiles(dir: string, out: string[], depth = 0): void {
  if (depth > 64) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out, depth + 1);
    else if (entry.isFile()) out.push(full);
    else if (entry.isSymbolicLink()) {
      try { if (fs.statSync(full).isFile()) out.push(full); } catch { /* dangling link: ignore */ }
    }
  }
}

function copyStable(src: string, dest: string): void {
  try {
    const s = fs.statSync(src);
    const d = fs.statSync(dest);
    if (s.size === d.size && s.mtimeMs === d.mtimeMs) return;
  } catch { /* dest missing: copy */ }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  const st = fs.statSync(src);
  fs.utimesSync(dest, st.atime, st.mtime);
}

function pruneMaterialized(outDir: string, keep: Set<string>): void {
  const dirs: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); dirs.push(full); continue; }
      if (!keep.has(path.resolve(full))) fs.rmSync(full, { force: true });
    }
  };
  walk(outDir);
  // Deepest first, so a directory only removed once its stale children are gone.
  for (const dir of dirs.reverse()) {
    try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* keep */ }
  }
}

/** The merged config: named exports shallow-merge (project wins); plugins concatenate and dedupe by `name` (project wins). */
export function mergeLayerConfigs(configs: LayerConfig[]): Record<string, unknown> {
  const contributing = configs.filter((c) => c.contributesConfig);
  const merged: Record<string, unknown> = {};
  // Low priority first, so a higher layer's value overwrites it.
  for (const config of [...contributing].reverse()) {
    for (const [key, value] of Object.entries(config.mod)) {
      if (key === 'default' || LAYER_KEYS.has(key) || key === 'plugins') continue;
      merged[key] = value;
    }
  }
  const plugins: unknown[] = [];
  for (const config of [...contributing].reverse()) {
    const def = config.mod.default;
    if (Array.isArray(def)) plugins.push(...def);
    if (Array.isArray(config.mod.plugins)) plugins.push(...config.mod.plugins);
  }
  const deduped: unknown[] = [];
  for (const plugin of plugins) {
    const name = plugin && typeof plugin === 'object' ? (plugin as { name?: unknown }).name : undefined;
    const at = typeof name === 'string' ? deduped.findIndex((p) => p && typeof p === 'object' && (p as { name?: unknown }).name === name) : -1;
    // A same-named plugin from a higher layer replaces the lower one and keeps
    // the higher layer's position (project plugins stay last).
    if (at >= 0) deduped.splice(at, 1);
    deduped.push(plugin);
  }
  merged.plugins = deduped;
  return merged;
}

/**
 * Resolve a project's layer graph. Priority order: the project, then its
 * layers in reverse declaration order (the last entry wins), each layer
 * followed by its own layers. A directory reached twice keeps its highest
 * occurrence; a directory reached while it is already on the stack is a
 * cycle and fails the build naming the whole chain.
 */
export async function resolveProjectLayers(projectRootArg: string): Promise<ProjectLayers> {
  const projectRoot = path.resolve(projectRootArg);
  const roots: LayerRoot[] = [{ root: projectRoot, label: '.', only: null, declaredBy: '.' }];
  const configs: LayerConfig[] = [];
  const seen = new Set<string>([realpathOf(projectRoot)]);
  const stack: Array<{ root: string; label: string }> = [{ root: projectRoot, label: '.' }];

  const projectMod = await importConfig(projectRoot);
  if (projectMod) configs.push({ root: projectRoot, label: '.', mod: projectMod, contributesConfig: true });

  const visit = async (rawLayers: unknown, fromRoot: string, fromLabel: string): Promise<void> => {
    const specs = normalizeLayerSpecs(rawLayers, fromLabel === '.' ? 'rosetack.config.js' : `${fromLabel}/rosetack.config.js`);
    for (let i = specs.length - 1; i >= 0; i--) {
      const spec = specs[i];
      const abs = path.resolve(fromRoot, spec.path);
      let isDir = false;
      try { isDir = fs.statSync(abs).isDirectory(); } catch { isDir = false; }
      if (!isDir) {
        throw new RoseError('E-LAYERS-MISSING', `layer '${spec.path}' declared by ${path.join(fromRoot, 'rosetack.config.js')} is not a directory: ${abs}`, {
          file: path.join(fromRoot, 'rosetack.config.js'),
          hint: 'check the path (it is resolved from the config that declares it) and that the layer directory exists',
        });
      }
      const real = realpathOf(abs);
      const label = layerLabel(projectRoot, abs);
      const at = stack.findIndex((entry) => realpathOf(entry.root) === real);
      if (at >= 0) {
        const nameOf = (entry: { root: string; label: string }): string => entry.label === '.' ? path.basename(entry.root) : entry.label;
        const chain = [...stack.slice(at).map(nameOf), label === '.' ? path.basename(abs) : label].join(' -> ');
        throw new RoseError('E-LAYERS-CYCLE', `layers form a cycle: ${chain}`, {
          file: path.join(fromRoot, 'rosetack.config.js'),
          hint: 'remove one of the layers entries so the graph is a tree',
        });
      }
      if (seen.has(real)) continue;
      seen.add(real);
      const only = spec.only;
      roots.push({ root: abs, label, only, declaredBy: fromLabel });
      const mod = await importConfig(abs);
      if (mod) configs.push({ root: abs, label, mod, contributesConfig: allows(only, 'rosetack.config.js') });
      stack.push({ root: abs, label });
      if (mod) await visit(mod.layers ?? mod.extends, abs, label);
      stack.pop();
    }
  };
  if (projectMod) await visit(projectMod.layers ?? projectMod.extends, projectRoot, '.');

  const hasLayers = roots.length > 1;
  const listCache = new Map<string, LayerFile[]>();

  const resolveFile = (rel: string): LayerFile | null => {
    const clean = normalizeRel(rel);
    for (const layer of roots) {
      if (!allows(layer.only, clean)) continue;
      const abs = path.join(layer.root, clean);
      try {
        if (fs.statSync(abs).isFile()) return { abs, rel: clean, root: layer.root, label: layer.label };
      } catch { /* not in this layer */ }
    }
    return null;
  };

  const list = (relDir: string): LayerFile[] => {
    const clean = normalizeRel(relDir);
    const cached = listCache.get(clean);
    if (cached) return cached;
    const winning = new Map<string, LayerFile>();
    // Low priority first: a higher layer's file replaces the map entry.
    for (let i = roots.length - 1; i >= 0; i--) {
      const layer = roots[i];
      const files: string[] = [];
      walkFiles(path.join(layer.root, clean), files);
      for (const abs of files) {
        const rel = toPosix(path.relative(layer.root, abs));
        if (!allows(layer.only, rel)) continue;
        winning.set(rel, { abs, rel, root: layer.root, label: layer.label });
      }
    }
    const out = [...winning.values()].sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
    listCache.set(clean, out);
    return out;
  };

  const layers: ProjectLayers = {
    projectRoot,
    roots,
    configs,
    hasLayers,
    resolve(rel) { return resolveFile(rel)?.abs ?? null; },
    resolveFile,
    list,
    origin(abs) {
      const full = path.resolve(abs);
      let best: LayerRoot | null = null;
      for (const layer of roots) {
        const rel = path.relative(layer.root, full);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        if (!allows(layer.only, toPosix(rel))) continue;
        if (!best || layer.root.length > best.root.length) best = layer;
      }
      return best;
    },
    materialize(relDir, outDir) {
      const files = list(relDir);
      const base = normalizeRel(relDir);
      if (files.length === 0) {
        fs.rmSync(outDir, { recursive: true, force: true });
        return null;
      }
      fs.mkdirSync(outDir, { recursive: true });
      const keep = new Set<string>();
      for (const file of files) {
        const target = path.resolve(outDir, path.relative(base, file.rel));
        keep.add(target);
        copyStable(file.abs, target);
      }
      pruneMaterialized(outDir, keep);
      return outDir;
    },
    publicDir() {
      if (!hasLayers) {
        const dir = path.join(projectRoot, 'public');
        return fs.existsSync(dir) ? dir : null;
      }
      return layers.materialize('public', path.join(projectRoot, '.rosetack', 'layers', 'public'));
    },
    contentDir() {
      if (!hasLayers) {
        const dir = path.join(projectRoot, 'src', 'content');
        return fs.existsSync(dir) ? dir : null;
      }
      return layers.materialize('src/content', path.join(projectRoot, '.rosetack', 'layers', 'content'));
    },
  };
  return layers;
}
