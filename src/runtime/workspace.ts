/**
 * `rosetack/workspace` - the File System Access view of a desktop shell's
 * `fs-*` capabilities.
 *
 * The raw capability answers are not errors: a failed read is `null` (an older
 * shell) or `{ error: 'notfound' | 'permission' | 'outside-root' | 'io' }`
 * (0.2.11 and later), and app code that only tests for falsy values cannot tell
 * "this file is gone" from "the workspace root lost its permission" - the
 * precise distinction a notes app needs to reopen, re-authorize or report.
 *
 * This module turns those answers into the errors the FSA contract names, so a
 * caller writes:
 *
 *     import { workspaceFS } from 'rosetack/workspace';
 *     const ws = workspaceFS();
 *     try { const text = await ws.read('/notes/a.md'); }
 *     catch (err) {
 *       if (err.name === 'NotFoundError') return create('/notes/a.md');
 *       if (err.name === 'NotAllowedError') return reauthorize();
 *       throw err;
 *     }
 *
 * The names follow the File System Access API: NotFoundError, NotAllowedError
 * (permission or outside-root), UnknownError (the shell's own IO failure), and
 * NotSupportedError for "this build has no such capability" - which is what a
 * web build, a mini program or a pre-0.2.11 shell answers, and must never be
 * read as "the file is empty".
 *
 * Zero imports: the module is bundled for the browser and for every shell, so
 * it may only touch globals (`useNative` on the page, `__rosetackNative` on the
 * shell's bridge).
 */

/** One directory entry, the shape `fs-list` answers with. */
export interface WorkspaceEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  mtime?: number;
}

export type WorkspaceErrorName = 'NotFoundError' | 'NotAllowedError' | 'UnknownError' | 'NotSupportedError';

/** A capability failure, named the way the FSA contract names it. */
export class WorkspaceError extends Error {
  /** The shell's own code, kept for logging (`unsupported` when it had none). */
  code: string;
  /** The capability that failed (`fs-read`...), for a log line. */
  capability: string;
  /** The path the caller asked about. */
  path: string;

  constructor(code: string, capability: string, path: string, detail?: string) {
    super(detail ? `${capability} ${path}: ${detail}` : `${capability} ${path}: ${code}`);
    this.name = code === 'notfound' ? 'NotFoundError'
      : code === 'permission' || code === 'outside-root' ? 'NotAllowedError'
        : code === 'unsupported' ? 'NotSupportedError'
          : 'UnknownError';
    this.code = code;
    this.capability = capability;
    this.path = path;
  }
}

/** The capability call the shell exposes: `useNative` on the page, the bridge
 *  function when a shell only publishes `__rosetackNative`. */
export type NativeCall = (capability: string, options?: Record<string, unknown>) => Promise<unknown>;

const FS_READ = 'fs-read';
const FS_LIST = 'fs-list';
const FS_STAT = 'fs-stat';
const FS_WRITE = 'fs-write';
const FS_MKDIR = 'fs-mkdir';
const FS_RENAME = 'fs-rename';
const FS_REMOVE = 'fs-remove';

function bridge(): NativeCall | null {
  const g = globalThis as unknown as { useNative?: NativeCall; __rosetackNative?: NativeCall };
  if (typeof g.useNative === 'function') return g.useNative;
  if (typeof g.__rosetackNative === 'function') return g.__rosetackNative;
  return null;
}

/** The error code an answer carries, or null when it is a real answer. */
function failureCode(answer: unknown): string | null {
  if (answer === null || answer === undefined) return 'unsupported';
  if (typeof answer === 'object' && 'error' in (answer as Record<string, unknown>)) {
    const code = (answer as { error?: unknown }).error;
    return typeof code === 'string' && code ? code : 'io';
  }
  return null;
}

/** `fs-write` and friends answer `true`, or `false` on a shell older than the
 *  error codes - a bare false is an IO failure with no reason attached. */
function failureOf(answer: unknown): string | null {
  const code = failureCode(answer);
  if (code === 'unsupported') return code;
  if (code) return code;
  if (answer === true) return null;
  return 'io';
}

export interface WorkspaceFSOptions {
  /** Inject the capability call (a test, or a shell that named its bridge
   *  something else). Defaults to the page's `useNative`. */
  native?: NativeCall;
}

