/**
 * On-demand cache invalidation by tag and by path.
 *
 * The suite has two halves:
 *   1. the index itself - path -> tags, exact/prefix matching, file deletion,
 *      persistence, unknown tags with no side effects, and the epoch that
 *      rejects a write-back from a render that straddled an invalidation;
 *   2. a real preview server - `export const tags = [...]` indexed at build
 *      time, the token-guarded POST /__rosetack/revalidate endpoint, an API
 *      route calling revalidateTag(), ISR files deleted then re-baked by the
 *      next GET, and an unknown tag that changes nothing.
 *
 * Run: npx tsx tests/test-revalidate.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { CacheIndex, installRevalidateHost, deleteIsrFiles, normalizeCachePath, isrFileFor, setAfterLockAcquiredForTest } from '../src/cli/cache-index.ts';
import { tokenEqual } from '../src/cli/validator.ts';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

// The admin token compare is constant-time and rejects an empty expected token.
{
  assert(tokenEqual('abc123', 'abc123'), 'tokenEqual accepts the exact token');
  assert(!tokenEqual('abc124', 'abc123'), 'tokenEqual rejects a wrong token');
  assert(!tokenEqual('abc', 'abc123'), 'tokenEqual rejects a shorter token');
  assert(!tokenEqual(undefined, 'abc123'), 'tokenEqual rejects a missing token');
  assert(!tokenEqual('', ''), 'tokenEqual never matches an empty expected token');
}

const indexDoc = (dist: string): { epoch: number; entries: Record<string, { tags: string[] }> } =>
  JSON.parse(readFileSync(join(dist, '.rosetack', 'cache-index.json'), 'utf-8'));

// == 1. the index: tags, paths, epochs ======================================
{
  const dist = mkdtempSync(join(tmpdir(), 'rosetack-reval-index-'));
  const write = (rel: string, body = 'x'): string => {
    const file = join(dist, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    return file;
  };
  write('posts/1/index.html', 'post 1');
  write('posts/2/index.html', 'post 2');
  write('about/index.html', 'about');
  write('about/index.html.br', 'about-br');

  const index = new CacheIndex(dist);
  index.record('/posts/1', ['posts', 'post:1']);
  index.record('/posts/2/', ['posts', 'post:2']);          // trailing slash normalizes
  index.record('/about?from=test', ['about']);             // query never reaches the index
  const epoch0 = index.epoch;
  assert(indexDoc(dist).entries['/posts/1'].tags.includes('post:1'), 'the tag index persists path -> tags under dist/.rosetack');
  assert(normalizeCachePath('/posts/1/?x=1') === '/posts/1', 'one canonical pathname: decoded, no query, no trailing slash');
  assert(normalizeCachePath('/') === '/', 'the root stays /');
  assert(index.epoch === epoch0, 'recording tags does not move the epoch');

  const host = installRevalidateHost({ dir: dist, index });

  // Unknown tag: no epoch move, no file deletion, no index change.
  const before = readFileSync(join(dist, 'posts/1/index.html'), 'utf-8');
  const snapshot = JSON.stringify(index.snapshot());
  const unknown = host.tag('no-such-tag');
  assert(unknown === 0, 'an unknown tag invalidates nothing');
  assert(index.epoch === epoch0, 'an unknown tag does not move the epoch');
  assert(readFileSync(join(dist, 'posts/1/index.html'), 'utf-8') === before, 'an unknown tag deletes no ISR file');
  assert(JSON.stringify(index.snapshot()) === snapshot, 'an unknown tag leaves the index untouched');

  // Exact tag: both /posts/1 and /posts/2, the .br sibling included, index dropped.
  const n = host.tag('posts');
  assert(n === 2, `revalidateTag('posts') invalidates the two tagged paths (got ${n})`);
  assert(index.epoch === epoch0 + 1, 'an invalidation moves the epoch once');
  assert(!existsSync(join(dist, 'posts/1/index.html')) && !existsSync(join(dist, 'posts/2/index.html')), 'the tagged ISR files are deleted');
  assert(existsSync(join(dist, 'about/index.html')), 'an untagged ISR file is untouched');
  assert(!index.has('/posts/1') && !index.has('/posts/2'), 'the invalidated entries leave the in-memory index');
  const reloaded = new CacheIndex(dist);
  assert(!reloaded.has('/posts/1') && reloaded.epoch === index.epoch, 'a fresh process reloads the invalidated index and the new epoch');

  // Path invalidation: exact path, and its .br sibling.
  const pathN = host.path('/about');
  assert(pathN === 1, `revalidatePath('/about') invalidates one path (got ${pathN})`);
  assert(!existsSync(join(dist, 'about/index.html')) && !existsSync(join(dist, 'about/index.html.br')), 'a path invalidation deletes the document and its .br sibling');
  assert(!index.has('/about'), 'the path entry is gone from the index');

  // Prefix tag: exact is the default, prefix is opt-in.
  index.record('/posts/1', ['post:1']);
  index.record('/posts/2', ['post:2']);
  assert(host.tag('post:') === 0, "revalidateTag('post:') matches exactly - no prefix by default");
  assert(index.has('/posts/1') && index.has('/posts/2'), 'the exact-miss left both entries in place');
  assert(host.tag('post:', true) === 2, 'revalidateTag(tag, { prefix: true }) matches post:1 and post:2');
  assert(!index.has('/posts/1') && !index.has('/posts/2'), 'the prefix invalidation dropped both entries');

  // Prefix path: the path and everything below it.
  index.record('/docs/a', ['docs']);
  index.record('/docs/b', ['docs']);
  index.record('/docshelf', ['docs']);
  assert(host.path('/docs', true) === 3, "revalidatePath('/docs', { prefix: true }) covers the path and its subtree");
  assert(index.has('/docshelf'), 'a sibling path sharing a text prefix is not part of the subtree');

  // Epoch guard: a render that started before an invalidation cannot index its bytes.
  index.record('/posts/1', ['posts', 'post:1']);
  const staleEpoch = index.epoch;
  host.tag('posts');
  const accepted = index.record('/posts/1', ['posts', 'post:1'], staleEpoch);
  assert(accepted === false, 'a tag record carrying the pre-invalidation epoch is refused');
  assert(!index.has('/posts/1'), 'the refused record leaves no path -> tags entry behind');

  // A file written through isrFileFor is the file the invalidation deletes.
  index.record('/deep/page', ['deep']);
  const target = isrFileFor(dist, '/deep/page')!;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, 'deep');
  assert(deleteIsrFiles(dist, '/deep/page') === 1, 'deleteIsrFiles drops the canonical isrFileFor target');
  assert(!existsSync(target), 'the canonical ISR target is gone');

  // The host payload shape the HTTP endpoint and actions share.
  index.record('/posts/1', ['posts']);
  const outcome = host.run({ tag: 'posts' });
  assert(outcome.scope === 'tag' && outcome.paths.includes('/posts/1'), 'host.run({ tag }) reports the invalidated paths');
  assert(host.run({ all: true }).scope === 'all', 'host.run({ all: true }) reports the all scope');

  cleanupTmp(dist);
}

// == 1b. concurrent writers, epoch regressions and whole-tree all() ========
{
  const dist = mkdtempSync(join(tmpdir(), 'rosetack-reval-race-'));
  const make = (): CacheIndex => new CacheIndex(dist);

  // Two processes recording different paths: a lost read-modify-write used to
  // erase the other's entry for good.
  const a = make();
  const b = make();
  a.record('/one', ['t1']);
  b.record('/two', ['t2']);
  const disk = indexDoc(dist);
  assert(!!disk.entries['/one'] && !!disk.entries['/two'], 'concurrent record() calls keep both paths');

  // Force the exact lost-update interleaving: A acquires the lock and pauses
  // before its read-merge-write; B records /d and commits; A resumes with a
  // stale {/a,/b} snapshot. The lock must make A sync B's entry before writing.
  const race = mkdtempSync(join(tmpdir(), 'rosetack-reval-interleave-'));
  const writer = new CacheIndex(race);
  writer.record('/a', ['t']);
  writer.record('/b', ['t']);
  const other = new CacheIndex(race);
  let resumed = false;
  setAfterLockAcquiredForTest(() => {
    if (!resumed) {
      resumed = true;
      other.record('/d', ['t']);
    }
  });
  writer.record('/c', ['t']);
  setAfterLockAcquiredForTest(null);
  const interleaved = indexDoc(race);
  assert(!!interleaved.entries['/a'] && !!interleaved.entries['/b'],
    'the interleaved writer keeps its own pre-read entries');
  assert(!!interleaved.entries['/c'] && !!interleaved.entries['/d'],
    'an interleaved record() cannot overwrite a committed entry (/d survives)');
  cleanupTmp(race);

  // An invalidation must publish an epoch strictly above the disk's, even when
  // this process's local value lags behind another process's bumps.
  const c = make();
  c.reload();
  c.invalidate(['/two']);
  const bumped = indexDoc(dist).epoch;
  assert(bumped > disk.epoch, `an invalidation bumps past the disk epoch (${bumped} > ${disk.epoch})`);
  const stale = make();
  stale.reload();
  const held = stale.currentEpoch();
  // Two more invalidations elsewhere, then this process invalidates from its lagging copy.
  make().invalidate(['/one']);
  make().invalidate(['/x']);
  stale.invalidate(['/y']);
  const after = indexDoc(dist).epoch;
  assert(after > held && after > bumped, `a lagging invalidation still publishes a greater epoch (${after})`);
  assert(stale.currentEpoch() === after, 'the local epoch follows the published one');

  // A disk merge must not resurrect a path this process just tombstoned: the
  // invalidation deleted its bytes, so a lagging write with the same entry can
  // never re-index them even when the merged epoch is newer.
  const tomb = mkdtempSync(join(tmpdir(), 'rosetack-reval-tomb-'));
  const local = new CacheIndex(tomb);
  local.record('/gone', ['t']);
  local.invalidate(['/gone']);
  const peer = new CacheIndex(tomb);
  for (let i = 0; i < 10; i++) peer.invalidate([]);
  peer.record('/gone', ['t']);
  local.reload();
  assert(!local.has('/gone'), 'merging a higher disk epoch keeps this process’s tombstone');
  assert(local.currentEpoch() === indexDoc(tomb).epoch, 'the merged epoch follows the disk’s newer value');
  cleanupTmp(tomb);

  // A later render with different tags replaces them: a tag the page stopped
  // depending on must not survive and keep deleting unrelated documents.
  {
    const dist2 = mkdtempSync(join(tmpdir(), 'rosetack-reval-retag-'));
    const idx = new CacheIndex(dist2);
    idx.record('/tagged', ['old-tag']);
    idx.record('/tagged', ['new-tag']);
    const doc = indexDoc(dist2);
    assert(doc.entries['/tagged']?.tags.join(',') === 'new-tag',
      `a re-recorded path replaces its tags (${doc.entries['/tagged']?.tags.join(',')})`);
    assert(idx.pathsForTag('old-tag').length === 0, 'the dropped tag matches nothing any more');
    cleanupTmp(dist2);
  }

  // all() must reach baked documents no render ever indexed.
  const app = mkdtempSync(join(tmpdir(), 'rosetack-reval-all-'));
  const bake = (rel: string): void => {
    const file = join(app, 'dist', rel, 'index.html');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '<html>stale</html>');
  };
  bake('plain');
  bake('nested/page');
  const host = installRevalidateHost({ dir: join(app, 'dist'), index: new CacheIndex(app) });
  const outcome = host.run({ all: true });
  assert(outcome.dropped >= 2 && !existsSync(join(app, 'dist', 'plain', 'index.html')),
    `all() deletes baked documents that carry no tags (${outcome.dropped} dropped)`);
  cleanupTmp(app);
}

// == 1c. a corrupt index is never read as "epoch 0" =========================
{
  const dist = mkdtempSync(join(tmpdir(), 'rosetack-reval-corrupt-'));
  const idx = new CacheIndex(dist);
  idx.record('/page', ['t']);
  const before = idx.currentEpoch();
  const file = join(dist, '.rosetack', 'cache-index.json');
  const good = readFileSync(file, 'utf-8');
  // Truncate it mid-document, the shape a crashed write leaves.
  writeFileSync(file, good.slice(0, Math.floor(good.length / 2)));
  const after = idx.currentEpoch();
  assert(after > before, `a corrupt index bumps the epoch instead of reporting 0 (${before} -> ${after})`);
  assert(existsSync(file + '.corrupt'), 'the unreadable file is kept beside the fresh one for inspection');
  // A fresh process re-indexes from scratch rather than believing the broken file.
  const fresh = new CacheIndex(dist);
  fresh.record('/other', ['t2']);
  assert(fresh.has('/other'), 'a new process can write the index after the corruption');
  cleanupTmp(dist);
}

// == 2. a real app: build, preview, endpoint, action, re-bake ===============
const app = mkdtempSync(join(tmpdir(), 'rosetack-revalidate-'));
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'revalidate-app', private: true, type: 'module' }));
mkdirSync(join(app, 'src', 'pages', 'posts'), { recursive: true });
mkdirSync(join(app, 'src', 'pages', 'api'), { recursive: true });
writeFileSync(join(app, 'src', 'pages', 'posts', '[id].rose'), `<script>
  export const params = { id: ['1', '2'] };
  export const revalidate = 60;
  export const tags = ['posts', 'post:' + id];
  export const renders = { n: 0 };
  let id = $state('1');
  let stamp = $data(async () => {
    renders.n += 1;
    return 'render #' + renders.n;
  });
</script>
<h1>Post {id()}</h1>
<p>{stamp()}</p>
`);
writeFileSync(join(app, 'src', 'pages', 'about.rose'), `<script>
  export const tags = ['about'];
</script>
<h1>About</h1>
`);
writeFileSync(join(app, 'src', 'pages', 'api', 'purge.rose'), `<script>
  export async function POST(req) {
    const body = await req.json();
    return { ok: true, dropped: revalidateTag(String(body.tag)) };
  }
</script>
`);
// A per-request page: no baked file, so it exercises the in-memory hot cache of
// the production server (dist/prod.mjs) rather than the ISR file lane.
writeFileSync(join(app, 'src', 'pages', 'live.rose'), `<script>
  const ctx = getContext();
  export const tags = ['live'];
  export const headers = { 'cache-control': 'public, max-age=60' };
  export const renders = { n: 0 };
  let stamp = $data(async () => {
    renders.n += 1;
    return 'live #' + renders.n;
  });
</script>
<h1>Live</h1>
<p>{stamp()}</p>
`);

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as net.AddressInfo).port;
    server.close(() => resolve(port));
  });
});

const endpointToken = 'local-suite-token';
const cli = join(repo, 'src', 'cli', 'index.ts');
const tsx = join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const port = await freePort();
const child = spawn(process.execPath, [tsx, cli, 'preview', '.'], {
  cwd: app,
  env: { ...process.env, PORT: String(port), ROSETACK_REVALIDATE_TOKEN: endpointToken, ROSETACK_CACHE_HEADER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
child.stderr.setEncoding('utf8').on('data', (c) => { out += c; });

const base = `http://127.0.0.1:${port}`;
const dist = join(app, 'dist');
const get = async (p: string): Promise<Response> => fetch(base + p);
const post = (body: unknown, token?: string): Promise<Response> =>
  fetch(base + '/__rosetack/revalidate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-rosetack-token': token } : {}) },
    body: JSON.stringify(body),
  });

try {
  let up = false;
  for (let i = 0; i < 300 && !up; i++) {
    try { up = (await get('/')).status < 500; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  assert(up, 'the preview server boots (build + listen)');
  if (!up) console.error(out.slice(-2000));

  // The build indexed every baked document by the tags its render declared.
  const built = indexDoc(dist);
  assert(built.entries['/posts/1']?.tags.includes('posts') && built.entries['/posts/1']?.tags.includes('post:1'),
    'the build indexes /posts/1 with both the static and the per-post tag');
  assert(built.entries['/posts/2']?.tags.includes('post:2'), 'a route-param tag is evaluated per baked path');
  assert(built.entries['/about']?.tags.includes('about'), 'a static page is indexed by its declared tags');

  const first = await get('/posts/1');
  const firstHtml = await first.text();
  assert(first.status === 200 && firstHtml.includes('render #1'), 'the baked ISR document serves from disk');
  const stampOf = (html: string): string => html.match(/render #(\d+)/)?.[1] ?? '';

  // Token auth: missing and wrong tokens are refused, nothing is deleted.
  const noToken = await post({ tag: 'posts' });
  assert(noToken.status === 403, `the revalidate endpoint refuses a missing token (got ${noToken.status})`);
  const wrongToken = await post({ tag: 'posts' }, 'wrong');
  assert(wrongToken.status === 403, `the revalidate endpoint refuses a wrong token (got ${wrongToken.status})`);
  assert(existsSync(join(dist, 'posts', '1', 'index.html')), 'a refused request deletes no ISR file');

  // Unknown tag: 200, no side effects.
  const epochBefore = indexDoc(dist).epoch;
  const unknown = await post({ tag: 'no-such-tag' }, endpointToken);
  const unknownBody = await unknown.json() as { dropped: number };
  assert(unknown.status === 200 && unknownBody.dropped === 0, 'an unknown tag answers 200 with nothing dropped');
  assert(indexDoc(dist).epoch === epochBefore, 'an unknown tag does not move the persisted epoch');
  assert(existsSync(join(dist, 'posts', '1', 'index.html')), 'an unknown tag deletes no ISR file');

  // An API route calling revalidateTag() invalidates immediately.
  const purged = await fetch(base + '/api/purge', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tag: 'posts' }),
  });
  const purgedBody = await purged.json() as { ok: boolean; dropped: number };
  assert(purged.status === 200 && purgedBody.ok, 'an API route can call revalidateTag()');
  assert(purgedBody.dropped >= 2, `the API-route invalidation dropped both tagged paths (got ${purgedBody.dropped})`);
  assert(!existsSync(join(dist, 'posts', '1', 'index.html')) && !existsSync(join(dist, 'posts', '2', 'index.html')),
    'the tagged ISR files are gone right after the API call returns');

  // The next GET re-renders AND re-bakes the ISR file; the stamp advances.
  const rebuilt = await get('/posts/1');
  const rebuiltHtml = await rebuilt.text();
  if (rebuilt.status !== 200 || !rebuiltHtml.includes('Post')) console.error(rebuiltHtml.slice(0, 400));
  assert(rebuilt.status === 200 && rebuiltHtml.includes('Post'), 'the next GET after a tag invalidation re-renders the page');
  assert(stampOf(rebuiltHtml) !== stampOf(firstHtml), `the rebuilt document is a fresh render (${stampOf(firstHtml)} -> ${stampOf(rebuiltHtml)})`);
  assert(existsSync(join(dist, 'posts', '1', 'index.html')), 'the next GET re-bakes the deleted ISR file');
  assert(indexDoc(dist).entries['/posts/1']?.tags.includes('post:1'), 'the re-baked document is indexed by its tags again');

  const fromDisk = await get('/posts/1');
  assert(stampOf(await fromDisk.text()) === stampOf(rebuiltHtml), 'the following GET is a HIT of the re-baked file');

  // Path invalidation through the HTTP endpoint.
  assert(existsSync(join(dist, 'about', 'index.html')), 'the about document is baked');
  const pathRes = await post({ path: '/about' }, endpointToken);
  const pathBody = await pathRes.json() as { dropped: number; paths: string[] };
  assert(pathRes.status === 200 && pathBody.paths.includes('/about'), 'the endpoint accepts { path }');
  assert(!existsSync(join(dist, 'about', 'index.html')), 'a path invalidation deletes that ISR file');
  const aboutAgain = await get('/about');
  assert(aboutAgain.status === 200 && (await aboutAgain.text()).includes('About'), 'the next GET after a path invalidation re-renders');

  // Prefix tag through the endpoint. Visit the second post first so both paths are
  // cached (and indexed) again after the earlier tag purge.
  const second = await get('/posts/2');
  assert(second.status === 200 && (await second.text()).includes('Post'), 'the second post renders after the tag purge');
  const prefix = await post({ tag: 'post:', prefix: true }, endpointToken);
  const prefixBody = await prefix.json() as { dropped: number; paths: string[] };
  assert(prefix.status === 200 && prefixBody.paths.length === 2, `{ tag, prefix: true } matches post:1 and post:2 (got ${prefixBody.paths.length})`);
  assert(!existsSync(join(dist, 'posts', '2', 'index.html')), 'the prefix invalidation deleted the second post too');

  // Two invalidations in flight at once: both answer 200, both land, and the
  // index stays consistent (the epoch moves once per invalidation).
  await get('/posts/1');
  await get('/posts/2');
  const epochBeforeRace = indexDoc(dist).epoch;
  const [raceTag, racePath] = await Promise.all([
    post({ tag: 'posts' }, endpointToken),
    post({ path: '/posts/1' }, endpointToken),
  ]);
  assert(raceTag.status === 200 && racePath.status === 200, 'two concurrent invalidations both answer 200');
  assert(indexDoc(dist).epoch === epochBeforeRace + 2, `each concurrent invalidation moved the epoch (${epochBeforeRace} -> ${indexDoc(dist).epoch})`);
  assert(!existsSync(join(dist, 'posts', '1', 'index.html')) && !existsSync(join(dist, 'posts', '2', 'index.html')),
    'the concurrent invalidations left no stale ISR file');
  const afterRace = await get('/posts/1');
  assert(afterRace.status === 200 && (await afterRace.text()).includes('Post'), 'the cache rebuilds after concurrent invalidations');
} finally {
  try {
    if (process.platform === 'win32') {
      const { execSync } = await import('node:child_process');
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch { /* already gone */ }
}

