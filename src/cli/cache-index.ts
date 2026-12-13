/**
 * The tag/path index behind on-demand cache invalidation.
 *
 * A cached representation is written with the tags its render collected
 * (`export const tags = [...]` or `$cacheTag('posts')`). The index maps the
 * canonical pathname to those tags and persists under
 * `dist/.rosetack/cache-index.json`, so an invalidation after a restart still
 * knows which document belongs to which tag.
 *
 * Every invalidation bumps an epoch. A render that started before the
 * invalidation holds the old epoch and refuses its write-back, so the stale
 * bytes can never replace the fresh ones (the same guard the hot cache uses
 * with its generation counter).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface CacheIndexEntry {
  tags: string[];
  updatedAt: number;
}

interface CacheIndexDocument {
  version: number;
  epoch: number;
  entries: Record<string, CacheIndexEntry>;
}

const INDEX_VERSION = 1;
/**
 * The index is one JSON document shared by every process of a deployment, so a
 * read-modify-write must be serialized. A sibling lock file does that across
 * processes (the servers and the build may run side by side); the retry loop
 * rides out a short critical section, and a lock older than LOCK_STALE_MS is
 * assumed dead and removed.
 */
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

/** Test seam: run once after an exclusive lock is acquired, before the critical section. */
let afterLockAcquired: (() => void) | null = null;
export function setAfterLockAcquiredForTest(fn: (() => void) | null): void {
  afterLockAcquired = fn;
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* no Atomics: a short spin is still fine */ }
  }
}

/** Run `fn` while holding <index>.lock. A lock older than LOCK_STALE_MS is a
 *  dead holder's leftover and is removed; a live one is waited out briefly. */
