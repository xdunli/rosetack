/**
 * DevTools - the development panel served by `rosetack dev`.
 *
 * It is dev-only by construction: `src/cli/index.ts` creates one only inside
 * dev(), only when the server binds a loopback address, and the endpoints are
 * answered before the app router. A production build never imports this
 * module's output into the app bundle, and `preview`/`serve` never serve it.
 *
 * Zero external dependencies: the panel is one plain HTML document plus one
 * plain JS file, both generated here. Live data rides the dev server's existing
 * SSE channel (`/__rosetack_reload`) as NAMED `devtools` events, which the HMR
 * bridge's `onmessage` never sees - the app keeps receiving exactly its plain
 * `css` / `rebuild` messages. No polling is added.
 */
import fs from 'node:fs';

export interface DevtoolsRequestRecord {
  at: number;
  method: string;
  url: string;
  status: number;
  ms: number;
  bytes: number;
  cache: string;
  streamed: boolean;
  streamCapable: boolean;
  contentType: string;
  state?: unknown;
}

export interface DevtoolsBuildRecord {
  at: number;
  ms: number;
  ok: boolean;
  error?: string;
  files: string[];
  warnings: string[];
  cache?: { hits: number; misses: number; writes: number };
}

export interface DevtoolsHmrRecord {
  at: number;
  kind: string;
  files: string[];
  ms?: number;
}

export interface DevtoolsRoute {
  pattern: string;
  file: string;
  api: boolean;
  zeroJs: boolean;
  buffered: boolean;
  stream: boolean;
  shellOff: boolean;
  params: string[];
  jsBytes: number;
  mode: string;
}

export interface DevtoolsJobRecord {
  id: string;
  name: string;
  status: 'queued' | 'running' | 'succeeded' | 'dead';
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  runAt: number;
  startedAt?: number;
  finishedAt?: number;
  lastError?: string;
}

export interface DevtoolsCronRecord {
  expression: string;
  nextRun: number;
  lastRun?: number;
  lastStatus?: string;
  lastError?: string;
  runs: number;
  errors: number;
}

/** The queue's read-only view for the panel (the same shape `/__rosetack/jobs` serves). */
export interface DevtoolsJobsSnapshot {
  worker: string;
  draining: boolean;
  config: { driver: 'sqlite' | 'memory'; concurrency: number; pollMs: number; timeout: number };
  stats: {
    queued: number;
    running: number;
    succeeded: number;
    dead: number;
    total: number;
    oldestQueuedMs: number | null;
  };
  recent: DevtoolsJobRecord[];
  crons: DevtoolsCronRecord[];
}

export interface DevtoolsSnapshot {
  routes: DevtoolsRoute[];
  requests: DevtoolsRequestRecord[];
  builds: DevtoolsBuildRecord[];
  hmr: DevtoolsHmrRecord[];
  jobs: DevtoolsJobsSnapshot | null;
}

export interface DevtoolsEvent {
  type: 'snapshot' | 'request' | 'build' | 'routes' | 'hmr' | 'jobs';
  data: unknown;
}

export interface DevtoolsOptions {
  /** <project>/.rosetack-build/routes.json, refreshed by every build. */
  routesFile: string;
  /** The loaded dist/server.js, or null before its first load. */
  getServer: () => any;
  /** Push one named devtools event to every open SSE client. */
  send: (event: DevtoolsEvent) => void;
  /** The running job queue's snapshot, or null when jobs are disabled. */
  getJobs?: () => DevtoolsJobsSnapshot | null;
}

const MAX_REQUESTS = 40;
const MAX_BUILDS = 20;
const MAX_HMR = 100;
const MAX_STATE_CHARS = 512 * 1024;

/**
 * Is this a loopback bind? DevTools is only offered when the dev server is
 * reachable from this machine alone - a LAN bind disables it entirely.
 */
export function isLoopbackHost(host: string): boolean {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '' || h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '127.0.0.1' || h.startsWith('127.');
}

