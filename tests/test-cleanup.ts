/**
 * test-cleanup.ts - the temp-tree cleanup helper holds its retry contract.
 *
 * A Windows handle held for a moment (antivirus, indexer, a child not yet
 * reaped) used to turn an all-green suite red at its last rmSync. cleanupTmp
 * must survive that window, and it must do so without swallowing anything but
 * the cleanup itself.
 *
 * Run: npx tsx tests/test-cleanup.ts
 */
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTmp, rmTree } from './cleanup.mjs';

let checks = 0;
const ok = (label: string, fn: () => void): void => {
  fn();
  checks++;
  console.log(`ok - ${label}`);
};

const scratch = () => mkdtempSync(join(tmpdir(), 'rosetack-cleanup-'));

ok('rmTree removes a nested tree', () => {
  const root = scratch();
  writeFileSync(join(root, 'a.txt'), 'x');
  rmTree(root);
  assert.equal(existsSync(root), false);
});

// The Windows lock case: a directory another process is using as its cwd
// cannot be deleted until that process exits. A real child process holds it for
// 300ms - shorter than the retry window - and releases it on its own timer,
// which runs even while cleanupTmp blocks this thread. On POSIX the removal
// succeeds immediately (the child keeps only the inode), so the same check
// passes on both platforms.
{
  const root = scratch();
  const child = spawn(process.execPath, ['-e', "process.stdout.write('held');setTimeout(() => process.exit(0), 300)"], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((r) => child.stdout.once('data', r));
  const removed = cleanupTmp(root, 'held-after-a-moment');
  await new Promise((r) => child.once('exit', r));
  assert.equal(removed, true, 'the retry rides out the held directory: the suite stays green');
  assert.equal(existsSync(root), false, 'the directory is gone once the holder exited');
  checks++;
  console.log('ok - cleanupTmp rides out a handle released after a short hold');
}

// A path rm can never remove: force ignores a miss, but an embedded NUL is an
// invalid argument, thrown before any filesystem work.
const impossible = 'rosetack\u0000never';

ok('cleanupTmp warns instead of throwing on a path it can never remove', () => {
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); };
  try {
    const removed = cleanupTmp(impossible, 'impossible');
    assert.equal(removed, false, 'an impossible cleanup reports false, not a throw');
    assert.equal(warnings.length, 1, 'exactly one warning is printed');
    assert.ok(warnings[0]!.includes('impossible'), 'the warning names the path');
  } finally {
    console.warn = realWarn;
  }
});

ok('rmTree still throws when the path cannot be removed', () => {
  assert.throws(() => rmTree(impossible), /ERR_INVALID_ARG_VALUE/);
});

console.log(`\nAll cleanup checks passed - ${checks} assertions.`);
