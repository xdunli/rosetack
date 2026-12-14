/**
 * tests/test-workspace.ts - `rosetack/workspace`, the FSA-shaped view of the
 * desktop shell's fs-* capabilities.
 *
 * The bug that motivated it: a shell folded every failure into `null`, so an
 * app could not tell "the file is gone" from "the workspace root lost its
 * permission" - and a note that should have been recreated was silently
 * treated as empty. 0.2.11 made the shell answer `{ error: 'notfound' |
 * 'permission' | 'outside-root' | 'io' }`; this suite proves the adapter turns
 * those codes into the names the File System Access contract uses, keeps the
 * old bare-null shells distinguishable, and passes the argument shapes the
 * shells actually read.
 *
 * Run: npx tsx tests/test-workspace.ts  (from the repo root)
 */
import assert from 'node:assert/strict';
import { WorkspaceError, workspaceFS } from '../src/runtime/workspace.ts';

let passed = 0;
const check = (cond: boolean, msg: string): void => {
  assert.ok(cond, msg);
  passed++;
};

/** A recorded call: what the adapter asked the shell, and the answer it got. */
interface Call { capability: string; options: Record<string, unknown> }

function fakeNative(table: Record<string, unknown>): { calls: Call[]; native: (c: string, o?: Record<string, unknown>) => Promise<unknown> } {
  const calls: Call[] = [];
  const native = async (capability: string, options: Record<string, unknown> = {}): Promise<unknown> => {
    calls.push({ capability, options });
    if (capability in table) {
      const answer = table[capability];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return null;
  };
  return { calls, native };
}

/** The name a caught error carries - the property the FSA contract promises. */
async function nameOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof Error, 'the adapter throws Error instances');
    return (err as Error).name;
  }
  return 'no-throw';
}

// 1. No bridge at all (a web build, a unit test): a read is unsupported, never
//    an empty file - the whole point of refusing a bare null.
{
  delete (globalThis as Record<string, unknown>).useNative;
  delete (globalThis as Record<string, unknown>).__rosetackNative;
  const ws = workspaceFS();
  check(await nameOf(() => ws.read('/n/a.md')) === 'NotSupportedError', 'no bridge: read is NotSupportedError');
  let code = '';
  try { await ws.read('/n/a.md'); } catch (err) { code = (err as WorkspaceError).code; }
  check(code === 'unsupported', 'no bridge: the code says unsupported');
}

// 2. The error codes map onto the FSA names, and the old null stays "unknown".
{
  const cases: Array<[unknown, string]> = [
    [{ error: 'notfound' }, 'NotFoundError'],
    [{ error: 'permission' }, 'NotAllowedError'],
    [{ error: 'outside-root' }, 'NotAllowedError'],
    [{ error: 'io' }, 'UnknownError'],
    [null, 'NotSupportedError'],
    [{}, 'UnknownError'],
  ];
  for (const [answer, expected] of cases) {
    const { native } = fakeNative({ 'fs-read': answer });
    const ws = workspaceFS({ native });
    check(await nameOf(() => ws.read('/x')) === expected, `read answered ${JSON.stringify(answer)} -> ${expected}`);
  }
}

// 3. A real read/list round trip, including the entry shape fs-list promises.
{
  const { calls, native } = fakeNative({
    'fs-read': '# hello',
    'fs-list': [
      { name: 'a.md', path: '/ws/a.md', isDir: false, size: 7, mtime: 1700000000000 },
      { name: 'sub', path: '/ws/sub', isDir: true },
      { name: 'bare.md' },
    ],
  });
  const ws = workspaceFS({ native });
  check(await ws.read('/ws/a.md') === '# hello', 'read returns the shell text verbatim');
  check(calls[0].capability === 'fs-read' && calls[0].options.path === '/ws/a.md', 'read sends { path }');
  const entries = await ws.list('/ws');
  check(calls[1].capability === 'fs-list' && calls[1].options.dir === '/ws', 'list sends { dir } - the name both desktop shells read');
  check(entries.length === 3, 'list keeps every entry');
  check(entries[0].isDir === false && entries[0].size === 7, 'list keeps isDir/size');
  check(entries[1].isDir === true, 'list keeps a directory entry');
  check(entries[2].path === '/ws/bare.md' && entries[2].name === 'bare.md', 'list fills a missing path from the parent + name');
}

// 4. The write family: success is `true`, a bare `false` is an IO failure with
//    no reason, and the shells' own argument names are respected.
{
  const { calls, native } = fakeNative({ 'fs-write': true, 'fs-mkdir': true, 'fs-rename': true, 'fs-remove': true });
  const ws = workspaceFS({ native });
  await ws.write('/ws/a.md', 'body');
  await ws.mkdir('/ws/sub');
  await ws.rename('/ws/a.md', '/ws/b.md');
  await ws.remove('/ws/b.md');
  check(calls[0].capability === 'fs-write' && calls[0].options.path === '/ws/a.md' && calls[0].options.content === 'body', 'write sends { path, content }');
  check(calls[1].capability === 'fs-mkdir' && calls[1].options.path === '/ws/sub', 'mkdir sends { path }');
  check(calls[2].capability === 'fs-rename' && calls[2].options.from === '/ws/a.md' && calls[2].options.to === '/ws/b.md', 'rename sends { from, to }');
  check(calls[3].capability === 'fs-remove' && calls[3].options.path === '/ws/b.md', 'remove sends { path }');
  check(passed >= 4, 'the write family ran');
}
{
  const { native } = fakeNative({ 'fs-write': false, 'fs-mkdir': { error: 'permission' } });
  const ws = workspaceFS({ native });
  check(await nameOf(() => ws.write('/ws/a.md', 'x')) === 'UnknownError', 'a bare false is an UnknownError, not success');
  check(await nameOf(() => ws.mkdir('/ws/x')) === 'NotAllowedError', 'mkdir surfaces a permission code');
}

