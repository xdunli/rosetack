/**
 * test-devtools.ts - the dev-only DevTools panel.
 *
 * Proves the panel is real data, not a mock:
 *   - the endpoint serves the built-in HTML + panel script;
 *   - the route table comes from the build's routes.json, enriched by the
 *     runtime's own routeClass predicates (zero-JS / buffered / streamable);
 *   - a real request is recorded with its status, time, cache state and the
 *     serialized state the document carried;
 *   - a real rebuild lands in the build log (duration, source, cache counters)
 *     and the HMR log;
 *   - the devtools events ride NAMED SSE events on the existing reload channel,
 *     so the app's plain `data: rebuild` HMR messages still arrive untouched;
 *   - a production build/preview has no panel at the URL and no loader script
 *     in the emitted document;
 *   - a non-loopback peer is refused even on the dev server.
 *
 * Run: npx tsx tests/test-devtools.ts   |   npm run test:devtools
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Devtools, extractSerializedState, isLoopbackAddress, isLoopbackHost, redactUrl,
} from '../src/cli/devtools.js';
import { roseBrowserEngine } from '../src/roseui/browser.js';
import { measureText } from '../src/roseui/host.js';
import { roseColumn, roseText } from '../src/roseui/widgets.js';
import { roseTheme } from '../src/roseui/theme.js';
import { cleanupTmp } from './cleanup.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'src/cli/index.ts')];

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

/* ------------------------------------------------------------------ unit */

assert(isLoopbackHost('127.0.0.1') && isLoopbackHost('localhost') && isLoopbackHost('::1'), 'loopback binds are recognised');
assert(!isLoopbackHost('0.0.0.0') && !isLoopbackHost('192.168.1.20') && !isLoopbackHost('example.com'), 'LAN/public binds are not loopback');
assert(isLoopbackAddress('::1') && isLoopbackAddress('127.0.0.1') && isLoopbackAddress('::ffff:127.0.0.1'), 'loopback peers are recognised');
assert(!isLoopbackAddress('10.0.0.7') && !isLoopbackAddress(undefined), 'non-loopback peers are refused');

assert(extractSerializedState('<script type="application/json" id="__rosetack_state">{"n":1,"name":"ada"}</script>')?.n === 1, 'serialized state is read from the document');
assert(extractSerializedState('<h1>no state script</h1>') === undefined, 'a document without state yields none');
assert(extractSerializedState('<script type="application/json" id="__rosetack_state">{bad json</script>') === undefined, 'malformed state is ignored');
{
  const huge = `{"blob":"${'x'.repeat(600 * 1024)}"}`;
  const truncated = extractSerializedState(`<script type="application/json" id="__rosetack_state">${huge}</script>`) as { __truncated?: boolean };
  assert(truncated?.__truncated === true, 'a pathological state is truncated, never echoed whole');
}

assert(redactUrl('/search?q=rose&token=abc&session=zzz') === '/search?q=rose&token=***&session=***', 'credential query values are masked');
assert(redactUrl('/a?apikey=1&key=2') === '/a?apikey=***&key=***', 'key-shaped query values are masked');
assert(redactUrl('/plain?q=rose') === '/plain?q=rose', 'ordinary query values survive');

/* --------------------------------------------------------- endpoint unit */

function fakeRes(): any {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: '',
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
    end(body?: string) { this.body = body ?? ''; },
  };
}

function request(url: string, method = 'GET', remoteAddress: string | undefined = '127.0.0.1'): any {
  return { url, method, socket: { remoteAddress } };
}

