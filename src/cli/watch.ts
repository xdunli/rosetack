/**
 * The dev server's source watcher.
 *
 * Recursive fs.watch is the fast path. Linux has no recursive mode (Node
 * throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM), so the fallback watches every
 * directory one by one and re-scans on a timer: a newly created directory gets
 * its own watcher on the next tick, and the mtime scan catches writes that
 * landed before a watcher existed. The same helper watches a base layer's tree,
 * so an edit in ../shared-base rebuilds too.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Directories that are output, cache or dependencies - never source. */
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.rosetack', '.rosetack-build', '.rosetack-dev']);

export interface TreeWatcher {
  close(): void;
  unref?(): void;
}

export interface TreeWatchOptions {
  /** File extensions that count as source; a directory is watched regardless. */
  extensions: Set<string>;
}

/**
 * Watch one source root. `recursive` is the runtime's advertised capability;
 * a runtime can advertise it and still throw, so the throw falls through to the
 * same per-directory mode.
 */
export function watchTree(
  root: string,
  recursive: boolean,
  onEvent: (event: string, filename: string | null) => void,
  options: TreeWatchOptions,
): TreeWatcher {
  if (recursive) {
    try {
      return fs.watch(root, { recursive: true }, onEvent);
    } catch (err) {
      // A compat layer can advertise node:fs yet refuse the recursive flag;
      // Linux Node throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM outright.
      console.warn(`rosetack: recursive watch failed (${err instanceof Error ? err.message : String(err)}) - watching directory by directory`);
    }
  } else {
    console.warn(`rosetack: recursive watch is unavailable on this runtime - watching ${root} directory by directory`);
  }

  const watchers = new Map<string, fs.FSWatcher>();
  const seen = new Map<string, number>();

  const watchDir = (dir: string): void => {
    if (watchers.has(dir)) return;
    try {
      const watcher = fs.watch(dir, (event, name) => {
        const rel = name ? path.join(path.relative(root, dir), String(name)) : null;
        onEvent(event, rel === '' ? null : rel);
      });
      watcher.on('error', () => {
        watchers.delete(dir);
        try { watcher.close(); } catch { /* already gone */ }
      });
      watchers.set(dir, watcher);
    } catch { /* vanished or unwatchable: the poll scan still reports its files */ }
  };

  const scan = (dir: string, report: boolean): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    watchDir(dir);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        scan(full, report);
      } else if (options.extensions.has(path.extname(entry.name).toLowerCase())) {
        try {
          const mtime = fs.statSync(full).mtimeMs;
          if (seen.get(full) === mtime) continue;
          seen.set(full, mtime);
          if (report) onEvent('change', path.relative(root, full));
        } catch { /* vanished between readdir and stat */ }
      }
    }
  };

  scan(root, false);
  const timer = setInterval(() => scan(root, true), 500);
  timer.unref?.();
  return {
    close(): void {
      clearInterval(timer);
      for (const watcher of watchers.values()) {
        try { watcher.close(); } catch { /* already gone */ }
      }
      watchers.clear();
    },
  };
}