/** Is this request's peer loopback? A second gate behind the bind check. */
export function isLoopbackAddress(address: string | undefined): boolean {
  const a = String(address || '').toLowerCase();
  return a === '::1' || a === '127.0.0.1' || a === '::ffff:127.0.0.1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

/**
 * The serialized state a document carries. It is the exact JSON the browser
 * already received (never an env var or a server-side secret): the panel shows
 * it read-only, bounded so a pathological page cannot balloon the dev server.
 */
export function extractSerializedState(html: string): unknown {
  const m = /<script[^>]*\bid="__rosetack_state"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) return undefined;
  const raw = m[1];
  if (raw.length > MAX_STATE_CHARS) return { __truncated: true, bytes: raw.length };
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Query values that name a credential are masked before a URL is recorded. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url, 'http://localhost');
    for (const key of [...u.searchParams.keys()]) {
      if (/token|secret|pass|key|auth|sig|session|cookie/i.test(key)) u.searchParams.set(key, '***');
    }
    return u.pathname + (u.search || '');
  } catch {
    return String(url || '/').split('?')[0];
  }
}

/** A concrete pathname a route pattern matches, for the runtime predicates. */
function samplePath(pattern: string, locale: string): string {
  const out: string[] = [];
  for (const seg of String(pattern || '/').split('/')) {
    if (!seg) continue;
    if (seg.startsWith('**')) { out.push('x', 'y'); continue; }
    if (seg.startsWith('*')) { out.push('x'); continue; }
    if (seg.startsWith(':')) {
      const name = seg.slice(1);
      out.push(name === 'lang' ? locale || 'en' : 'x');
      continue;
    }
    out.push(seg);
  }
  return '/' + out.join('/');
}

export class Devtools {
  private readonly opts: DevtoolsOptions;
  private requests: DevtoolsRequestRecord[] = [];
  private builds: DevtoolsBuildRecord[] = [];
  private hmr: DevtoolsHmrRecord[] = [];
  private currentBuild: { at: number; files: string[]; warnings: string[] } | null = null;

  constructor(opts: DevtoolsOptions) {
    this.opts = opts;
  }

  /** The route table: the build's own report, enriched with the runtime's
   *  routeClass predicates (the same ones the server asks before a render). */
  routes(): DevtoolsRoute[] {
    let report: any = null;
    try {
      report = JSON.parse(fs.readFileSync(this.opts.routesFile, 'utf-8'));
    } catch {
      report = null;
    }
    const rows: any[] = Array.isArray(report?.routes) ? report.routes : [];
    const server = this.opts.getServer();
    const locale = String(server?.defaultLocale || 'en');
    return rows.map((row) => {
      const pattern = String(row?.pattern || '/');
      const api = !!row?.api;
      const sample = samplePath(pattern, locale);
      const ask = (name: string): boolean => {
        try {
          return !api && typeof server?.[name] === 'function' ? !!server[name](sample) : false;
        } catch {
          return false;
        }
      };
      return {
        pattern,
        file: String(row?.file || ''),
        api,
        zeroJs: ask('isNoJs'),
        buffered: ask('isBuffered'),
        stream: ask('canStream'),
        shellOff: ask('shellOff'),
        params: Array.isArray(row?.params) ? row.params.map(String) : [],
        jsBytes: Number(row?.jsBytes) || 0,
        mode: String(row?.mode || ''),
      };
    });
  }

  snapshot(): DevtoolsSnapshot {
    let jobs: DevtoolsJobsSnapshot | null = null;
    try { jobs = this.opts.getJobs?.() ?? null; } catch { jobs = null; }
    return {
      routes: this.routes(),
      requests: this.requests.slice(),
      builds: this.builds.slice(),
      hmr: this.hmr.slice(),
      jobs,
    };
  }

  startBuild(files: string[]): void {
    this.currentBuild = { at: Date.now(), files: files.slice(), warnings: [] };
  }

  addWarning(message: string): void {
    const text = String(message);
    if (!this.currentBuild) return;
    if (this.currentBuild.warnings.includes(text)) return;
    this.currentBuild.warnings.push(text);
  }

