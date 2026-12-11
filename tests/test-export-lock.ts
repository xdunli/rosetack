/**
 * test-export-lock.ts - the cross-process export lock's staleness rules.
 *
 * A lock file records its holder's pid, but a pid is not an identity: after the
 * holder dies the OS may hand the same pid to an unrelated live process, and
 * process.kill(pid, 0) then says "alive" forever. Waiters used to spin for the
 * full 30-minute wait timeout on such a leftover. The lock's age is the honest
 * signal (a live holder refreshes it), and a lock with no started stamp - an
 * older build's format - must age out too.
 *
 * Run: npx tsx tests/test-export-lock.ts
 */
import { mkdtempSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, what: string): void => {
  checks++;
  if (!cond) { console.error(`FAIL: ${what}`); process.exit(1); }
  console.log(`ok - ${what}`);
};

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-lock-'));
const lockPath = join(scratch, '.rosetack-export.lock');
// Point the lock at the scratch dir BEFORE the module loads: the path is
// resolved once, and a test must never touch the real ~/.rosetack-export.lock
// another export on this machine may hold.
process.env.ROSETACK_EXPORT_LOCK = lockPath;
const { withExportLock } = await import('../src/export/export-lock.js');

const ageFile = (ms: number): void => {
  const old = new Date(Date.now() - ms);
  utimesSync(lockPath, old, old);
};

// 1. The reported bug: a dead holder whose pid the OS reused. Our own pid is
//    certainly alive, so kill(pid, 0) answers true - the age must win.
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started: Date.now() - 45 * 60_000, token: 'dead' }));
ageFile(45 * 60_000);
let acquired = false;
const t0 = Date.now();
await withExportLock(async () => { acquired = true; });
const took = Date.now() - t0;
assert(acquired && took < 10_000, `an hour-old lock is cleared at once, not waited out (${took}ms)`);
assert(!existsSync(lockPath), 'the stale lock is removed after the export');

// 2. A legacy lock with no started stamp is stale by age as well.
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'legacy' }));
ageFile(45 * 60_000);
acquired = false;
await withExportLock(async () => { acquired = true; });
assert(acquired, 'a legacy lock without a started stamp is cleared by its age');

// 3. A fresh lock with a live pid is respected, not stolen.
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started: Date.now(), token: 'live' }));
const waiter = withExportLock(async () => {});
await new Promise((resolve) => setTimeout(resolve, 1_500));
assert(existsSync(lockPath), 'a fresh lock with a live pid is left alone');
ageFile(45 * 60_000);
await waiter;
assert(!existsSync(lockPath), 'the waiter takes over once the holder is stale');

console.log(`\ntest-export-lock: ${checks} checks passed`);
cleanupTmp(scratch);
