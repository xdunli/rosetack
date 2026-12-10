/**
 * cleanup.mjs - temp-tree removal shared by the test suites.
 *
 * Windows can hold a handle in a just-written temp tree for a moment after the
 * work is done: antivirus scanning it, the search indexer, or a child process
 * that has not fully exited. A plain rm then throws EPERM/EBUSY/ENOTEMPTY even
 * though every assertion already passed, and the suite exits 1 for a reason
 * that is gone a few seconds later. Node's own rm retries exactly those codes,
 * so every cleanup goes through the retrying remove below.
 *
 * The suites are independent programs (some .ts under tsx, some plain .mjs), so
 * this helper is plain ESM JavaScript: both can import it without a loader.
 */

import { rmSync } from 'node:fs';

/** Windows retries: 10 tries, 100ms apart (1s of linear backoff in total). */
export const TMP_CLEANUP_RETRIES = 10;
export const TMP_CLEANUP_RETRY_DELAY = 100;

/**
 * Remove a file or directory tree, retrying the Windows lock window.
 * Throws when it still cannot: callers that need the path gone (a fresh
 * scratch dir before mkdir, a lock file before a race) must hear about it.
 */
export function rmTree(dir) {
  rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: TMP_CLEANUP_RETRIES,
    retryDelay: TMP_CLEANUP_RETRY_DELAY,
  });
}

/**
 * Best-effort removal for a suite's final cleanup: still tries hard (the same
 * retries), but a leftover temp dir is a warning, never a failed run - the OS
 * temp reaper owns it after this. Only the cleanup itself is wrapped; a real
 * build/render error is thrown where it happens and still fails the suite.
 */
export function cleanupTmp(dir, label = String(dir)) {
  try {
    rmTree(dir);
    return true;
  } catch (err) {
    const code = err && err.code ? err.code : String(err);
    console.warn(`warn - could not remove temp dir ${label} (${code}); leaving it to the OS temp reaper`);
    return false;
  }
}