  finishBuild(ok: boolean, error?: string, cache?: { hits: number; misses: number; writes: number }): void {
    const current = this.currentBuild;
    this.currentBuild = null;
    const record: DevtoolsBuildRecord = {
      at: current?.at ?? Date.now(),
      ms: Date.now() - (current?.at ?? Date.now()),
      ok,
      files: current?.files ?? [],
      warnings: current?.warnings ?? [],
      ...(error ? { error } : {}),
      ...(cache ? { cache: { hits: cache.hits, misses: cache.misses, writes: cache.writes } } : {}),
    };
    this.builds.unshift(record);
    if (this.builds.length > MAX_BUILDS) this.builds.length = MAX_BUILDS;
    this.opts.send({ type: 'build', data: record });
    // A build can add, remove or reclassify routes: one fresh table.
    this.opts.send({ type: 'routes', data: this.routes() });
  }

  recordHmr(kind: string, files: string[], ms?: number): void {
    const record: DevtoolsHmrRecord = { at: Date.now(), kind, files: files.slice(), ...(ms !== undefined ? { ms } : {}) };
    this.hmr.unshift(record);
    if (this.hmr.length > MAX_HMR) this.hmr.length = MAX_HMR;
    this.opts.send({ type: 'hmr', data: record });
  }

  recordRequest(record: DevtoolsRequestRecord): void {
    this.requests.unshift(record);
    if (this.requests.length > MAX_REQUESTS) this.requests.length = MAX_REQUESTS;
    this.opts.send({ type: 'request', data: record });
  }

  /** Answer the panel endpoints. Returns false when the URL is not ours. */
  handle(req: any, res: any): boolean {
    const url = String(req.url || '');
    if (url !== '/__rosetack/devtools' && !url.startsWith('/__rosetack/devtools/') && !url.startsWith('/__rosetack/devtools?')) return false;
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      res.statusCode = 403;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('DevTools is loopback-only');
      return true;
    }
    const method = String(req.method || 'GET');
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('allow', 'GET, HEAD');
      res.end();
      return true;
    }
    const pathname = url.split('?')[0].replace(/\/+$/, '') || '/';
    res.setHeader('cache-control', 'no-store');
    if (pathname === '/__rosetack/devtools') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(PANEL_HTML);
      return true;
    }
    if (pathname === '/__rosetack/devtools/panel.js') {
      res.setHeader('content-type', 'application/javascript; charset=utf-8');
      res.end(PANEL_JS);
      return true;
    }
    res.statusCode = 404;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('not found');
    return true;
  }
}

/* --------------------------------------------------------------- panel UI */

