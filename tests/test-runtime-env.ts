/**
 * test-runtime-env.ts - runtime detection, capability probing and the preset
 * contract, without installing Bun or Deno.
 *
 * The real process is always Node here, so every runtime is simulated by
 * injecting process.versions-shaped objects and globals. The suite covers:
 *
 *   1. detection precedence (Bun's marker wins over the Node version it
 *      emulates), version reporting and the globals fallback;
 *   2. the capability table each runtime promises, overrides, and the
 *      intersection a preset relies on;
 *   3. preset resolution from --preset / rosetack.config.js: auto, matching,
 *      mismatch, and a loud refusal of a typo;
 *   4. the degradation/error messages: a missing capability names the runtime
 *      and the hint, and the SQLite message points at the memory driver;
 *   5. the generated Deno wrapper (Deno.serve + the edge handler + a path
 *      traversal guard);
 *   6. a conditional smoke: if bun/deno is installed, the module must detect
 *      that runtime when executed by it.
 *
 * Run: npx tsx tests/test-runtime-env.ts   (from the repo root)
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_NAMES,
  denoServerSource,
  detectRuntime,
  effectiveCapabilities,
  highResNow,
  isRuntimeName,
  probeCapabilities,
  requireCapability,
  resolveRuntimePreset,
  runtimeEnv,
  runtimeLabel,
  runtimeNotice,
  runtimeVersion,
  sqliteUnavailableHint,
} from '../src/runtime-env.ts';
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

const throws = (fn: () => unknown, match: RegExp, msg: string): void => {
  try {
    fn();
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    assert(match.test(text), `${msg} (${text})`);
    return;
  }
  assert(false, `${msg} - nothing was thrown`);
};

// ---------------------------------------------------------------- detection

assert(detectRuntime({ node: '22.5.0' }, {}) === 'node', 'a bare node version detects node');
assert(
  detectRuntime({ node: '22.5.0', bun: '1.2.3' }, {}) === 'bun',
  'Bun wins over the Node version it emulates',
);
assert(
  detectRuntime({ node: '22.5.0', deno: '2.1.0' }, {}) === 'deno',
  'a deno version detects deno',
);
assert(detectRuntime({}, { Deno: {} }) === 'deno', 'the Deno global is the fallback');
assert(detectRuntime({}, { Bun: {} }) === 'bun', 'the Bun global is the fallback');
assert(
  detectRuntime({}, { Bun: {}, Deno: {} }) === 'deno',
  'with no versions marker the globals decide (Deno checked before Bun)',
);
assert(detectRuntime(null, {}) === 'node', 'a null versions object still detects node');
assert(runtimeVersion('bun', { node: '22.5.0', bun: '1.2.3' }) === '1.2.3', 'the Bun version is Bun\'s own');
assert(runtimeVersion('deno', { node: '22.5.0', deno: '2.1.0' }) === '2.1.0', 'the Deno version is Deno\'s own');
assert(runtimeVersion('node', { node: '22.5.0' }) === '22.5.0', 'the Node version is node\'s');
assert(runtimeVersion('node', {}) === '', 'an unknown version is an empty string');
for (const name of RUNTIME_NAMES) assert(isRuntimeName(name), `${name} is a runtime name`);
assert(!isRuntimeName('nope'), 'an unknown name is not a runtime name');
assert(!isRuntimeName(undefined), 'undefined is not a runtime name');

// ------------------------------------------------------------- capabilities

const nodeCaps = RUNTIME_CAPABILITIES.node;
const bunCaps = RUNTIME_CAPABILITIES.bun;
const denoCaps = RUNTIME_CAPABILITIES.deno;
assert(nodeCaps.cluster && nodeCaps.sqlite, 'Node promises the cluster and node:sqlite');
assert(bunCaps.httpServer && bunCaps.fileSystem && bunCaps.buffer, 'Bun promises http, fs and Buffer');
assert(!bunCaps.cluster, 'Bun does not promise node:cluster');
assert(!bunCaps.sqlite, 'Bun does not promise node:sqlite');
assert(!denoCaps.cluster && !denoCaps.recursiveWatch, 'Deno promises neither cluster nor a recursive watch');
assert(denoCaps.serveEntry && bunCaps.serveEntry, 'Bun and Deno offer a native serve entry');
assert(!nodeCaps.serveEntry, 'Node has no native serve entry');

const overridden = probeCapabilities('bun', { sqlite: true });
assert(overridden.sqlite && !overridden.cluster, 'probeCapabilities applies overrides on top of the table');
assert(RUNTIME_CAPABILITIES.bun.sqlite === false, 'probeCapabilities does not mutate the table');

const env = runtimeEnv({ versions: { node: '22.5.0', bun: '1.2.3' }, capabilities: { cluster: true } });
assert(env.runtime === 'bun' && env.version === '1.2.3', 'runtimeEnv bundles the detected runtime and version');
assert(env.capabilities.cluster === true && env.capabilities.sqlite === false, 'runtimeEnv applies capability overrides');
assert(runtimeLabel(env) === 'bun 1.2.3', 'the label is "runtime version"');
assert(runtimeLabel({ runtime: 'deno', version: '', capabilities: denoCaps }) === 'deno', 'an unknown version is omitted from the label');

const nodeActual = RUNTIME_CAPABILITIES.node;
const withBunPreset = effectiveCapabilities(nodeActual, RUNTIME_CAPABILITIES.bun);
assert(withBunPreset.httpServer && withBunPreset.fileSystem, 'a Bun preset keeps the capabilities both provide');
assert(!withBunPreset.cluster && !withBunPreset.sqlite, 'a Bun preset drops the cluster and SQLite on Node');
const copy = effectiveCapabilities(nodeActual);
assert(copy !== nodeActual && copy.cluster === nodeActual.cluster, 'no preset returns an equal copy');

// ----------------------------------------------------------------- presets

const auto = resolveRuntimePreset(undefined, 'node');
assert(auto.preset === 'node' && !auto.configured && !auto.mismatch, 'no preset means the running runtime');
const autoWord = resolveRuntimePreset('auto', 'bun');
assert(autoWord.preset === 'bun' && !autoWord.configured, '"auto" means the running runtime');
const same = resolveRuntimePreset('bun', 'bun');
assert(same.preset === 'bun' && same.configured && !same.mismatch, 'a matching preset is not a mismatch');
const cross = resolveRuntimePreset('deno', 'node');
assert(cross.preset === 'deno' && cross.configured && cross.mismatch, 'a different preset is a mismatch');
throws(
  () => resolveRuntimePreset('nope', 'node'),
  /unknown runtime 'nope'.*node, bun, deno/,
  'an unknown preset is refused with the valid names',
);

assert(runtimeNotice(same, { runtime: 'bun', version: '1.2.3', capabilities: bunCaps }) === null, 'a matching preset has no notice');
const notice = runtimeNotice(cross, { runtime: 'node', version: '22.5.0', capabilities: nodeCaps });
assert(
  notice !== null && notice.includes('node') && notice.includes('deno'),
  'a mismatch notice names both the running runtime and the target',
);

// ------------------------------------------------------- degradation errors

const bunEnv = runtimeEnv({ versions: { bun: '1.2.3' }, globals: {} });
assert(bunEnv.runtime === 'bun', 'the Bun env detects bun');
throws(
  () => requireCapability(bunEnv, 'cluster', 'the cluster', 'run a single process'),
  /cluster is not available on bun - run a single process/,
  'a missing capability names the feature, the runtime and the hint',
);
requireCapability(bunEnv, 'httpServer', 'the HTTP server');
assert(true, 'an available capability passes');

const sqliteBun = sqliteUnavailableHint('bun');
assert(sqliteBun.includes('bun'), 'the SQLite hint names the runtime');
assert(sqliteBun.includes('node:sqlite'), 'the SQLite hint names node:sqlite');
assert(/memory driver/.test(sqliteBun) && sqliteBun.includes('ROSETACK_DB=:memory:'), 'the SQLite hint recommends the memory driver');

// ------------------------------------------------------------------- clock

const t1 = highResNow();
const t2 = highResNow();
assert(typeof t1 === 'bigint' && t2 >= t1, 'highResNow is a non-decreasing bigint');

// ----------------------------------------------------------- Deno wrapper

const denoSource = denoServerSource({ port: 4321, hostname: '0.0.0.0' });
assert(denoSource.includes('Deno.serve('), 'the Deno wrapper serves through Deno.serve');
assert(denoSource.includes("from 'rosetack/edge'"), 'the Deno wrapper reuses the public edge entry');
assert(denoSource.includes('|| 4321') && denoSource.includes("'0.0.0.0'"), 'the Deno wrapper embeds the port and host defaults');
assert(denoSource.includes('startsWith(base)'), 'the Deno wrapper guards static paths against traversal');
assert(denoSource.includes('catch { return null; }'), 'the Deno wrapper refuses a malformed percent-encoded path instead of throwing');
assert(denoSource.includes("'.html': 'text/html"), 'the Deno wrapper maps HTML content types');
assert(denoSource.includes('await createEdgeHandler(root)'), 'the wrapper points the edge handler at its own dist');
{
  // The wrapper is JavaScript the CLI writes; a syntax error would only show
  // up on a machine with Deno, so parse it here with Node.
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-deno-wrapper-'));
  try {
    const file = join(dir, 'deno-serve.mjs');
    writeFileSync(file, denoSource);
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf-8' });
    assert(check.status === 0, `the generated Deno wrapper parses as ES module JavaScript (${(check.stderr || '').trim().slice(0, 200)})`);
  } finally {
    cleanupTmp(dir);
  }
}

// ------------------------------------------------------------ config wire

{
  const dir = mkdtempSync(join(tmpdir(), 'rosetack-runtime-config-'));
  try {
    writeFileSync(join(dir, 'rosetack.config.js'), "export const runtime = 'bun';\n");
    const { loadConfig } = await import('../src/compiler/index.ts');
    const config = await loadConfig(dir);
    assert(config.runtime === 'bun', 'rosetack.config.js `runtime` reaches the resolved config');
  } finally {
    cleanupTmp(dir);
  }
  // A separate directory: loadConfig imports with a `?t=` cache-buster built
  // from Date.now(), and two imports inside one millisecond share the cache.
  const badDir = mkdtempSync(join(tmpdir(), 'rosetack-runtime-config-bad-'));
  try {
    writeFileSync(join(badDir, 'rosetack.config.js'), "export const runtime = 'nope';\n");
    const { loadConfig } = await import('../src/compiler/index.ts');
    const invalid = await loadConfig(badDir);
    throws(
      () => resolveRuntimePreset(invalid.runtime, 'node'),
      /unknown runtime 'nope'/,
      'an invalid configured runtime is refused by the preset resolver',
    );
  } finally {
    cleanupTmp(badDir);
  }
}

// ------------------------------------------------------- conditional smoke

/**
 * If the runtime is installed, execute this module under it and demand that
 * it detects itself. Nothing is required to be installed: the check is
 * skipped silently otherwise.
 */
