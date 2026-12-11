/**
 * Partial prerendering (PPR) serving helpers, shared by the preview server,
 * the Node prod server and the edge adapter.
 *
 * The build bakes a ppr page's STATIC SHELL to `dist/<route>/index.html` with
 * every dynamic hole left as a ⟦ppr⟧ comment placeholder, and writes the
 * sibling `<file>.ppr.json` manifest naming the hole count (and the route
 * pattern, so a param route's shells are only filled for paths that match).
 * At request time the shell bytes are written as-is and the holes render per
 * request; `pprFillRun` in the runtime decides what a hole is (see docs/ppr.md).
 *
 * The manifest is the safety boundary: a document without one is never treated
 * as a fillable shell, and a shell whose placeholder count disagrees with the
 * manifest is refused (a stale build) rather than half-filled.
 */
import * as fs from 'fs';
import * as path from 'path';

export const PPR_PLACEHOLDER = '<!--\u27e6ppr\u27e7-->';

export interface PprShell {
  file: string;
  html: string;
  /** the static text around the holes: segments[0] + hole0 + segments[1] + ... */
  segments: string[];
  holes: number;
}

/** Does this server bundle declare the pathname as a ppr route? */
export function isPprPath(mod: any, pathname: string): boolean {
  const routes = ((mod && mod.pprRoutes) || []) as string[];
  if (!routes.length) return false;
  if (routes.includes(pathname)) return true;
  const match = mod.matchRoute;
  return typeof match === 'function'
    && routes.some((p) => (p.includes(':') || p.includes('*')) && match(p, pathname));
}

/** The canonical baked document for a pathname. */
export function pprShellPath(dir: string, pathname: string): string {
  const p = pathname.replace(/\/+$/, '') || '/';
  return p === '/' ? path.join(dir, 'index.html') : path.join(dir, p.slice(1), 'index.html');
}

/** Split a shell document into static segments (holes count = segments - 1). */
export function splitPprShell(html: string): string[] {
  return html.split(PPR_PLACEHOLDER);
}

/**
 * Read the baked shell, or null when the pathname is not a fillable ppr page:
 * not a ppr route, no manifest (an ordinary baked document), a pattern that
 * does not match, or a hole count that disagrees with the shell on disk.
 */
export function readPprShell(dir: string, pathname: string, mod: any): PprShell | null {
  if (!isPprPath(mod, pathname)) return null;
  const file = pprShellPath(dir, pathname);
  let manifest: { ppr?: unknown; holes?: unknown; pattern?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(file + '.ppr.json', 'utf-8'));
  } catch {
    return null;
  }
  return pprShellFrom(manifest, file, pathname, mod);
}

/** Build a shell from its manifest and html (the edge adapter's preloaded map uses this). */
export function pprShellFrom(
  manifest: { ppr?: unknown; holes?: unknown; pattern?: unknown },
  file: string,
  pathname: string,
  mod: any,
  html?: string,
): PprShell | null {
  if (manifest.ppr !== 1 || typeof manifest.holes !== 'number' || manifest.holes < 0) return null;
  if (typeof manifest.pattern === 'string' && typeof mod.matchRoute === 'function'
    && !mod.matchRoute(manifest.pattern, pathname)) {
    return null;
  }
  let doc = html;
  if (doc === undefined) {
    try { doc = fs.readFileSync(file, 'utf-8'); } catch { return null; }
  }
  const segments = splitPprShell(doc);
  if (segments.length - 1 !== manifest.holes) return null;
  return { file, html: doc, segments, holes: manifest.holes };
}

/** The state script's request-time value replaces the shell's build-time one. */
export function pprStateTail(tail: string, state: string): string {
  if (!state || !tail.includes('id="__rosetack_state"')) return tail;
  const safe = state.replace(/</g, '\\u003c');
  return tail.replace(
    /(<script type="application\/json" id="__rosetack_state">)[\s\S]*?(<\/script>)/,
    (_m, open: string, close: string) => open + safe + close,
  );
}

export interface PprStreamResult {
  /** whether the response body was started (the caller can no longer send a status) */
  wrote: boolean;
  ok: boolean;
  /** the pathname is not a fillable shell: the caller must full-render */
  missing: boolean;
}

/**
 * Serve a baked ppr shell in place: the first static segment flushes at once,
 * then each hole's html streams in between the shell's static segments as the
 * fill renders it. The request's state replaces the shell's build-time state
 * script in the tail.
 *
 * The static bytes are the build's, never a re-render: a second request only
 * pays for the holes. A fill whose hole count disagrees with the manifest (a
 * server bundle newer than the dist document) still closes the document cleanly
 * and reports in-band; it never emits a half-written page.
 */
export async function streamPprShell(
  mod: any,
  pathname: string,
  shell: PprShell,
  write: (chunk: string) => void,
  onError?: (err: unknown) => void,
): Promise<PprStreamResult> {
  let k = 0;
  let wrote = false;
  const put = (chunk: string) => {
    if (!chunk) return;
    wrote = true;
    write(chunk);
  };
  put(shell.segments[0] ?? '');
  try {
    const page = await mod.renderPprFill(pathname, (html: string) => {
      if (k >= shell.holes) return; // drift: an extra hole has no placeholder
      put(html);
      k++;
      // The tail segment waits for the state script replacement below.
      if (k < shell.holes) put(shell.segments[k] ?? '');
    });
    const state = page && page.state ? String(page.state) : '';
    // Drift (fewer holes rendered than the shell has): fill the remainder with
    // its static segments so the document stays balanced, and flag it.
    if (k < shell.holes) {
      for (; k < shell.holes; k++) {
        if (k === 0) put(shell.segments[0] ?? '');
        put(shell.segments[k + 1] ?? '');
      }
      put('<script>document.documentElement.dataset.renderError=\'1\';</script>');
    }
    const tail = pprStateTail(shell.segments[shell.holes] ?? '', state);
    put(tail);
    if (Number(page && page.status) >= 400) {
      put('<script>document.documentElement.dataset.renderError=\'1\';</script>');
      return { wrote: true, ok: false, missing: false };
    }
    return { wrote: true, ok: true, missing: false };
  } catch (err) {
    try { onError?.(err); } catch { /* a reporter never masks the failure */ }
    // The static shell already went out: finish every remaining segment so the
    // document stays well-formed, and say so in-band.
    for (; k < shell.holes; k++) {
      if (k === 0) put(shell.segments[0] ?? '');
      put(shell.segments[k + 1] ?? '');
    }
    if (shell.holes === 0) put(shell.segments[0] ?? '');
    put('<script>document.documentElement.dataset.renderError=\'1\';</script>');
    return { wrote: true, ok: false, missing: false };
  }
}