// 5. A bridge that throws is an IO failure, not an unhandled rejection.
{
  const { native } = fakeNative({ 'fs-read': new Error('IPC died') });
  const ws = workspaceFS({ native });
  check(await nameOf(() => ws.read('/x')) === 'UnknownError', 'a throwing bridge is an UnknownError');
}

// 6. A list that is not a list, and a read that is not text: IO, with the
//    shape named in the message instead of a bogus value handed to the caller.
{
  const { native } = fakeNative({ 'fs-read': 42, 'fs-list': { error: 'io' } });
  const ws = workspaceFS({ native });
  check(await nameOf(() => ws.read('/x')) === 'UnknownError', 'read answering a number is an UnknownError');
  check(await nameOf(() => ws.list('/x')) === 'UnknownError', 'list carrying an io code is an UnknownError');
}

// 6b. stat/exists: metadata without the bytes, and "false" only for notfound -
//     a refused stat must never read as an absent file.
{
  const { calls, native } = fakeNative({
    'fs-stat': { name: 'a.md', path: '/ws/a.md', isDir: false, size: 7, mtime: 1700000000000 },
  });
  const ws = workspaceFS({ native });
  const entry = await ws.stat('/ws/a.md');
  check(calls[0].capability === 'fs-stat' && calls[0].options.path === '/ws/a.md', 'stat sends { path }');
  check(entry.isDir === false && entry.size === 7 && entry.mtime === 1700000000000, 'stat returns the entry metadata');
  check(await ws.exists('/ws/a.md') === true, 'exists is true when stat answers');
}
{
  const missing = fakeNative({ 'fs-stat': { error: 'notfound' } });
  const ws = workspaceFS({ native: missing.native });
  check(await ws.exists('/ws/gone.md') === false, 'exists is false for notfound');
  const denied = fakeNative({ 'fs-stat': { error: 'permission' } });
  check(await nameOf(() => workspaceFS({ native: denied.native }).exists('/ws/x')) === 'NotAllowedError', 'a refused stat throws instead of answering false');
  const old = fakeNative({ 'fs-stat': null });
  check(await nameOf(() => workspaceFS({ native: old.native }).stat('/ws/x')) === 'NotSupportedError', 'a shell without fs-stat is NotSupportedError');
  const junk = fakeNative({ 'fs-stat': 'nope' });
  check(await nameOf(() => workspaceFS({ native: junk.native }).stat('/ws/x')) === 'UnknownError', 'a stat that is not an entry is an UnknownError');
}

// 7. Pickers: null is the documented "the user cancelled" answer and never
//    throws; a permission code does.
{
  const { native } = fakeNative({ 'fs-pick-directory': ['/picked'], 'fs-pick-file': null });
  const ws = workspaceFS({ native });
  check(JSON.stringify(await ws.pickDirectory()) === '["/picked"]', 'pickDirectory returns the granted roots');
  check(await ws.pickFile() === null, 'pickFile returns null on cancel');
  const denied = fakeNative({ 'fs-pick-directory': { error: 'permission' } });
  check(await nameOf(() => workspaceFS({ native: denied.native }).pickDirectory()) === 'NotAllowedError', 'a denied picker throws NotAllowedError');
}

// 8. The page's globals are the default source: `useNative` first, and the
//    shell bridge name when a build only publishes that.
{
  const g = globalThis as Record<string, unknown>;
  const seen: string[] = [];
  g.useNative = async (capability: string) => { seen.push(`useNative:${capability}`); return 'global text'; };
  const viaGlobal = workspaceFS();
  check(await viaGlobal.read('/x') === 'global text', 'workspaceFS() reads the page global useNative');
  check(seen[0] === 'useNative:fs-read', 'the global is called with the capability name');
  delete g.useNative;
  g.__rosetackNative = async (capability: string) => { seen.push(`bridge:${capability}`); return 'bridge text'; };
  check(await workspaceFS().read('/x') === 'bridge text', 'workspaceFS() falls back to __rosetackNative');
  check(seen[1] === 'bridge:fs-read', 'the bridge fallback calls the same capability');
  delete g.__rosetackNative;
}

// 9. The error carries what a log line needs: name, code, capability, path.
{
  const { native } = fakeNative({ 'fs-read': { error: 'notfound' } });
  const ws = workspaceFS({ native });
  let err: WorkspaceError | null = null;
  try { await ws.read('/notes/gone.md'); } catch (e) { err = e as WorkspaceError; }
  check(err instanceof WorkspaceError, 'the thrown value is a WorkspaceError');
  check(err?.name === 'NotFoundError' && err?.code === 'notfound', 'the error keeps both the FSA name and the shell code');
  check(err?.capability === 'fs-read' && err?.path === '/notes/gone.md', 'the error records the capability and the path');
  check(!!err?.message.includes('/notes/gone.md'), 'the message names the path');
}

console.log(`test-workspace: ${passed} assertions passed`);