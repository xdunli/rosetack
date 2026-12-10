/**
 * Server request-context isolation regressions.
 *
 * Two defects, both about one request's context leaking into another's:
 *   1. renderPageCached's stale-while-revalidate refresh used to seed the query
 *      and call renderPage inside the CALLER's AsyncLocalStorage scope, so a
 *      background refresh could overwrite the foreground request's query/context
 *      while the foreground was still awaiting. It must run in its own context
 *      (runWithContext).
 *   2. runMiddleware() unconditionally reset the request context, so the edge
 *      gate/data branches (a SECOND call for the same request) wiped the query
 *      and context the first call had set up. A repeat call passes fresh=false.
 *
 * The generated server module carries its own inlined runtime copy, so every
 * runtime call here goes through THAT module - installing the context store on
 * the src runtime would reach a different copy and prove nothing. The project is
 * a throwaway one whose cached page renders slowly, so the background refresh
 * window is deterministic to observe.
 *
 * Run: npx tsx tests/test-context-isolation.ts   (after npm run build)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { execFileSync } from 'child_process';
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a throwaway project: a cached page whose render is slow enough to observe ----
const project = mkdtempSync(join(tmpdir(), 'rosetack-context-'));
mkdirSync(join(project, 'src/pages'), { recursive: true });
writeFileSync(join(project, 'rosetack.config.js'), 'export default [];\n');
writeFileSync(join(project, 'src/pages/index.rose'), '<h1>home</h1>\n');
writeFileSync(join(project, 'src/pages/_middleware.rose'), `<script>
  export function handle(request) {
    getContext().user = request.headers.get('x-user') || null;
  }
</script>
`);
writeFileSync(join(project, 'src/pages/slow.rose'), `<script>
  export const cache = 1;
  let q = $data(async () => {
    await new Promise((r) => setTimeout(r, 400));
    return 'ok';
  });
</script>
<p>{q()}</p>
`);

const repo = fileURLToPath(new URL('../', import.meta.url));
const tsxLoader = new URL('../node_modules/tsx/dist/esm/index.mjs', import.meta.url).href;
const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const out = join(project, 'out');
mkdirSync(out, { recursive: true });
execFileSync(process.execPath, ['--import', tsxLoader, cli, 'build', project], { cwd: out, stdio: 'pipe' });
const mod: any = await import(pathToFileURL(join(out, 'dist', 'server.js')).href);

// The Node server installs an AsyncLocalStorage adapter; do the same on the
// runtime copy the generated module actually uses.
const als = new AsyncLocalStorage<Record<string, unknown>>();
mod.installContextStore({
  getStore: () => als.getStore(),
  run: (store: Record<string, unknown>, fn: () => unknown) => als.run(store, fn),
});
// A request scope, exactly as the Node host wraps each request.
const scope = <T>(fn: () => T): T => als.run({}, fn);

try {
  // ---- target 1: the SWR background refresh must not touch the caller's scope ----
  {
    // Seed a stale entry with one query; after the TTL a re-call answers it stale
    // and starts a 400ms background refresh for the SAME entry.
    await scope(() => mod.renderPageCached('/slow', '', 'say=first', ''));
    await sleep(1100); // cache = 1s

    const foreground = await scope(async () => {
      // A different query belongs to the live request right now.
      mod.setQuery({ say: 'foreground' });
      mod.getContext().marker = 'foreground';
      const page = await mod.renderPageCached('/slow', '', 'say=first', '');
      // The background render is still in flight (400ms): the live query must
      // still be the foreground's, not the entry's 'first' re-seeded by the refresh.
      await sleep(150);
      const bag = mod.getContext();
      const liveQuery = Object.getOwnPropertySymbols(bag).flatMap((s) => {
        const v = bag[s];
        return v && typeof v === 'object' && 'say' in (v as any) ? [v as any] : [];
      })[0];
      return { page, marker: mod.getContext().marker, liveSay: liveQuery?.say };
    });
    // Let the background render finish so it does not bleed into the next block.
    await sleep(500);

    assert(!!foreground.page, 'the stale entry answers a page');
    assert(foreground.marker === 'foreground', 'the SWR refresh leaves the foreground context untouched');
    assert(foreground.liveSay === 'foreground', "the refresh does not re-seed the caller's query while it is awaiting");
  }

  // ---- target 2: a repeat runMiddleware must not clear the request context ----
  {
    await scope(async () => {
      // First call resets (fresh by default) and runs the middleware for this request.
      await mod.runMiddleware(new Request('http://localhost/slow', { headers: { 'x-user': 'rose' } }));
      // The request unit sets up context before the gate/data branch re-runs middleware.
      // 'marker' is NOT something the middleware itself writes, so a reset would drop it.
      mod.getContext().marker = 'kept';
      // Second call for the SAME request (gate/data): fresh=false must preserve it.
      await mod.runMiddleware(new Request('http://localhost/slow', { headers: { 'x-user': 'rose' } }), undefined, false);
      assert(mod.getContext().marker === 'kept', 'a repeat runMiddleware(fresh=false) keeps the context');
      assert((mod.getContext().user as any) === 'rose', 'the repeat call still runs the middleware');

      // The initial call still resets: seed a value, then a fresh call clears the bag.
      mod.getContext().junk = 'x';
      await mod.runMiddleware(new Request('http://localhost/'));
      assert(mod.getContext().junk === undefined, 'the initial runMiddleware still resets the context');
    });
  }
} finally {
  mod.installContextStore(null);
  cleanupTmp(project, 'rosetack-context');
}

console.log(`\nAll context-isolation checks passed - ${checks} assertions.`);









