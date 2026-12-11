/**
 * test-plugin-caps.ts - the plugin capability model.
 *
 * A plugin is least-privilege by default: it declares capabilities in
 * rosetack.config.js and the framework only hands it the matching APIs.
 * This suite covers:
 *
 *   1. the defaults: no declaration means no capabilities, and the context
 *      exposes nothing (fs needs fs:read/fs:write, fetch needs net);
 *   2. every capability: allowed when declared, refused with a clear error
 *      when not (the error names the plugin, the missing capability and the
 *      declaration that fixes it);
 *   3. every hook -> capability mapping, including the development-mode hint;
 *   4. legacy plugins (no capabilities field) failing loudly, from both
 *      assertPluginCapabilities and a real loadConfig of rosetack.config.js;
 *   5. a real transform hook still working through compileComponent, with the
 *      capability-scoped context passed as its third argument;
 *   6. a real build calling onBuild with the context (hooks:build + fs:write).
 *
 * Run: npx tsx tests/test-plugin-caps.ts   (from the repo root)
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject, compileComponent, loadConfig, RoseError } from '../src/compiler/index.ts';
import {
  PLUGIN_CAPABILITIES,
  PluginCapabilityError,
  assertPluginCapabilities,
  createPluginContext,
  declaredCapabilities,
} from '../src/cli/plugin-caps.ts';
import type { PluginCapability, PluginMode } from '../src/cli/plugin-caps.ts';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const assert = (cond: boolean, msg: string): void => {
  checks++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

/** Assert fn throws a PluginCapabilityError matching every pattern. */
function expectCapsError(fn: () => unknown, patterns: RegExp[], label: string): PluginCapabilityError {
  try {
    fn();
  } catch (err) {
    assert(err instanceof PluginCapabilityError, `${label}: fails with a PluginCapabilityError`);
    const caps = err as PluginCapabilityError;
    for (const pattern of patterns) assert(pattern.test(caps.message), `${label}: message matches ${pattern} (${caps.message})`);
    return caps;
  }
  assert(false, `${label}: expected a capability error`);
  throw new Error('unreachable');
}