{
  const panel = new Devtools({ routesFile: path.join(REPO, 'no-such-routes.json'), getServer: () => null, send: () => {} });
  const res = fakeRes();
  assert(panel.handle(request('/__rosetack/devtools'), res) === true, 'the devtools URL is claimed');
  assert(res.statusCode === 200 && String(res.headers['content-type']).includes('text/html'), 'the panel answers HTML');
  assert(res.body.includes('/__rosetack/devtools/panel.js'), 'the panel HTML loads the panel script');
  const js = fakeRes();
  panel.handle(request('/__rosetack/devtools/panel.js'), js);
  assert(String(js.headers['content-type']).includes('javascript'), 'the panel script has a JS content type');
  assert(js.body.includes('__rosetack_devtools_roseui'), 'the panel exposes the RoseUI stats hook');
  assert(js.body.includes("EventSource('/__rosetack_reload')"), 'the panel reuses the dev SSE channel');
  assert(!js.body.includes('setInterval('), 'the panel adds no polling');
  let parses = true;
  try { new Function(js.body); } catch { parses = false; }
  assert(parses, 'the panel script is valid JavaScript');
  const lan = fakeRes();
  panel.handle(request('/__rosetack/devtools', 'GET', '10.1.2.3'), lan);
  assert(lan.statusCode === 403, 'a non-loopback peer is refused the panel');
  const post = fakeRes();
  panel.handle(request('/__rosetack/devtools', 'POST'), post);
  assert(post.statusCode === 405, 'a write to the panel is not allowed');
  const other = fakeRes();
  assert(panel.handle(request('/some/page'), other) === false, 'ordinary URLs are left to the app');
  assert(panel.handle(request('/__rosetack/devtoolsfoo'), fakeRes()) === false, 'a lookalike URL is not claimed');
}

/* -------------------------------------------------------------- records */

{
  const sent: string[] = [];
  const panel = new Devtools({
    routesFile: path.join(REPO, 'no-such-routes.json'),
    getServer: () => null,
    send: (event) => sent.push(event.type),
  });
  panel.startBuild(['src/pages/index.rose']);
  panel.addWarning('a warning from the real build');
  panel.finishBuild(false, 'E-COMPILE: bad', { hits: 2, misses: 1, writes: 1 });
  const snap = panel.snapshot();
  assert(snap.builds.length === 1 && snap.builds[0].ok === false, 'a failed build is recorded');
  assert(snap.builds[0].error === 'E-COMPILE: bad', 'the build failure keeps its message');
  assert(snap.builds[0].warnings[0] === 'a warning from the real build', 'build warnings are kept');
  assert(snap.builds[0].files[0] === 'src/pages/index.rose', 'the invalidated source is named');
  assert(snap.builds[0].cache?.hits === 2, 'compile cache counters ride the build record');
  assert(sent.includes('build') && sent.includes('routes'), 'finishing a build pushes build + routes events');
  panel.recordHmr('css', ['src/pages/index.rose'], 4);
  panel.recordHmr('rebuild', ['src/pages/about.rose'], 9);
  const hmr = panel.snapshot().hmr;
  assert(hmr.length === 2 && hmr[0].kind === 'rebuild', 'HMR events are newest first');
  for (let i = 0; i < 120; i++) panel.recordHmr('rebuild', ['x.rose'], 1);
  assert(panel.snapshot().hmr.length === 100, 'the HMR log is bounded');
}

/* -------------------------------------------------------------- RoseUI */

{
  const stats: Array<{ ops: number; layoutMs: number; animating: boolean }> = [];
  const g = globalThis as any;
  const tree = JSON.parse(JSON.stringify(roseColumn({ width: 320, height: 240 }, roseText({ text: 'one' }), roseText({ text: 'two' }))));
  const theme = JSON.parse(JSON.stringify(roseTheme('light')));
  g.__rosetack_devtools_roseui = (s: (typeof stats)[number]) => stats.push(s);
  try {
    const engine = roseBrowserEngine({ tree, theme, measure: measureText });
    engine.init();
    engine.relayout(320, 240);
    const laidOut = stats[stats.length - 1];
    assert(!!laidOut && laidOut.ops > 0, 'RoseUI reports its display-list op count to the panel');
    assert(typeof laidOut.layoutMs === 'number' && laidOut.layoutMs >= 0, 'RoseUI reports its layout time');
    assert(laidOut.animating === false, 'RoseUI reports an idle timeline');
    engine.animate({ target: 1, property: 'opacity', to: 0, duration: 100 });
    assert(stats[stats.length - 1]?.animating === true, 'RoseUI reports an active animation');
    engine.cancelAnimation();
    assert(stats[stats.length - 1]?.animating === false, 'RoseUI reports when the animation stops');
  } finally {
    delete g.__rosetack_devtools_roseui;
  }
  const plain = roseBrowserEngine({ tree, theme, measure: measureText });
  plain.init();
  plain.relayout(320, 240);
  assert(plain.opCount > 0, 'without the panel hook, RoseUI lays out unchanged');
}