export interface WorkspaceFS {
  /** The UTF-8 contents of a file. Throws NotFoundError / NotAllowedError. */
  read(path: string): Promise<string>;
  /** The entries of a directory (empty for an empty one - never an error). */
  list(path: string): Promise<WorkspaceEntry[]>;
  /** One entry's metadata, without reading the file's bytes. */
  stat(path: string): Promise<WorkspaceEntry>;
  /** Whether the path exists. False only for "not there": a refused or failed
   *  read throws, so a lost permission never reads as an absent file. */
  exists(path: string): Promise<boolean>;
  write(path: string, text: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Remove a file or directory (the shell removes a tree). */
  remove(path: string): Promise<void>;
  /** The folder the user picked, or null when they cancelled. */
  pickDirectory(): Promise<string[] | null>;
  /** The files the user picked, or null when they cancelled. */
  pickFile(): Promise<string[] | null>;
}

/**
 * Wrap the shell's fs-* capabilities. `workspaceFS()` reads the page's global;
 * `workspaceFS({ native })` takes the call explicitly (tests, or a page holding
 * its own reference).
 */
export function workspaceFS(options: WorkspaceFSOptions = {}): WorkspaceFS {
  const call: NativeCall | null = options.native ?? bridge();

  const invoke = async (capability: string, args: Record<string, unknown>, path: string): Promise<unknown> => {
    if (!call) {
      throw new WorkspaceError('unsupported', capability, path,
        'no native bridge on this page (a web build, or a shell that never installed one)');
    }
    let answer: unknown;
    try {
      answer = await call(capability, args);
    } catch (err) {
      // The bridge itself threw: the shell is there but the call did not land.
      throw new WorkspaceError('io', capability, path, err instanceof Error ? err.message : String(err));
    }
    return answer;
  };

  const must = async (capability: string, args: Record<string, unknown>, path: string): Promise<true> => {
    const answer = await invoke(capability, args, path);
    const code = failureOf(answer);
    if (code) {
      throw new WorkspaceError(code, capability, path,
        code === 'unsupported' ? 'the shell answered null - it predates the fs error codes, or has no fs support' : undefined);
    }
    return true;
  };

  const asEntry = (raw: unknown): WorkspaceEntry => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const full = typeof entry.path === 'string' ? entry.path : '';
    const name = typeof entry.name === 'string' ? entry.name : full.split(/[\\/]/).pop() || '';
    return {
      name,
      path: full,
      isDir: entry.isDir === true,
      size: typeof entry.size === 'number' ? entry.size : undefined,
      mtime: typeof entry.mtime === 'number' ? entry.mtime : undefined,
    };
  };

  const statOf = async (path: string): Promise<WorkspaceEntry> => {
    const answer = await invoke(FS_STAT, { path }, path);
    const code = failureCode(answer);
    if (code) {
      throw new WorkspaceError(code, FS_STAT, path,
        code === 'unsupported' ? 'the shell answered null - it predates fs-stat, or has no fs support' : undefined);
    }
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
      throw new WorkspaceError('io', FS_STAT, path, 'the shell answered something that is not an entry');
    }
    const entry = asEntry(answer);
    return { ...entry, path: entry.path || path };
  };

  return {
    async read(path) {
      const answer = await invoke(FS_READ, { path }, path);
      const code = failureCode(answer);
      if (code) {
        throw new WorkspaceError(code, FS_READ, path,
          code === 'unsupported' ? 'the shell answered null - it predates the fs error codes, or has no fs support' : undefined);
      }
      if (typeof answer !== 'string') {
        throw new WorkspaceError('io', FS_READ, path, 'the shell answered something that is not text');
      }
      return answer;
    },

    async list(path) {
      // `dir`, not `path`: fs-list names the directory it lists, and the two
      // desktop shells read `dir`. The OPFS shell reads either.
      const answer = await invoke(FS_LIST, { dir: path }, path);
      const code = failureCode(answer);
      if (code) {
        throw new WorkspaceError(code, FS_LIST, path,
          code === 'unsupported' ? 'the shell answered null - it predates the fs error codes, or has no fs support' : undefined);
      }
      if (!Array.isArray(answer)) throw new WorkspaceError('io', FS_LIST, path, 'the shell answered something that is not a list');
      const base = path.replace(/[\\/]+$/, '');
      return answer.map((raw) => {
        const entry = asEntry(raw);
        return { ...entry, path: entry.path || `${base}/${entry.name}` };
      });
    },

    stat: statOf,

    async exists(path) {
      try {
        await statOf(path);
        return true;
      } catch (err) {
        // Only "not there" is false: a refused or failed stat must not read as
        // an absent file (that is the bug this whole module exists to close).
        if (err instanceof WorkspaceError && err.code === 'notfound') return false;
        throw err;
      }
    },

    async write(path, text) {
      await must(FS_WRITE, { path, content: text }, path);
    },

    async mkdir(path) {
      await must(FS_MKDIR, { path }, path);
    },

    async rename(from, to) {
      await must(FS_RENAME, { from, to }, from);
    },

    async remove(path) {
      await must(FS_REMOVE, { path }, path);
    },

    async pickDirectory() {
      return pick('fs-pick-directory');
    },

    async pickFile() {
      return pick('fs-pick-file');
    },
  };

  /** A picker answers `string[]` (the roots the user granted) or null (they
   *  cancelled). A shell without the picker also answers null - the two are
   *  indistinguishable on the wire, so null never throws here. */
  async function pick(capability: string): Promise<string[] | null> {
    const answer = await invoke(capability, {}, '');
    const code = failureCode(answer);
    if (code) {
      if (code === 'unsupported') return null;
      throw new WorkspaceError(code, capability, '');
    }
    if (Array.isArray(answer)) return answer.filter((p): p is string => typeof p === 'string');
    return null;
  }
}