const scratch = mkdtempSync(join(tmpdir(), 'rosetack-plugin-caps-'));
try {
  // --------------------------------------------------------------- defaults
  {
    const bare = createPluginContext({ name: 'bare' });
    assert(bare.capabilities.length === 0, 'a plugin with no declaration gets no capabilities');
    assert(Object.isFrozen(bare.capabilities), 'the granted capability list is frozen');
    expectCapsError(() => bare.fs.readFileSync('x', 'utf8'), [/"fs:read"/, /plugin "bare"/], 'fs reads need fs:read');
    expectCapsError(() => bare.fs.writeFileSync(join(scratch, 'x'), 'x'), [/"fs:write"/], 'fs writes need fs:write');
    expectCapsError(() => bare.fetch, [/"net"/, /fetch\(\)/], 'fetch needs net');
    expectCapsError(() => (bare as unknown as Record<string, unknown>).net, [/has no plugin API named "net"/], 'unknown context APIs are refused by name');
    assert(declaredCapabilities({ name: 'bare' }).length === 0, 'no capabilities field reads as an empty declaration');
  }

  // ------------------------------------------------------------------- fs:read
  {
    const file = join(scratch, 'read-me.txt');
    writeFileSync(file, 'read me');
    const ctx = createPluginContext({ name: 'reader', capabilities: ['fs:read'] });
    assert(ctx.fs.readFileSync(file, 'utf8') === 'read me', 'fs:read allows readFileSync');
    assert(ctx.fs.existsSync(file), 'fs:read allows existsSync');
    expectCapsError(() => ctx.fs.writeFileSync(file, 'no'), [/"fs:write"/, /fs\.writeFileSync/], 'fs:read does not allow writes');
    const asyncRead = await ctx.fs.promises.readFile(file, 'utf8');
    assert(asyncRead === 'read me', 'fs:read allows fs.promises.readFile');
    expectCapsError(() => ctx.fs.promises.writeFile(file, 'no'), [/"fs:write"/, /fs\.promises\.writeFile/], 'fs:read does not allow fs.promises writes');
  }

  // ------------------------------------------------------------------ fs:write
  {
    const file = join(scratch, 'written.txt');
    const ctx = createPluginContext({ name: 'writer', capabilities: ['fs:write'] });
    ctx.fs.writeFileSync(file, 'written');
    assert(readFileSync(file, 'utf8') === 'written', 'fs:write allows writeFileSync');
    ctx.fs.mkdirSync(join(scratch, 'made'), { recursive: true });
    assert(readFileSync(file, 'utf8') === 'written', 'fs:write allows mkdirSync');
    expectCapsError(() => ctx.fs.readFileSync(file, 'utf8'), [/"fs:read"/, /fs\.readFileSync/], 'fs:write does not allow reads');
    expectCapsError(() => ctx.fs.readdirSync(scratch), [/"fs:read"/], 'fs:write does not allow directory reads');
  }

  // ---------------------------------------------------------------------- net
  {
    const ctx = createPluginContext({ name: 'online', capabilities: ['net'] });
    assert(ctx.fetch === globalThis.fetch, 'net exposes the platform fetch');
    const text = await (await ctx.fetch('data:text/plain,hello')).text();
    assert(text === 'hello', 'the exposed fetch actually works');
  }

  // ----------------------------------------------- hook -> capability mapping
  {
    const hooks: Array<[string, PluginCapability]> = [
      ['transform', 'compiler:transform'],
      ['onBuild', 'hooks:build'],
      ['onServe', 'hooks:serve'],
      ['onShutdown', 'hooks:serve'],
      ['onRequest', 'hooks:request'],
      ['onResponse', 'hooks:request'],
    ];
    for (const [hook, capability] of hooks) {
      const plugin: Record<string, unknown> = { name: `hook-${hook}`, [hook]: () => undefined };
      const err = expectCapsError(
        () => assertPluginCapabilities(plugin as never),
        [new RegExp(`plugin "hook-${hook}" defines ${hook}\\(\\)`), new RegExp(`"${capability}"`), new RegExp(`capabilities: \\['${capability}'\\]`)],
        `${hook} requires ${capability}`,
      );
      assert(err.capability === capability, `${hook}: the error carries the missing capability`);
      const granted = assertPluginCapabilities({ name: `hook-${hook}`, capabilities: [capability], [hook]: () => undefined } as never);
      assert(granted.includes(capability), `${hook} is allowed once ${capability} is declared`);
    }
  }

  // -------------------------------------------------------------- bad declarations
  {
    expectCapsError(
      () => assertPluginCapabilities({ name: 'typo', capabilities: ['read'] as unknown as PluginCapability[] }),
      [/unknown capability "read"/, new RegExp(PLUGIN_CAPABILITIES.join(', ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
      'an unknown capability names the known set',
    );
    expectCapsError(
      () => assertPluginCapabilities({ name: 'bad-shape', capabilities: 'fs:read' as unknown as PluginCapability[] }),
      [/capabilities field that is not an array/, /capabilities: \['compiler:transform'\]/],
      'a non-array capabilities field is refused with the expected shape',
    );
  }

  // ------------------------------------------------ legacy plugins (no field)
  {
    const err = expectCapsError(
      () => assertPluginCapabilities({ name: 'legacy', onResponse: () => undefined }),
      [/plugin "legacy" defines onResponse\(\)/, /"hooks:request"/, /Plugins start with no capabilities/, /capabilities: \['hooks:request'\]/],
      'a legacy plugin without a capabilities field gets a clear error',
    );
    assert(!err.message.includes('development hint'), 'production mode keeps the error strict (no development hint)');
    try {
      assertPluginCapabilities({ name: 'legacy-dev', transform: () => '' }, { mode: 'development' });
      assert(false, 'development mode still refuses an undeclared hook');
    } catch (devErr) {
      assert(devErr instanceof PluginCapabilityError, 'development mode still fails with a capability error');
      assert((devErr as Error).message.includes('development hint'), 'development mode adds the friendlier hint');
    }
  }

  // ------------------------------------------- loadConfig reads rosetack.config.js
  {
    const project = join(scratch, 'config-project');
    mkdirSync(join(project, 'src', 'pages'), { recursive: true });
    writeFileSync(join(project, 'package.json'), '{"type":"module"}\n');
    const config = (plugins: string): void => writeFileSync(join(project, 'rosetack.config.js'), `export default ${plugins};\n`);

    config(`[{ name: 'legacy-config', transform(code) { return code; } }]`);
    let loadErr: unknown;
    try { await loadConfig(project); } catch (err) { loadErr = err; }
    assert(loadErr instanceof PluginCapabilityError, 'loadConfig refuses a legacy plugin');
    assert(/plugin "legacy-config" defines transform\(\)/.test((loadErr as Error).message), 'the loadConfig error names the plugin and the hook');
    assert(/"compiler:transform"/.test((loadErr as Error).message), 'the loadConfig error names the missing capability');

    let devLoadErr: unknown;
    try { await loadConfig(project, 'development'); } catch (err) { devLoadErr = err; }
    assert((devLoadErr as Error).message.includes('development hint'), 'loadConfig in development mode adds the hint');

    config(`[{ name: 'fine', capabilities: ['compiler:transform'], transform(code) { return code; } }]`);
    const loaded = await loadConfig(project);
    assert(loaded.plugins.length === 1 && loaded.plugins[0].capabilities?.[0] === 'compiler:transform', 'loadConfig accepts a plugin that declares what it uses');
  }

  // --------------------------------------------- transform: allowed and refused
  {
    const rose = join(scratch, 'plugin.rose');
    writeFileSync(rose, '<script>\nlet n = $state(1);\n</script>\n<p>TOKEN {n()}</p>\n');

    let seen: { name: string; capabilities: readonly string[] } | null = null;
    const compiled = await compileComponent(rose, '', 'test', false, [{
      name: 'replacer',
      capabilities: ['compiler:transform'],
      transform(code: string, _file: string, ctx) {
        seen = { name: ctx.name, capabilities: ctx.capabilities };
        return code.replaceAll('TOKEN', 'REPLACED');
      },
    }]);
    assert(compiled.ssr.includes('REPLACED'), 'a declared transform still rewrites the source');
    assert(seen !== null && (seen as { name: string }).name === 'replacer', 'the transform receives the plugin context as its third argument');
    assert((seen as unknown as { capabilities: readonly string[] }).capabilities[0] === 'compiler:transform', 'the transform context carries the granted capabilities');

    let refused: unknown;
    try {
      await compileComponent(rose, '', 'test', false, [{ name: 'legacy-transform', transform: (code: string) => code }]);
    } catch (err) { refused = err; }
    assert(refused instanceof Error && /plugin "legacy-transform" defines transform\(\)/.test(refused.message), 'compileComponent refuses an undeclared transform');
    assert(refused instanceof Error && /"compiler:transform"/.test(refused.message), 'the compile error names the missing capability');
  }

  // ------------------------------------------------- onBuild in a real build
  {
    const project = join(scratch, 'build-project');
    mkdirSync(join(project, 'src', 'pages'), { recursive: true });
    writeFileSync(join(project, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(project, 'src', 'pages', 'index.rose'), '<p>built</p>\n');
    const marker = join(project, 'on-build.txt');
    writeFileSync(join(project, 'rosetack.config.js'), `
export default [{
  name: 'builder',
  capabilities: ['hooks:build', 'fs:write'],
  onBuild(info, ctx) {
    ctx.fs.writeFileSync(${JSON.stringify(marker)}, info.mode + ':' + (info.root.length > 0) + ':' + ctx.capabilities.join(','));
  },
}];
`);
    const result = await buildProject(project, join(project, 'dist'), { cache: false, quiet: true, mode: 'development' as PluginMode });
    assert(result.routes.some((r) => r.pattern === '/'), 'the build with an onBuild plugin still produces its route');
    assert(readFileSync(marker, 'utf8') === 'development:true:hooks:build,fs:write', 'onBuild runs once with the build info and its capability context');
  }

  // ------------------------------------- an undeclared plugin fails the build cleanly
  {
    const project = join(scratch, 'legacy-build');
    mkdirSync(join(project, 'src', 'pages'), { recursive: true });
    writeFileSync(join(project, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(project, 'src', 'pages', 'index.rose'), '<p>legacy</p>\n');
    writeFileSync(join(project, 'rosetack.config.js'), `export default [{ name: 'legacy-build', transform(code) { return code; } }];\n`);
    let err: unknown;
    try { await buildProject(project, join(project, 'dist'), { cache: false, quiet: true }); } catch (e) { err = e; }
    assert(err instanceof RoseError, 'a legacy plugin fails the build as a RoseError (the clean CLI envelope)');
    assert((err as RoseError).code === 'E-PLUGIN', 'the legacy build failure carries E-PLUGIN');
    assert(/plugin "legacy-build" defines transform\(\)/.test((err as Error).message), 'the build failure names the plugin and the hook');
    assert(/docs\/plugin-capabilities\.md/.test((err as RoseError).hint ?? ''), 'the build failure points at the capability docs');
  }

  // ---------------------------------- hooks:request inside the generated server
  {
    const project = join(scratch, 'hook-project');
    mkdirSync(join(project, 'src', 'pages'), { recursive: true });
    writeFileSync(join(project, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(project, 'src', 'pages', 'index.rose'), '<p>hooked</p>\n');
    writeFileSync(join(project, 'rosetack.config.js'), `
export default [{
  name: 'tagger',
  capabilities: ['hooks:request'],
  onResponse(ctx, res, pluginCtx) {
    const headers = new Headers(res.headers);
    headers.set('x-plugin-caps', pluginCtx.name + ':' + pluginCtx.capabilities.join(','));
    return new Response(res.body, { status: res.status, headers });
  },
}];
`);
    const out = join(project, 'dist');
    await buildProject(project, out, { cache: false, quiet: true });
    const serverMod = await import(pathToFileURL(join(out, 'server.js')).href + `?t=${Date.now()}`) as {
      runRequestHooks(ctx: unknown): Promise<unknown>;
      runResponseHooks(ctx: unknown, res: Response): Promise<Response>;
    };
    const ctx = { request: new Request('http://localhost/'), url: new URL('http://localhost/'), method: 'GET', pathname: '/', state: {} };
    assert((await serverMod.runRequestHooks(ctx)) === null, 'a hooks:request plugin without onRequest returns null from the request runner');
    const tagged = await serverMod.runResponseHooks(ctx, new Response('ok'));
    assert(tagged.headers.get('x-plugin-caps') === 'tagger:hooks:request', 'the bundled server runs onResponse with its capability context');
  }

  console.log(`\nplugin-caps: ${checks} checks passed`);
} finally {
  cleanupTmp(scratch, 'plugin-caps');
}