function smoke(runtime: 'bun' | 'deno'): void {
  const probe = spawnSync(runtime, ['--version'], { encoding: 'utf-8' });
  if (probe.status !== 0) {
    console.log(`skip - ${runtime} is not installed`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), `rosetack-runtime-${runtime}-`));
  try {
    const entry = pathToFileURL(join(process.cwd(), 'src', 'runtime-env.ts')).href;
    const file = join(dir, 'smoke.ts');
    writeFileSync(file, `import { detectRuntime, runtimeEnv } from '${entry}';\nconsole.log(detectRuntime());\nconsole.log(runtimeEnv().runtime);\n`);
    const run = runtime === 'bun'
      ? spawnSync('bun', [file], { encoding: 'utf-8' })
      : spawnSync('deno', ['run', '--allow-read', file], { encoding: 'utf-8' });
    assert(run.status === 0, `${runtime} runs the detection smoke (${(run.stderr || '').trim().slice(0, 200)})`);
    const lines = (run.stdout || '').trim().split(/\r?\n/);
    assert(lines[0] === runtime && lines[1] === runtime, `${runtime} detects itself (${lines.join(', ')})`);
  } finally {
    cleanupTmp(dir);
  }
}
smoke('bun');
smoke('deno');

console.log(`\n${checks} checks passed`);