// == 3. the production server: the in-memory hot cache is indexed too =======
{
  const port2 = await freePort();
  const prod = spawn(process.execPath, [join(app, 'dist', 'prod.mjs')], {
    cwd: app,
    env: { ...process.env, PORT: String(port2), ROSETACK_REVALIDATE_TOKEN: endpointToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let prodOut = '';
  prod.stdout.setEncoding('utf8').on('data', (c) => { prodOut += c; });
  prod.stderr.setEncoding('utf8').on('data', (c) => { prodOut += c; });
  const base2 = `http://127.0.0.1:${port2}`;
  try {
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
      try { up = (await fetch(base2 + '/')).status < 500; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    if (!up) console.error(prodOut.slice(-1500));
    assert(up, 'the production server boots from dist/prod.mjs');
    const live = async (): Promise<{ body: string; cache: string | null }> => {
      const res = await fetch(base2 + '/live');
      return { body: await res.text(), cache: res.headers.get('x-rosetack-cache') };
    };
    const first = await live();
    assert(first.cache === 'MISS', `the first dynamic GET is a render (got ${first.cache})`);
    const second = await live();
    assert(second.cache === 'HIT' && second.body === first.body, 'the second GET is replayed from the hot cache');
    const indexed = indexDoc(join(app, 'dist'));
    assert(indexed.entries['/live']?.tags.includes('live'), 'the hot-cache write recorded /live -> live in the index');

    const dropped = await fetch(base2 + '/__rosetack/revalidate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rosetack-token': endpointToken },
      body: JSON.stringify({ tag: 'live' }),
    });
    const droppedBody = await dropped.json() as { dropped: number; paths: string[] };
    assert(dropped.status === 200 && droppedBody.paths.includes('/live'), 'the production endpoint invalidates the tagged hot path');
    assert(droppedBody.dropped >= 1, `the hot entry was dropped (got ${droppedBody.dropped})`);
    const third = await live();
    assert(third.cache === 'MISS', `the next GET after a tag invalidation re-renders (got ${third.cache})`);
    assert(third.body !== first.body, 'the re-rendered document is not the pre-invalidation bytes');
    const fourth = await live();
    assert(fourth.cache === 'HIT' && fourth.body === third.body, 'the re-rendered bytes are cached again');

    // A hot entry filled under a query must share its pathname's key, so a tag
    // invalidation by pathname drops it instead of leaving it alive until TTL.
    const queried = async (): Promise<{ body: string; cache: string | null }> => {
      const res = await fetch(base2 + '/live?page=2');
      return { body: await res.text(), cache: res.headers.get('x-rosetack-cache') };
    };
    // The anonymous live slot was just refilled; the query must ride that same
    // slot (no second MISS), proving the hot key drops the query string.
    const q1 = await queried();
    assert(q1.cache === 'HIT', `a query string shares the pathname hot key (got ${q1.cache})`);
    const liveDrop = await fetch(base2 + '/__rosetack/revalidate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rosetack-token': endpointToken },
      body: JSON.stringify({ tag: 'live' }),
    });
    await liveDrop.json();
    const q2 = await queried();
    assert(q2.cache === 'MISS', `revalidateTag drops the query cache entry too (got ${q2.cache})`);
    assert(q2.body !== q1.body, 'the query entry re-renders instead of replaying pre-invalidation bytes');
  } finally {
    try {
      if (process.platform === 'win32') {
        const { execSync } = await import('node:child_process');
        execSync(`taskkill /pid ${prod.pid} /T /F`, { stdio: 'ignore' });
      } else {
        prod.kill();
      }
    } catch { /* already gone */ }
  }
}

cleanupTmp(app);
console.log(`\nAll revalidate checks passed - ${checks} assertions.`);
