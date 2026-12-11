/**
 * A cross-process lock for `rosetack export`.
 *
 * An export replaces a whole output tree, and the Rust emitters also write
 * into a shared kernel crate (`--kernel`). Two exports running at once used to
 * race: one could clean `src/` while the other was checking it, leaving a
 * crate that looked green in the gate but failed in cargo build. The lock is
 * deliberately global: unrelated exports are cheap, a corrupted shared kernel
 * is not.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

interface LockOwner {
  pid: number;
  started: number;
  token: string;
}

const LOCK_PATH = process.env.ROSETACK_EXPORT_LOCK || path.join(os.homedir(), '.rosetack-export.lock');
const STALE_AFTER_MS = 30 * 60 * 1000;
const WAIT_TIMEOUT_MS = 30 * 60 * 1000;
/** A held lock refreshes its mtime this often, so the file's age is a true
 *  liveness signal even when the holder's pid has been reused by the OS. */
const HEARTBEAT_MS = 60 * 1000;
const localTails = new Map<string, Promise<void>>();

/** Optional, env-gated lock trace: exact acquire/release timestamps for the
 *  zero-overlap benchmark. Nothing is written (or read) when unset. */
function trace(event: 'acquire' | 'release', owner: LockOwner): void {
  const file = process.env.ROSETACK_LOCK_TRACE;
  if (!file) return;
  try { fs.appendFileSync(file, `${JSON.stringify({ event, token: owner.token, pid: owner.pid, t: Date.now() })}\n`); } catch { /* trace is optional */ }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ownerAlive(owner: LockOwner | null): boolean {
  // A lock with no usable pid (an older build's format, or a half-written
  // file) says nothing about a holder: the caller decides from the file age.
  if (!owner || !Number.isFinite(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); return true; } catch { return false; }
}

/** Age of the lock file in ms, Infinity when it is gone. A live holder keeps
 *  it fresh with a heartbeat, so an old mtime means the holder is dead even
 *  when its pid now belongs to an unrelated live process. */
function lockAge(): number {
  try { return Date.now() - fs.statSync(LOCK_PATH).mtimeMs; } catch { return Infinity; }
}

function readOwner(): LockOwner | null {
  try {
    return JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8')) as LockOwner;
  } catch { return null; }
}

function acquire(owner: LockOwner): void {
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      fs.writeSync(fd, JSON.stringify(owner));
      fs.closeSync(fd);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const current = readOwner();
      const age = lockAge();
      // A lock older than STALE_AFTER_MS is not a running export, whatever its
      // pid says: the holder's pid can be recycled by the OS, and
      // process.kill(pid, 0) then reports an unrelated live process. The holder
      // refreshes mtime while it runs, so age is the honest signal. It also
      // covers locks written by older builds without a `started` stamp.
      if (age > STALE_AFTER_MS || !ownerAlive(current)) {
        // A freshly created lock may be mid-write. Only clear a lock whose
        // owner is genuinely gone; otherwise let the caller poll.
        if (age < 5_000) throw Object.assign(new Error('locked'), { code: 'ROSETACK_EXPORT_BUSY' });
        try { fs.rmSync(LOCK_PATH, { force: true }); } catch { /* another writer won */ }
        continue;
      }
      // Busy-wait synchronously is unacceptable inside an async exporter; the
      // caller polls with a short sleep instead.
      throw Object.assign(new Error('locked'), { code: 'ROSETACK_EXPORT_BUSY' });
    }
  }
}

async function withFileLock<T>(owner: LockOwner, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    try { acquire(owner); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ROSETACK_EXPORT_BUSY') throw e;
      if (Date.now() > deadline) throw new Error(`rosetack export is still locked by ${JSON.stringify(readOwner())} after 30 minutes`);
      await sleep(100);
    }
  }
  trace('acquire', owner);
  // Keep the lock fresh while it is held: a waiter may otherwise decide an
  // hour-long export is a dead holder's leftover and steal it.
  const heartbeat = setInterval(() => {
    try { const now = new Date(); fs.utimesSync(LOCK_PATH, now, now); } catch { /* gone: the next waiter takes over */ }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  try { return await fn(); }
  finally {
    clearInterval(heartbeat);
    trace('release', owner);
    const current = readOwner();
    if (!current || current.token === owner.token) {
      try { fs.rmSync(LOCK_PATH, { force: true }); } catch { /* already gone */ }
    }
  }
}

/** Queue exports inside one process, then take the cross-process lock. */
export async function withExportLock<T>(fn: () => Promise<T>): Promise<T> {
  const key = LOCK_PATH;
  const previous = localTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  const current = previous.then(() => tail);
  localTails.set(key, current);
  await previous;
  const owner: LockOwner = {
    pid: process.pid,
    started: Date.now(),
    token: `${process.pid}-${Math.random().toString(36).slice(2)}`,
  };
  try {
    return await withFileLock(owner, fn);
  } finally {
    release();
    if (localTails.get(key) === current) localTails.delete(key);
  }
}
