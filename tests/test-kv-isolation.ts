/**
 * Request-scoped $kv memo keys.
 *
 * A $kv declaration (`let memo = $kv(() => compute(), ttl)`) compiles to a
 * `$kv('__kvh:<scope>:<name>', ...)` call, and the memo store behind it
 * outlives every request. When the compute body reads the request - a session
 * cookie, a search term, a language - one key used to serve the FIRST
 * visitor's value to everyone until the TTL ran out, and the in-flight merge
 * (keyed on the same string) merged their computes. The compiled key therefore
 * folds in a fingerprint of cookie, query and accept-language.
 *
 * This suite drives a real build through the same host order a server uses and
 * proves:
 *   1. two different cookies - and two different search strings, and two
 *      different languages - land on two different memo keys, so each visitor
 *      computes and reads their own value;
 *   2. the fingerprint is stable within one request: a repeat request hits the
 *      same entry, and an unrelated request in between does not overwrite it;
 *   3. the ordinary kv.set/get behaviour is untouched (a hand-set key reads
 *      back verbatim) and the public $kv(key, compute, ttl) keeps its key and
 *      its in-flight merge exactly as before.
 *
 * Run: npx tsx tests/test-kv-isolation.ts   (from the repo root)
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`ok - ${what}`);
}

/** The fingerprint a compiled key folds in: FNV-1a/32 over the three dimensions. */
const hashOf = (cookie: string, search: string, lang: string): string => {
  const material = cookie + '\u0000' + search + '\u0000' + lang.trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < material.length; i++) {
    h ^= material.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
};

// == the fixture app ========================================================
const dir = mkdtempSync(join(tmpdir(), 'rosetack-kv-scope-'));
mkdirSync(join(dir, 'src', 'pages'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'kv-scope', private: true, type: 'module' }));
writeFileSync(join(dir, 'src', 'pages', '_middleware.rose'), `<script>
  export async function handle(request: Request) {
    getContext().user = $cookies(request).session ?? null;
  }
</script>
`);
writeFileSync(join(dir, 'src', 'pages', 'index.rose'), `<script>
  // The body reads the request: under a shared key it sees another visitor's.
  let memo = $kv(() => getContext().__rosetackCookie ?? '', 60);
</script>
<h1>kv probe</h1>
`);

