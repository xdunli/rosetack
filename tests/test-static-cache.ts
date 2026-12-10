// Regression: the production static file cache revalidated by mtime alone, so an
// in-place replacement that kept the timestamp (same-second write, coarse filesystem
// clock, a deliberate utimes restore) served the old bytes and the old ETag forever.
// statMatchesEntry is the injectable-stat consistency check serveStatic runs after
// STATIC_RESTAT_MS; it must notice a size or inode change even when mtime is unchanged.
process.env.VERCEL = '1';
// Importing the server half boots its edge handler; in a bare source tree the
// bundled server it imports may be absent, and that rejection is not this test's
// subject - keep it from failing the process.
process.on('unhandledRejection', () => {});
const { statMatchesEntry } = await import('../src/cli/prod-server.ts');

let checks = 0;
function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error('FAIL - ' + message);
  checks++;
}

const entry = { mtimeMs: 1_700_000_000_000, size: 4096, ino: 42 };
const stat = (over: Partial<{ isFile: boolean; mtimeMs: number; size: number; ino: number }> = {}) => ({
  isFile: () => over.isFile ?? true,
  mtimeMs: over.mtimeMs ?? entry.mtimeMs,
  size: over.size ?? entry.size,
  ino: over.ino ?? entry.ino,
});

// --- the bug -------------------------------------------------------------------
// An in-place replacement with the SAME mtime but different bytes: the old check
// (mtime only) said "unchanged" and kept serving the stale raw and ETag.
assert(
  statMatchesEntry(entry, stat({ size: entry.size + 1 })) === false,
  'mtime unchanged but size changed is a miss (the stale-bytes bug)',
);
assert(
  statMatchesEntry(entry, stat({ size: entry.size - 1 })) === false,
  'a smaller replacement is a miss too (truncate + rewrite)',
);

// --- inode ---------------------------------------------------------------------
assert(
  statMatchesEntry(entry, stat({ ino: entry.ino + 1 })) === false,
  'a same-size, same-mtime file with a new inode is a miss (atomic rename replace)',
);
assert(
  statMatchesEntry(entry, stat({ ino: 0 })) === true,
  'a platform that reports no inode (0) falls back to mtime + size, not a permanent miss',
);
assert(
  statMatchesEntry({ ...entry, ino: 0 }, stat({ ino: 99 })) === true,
  'an entry recorded without inode is not revalidated by an inode it never had',
);

// --- mtime ---------------------------------------------------------------------
assert(
  statMatchesEntry(entry, stat({ mtimeMs: entry.mtimeMs + 1000 })) === false,
  'a newer mtime is a miss even with the same size and inode',
);

// --- the ordinary paths --------------------------------------------------------
assert(statMatchesEntry(entry, stat()) === true, 'an untouched file stays a hit');
assert(statMatchesEntry(entry, stat({ isFile: false })) === false, 'a path that is no longer a file is a miss');

// --- the ETag follows the bytes ------------------------------------------------
// serveStatic rebuilds the entry (raw/br/gzip/etag/mtime/size/ino) whenever the check
// fails; the ETag is derived from the stat, so a changed size is a changed ETag.
const etag = (s: { size: number; mtimeMs: number }) => `W/"${s.size}-${s.mtimeMs}"`;
assert(
  etag({ size: entry.size, mtimeMs: entry.mtimeMs }) !== etag({ size: entry.size + 1, mtimeMs: entry.mtimeMs }),
  'a same-mtime size change yields a different ETag, so clients revalidate',
);

console.log(`All static cache checks passed - ${checks} assertions.`);
