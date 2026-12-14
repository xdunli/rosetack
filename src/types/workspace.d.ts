/// <reference lib="dom" />
/**
 * Types for `rosetack/workspace` - the FSA-shaped view of a desktop shell's
 * `fs-*` capabilities. Mirrors `src/runtime/workspace.ts`; keep the two in
 * step (tests/test-workspace.ts fails the build if an export goes missing).
 */
export interface WorkspaceEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  mtime?: number;
}

export type WorkspaceErrorName = 'NotFoundError' | 'NotAllowedError' | 'UnknownError' | 'NotSupportedError';

export class WorkspaceError extends Error {
  /** The shell's own code: `notfound` | `permission` | `outside-root` | `io` | `unsupported`. */
  code: string;
  /** The capability that failed (`fs-read`...). */
  capability: string;
  /** The path the caller asked about. */
  path: string;
  constructor(code: string, capability: string, path: string, detail?: string);
}

export type NativeCall = (capability: string, options?: Record<string, unknown>) => Promise<unknown>;

export interface WorkspaceFSOptions {
  native?: NativeCall;
}

export interface WorkspaceFS {
  read(path: string): Promise<string>;
  list(path: string): Promise<WorkspaceEntry[]>;
  stat(path: string): Promise<WorkspaceEntry>;
  exists(path: string): Promise<boolean>;
  write(path: string, text: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  pickDirectory(): Promise<string[] | null>;
  pickFile(): Promise<string[] | null>;
}

export function workspaceFS(options?: WorkspaceFSOptions): WorkspaceFS;