try {
  // == build and import the server bundle ==================================
  const outDir = join(dir, 'dist');
  const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
    const real = console.log;
    console.log = () => {};
    try { return await fn(); } finally { console.log = real; }
  };
  const { buildProject } = await import('../src/compiler/index.ts');
  await quietly(() => buildProject(dir, outDir));
  const mod: any = await import(pathToFileURL(join(outDir, 'server.js')).href);

  // Record every memo key written through the store the bundle exports: $kv
  // calls kv.set on this same object, so this is the real key, not a guess.
  const written: string[] = [];
  const realSet = mod.kv.set.bind(mod.kv);
  mod.kv.set = (key: string, value: unknown, ttl?: number) => { written.push(key); realSet(key, value, ttl); };

  /** One page request in the host's order: seed the query, run the
   *  middleware (it records the request dimensions), re-seed, render. */
  const render = async (opts: { cookie?: string; search?: string; lang?: string }) => {
    const before = written.length;
    const search = opts.search ?? '';
    const query = Object.fromEntries(new URLSearchParams(search));
    mod.setQuery(query);
    const headers = new Headers();
    if (opts.cookie) headers.set('cookie', opts.cookie);
    if (opts.lang) headers.set('accept-language', opts.lang);
    const mw = await mod.runMiddleware(new Request('http://localhost/' + (search ? '?' + search : ''), { headers }));
    assert(mw === null, 'the fixture middleware lets the request through');
    mod.setQuery(query);
    const page = await mod.renderPage('/');
    return { keys: written.slice(before), ctx: mod.getContext() as Record<string, unknown>, page };
  };

  // == 1. two visitors, two memo keys ======================================
  await render({});
  const noneKey = `__kvh:index:memo:${hashOf('', '', '')}`;
  assert(mod.kv.get(noneKey) === '', `a request with no dimensions uses the plain fingerprint (${noneKey})`);

  const ada = await render({ cookie: 'session=ada', search: 'q=rose', lang: 'zh-CN' });
  const aKey = `__kvh:index:memo:${hashOf('session=ada', 'q=rose', 'zh-CN')}`;
  assert(ada.keys.includes(aKey), `the cookie'd request memoized under its own key (${aKey})`);
  assert(mod.kv.get(aKey) === 'session=ada', 'the compute body read the request cookie');
  assert(ada.ctx.__rosetackCookie === 'session=ada' && ada.ctx.__rosetackSearch === 'q=rose' && ada.ctx.__rosetackLang === 'zh-cn',
    'the host recorded cookie, query and lower-cased accept-language');

  const grace = await render({ cookie: 'session=grace', search: 'q=rose', lang: 'zh-CN' });
  const gKey = `__kvh:index:memo:${hashOf('session=grace', 'q=rose', 'zh-CN')}`;
  assert(gKey !== aKey, 'two cookies never share one memo key (so the in-flight merge cannot merge them)');
  assert(grace.keys.includes(gKey) && !grace.keys.includes(aKey), 'the second visitor computes under a new key, not the first visitor\'s');
  assert(mod.kv.get(gKey) === 'session=grace', 'the second visitor reads their own value');
  assert(mod.kv.get(aKey) === 'session=ada', 'the first visitor\'s entry was not overwritten');

  const tulip = await render({ cookie: 'session=ada', search: 'q=tulip', lang: 'zh-CN' });
  const sKey = `__kvh:index:memo:${hashOf('session=ada', 'q=tulip', 'zh-CN')}`;
  assert(sKey !== aKey && tulip.keys.includes(sKey), 'a different search string keys separately');
  assert(tulip.ctx.__rosetackSearch === 'q=tulip', 'the query is part of the recorded dimensions');

  const french = await render({ cookie: 'session=ada', search: 'q=rose', lang: 'fr' });
  const fKey = `__kvh:index:memo:${hashOf('session=ada', 'q=rose', 'fr')}`;
  assert(fKey !== aKey && french.keys.includes(fKey), 'a different accept-language keys separately');
  assert(french.ctx.__rosetackLang === 'fr', 'the language is part of the recorded dimensions');

  // == 2. stable within one request ========================================
  const again = await render({ cookie: 'session=ada', search: 'q=rose', lang: 'zh-CN' });
  assert(!again.keys.includes(aKey), 'a repeat request hits the same key instead of writing a second one');
  await render({});
  assert(mod.kv.get(aKey) === 'session=ada', 'an unrelated later request leaves the cookie\'d entry alone');

  // == 3. the ordinary store and the public $kv are untouched ==============
  mod.kv.set('plain', { n: 1 }, 60);
  assert(JSON.stringify(mod.kv.get('plain')) === '{"n":1}', 'kv.set/kv.get behave as before');
  assert(written.filter((k) => k === 'plain').length === 1 && !written.some((k) => k.startsWith('plain:')),
    'a hand-set key is stored verbatim - no request fingerprint is appended');

  const beforeUser = written.length;
  await mod.$kv('user-key', () => 42);
  assert(mod.kv.get('user-key') === 42, 'the public $kv(key, compute, ttl) signature still works');
  assert(written.slice(beforeUser).join(',') === 'user-key', 'a hand-written $kv key is used verbatim');

  // The in-flight merge is keyed on that same string: one compute for two
  // concurrent missers on one key, a separate one for another key.
  let computes = 0;
  const slow = () => new Promise<string>((r) => setTimeout(() => { computes++; r('v'); }, 25));
  await Promise.all([mod.$kv('merge', slow), mod.$kv('merge', slow)]);
  assert(computes === 1, 'two concurrent missers on one key share ONE compute (in-flight merge intact)');
  await mod.$kv('merge', slow);
  assert(computes === 1, 'the merged result is cached under that key');
  await mod.$kv('merge:other', slow);
  assert(computes === 2, 'a different key computes separately');

  console.log(`\nAll kv-isolation checks passed - ${checks} assertions.`);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* esbuild's child may still hold it - the OS reaps the temp dir */ }
}