function withIndexLock<T>(indexFile: string, fn: () => T): T {
  const lockFile = `${indexFile}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      try { afterLockAcquired?.(); } catch { /* a test hook must not break the holder */ }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - fs.statSync(lockFile).mtimeMs;
        if (age > LOCK_STALE_MS) { fs.rmSync(lockFile, { force: true }); continue; }
      } catch { continue; /* removed between open and stat: retry */ }
      if (Date.now() > deadline) {
        // A holder that never releases must not wedge every later write: break it.
        try { fs.rmSync(lockFile, { force: true }); } catch { /* raced */ }
        continue;
      }
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockFile, { force: true }); } catch { /* already gone */ }
  }
}

/** Directories under dist that hold exported assets/build state, never prerendered routes. */
const NON_DOCUMENT_DIRS = new Set([
  '.rosetack', '.git', 'node_modules', 'public', 'locales', 'chunks', 'assets', 'icons', 'vendor',
]);

/** One canonical pathname: decoded, no query/hash, no trailing slash (except '/'). */
export function normalizeCachePath(input: string): string {
  let raw = String(input ?? '').trim();
  if (!raw) return '/';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try { raw = new URL(raw).pathname; } catch { /* keep the raw text */ }
  }
  raw = raw.split('?')[0]!.split('#')[0]!;
  try { raw = decodeURIComponent(raw); } catch { /* keep the encoded form */ }
  let p = raw.replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  p = path.posix.normalize(p);
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

/**
 * The files one pathname may have been baked to: the prerender layout
 * (`<path>/index.html`, the root's `index.html`), the flat form some
 * deployments use, their `.br` siblings and the state/doc JSON.
 */
export function isrFileCandidates(dir: string, pathname: string): string[] {
  const root = path.resolve(dir);
  const p = normalizeCachePath(pathname);
  const rel = p === '/' ? '' : p.slice(1);
  const base = path.resolve(root, rel);
  if (base !== root && !base.startsWith(root + path.sep)) return [];
  const out = new Set<string>();
  const add = (file: string): void => {
    const resolved = path.resolve(file);
    if (resolved === root || resolved.startsWith(root + path.sep)) out.add(resolved);
  };
  if (rel === '') {
    for (const name of ['index.html', 'index.html.br', 'index.html.gz', 'index.json']) add(path.join(root, name));
  } else {
    for (const name of ['index.html', 'index.html.br', 'index.html.gz', 'rosetack-state.json', 'index.json']) {
      add(path.join(base, name));
    }
    for (const ext of ['.html', '.html.br', '.html.gz', '.json', '.json.br']) add(base + ext);
  }
  return [...out];
}

/** Every pathname under `dir` that has a baked document on disk. */
export function bakedDocumentPaths(dir: string): string[] {
  const root = path.resolve(dir);
  const out: string[] = [];
  const walk = (current: string, rel: string[]): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (NON_DOCUMENT_DIRS.has(entry.name)) continue;
        walk(path.join(current, entry.name), [...rel, entry.name]);
        continue;
      }
      if (entry.name !== 'index.html') continue;
      out.push(rel.length ? '/' + rel.join('/') : '/');
    }
  };
  walk(root, []);
  return out;
}

/** The pathname with no query/hash and no trailing slash, still percent-encoded. */
function rawCachePath(input: string): string {
  let raw = String(input ?? '').trim();
  if (!raw) return '/';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try { raw = new URL(raw).pathname; } catch { /* keep the raw text */ }
  }
  let p = raw.split('?')[0]!.split('#')[0]!.replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  p = path.posix.normalize(p);
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

/** The canonical file a prerender/ISR write targets for a pathname. */
export function isrFileFor(dir: string, pathname: string): string | null {
  const root = path.resolve(dir);
  const p = normalizeCachePath(pathname);
  const rel = p === '/' ? '' : p.slice(1);
  const file = rel === '' ? path.join(root, 'index.html') : path.resolve(root, rel, 'index.html');
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return file;
}

/** Drop every baked file a pathname may own. Returns how many files existed. */
export function deleteIsrFiles(dir: string, pathname: string): number {
  let removed = 0;
  const variants = new Set([normalizeCachePath(pathname), rawCachePath(pathname)]);
  for (const variant of variants) {
    for (const file of isrFileCandidates(dir, variant)) {
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.rmSync(file, { force: true });
        removed++;
      } catch { /* absent: nothing to drop */ }
    }
  }
  return removed;
}

export class CacheIndex {
  readonly file: string;
  private entries = new Map<string, CacheIndexEntry>();
  private epochValue = 0;
  /** Paths this process removed - a disk merge must not resurrect them. */
  private tombstones = new Set<string>();
  /** The corruption warning is once per process, not once per read. */
  private warnedCorrupt = false;

  constructor(readonly root: string) {
    this.file = path.join(root, '.rosetack', 'cache-index.json');
    this.reload();
  }

  get epoch(): number {
    return this.epochValue;
  }

  /**
   * The epoch the shared index reports right now: reads a newer disk epoch (an
   * invalidation by another process) before answering. A write-back must judge
   * its captured epoch against THIS, not a possibly stale local value.
   */
  currentEpoch(): number {
    this.syncFromDisk();
    return this.epochValue;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Forget every entry (a full rebuild starts from the routes it just baked). */
  reset(): this {
    this.syncFromDisk();
    this.entries.clear();
    this.tombstones.clear();
    this.epochValue++;
    this.writeDoc();
    return this;
  }

  /** Read what another process wrote. A newer disk epoch is authoritative (that is an invalidation). */
  reload(): this {
    this.syncFromDisk();
    return this;
  }

  private syncFromDisk(): void {
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf-8'); } catch { return; /* no index yet */ }
    let doc: Partial<CacheIndexDocument>;
    try {
      doc = JSON.parse(raw) as Partial<CacheIndexDocument>;
    } catch {
      // A corrupt index is not "no index": an in-flight render captured the old
      // epoch and would judge itself current against a 0, writing the bytes this
      // call cannot even name. Bump past whatever it saw and keep the broken file
      // beside the fresh one, so the corruption is visible rather than silent.
      this.epochValue = Math.max(this.epochValue, 1) + 1;
      if (!this.warnedCorrupt) {
        this.warnedCorrupt = true;
        console.warn(`rosetack: ${this.file} is not readable JSON - moving it aside and re-indexing (a stale entry may be served once)`);
        try { fs.renameSync(this.file, `${this.file}.corrupt`); } catch { /* read-only: the epoch bump still guards */ }
      }
      return;
    }
    const diskEpoch = Number(doc.epoch) || 0;
    if (diskEpoch > this.epochValue) {
      // Another process invalidated: its entries are the truth for paths it did
      // not touch. This process's own removals stay tombstoned - clearing them
      // would let the bytes it just dropped be indexed again.
      this.entries.clear();
      this.epochValue = diskEpoch;
    } else {
      this.epochValue = Math.max(this.epochValue, diskEpoch);
    }
    for (const [key, value] of Object.entries(doc.entries ?? {})) {
      if (this.tombstones.has(key)) continue;
      const tags = Array.isArray(value?.tags) ? value.tags.map(String).filter(Boolean) : [];
      const updatedAt = Number(value?.updatedAt) || 0;
      const local = this.entries.get(key);
      if (!local || local.updatedAt <= updatedAt) this.entries.set(key, { tags, updatedAt });
    }
  }

  private writeDoc(): void {
    try {
      const entries: Record<string, CacheIndexEntry> = {};
      for (const [key, value] of this.entries) entries[key] = value;
      const doc: CacheIndexDocument = { version: INDEX_VERSION, epoch: this.epochValue, entries };
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
      try {
        fs.renameSync(tmp, this.file);
      } catch {
        fs.writeFileSync(this.file, JSON.stringify(doc, null, 2) + '\n');
        fs.rmSync(tmp, { force: true });
      }
      // Tombstones are this process's memory of paths it deleted. Clearing
      // them here would let a later merge (or peer re-record) re-index bytes
      // this process already invalidated, so they live until this process's
      // own fresh render explicitly clears a path's tombstone.
    } catch { /* a read-only dist: invalidation still works in memory */ }
  }

  /** Read-merge-write under the index lock: two processes recording different
   *  paths used to overwrite each other and lose an entry for good. */
  private persist(): void {
    withIndexLock(this.file, () => {
      this.syncFromDisk();
      this.writeDoc();
    });
  }

  tagsFor(pathname: string): string[] {
    return [...(this.entries.get(normalizeCachePath(pathname))?.tags ?? [])];
  }

  has(pathname: string): boolean {
    return this.entries.has(normalizeCachePath(pathname));
  }

  /** Record the tags a fresh render of `pathname` reported. A stale epoch
   *  means an invalidation landed mid-render, so this result must not be indexed. */
  record(pathname: string, tags: string[], epoch?: number): boolean {
    // A concurrent process may have invalidated since this render started: read
    // the shared index before judging the epoch, so stale bytes are never indexed.
    if (epoch !== undefined) {
      this.syncFromDisk();
      if (epoch !== this.epochValue) return false;
    }
    const key = normalizeCachePath(pathname);
    const clean = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
    if (!clean.length) return false;
    const prev = this.entries.get(key);
    // A record() call is a fresh render of this path: its tags REPLACE the last
    // render's. Merging forever would keep a tag the page no longer depends on
    // (so invalidating it drops a document it has nothing to do with) and let
    // the index grow without bound.
    const same = prev && prev.tags.length === clean.length && clean.every((t) => prev.tags.includes(t));
    if (same) return true;
    this.entries.set(key, { tags: clean, updatedAt: Date.now() });
    this.tombstones.delete(key);
    this.persist();
    return true;
  }

  /** Bump the epoch, drop entries for the paths and persist. */
  invalidate(pathnames: string[]): number {
    // Read the shared epoch first: another process may have bumped it past this
    // one, and an invalidation must always publish a strictly greater value -
    // otherwise an in-flight render holding the disk epoch passes the write-back
    // check and restores the bytes this call removed.
    const disk = this.readDiskEpoch();
    this.epochValue = Math.max(this.epochValue, disk) + 1;
    for (const p of pathnames) {
      const key = normalizeCachePath(p);
      this.entries.delete(key);
      this.tombstones.add(key);
    }
    this.persist();
    return pathnames.length;
  }

  /** The epoch on disk right now (0 when absent) - no merging, no clearing. */
  private readDiskEpoch(): number {
    try {
      const doc = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as Partial<CacheIndexDocument>;
      return Number(doc.epoch) || 0;
    } catch { return 0; }
  }

  /** Tags match exactly, or - with prefix - a tag that starts with the given text. */
  pathsForTag(tag: string, prefix = false): string[] {
    const wanted = String(tag);
    const out: string[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.tags.some((t) => (prefix ? t.startsWith(wanted) : t === wanted))) out.push(key);
    }
    return out;
  }

  /** Paths are exact, or - with prefix - the path and everything below it. */
  pathsForPath(pathname: string, prefix = false): string[] {
    const wanted = normalizeCachePath(pathname);
    const out: string[] = [];
    for (const key of this.entries.keys()) {
      if (key === wanted) out.push(key);
      else if (prefix && (wanted === '/' || key.startsWith(wanted + '/'))) out.push(key);
    }
    return out;
  }

  allPaths(): string[] {
    return [...this.entries.keys()];
  }

  snapshot(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [key, entry] of this.entries) out[key] = [...entry.tags];
    return out;
  }
}

export interface RevalidateHostOptions {
  /** The deployment directory (dist): ISR files and the index live under it. */
  dir: string;
  index: CacheIndex;
  /** Drop cached responses for the paths (null = everything). Returns entries dropped. */
  invalidateHot?: (paths: string[] | null) => number;
  /** Drop the in-process render memo. */
  invalidateRender?: () => void;
}

export interface RevalidatePayload {
  all?: boolean;
  tag?: string | string[];
  tags?: string[];
  path?: string;
  paths?: string[];
  prefix?: boolean;
}

export interface RevalidateOutcome {
  scope: 'all' | 'tag' | 'path';
  tags: string[];
  paths: string[];
  /** ISR files + hot-cache entries dropped. */
  dropped: number;
}

export interface RevalidateHost {
  /** Invalidate every path carrying the tag. Returns the number of paths. */
  tag(tag: string, prefix?: boolean): number;
  /** Invalidate one pathname (optionally it and its descendants). Returns the number of paths. */
  path(pathname: string, prefix?: boolean): number;
  /** Invalidate everything. Returns the number of ISR files/hot entries dropped. */
  all(): number;
  /** The HTTP endpoint / action payload entry point. */
  run(payload: RevalidatePayload): RevalidateOutcome;
}

/**
 * Install `revalidateTag` / `revalidatePath` for the runtime in this process.
 * The runtime functions call `globalThis.__rosetackRevalidate`, so the same app
 * code works in the Node servers (which install this) and degrades to a no-op
 * where nothing can invalidate (edge, client).
 */
export function installRevalidateHost(options: RevalidateHostOptions): RevalidateHost {
  const { dir, index, invalidateHot, invalidateRender } = options;

  const drop = (paths: string[]): { paths: string[]; dropped: number } => {
    // The epoch moves FIRST: a render already in flight checks it before its
    // write-back, so the invalidation cannot be overwritten by stale bytes.
    index.invalidate(paths);
    let dropped = 0;
    for (const p of paths) dropped += deleteIsrFiles(dir, p);
    if (invalidateHot) {
      try { dropped += invalidateHot(paths) || 0; } catch { /* best effort */ }
    }
    if (invalidateRender) {
      try { invalidateRender(); } catch { /* best effort */ }
    }
    return { paths, dropped };
  };

  const host: RevalidateHost = {
    tag(tag: string, prefix = false): number {
      // Another worker may have indexed a path this one has never seen.
      index.reload();
      const paths = index.pathsForTag(tag, prefix);
      // An unknown tag changes nothing - not even the epoch.
      if (!paths.length) return 0;
      drop(paths);
      return paths.length;
    },
    path(pathname: string, prefix = false): number {
      index.reload();
      const p = normalizeCachePath(pathname);
      const paths = prefix ? [...new Set([p, ...index.pathsForPath(p, true)])] : [p];
      drop(paths);
      return paths.length;
    },
    /** Invalidate everything. Returns the number of ISR files/hot entries dropped. */
    all(): number {
      index.reload();
      const paths = index.allPaths();
      // "Everything" must include baked documents no render indexed (an ISR page
      // without tags never enters the index), so the document tree is swept too.
      const onDisk = bakedDocumentPaths(dir);
      const every = [...new Set([...paths, ...onDisk])];
      index.invalidate(every);
      let dropped = 0;
      for (const p of every) dropped += deleteIsrFiles(dir, p);
      try { dropped += invalidateHot?.(null) || 0; } catch { /* best effort */ }
      try { invalidateRender?.(); } catch { /* best effort */ }
      return dropped;
    },
    run(payload: RevalidatePayload): RevalidateOutcome {
      if (payload.all) {
        // Reload first: `all` must cover paths another worker indexed too.
        index.reload();
        const paths = index.allPaths();
        // all() clears the hot cache even when nothing is indexed.
        const dropped = host.all();
        return { scope: 'all', tags: [], paths, dropped };
      }
      const tags = [
        ...(Array.isArray(payload.tag) ? payload.tag : payload.tag ? [payload.tag] : []),
        ...(Array.isArray(payload.tags) ? payload.tags : []),
      ].map(String).filter(Boolean);
      if (tags.length) {
        index.reload();
        const paths = new Set<string>();
        let dropped = 0;
        for (const tag of tags) {
          for (const p of index.pathsForTag(tag, payload.prefix === true)) paths.add(p);
        }
        if (paths.size) {
          const result = drop([...paths]);
          dropped = result.dropped;
        }
        return { scope: 'tag', tags, paths: [...paths], dropped };
      }
      const rawPaths = [
        ...(payload.path ? [payload.path] : []),
        ...(Array.isArray(payload.paths) ? payload.paths : []),
      ].map(String).filter(Boolean);
      if (payload.prefix === true) index.reload();
      const paths = new Set<string>();
      for (const p of rawPaths) {
        const normalized = normalizeCachePath(p);
        paths.add(normalized);
        if (payload.prefix === true) for (const sub of index.pathsForPath(normalized, true)) paths.add(sub);
      }
      if (!paths.size) return { scope: 'path', tags: [], paths: [], dropped: 0 };
      const result = drop([...paths]);
      return { scope: 'path', tags: [], paths: [...paths], dropped: result.dropped };
    },
  };

  (globalThis as unknown as { __rosetackRevalidate?: unknown }).__rosetackRevalidate = {
    tag: (tag: string, prefix?: boolean) => host.tag(tag, prefix),
    path: (pathname: string, prefix?: boolean) => host.path(pathname, prefix),
    all: () => host.all(),
  };
  return host;
}
