/**
 * roseui native builds - turn emitted source trees into real artifacts when
 * the local SDK exists. This is intentionally explicit (`--build`): emitting
 * sources must never fail because a machine lacks Xcode, Gradle or DevEco.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { RoseTarget } from './contract.js';
import { browserIifeSource } from './browserIife.js';

export interface BuildResult {
  readonly target: RoseTarget;
  readonly status: 'built' | 'skipped' | 'failed';
  readonly artifact: string;
  readonly detail: string;
}

const has = (cmd: string): boolean => {
  // Windows has no `sh`; `where` is the built-in equivalent of `command -v`.
  // `cmd` is always a hard-coded tool name, so neither form is injectable.
  if (process.platform === 'win32')
    return spawnSync('where', [cmd], { encoding: 'utf8' }).status === 0;
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
};

function run(cmd: string, args: readonly string[], cwd: string, timeout: number): {
  ok: boolean; detail: string;
} {
  const r = spawnSync(cmd, args as string[], { cwd, encoding: 'utf8', timeout });
  if (r.error) return { ok: false, detail: String(r.error.message ?? r.error) };
  if (r.status !== 0) {
    const tail = `${r.stderr ?? ''}${r.stdout ?? ''}`.trim().split('\n').slice(-4).join(' | ');
    return { ok: false, detail: `${cmd} exited ${r.status}: ${tail.slice(0, 300)}` };
  }
  return { ok: true, detail: `${cmd} ${args.join(' ')}` };
}

/** Assemble a real .app from a SwiftPM release binary. */
function bundleMac(dir: string, appName: string): { ok: boolean; detail: string } {
  const bin = path.join(dir, '.build', 'release', 'RoseApp');
  if (!fs.existsSync(bin)) return { ok: false, detail: 'swift release binary missing' };
  const app = path.join(dir, `${appName}.app`);
  const macos = path.join(app, 'Contents', 'MacOS');
  const res = path.join(app, 'Contents', 'Resources');
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(res, { recursive: true });
  fs.copyFileSync(bin, path.join(macos, 'RoseApp'));
  fs.chmodSync(path.join(macos, 'RoseApp'), 0o755);
  const plist = path.join(dir, 'Info.plist');
  if (fs.existsSync(plist)) fs.copyFileSync(plist, path.join(app, 'Contents', 'Info.plist'));
  fs.writeFileSync(path.join(app, 'Contents', 'PkgInfo'), 'APPL????');
  const assets = path.join(dir, 'assets');
  if (fs.existsSync(assets)) {
    for (const name of fs.readdirSync(assets)) {
      if (name.endsWith('.bin')) fs.copyFileSync(path.join(assets, name), path.join(res, name));
    }
  }
  return { ok: true, detail: 'Mach-O executable + Info.plist + adaptive frames' };
}

export function buildTarget(
  target: RoseTarget, out: string, appName: string, timeoutMs = 600_000,
): BuildResult {
  const dir = path.join(out, target);
  if (!fs.existsSync(dir)) return { target, status: 'skipped', artifact: '', detail: 'no emitted tree' };
  switch (target) {
    case 'mac': {
      if (!has('swift')) return { target, status: 'skipped', artifact: '', detail: 'swift not installed' };
      const r = run('swift', ['build', '-c', 'release'], dir, timeoutMs);
      if (!r.ok) return { target, status: 'failed', artifact: '', detail: r.detail };
      const b = bundleMac(dir, appName);
      return b.ok
        ? { target, status: 'built', artifact: path.join(dir, `${appName}.app`), detail: b.detail }
        : { target, status: 'failed', artifact: '', detail: b.detail };
    }
    case 'web': {
      // A web app has no compile step: the emitted tree IS the deliverable.
      const ok = fs.existsSync(path.join(dir, 'index.html'))
        && fs.existsSync(path.join(dir, 'frame.bin.embed.js'));
      return { target, status: ok ? 'built' : 'failed',
        artifact: path.join(dir, 'index.html'),
        detail: ok ? 'static bundle, no build step needed' : 'index.html or embed missing' };
    }
    case 'linux':
    case 'desktop': {
      if (!has('cargo')) return { target, status: 'skipped', artifact: '', detail: 'cargo not installed' };
      const r = run('cargo', ['build', '--release'], dir, timeoutMs);
      return r.ok
        ? { target, status: 'built', artifact: path.join(dir, 'target', 'release'), detail: r.detail }
        : { target, status: 'failed', artifact: '', detail: r.detail };
    }
    case 'win': {
      if (!has('dotnet')) return { target, status: 'skipped', artifact: '', detail: 'dotnet not installed' };
      const r = run('dotnet', ['build', '-c', 'Release'], dir, timeoutMs);
      return r.ok
        ? { target, status: 'built', artifact: path.join(dir, 'bin', 'Release'), detail: r.detail }
        : { target, status: 'failed', artifact: '', detail: r.detail };
    }
    case 'android': {
      const unixWrapper = fs.existsSync(path.join(dir, 'gradlew'));
      const winWrapper = fs.existsSync(path.join(dir, 'gradlew.bat'));
      if (!has('gradle') && !unixWrapper && !winWrapper)
        return { target, status: 'skipped', artifact: '', detail: 'gradle not installed' };
      // `./gradlew` is an extensionless Unix script: Windows cannot spawn it,
      // but the wrapper directory normally ships gradlew.bat beside it.
      const r = process.platform === 'win32' && winWrapper
        ? run('cmd.exe', ['/c', path.join(dir, 'gradlew.bat'), 'assembleDebug'], dir, timeoutMs)
        : run(unixWrapper ? './gradlew' : 'gradle', ['assembleDebug'], dir, timeoutMs);
      return r.ok
        ? { target, status: 'built', artifact: path.join(dir, 'app', 'build', 'outputs', 'apk', 'debug'), detail: r.detail }
        : { target, status: 'failed', artifact: '', detail: r.detail };
    }
    default:
      return { target, status: 'skipped', artifact: '',
        detail: 'no local SDK for this target; CI workflow is the build path' };
  }
}

/** Bundle the engine as an IIFE string for JS-capable embedders (JSC in a
 *  Swift shell, mini-program runtimes). Empty string on any failure. */
export async function bundleEngineIife(): Promise<string> {
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const { build } = require('esbuild') as typeof import('esbuild');
    const result = build({
      stdin: {
        contents: browserIifeSource(),
        resolveDir: path.dirname(fileURLToPath(import.meta.url)),
        sourcefile: 'roseui-engine-iife.ts',
        loader: 'ts',
      },
      bundle: true,
      platform: 'neutral',
      format: 'iife',
      target: 'es2021',
      // NOT minified: the minifier re-evaluates `typeof globalThis.TextEncoder`
      // and drops the Encoding-API polyfill that JavaScriptCore needs.
      minify: false,
      write: false,
      logLevel: 'silent',
      sourcemap: false,
    });
    const outFiles = (result instanceof Promise ? await result : result).outputFiles;
    const out = outFiles?.[0]?.text ?? '';
    if (out.length === 0) throw new Error('esbuild produced an empty engine bundle');
    return out;
  } catch (error) {
    console.error('roseui: engine IIFE bundle failed, shells fall back to scaled frames -',
      error instanceof Error ? error.message : error);
    return '';
  }
}