const PANEL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RoseTack DevTools</title>
<style>html,body{margin:0;padding:16px;background:#111114;color:#d8d8de;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}</style>
</head>
<body>
<div id="rt-devtools"></div>
<script src="/__rosetack/devtools/panel.js"></script>
</body>
</html>`;

const PANEL_JS = `(function () {
  'use strict';
  if (window.__rosetack_devtools_loaded) return;
  window.__rosetack_devtools_loaded = true;

  var root = document.getElementById('rt-devtools');
  var overlay = !root;
  if (!root) {
    root = document.createElement('div');
    root.id = 'rt-devtools-host';
    document.body.appendChild(root);
  }
  root.setAttribute('data-mode', overlay ? 'overlay' : 'page');
  if (overlay) root.style.cssText = 'position:fixed;right:0;bottom:0;z-index:2147483000';
  var shadow = root.attachShadow ? root.attachShadow({ mode: 'open' }) : root;

  shadow.innerHTML = '<style>' +
    ':host{all:initial;display:block;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#d8d8de}' +
    '*{box-sizing:border-box}' +
    '.rt-fab{position:fixed;right:16px;bottom:16px;width:42px;height:42px;border-radius:50%;border:1px solid #3a3a44;background:#1b1b21;color:#eee;font-size:19px;cursor:pointer;box-shadow:0 4px 16px #0008}' +
    '.rt-fab:hover{background:#26262e}' +
    '.rt-panel{background:#141418;border:1px solid #33333d;border-radius:10px;box-shadow:0 12px 40px #000a;display:flex;flex-direction:column;overflow:hidden}' +
    ':host([data-mode="overlay"]) .rt-panel{position:fixed;right:16px;bottom:68px;width:min(720px,calc(100vw - 32px));height:min(72vh,680px)}' +
    ':host([data-mode="page"]) .rt-panel{position:relative;width:100%;height:calc(100vh - 32px)}' +
    ':host([data-mode="page"]) .rt-fab{display:none}' +
    '.rt-head{display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid #2c2c35;background:#191920;flex:0 0 auto}' +
    '.rt-title{font-weight:600;color:#f0c6d8;white-space:nowrap}' +
    '.rt-conn{font-size:11px;padding:1px 7px;border-radius:9px;background:#3a2a2a;color:#ffb4b4}' +
    '.rt-conn.on{background:#22372a;color:#9fe8b0}' +
    '.rt-spacer{flex:1}' +
    '.rt-link{color:#8fb8ff;text-decoration:none;font-size:11px}' +
    '.rt-x{border:0;background:transparent;color:#aaa;font-size:18px;cursor:pointer;line-height:1}' +
    '.rt-body{overflow:auto;padding:8px 12px 16px;flex:1}' +
    '.rt-sec{margin:8px 0;border:1px solid #2a2a33;border-radius:8px;background:#17171c}' +
    '.rt-sec>summary{cursor:pointer;padding:6px 10px;color:#cfcfda;font-weight:600;user-select:none}' +
    '.rt-sec-body,.rt-sec>div{padding:6px 10px 10px}' +
    '.rt-table{width:100%;border-collapse:collapse;font-size:12px}' +
    '.rt-table th{text-align:left;color:#8c8c9a;font-weight:500;padding:3px 6px;border-bottom:1px solid #2c2c35;position:sticky;top:0;background:#17171c}' +
    '.rt-table td{padding:3px 6px;border-bottom:1px solid #22222a;vertical-align:top}' +
    '.rt-mono{font-family:inherit}' +
    '.rt-file{color:#8f8f9c;word-break:break-all}' +
    '.rt-dim{color:#84848f}' +
    '.rt-yes{color:#9fe8b0}.rt-no{color:#8f8f9c}.rt-warn{color:#ffd479}.rt-err{color:#ff9b9b}' +
    '.rt-tag{display:inline-block;padding:0 6px;margin-left:4px;border-radius:8px;background:#2b2b36;color:#b9b9c8;font-size:10px;line-height:16px}' +
    '.rt-empty{color:#777782;padding:4px 0}' +
    '.rt-req{border-bottom:1px solid #22222a;padding:3px 0}' +
    '.rt-req>summary{cursor:pointer;display:flex;gap:8px;align-items:center;flex-wrap:wrap}' +
    '.rt-st{display:inline-block;min-width:32px;text-align:center;border-radius:6px;padding:0 5px;background:#2b2b36}' +
    '.rt-st.ok{background:#22372a;color:#9fe8b0}.rt-st.err{background:#3a2226;color:#ff9b9b}.rt-st.mid{background:#3a3322;color:#ffd479}' +
    '.rt-kv{padding:4px 0 8px 14px}' +
    '.rt-label{color:#8c8c9a;margin:8px 0 2px;font-size:11px;text-transform:uppercase;letter-spacing:.04em}' +
    '.rt-pre{margin:4px 0;padding:8px;background:#0e0e12;border:1px solid #26262e;border-radius:6px;overflow:auto;max-height:320px;white-space:pre-wrap;word-break:break-word;font-size:11px}' +
    '.rt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}' +
    '.rt-btn{background:#26262e;color:#ddd;border:1px solid #3a3a44;border-radius:6px;padding:1px 8px;cursor:pointer;font:inherit;font-size:11px}' +
    '.rt-btn:hover{background:#32323d}' +
    '.rt-chips{display:flex;gap:4px;flex-wrap:wrap}' +
    '.rt-chip{background:#242430;border:1px solid #303040;border-radius:6px;padding:0 6px;font-size:11px;color:#b9b9c8;word-break:break-all}' +
    '.rt-log-row{padding:2px 0;border-bottom:1px solid #22222a;display:flex;gap:8px;flex-wrap:wrap;align-items:center}' +
    '</style>' +
    '<button class="rt-fab" id="rt-toggle" title="RoseTack DevTools">&#127801;</button>' +
    '<div class="rt-panel" id="rt-panel">' +
      '<div class="rt-head">' +
        '<span class="rt-title">&#127801; RoseTack DevTools</span>' +
        '<span class="rt-conn" id="rt-conn">connecting</span>' +
        '<span class="rt-spacer"></span>' +
        '<a class="rt-link" id="rt-open" href="/__rosetack/devtools" target="_blank" rel="noreferrer">standalone</a>' +
        '<button class="rt-x" id="rt-close" title="Close">&#215;</button>' +
      '</div>' +
      '<div class="rt-body">' +
        '<details class="rt-sec" open><summary>Routes <span class="rt-dim" id="rt-routes-n"></span></summary><div id="rt-routes"></div></details>' +
        '<details class="rt-sec"><summary>Requests <span class="rt-dim" id="rt-req-n"></span></summary><div id="rt-req"></div></details>' +
        '<details class="rt-sec" open><summary>State graph</summary><div id="rt-state"></div></details>' +
        '<details class="rt-sec"><summary>RoseUI</summary><div id="rt-roseui"></div></details>' +
        '<details class="rt-sec" open><summary>Build</summary><div id="rt-build"></div></details>' +
        '<details class="rt-sec" open><summary>Jobs <span class="rt-dim" id="rt-jobs-n"></span></summary><div id="rt-jobs"></div></details>' +
        '<details class="rt-sec"><summary>HMR</summary><div id="rt-hmr"></div></details>' +
      '</div>' +
    '</div>';

  function $(id) { return shadow.getElementById(id); }
  function esc(value) {
    return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function json(value) { return esc(JSON.stringify(value, null, 2)); }
  function ms(value) { return (Math.round(Number(value) * 10) / 10) + ' ms'; }
  function kb(value) { return (Math.round(Number(value) / 102.4) / 10) + ' KB'; }
  function time(at) {
    try { return new Date(at).toLocaleTimeString(); } catch (e) { return ''; }
  }
  function chips(list) {
    var out = '';
    for (var i = 0; i < list.length; i++) out += '<span class="rt-chip">' + esc(list[i]) + '</span>';
    return out;
  }

  var state = {
    routes: [], requests: [], builds: [], hmr: [], jobs: null,
    connected: false, open: true, roseui: null, roseuiAt: 0,
  };
  var MAX_REQUESTS = 40;
  var MAX_HMR = 100;

  function setConn(on, label) {
    state.connected = on;
    var el = $('rt-conn');
    if (!el) return;
    el.textContent = label;
    el.className = 'rt-conn' + (on ? ' on' : '');
  }

  function renderRoutes() {
    var count = $('rt-routes-n');
    if (count) count.textContent = state.routes.length ? '(' + state.routes.length + ')' : '';
    var el = $('rt-routes');
    if (!el) return;
    if (!state.routes.length) { el.innerHTML = '<div class="rt-empty">No routes yet - waiting for the first build.</div>'; return; }
    var html = '<table class="rt-table"><thead><tr><th>pattern</th><th>zero-JS</th><th>buffered</th><th>stream</th><th>source</th></tr></thead><tbody>';
    for (var i = 0; i < state.routes.length; i++) {
      var r = state.routes[i];
      html += '<tr><td class="rt-mono">' + esc(r.pattern) + (r.api ? '<span class="rt-tag">api</span>' : '') + '</td>' +
        '<td>' + (r.api ? '-' : r.zeroJs ? '<span class="rt-yes">yes</span>' : '<span class="rt-no">no</span>') + '</td>' +
        '<td>' + (r.api ? '-' : r.buffered ? '<span class="rt-warn">yes</span>' : 'no') + '</td>' +
        '<td>' + (r.api ? '-' : r.stream ? '<span class="rt-yes">yes</span>' : 'no') + '</td>' +
        '<td class="rt-file">' + esc(r.file) + '</td></tr>';
    }
    el.innerHTML = html + '</tbody></table>';
  }

  function statusClass(status) {
    if (status >= 500) return 'err';
    if (status >= 400) return 'mid';
    if (status >= 300) return 'mid';
    return 'ok';
  }

  function renderRequests() {
    var count = $('rt-req-n');
    if (count) count.textContent = state.requests.length ? '(' + state.requests.length + ')' : '';
    var el = $('rt-req');
    if (!el) return;
    if (!state.requests.length) { el.innerHTML = '<div class="rt-empty">No requests yet.</div>'; return; }
    var html = '';
    for (var i = 0; i < state.requests.length; i++) {
      var r = state.requests[i];
      html += '<details class="rt-req"><summary>' +
        '<span class="rt-st ' + statusClass(r.status) + '">' + esc(r.status) + '</span>' +
        '<span class="rt-mono">' + esc(r.method) + ' ' + esc(r.url) + '</span>' +
        '<span class="rt-dim">' + ms(r.ms) + '</span>' +
        (r.cache ? '<span class="rt-tag">' + esc(r.cache) + '</span>' : '') +
        (r.streamed ? '<span class="rt-tag">stream</span>' : '') +
        (r.streamCapable && !r.streamed ? '<span class="rt-tag">stream-capable</span>' : '') +
        '</summary><div class="rt-kv">' +
        '<div class="rt-row"><span class="rt-dim">status</span> ' + esc(r.status) +
        ' <span class="rt-dim">time</span> ' + ms(r.ms) +
        ' <span class="rt-dim">bytes</span> ' + kb(r.bytes) +
        ' <span class="rt-dim">cache</span> ' + esc(r.cache || '-') +
        ' <span class="rt-dim">type</span> ' + esc(r.contentType || '-') + '</div>' +
        (r.state !== undefined ? '<div class="rt-label">serialized state</div><pre class="rt-pre">' + json(r.state) + '</pre>' : '') +
        '</div></details>';
    }
    el.innerHTML = html;
  }

  function liveState() {
    try {
      if (window.__rosetack && typeof window.__rosetack.state === 'function') {
        return { source: 'live page state', value: JSON.parse(window.__rosetack.state()) };
      }
    } catch (e) { /* not resumable here */ }
    for (var i = 0; i < state.requests.length; i++) {
      var r = state.requests[i];
      if (r.state !== undefined) return { source: 'last rendered ' + r.method + ' ' + r.url, value: r.state };
    }
    return null;
  }

  function renderState() {
    var el = $('rt-state');
    if (!el) return;
    var live = liveState();
    if (!live) { el.innerHTML = '<div class="rt-empty">No serialized state yet.</div>'; return; }
    el.innerHTML = '<div class="rt-row"><span class="rt-dim">' + esc(live.source) + '</span>' +
      '<button class="rt-btn" id="rt-state-refresh">refresh</button></div>' +
      '<pre class="rt-pre">' + json(live.value) + '</pre>';
    var button = $('rt-state-refresh');
    if (button) button.onclick = renderState;
  }

  function renderRoseui() {
    var el = $('rt-roseui');
    if (!el) return;
    if (!state.roseui) {
      el.innerHTML = '<div class="rt-empty">No RoseUI activity on this page.</div>';
      return;
    }
    var r = state.roseui;
    el.innerHTML = '<table class="rt-table"><tbody>' +
      '<tr><td>display ops</td><td>' + esc(r.ops) + '</td></tr>' +
      '<tr><td>layout + paint</td><td>' + ms(r.layoutMs) + '</td></tr>' +
      '<tr><td>animating</td><td>' + (r.animating ? '<span class="rt-yes">yes</span>' : 'no') + '</td></tr>' +
      '<tr><td>reported</td><td>' + esc(time(state.roseuiAt)) + '</td></tr>' +
      '</tbody></table>';
  }

  function renderBuild() {
    var el = $('rt-build');
    if (!el) return;
    if (!state.builds.length) { el.innerHTML = '<div class="rt-empty">No build recorded yet.</div>'; return; }
    var b = state.builds[0];
    var html = '<div class="rt-row"><span class="' + (b.ok ? 'rt-yes' : 'rt-no') + '">' + (b.ok ? 'ok' : 'failed') + '</span>' +
      '<b>' + ms(b.ms) + '</b><span class="rt-dim">' + esc(time(b.at)) + '</span></div>';
    if (b.error) html += '<pre class="rt-pre rt-err">' + esc(b.error) + '</pre>';
    if (b.files && b.files.length) html += '<div class="rt-label">invalidated sources</div><div class="rt-chips">' + chips(b.files) + '</div>';
    if (b.warnings && b.warnings.length) html += '<div class="rt-label">warnings</div><pre class="rt-pre">' + esc(b.warnings.join('  |  ')) + '</pre>';
    if (b.cache) html += '<div class="rt-label">compile cache</div><div class="rt-dim">hits ' + esc(b.cache.hits) + ' - misses ' + esc(b.cache.misses) + ' - writes ' + esc(b.cache.writes) + '</div>';
    if (state.builds.length > 1) {
      html += '<div class="rt-label">previous</div>';
      for (var i = 1; i < state.builds.length && i < 8; i++) {
        var p = state.builds[i];
        html += '<div class="rt-log-row"><span class="' + (p.ok ? 'rt-yes' : 'rt-no') + '">' + (p.ok ? 'ok' : 'failed') + '</span><span class="rt-dim">' + esc(time(p.at)) + '</span><span>' + ms(p.ms) + '</span></div>';
      }
    }
    el.innerHTML = html;
  }

  function renderJobs() {
    var count = $('rt-jobs-n');
    var el = $('rt-jobs');
    if (!el) return;
    var j = state.jobs;
    if (!j) {
      if (count) count.textContent = '';
      el.innerHTML = '<div class="rt-empty">No job worker (disabled or not started).</div>';
      return;
    }
    var s = j.stats || {};
    if (count) count.textContent = '[' + esc((s.queued || 0) + (s.running || 0)) + ' pending]';
    var html = '<div class="rt-row"><span class="rt-tag">' + esc(j.config ? j.config.driver : '') + '</span>' +
      '<span class="rt-dim">queued</span> ' + esc(s.queued) +
      ' <span class="rt-dim">running</span> ' + esc(s.running) +
      ' <span class="rt-dim">done</span> ' + esc(s.succeeded) +
      ' <span class="rt-dim">dead</span> ' + (s.dead ? '<span class="rt-err">' + esc(s.dead) + '</span>' : '0') +
      (s.oldestQueuedMs !== null && s.oldestQueuedMs !== undefined ? ' <span class="rt-dim">oldest</span> ' + esc(Math.round(s.oldestQueuedMs / 100) / 10) + 's' : '') +
      (j.draining ? ' <span class="rt-tag">draining</span>' : '') + '</div>';
    var rows = j.recent || [];
    if (rows.length) {
      html += '<table class="rt-table"><thead><tr><th>job</th><th>status</th><th>attempt</th><th>at</th><th>error</th></tr></thead><tbody>';
      for (var i = 0; i < rows.length && i < 20; i++) {
        var r = rows[i];
        var cls = r.status === 'succeeded' ? 'ok' : r.status === 'dead' ? 'err' : r.status === 'running' ? 'mid' : '';
        html += '<tr><td>' + esc(r.name) + '</td>' +
          '<td><span class="rt-st ' + cls + '">' + esc(r.status) + '</span></td>' +
          '<td>' + esc(r.attempts) + '/' + esc(r.maxAttempts) + '</td>' +
          '<td class="rt-dim">' + esc(time(r.finishedAt || r.startedAt || r.createdAt)) + '</td>' +
          '<td class="rt-err">' + esc(r.lastError || '') + '</td></tr>';
      }
      html += '</tbody></table>';
    } else {
      html += '<div class="rt-empty">No jobs yet.</div>';
    }
    var crons = j.crons || [];
    if (crons.length) {
      html += '<div class="rt-label">cron</div><table class="rt-table"><tbody>';
      for (var c = 0; c < crons.length; c++) {
        var k = crons[c];
        html += '<tr><td>' + esc(k.expression) + '</td><td class="rt-dim">next ' + esc(time(k.nextRun)) + '</td>' +
          '<td>' + esc(k.runs) + ' runs' + (k.errors ? ' / <span class="rt-err">' + esc(k.errors) + ' errors</span>' : '') + '</td></tr>';
      }
      html += '</tbody></table>';
    }
    el.innerHTML = html;
  }

  function renderHmr() {
    var el = $('rt-hmr');
    if (!el) return;
    if (!state.hmr.length) { el.innerHTML = '<div class="rt-empty">No HMR events yet.</div>'; return; }
    var html = '';
    for (var i = 0; i < state.hmr.length; i++) {
      var e = state.hmr[i];
      html += '<div class="rt-log-row"><span class="rt-dim">' + esc(time(e.at)) + '</span>' +
        '<span class="rt-tag">' + esc(e.kind) + '</span>' +
        (e.ms !== undefined ? '<span class="rt-dim">' + ms(e.ms) + '</span>' : '') +
        (e.files && e.files.length ? '<span class="rt-file">' + esc(e.files.join(', ')) + '</span>' : '') +
        '</div>';
    }
    el.innerHTML = html;
  }

  function renderAll() {
    renderRoutes();
    renderRequests();
    renderState();
    renderRoseui();
    renderBuild();
    renderJobs();
    renderHmr();
  }

  function apply(msg) {
    if (!msg || !msg.type) return;
    var data = msg.data;
    if (msg.type === 'snapshot') {
      state.routes = (data && data.routes) || [];
      state.requests = (data && data.requests) || [];
      state.builds = (data && data.builds) || [];
      state.hmr = (data && data.hmr) || [];
      state.jobs = (data && data.jobs) || null;
      renderAll();
    } else if (msg.type === 'request') {
      state.requests.unshift(data);
      if (state.requests.length > MAX_REQUESTS) state.requests.length = MAX_REQUESTS;
      renderRequests();
      renderState();
    } else if (msg.type === 'build') {
      state.builds.unshift(data);
      if (state.builds.length > 20) state.builds.length = 20;
      renderBuild();
    } else if (msg.type === 'routes') {
      state.routes = data || [];
      renderRoutes();
    } else if (msg.type === 'hmr') {
      state.hmr.unshift(data);
      if (state.hmr.length > MAX_HMR) state.hmr.length = MAX_HMR;
      renderHmr();
    } else if (msg.type === 'jobs') {
      state.jobs = data || null;
      renderJobs();
    }
  }

  function setOpen(open) {
    state.open = open;
    var panel = $('rt-panel');
    if (panel) panel.style.display = open ? '' : 'none';
  }

  var toggle = $('rt-toggle');
  if (toggle) toggle.onclick = function () { setOpen(!state.open); };
  var close = $('rt-close');
  if (close) close.onclick = function () { setOpen(false); };

  window.__rosetack_devtools_roseui = function (stats) {
    state.roseui = stats;
    state.roseuiAt = Date.now();
    renderRoseui();
  };

  function connect() {
    if (typeof EventSource === 'undefined') { setConn(false, 'no EventSource'); return; }
    var es = new EventSource('/__rosetack_reload');
    es.addEventListener('devtools', function (event) {
      var msg = null;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      apply(msg);
    });
    es.onmessage = function () { /* plain HMR messages are the app's; the server sends its own richer hmr events */ };
    es.onopen = function () { setConn(true, 'live'); };
    es.onerror = function () { setConn(false, 'reconnecting'); };
  }

  renderAll();
  setOpen(overlay ? window.__rosetack_devtools_open === true : true);
  connect();
})();`;