/* ---------------------------------------------------------- integration */

function waitForPort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(waitForPort()));
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

interface Child { proc: any; out: string; err: string; }

function spawnServer(cwd: string, args: string[], env: Record<string, string>): Child {
  const proc = spawn(process.execPath, [...TSX, ...args], {
    cwd,
    env: { ...process.env, ...env, NO_COLOR: '1' },
  });
  const child: Child = { proc, out: '', err: '' };
  proc.stdout.setEncoding('utf8').on('data', (c: string) => { child.out += c; });
  proc.stderr.setEncoding('utf8').on('data', (c: string) => { child.err += c; });
  return child;
}

async function waitForUrl(child: Child, timeoutMs = 120_000): Promise<string> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const m = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(child.out);
    if (m) return `http://127.0.0.1:${m[1]}`;
    if (child.proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(`server output:\n${child.out.slice(-2000)}\n${child.err.slice(-2000)}`);
  throw new Error('server did not print its URL');
}

async function stop(child: Child): Promise<void> {
  try { child.proc.kill(); } catch { /* already gone */ }
  await Promise.race([
    new Promise((r) => child.proc.once('close', r)),
    new Promise((r) => setTimeout(r, 1500)),
  ]);
  try { child.proc.kill('SIGKILL'); } catch { /* already gone */ }
}

interface Frame { event: string; data: string; }

/** One SSE reader over the existing dev channel. */
async function openStream(base: string): Promise<{ next: (timeoutMs?: number) => Promise<Frame | null>; close: () => void }> {
  const res = await fetch(base + '/__rosetack_reload');
  if (!res.body) throw new Error('no stream body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pending = reader.read();
  let raw = '';
  return {
    async next(timeoutMs = 30_000): Promise<Frame | null> {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const frameEnd = buffer.indexOf('\n\n');
        if (frameEnd >= 0) {
          const frame = buffer.slice(0, frameEnd);
          buffer = buffer.slice(frameEnd + 2);
          if (!frame.trim() || frame.startsWith(':')) continue;
          let event = 'message';
          const data: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7).trim();
            else if (line.startsWith('data: ')) data.push(line.slice(6));
          }
          if (!data.length) continue;
          return { event, data: data.join('\n') };
        }
        const chunk = await Promise.race([
          pending,
          new Promise<'tick'>((r) => setTimeout(() => r('tick'), 100)),
        ]);
        if (chunk === 'tick') continue;
        if (chunk.done) return null;
        pending = reader.read();
        const text = decoder.decode(chunk.value);
        raw += text;
        buffer += text;
      }
      console.error(`no SSE frame in ${timeoutMs}ms (raw: ${raw.slice(-400)})`);
      return null;
    },
    close() { reader.cancel().catch(() => {}); },
  };
}

/** The first snapshot a fresh connection gets. */
async function snapshotOf(base: string): Promise<any> {
  const stream = await openStream(base);
  try {
    const frame = await stream.next();
    if (!frame || frame.event !== 'devtools') return null;
    const msg = JSON.parse(frame.data);
    return msg.type === 'snapshot' ? msg.data : null;
  } finally {
    stream.close();
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-devtools-'));
const app = path.join(tmp, 'app');
fs.mkdirSync(path.join(app, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(app, 'src', 'pages', 'index.rose'),
  "<script>\n  let n = $state(3);\n</script>\n<h1>devtools home {n()}</h1>\n<button on:click={() => $setState('n', n() + 1)}>+1</button>\n");
fs.writeFileSync(path.join(app, 'src', 'pages', 'about.rose'), '<h1>about the panel</h1>\n');
fs.writeFileSync(path.join(app, 'src', 'pages', 'buffered.rose'), '<script>\n  export const buffer = true;\n</script>\n<h1>buffered page</h1>\n');
fs.writeFileSync(path.join(app, 'src', 'pages', 'api', 'hello.rose'), '<script>\n  export async function GET() { return { hello: \'panel\' }; }\n</script>\n');

const SECRET = 'devtools-sentinel-secret-value';
const devPort = await waitForPort();
const dev = spawnServer(app, ['dev'], { PORT: String(devPort), ROSETACK_SECRET_TEST: SECRET });
let preview: Child | null = null;
try {
  const base = await waitForUrl(dev);

  // --- the panel endpoint ------------------------------------------------
  const panel = await fetch(base + '/__rosetack/devtools');
  const panelHtml = await panel.text();
  assert(panel.status === 200 && panelHtml.includes('<title>RoseTack DevTools</title>'), 'the dev panel answers at /__rosetack/devtools');
  assert(panel.headers.get('cache-control') === 'no-store', 'the panel is never cached');
  const script = await fetch(base + '/__rosetack/devtools/panel.js');
  const scriptText = await script.text();
  assert(script.status === 200 && scriptText.includes('__rosetack_devtools_roseui'), 'the panel script is served');

  // --- real documents ----------------------------------------------------
  const home = await fetch(base + '/');
  const homeHtml = await home.text();
  assert(home.status === 200 && homeHtml.includes('devtools home'), 'the app still serves its real document');
  assert(homeHtml.includes('rosetack-devtools'), 'a JS page gets the floating DevTools button');
  assert(homeHtml.includes('id="__rosetack_state"'), 'the state script is still in the document');
  const loader = /<script>\/\*rosetack-devtools\*\/([\s\S]*?)<\/script>/.exec(homeHtml)?.[1];
  assert(!!loader, 'the floating button is a small inline loader');
  let loaderParses = true;
  try { new Function(loader!); } catch { loaderParses = false; }
  assert(loaderParses, 'the floating-button loader is valid JavaScript');
  const about = await (await fetch(base + '/about')).text();
  assert(!about.includes('rosetack-devtools') && !about.includes('__rosetack_reload'), 'a zero-JS document keeps zero dev scripts');

  // --- the snapshot is real build data ----------------------------------
  const snap = await snapshotOf(base);
  assert(!!snap, 'a new panel connection receives a devtools snapshot over the dev SSE channel');
  const patterns = snap.routes.map((r: any) => r.pattern);
  for (const p of ['/', '/about', '/buffered', '/api/hello']) {
    assert(patterns.includes(p), `the route table lists ${p} from the real build`);
  }
  const route = (p: string) => snap.routes.find((r: any) => r.pattern === p);
  assert(route('/')?.zeroJs === false && route('/')?.stream === true, 'the route table carries the runtime zero-JS/stream verdicts');
  assert(route('/about')?.zeroJs === true, 'a script-free page is reported zero-JS');
  assert(route('/buffered')?.buffered === true, 'a buffer = true page is reported buffered');
  assert(route('/api/hello')?.api === true, 'an api route is marked api');
  assert(route('/')?.file === 'src/pages/index.rose', 'the route table names the source file');
  assert(snap.builds.length >= 1 && snap.builds[0].ok === true, 'the initial build is in the build log');
  assert(typeof snap.builds[0].ms === 'number' && snap.builds[0].ms >= 0, 'the build log carries a real duration');
  assert(snap.builds[0].cache && typeof snap.builds[0].cache.hits === 'number', 'the build log carries compile cache counters');

  // --- a real request, with its state -----------------------------------
  const homeReq = snap.requests.find((r: any) => r.url === '/' && r.method === 'GET');
  assert(!!homeReq && homeReq.status === 200, 'the real GET / is in the request log');
  assert(typeof homeReq.ms === 'number' && homeReq.ms >= 0, 'the request log carries a measured duration');
  assert(homeReq.cache === 'MISS', 'the request log carries the cache state header');
  assert(typeof homeReq.bytes === 'number' && homeReq.bytes > 0, 'the request log carries the bytes written');
  assert(homeReq.state?.n === 3, 'the request log carries the serialized state graph');
  assert(!JSON.stringify(snap).includes(SECRET), 'the panel snapshot never exposes environment values');

  // --- HMR: named devtools events do not eat the plain rebuild message --
  const stream = await openStream(base);
  try {
    // Drain the snapshot frame first: it is a NAMED event.
    const first = await stream.next();
    assert(first?.event === 'devtools', 'the first frame on the channel is a named devtools event');
    const editedHome = "<script>\n  let n = $state(3);\n</script>\n<h1>devtools home edited {n()}</h1>\n";
    fs.writeFileSync(path.join(app, 'src', 'pages', 'index.rose'), editedHome);
    let plain: Frame | null = null;
    let sawDevtoolsBuild = false;
    for (let i = 0; i < 20 && !plain; i++) {
      const frame = await stream.next(20_000);
      if (!frame) break;
      if (frame.event === 'devtools') {
        const msg = JSON.parse(frame.data);
        if (msg.type === 'build') sawDevtoolsBuild = true;
        continue;
      }
      plain = frame;
    }
    assert(plain?.event === 'message' && plain.data === 'rebuild', 'the plain HMR rebuild message still arrives beside devtools events');
    assert(sawDevtoolsBuild, 'the panel received its own build event on the same channel');
    const edited = await (await fetch(base + '/')).text();
    assert(edited.includes('devtools home edited'), 'the rebuilt document serves the edit');
  } finally {
    stream.close();
  }

  const after = await snapshotOf(base);
  assert(after.builds[0].ok === true && after.builds[0].ms >= 0, 'the rebuild is recorded as a successful build');
  assert(after.builds[0].files.some((f: string) => f.includes('index.rose')), 'the rebuild names the invalidated source');
  assert(after.hmr[0].kind === 'rebuild' && after.hmr[0].files.some((f: string) => f.includes('index.rose')), 'the HMR log carries the rebuild event');
  assert(after.requests[0].url === '/', 'the newest request leads the request log');

  // --- production: no panel, no loader, no channel ----------------------
  const built = spawnServer(app, ['build'], {});
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('build timed out')), 180_000);
    built.proc.once('close', () => { clearTimeout(timer); resolve(); });
  });
  assert(built.proc.exitCode === 0, `the production build succeeds (stderr: ${built.err.slice(-300)})`);
  const prodHtml = fs.readFileSync(path.join(app, 'dist', 'index.html'), 'utf8');
  assert(!prodHtml.includes('rosetack-devtools') && !prodHtml.includes('__rosetack/devtools'), 'a built document carries no devtools loader');
  const serverJs = fs.readFileSync(path.join(app, 'dist', 'server.js'), 'utf8');
  assert(!serverJs.includes('__rosetack/devtools'), 'the production server bundle contains no devtools endpoint');
  const clientJs = fs.readFileSync(path.join(app, 'dist', 'client.js'), 'utf8');
  assert(!clientJs.includes('__rosetack/devtools') && !clientJs.includes('rosetack_devtools'), 'the production client bundle contains no devtools code');

  const previewPort = await waitForPort();
  preview = spawnServer(app, ['preview'], { PORT: String(previewPort) });
  const previewBase = await waitForUrl(preview);
  const prodPanel = await fetch(previewBase + '/__rosetack/devtools');
  const prodPanelBody = await prodPanel.text();
  assert(!(prodPanel.status === 200 && prodPanelBody.includes('RoseTack DevTools')), 'preview does not serve the devtools panel');
  const prodScript = await fetch(previewBase + '/__rosetack/devtools/panel.js');
  const prodScriptBody = await prodScript.text();
  assert(!prodScriptBody.includes('__rosetack_devtools_roseui'), 'preview does not serve the panel script');
  const prodHome = await (await fetch(previewBase + '/')).text();
  assert(!prodHome.includes('rosetack-devtools') && !prodHome.includes('__rosetack_reload'), 'the preview document carries neither the button nor the dev channel');

  console.log(`\n${checks} checks passed`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await stop(dev);
  if (preview) await stop(preview);
  cleanupTmp(tmp, 'devtools temp app');
}
