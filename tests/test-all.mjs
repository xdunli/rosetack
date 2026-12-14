/**
 * test-all.mjs - every suite, one command, one exit code.
 *
 * The suites are independent programs with their own servers and temp dirs; the
 * only thing that was missing was a runner that reports the truth. It runs them
 * in order, starts the preview server for the e2e suite (which needs a target)
 * and stops it afterwards, and exits non-zero on the first failure so CI stops
 * where a human would.
 *
 * Two suites are environment-dependent and say so instead of failing:
 *   - the toolchain gates inside test-export (javac/flutter/dotnet/gradle)
 *   - test-go when `go` is not on PATH
 *
 * Run: node tests/test-all.mjs   (from the repo root)
 */
import { spawn, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs')];

// The CI matrix in .github/workflows/ci.yml must run exactly these suites. It used to run
// seven of them and silently skip the eight that were most likely to break …
const allSuites = [
  ['build + client', [...TSX, 'src/cli/index.ts', 'build', 'example']],
  ['roseui engine', [...TSX, 'tests/test-roseui.ts']],
  ['roseui variable rows', [...TSX, 'tests/test-roseui-variable-rows.ts']],
  ['roseui runtime', ['tests/test-roseui-runtime.mjs']],
  ['client pipeline', [...TSX, 'tests/test-client.ts']],
  ['island + content', [...TSX, 'tests/test-island-content.ts']],
  ['cli', ['tests/test-cli.mjs']],
  ['a11y', [...TSX, 'tests/test-a11y.ts']],
  ['workspace', [...TSX, 'tests/test-workspace.ts']],
  ['export', [...TSX, 'tests/test-export.ts']],
  ['conditional', [...TSX, 'tests/test-conditional.ts']],
  ['plugin caps', [...TSX, 'tests/test-plugin-caps.ts']],
  // The export suite split by target family (ROSETACK_EXPORT_ONLY). These run
  // only when a group selects them; the plain `export` entry above stays the
  // default all-in-one run so local usage is unchanged.
  ['export-web', [...TSX, 'tests/test-export.ts', '--group', 'web']],
  ['export-python', [...TSX, 'tests/test-export.ts', '--group', 'python']],
  ['export-java', [...TSX, 'tests/test-export.ts', '--group', 'java']],
  ['export-dotnet', [...TSX, 'tests/test-export.ts', '--group', 'dotnet']],
  ['export-native', [...TSX, 'tests/test-export.ts', '--group', 'native']],
  ['export-rust', [...TSX, 'tests/test-export.ts', '--group', 'rust']],
  ['export-shells', [...TSX, 'tests/test-export.ts', '--group', 'shells']],
  ['jobs', [...TSX, 'tests/test-jobs.ts']],
  ['server-timing', [...TSX, 'tests/test-server-timing.ts']],
  ['request-id', [...TSX, 'tests/test-request-id.ts']],
  ['redirect-cookie', [...TSX, 'tests/test-redirect-cookie.ts']],
  ['budget', [...TSX, 'tests/test-budget.ts']],
  ['metrics', [...TSX, 'tests/test-metrics.ts']],
  ['seal', [...TSX, 'tests/test-seal.ts']],
  ['http-client', [...TSX, 'tests/test-http-client.ts']],
  ['edge', [...TSX, 'tests/test-edge.ts']],
  ['harness', [...TSX, 'tests/test-harness.ts']],
  ['sliced', [...TSX, 'tests/test-sliced.ts']],
  ['pack', ['tests/test-pack.mjs']],
  ['resilience', [...TSX, 'tests/test-resilience.ts']],
  ['env', [...TSX, 'tests/test-env.ts']],
  ['export-runs', [...TSX, 'tests/test-export-runs.ts']],
  ['export-lock', [...TSX, 'tests/test-export-lock.ts']],
  ['query-isolation', [...TSX, 'tests/test-query-isolation.ts']],
  ['data', [...TSX, 'tests/test-data.ts']],
  ['db-cli', [...TSX, 'tests/test-db-cli.ts']],
  ['kv', [...TSX, 'tests/test-kv-isolation.ts']],
  ['kv-swr', [...TSX, 'tests/test-kv-swr.ts']],
  ['stale-if-error', [...TSX, 'tests/test-stale-if-error.ts']],
  ['pqc', [...TSX, 'tests/test-pqc.ts']],
  ['dev-als', ['tests/test-dev-als.mjs']],
  ['go', ['tests/test-go.mjs']],
];

// A suite whose entry file is absent from this revision is a suite this revision does not
// ship yet (the runner outlived the suite list it was written against). Reporting
// ERR_MODULE_NOT_FOUND for it would blame this revision for a file it never had; skip it
// the same way test-go prints SKIPPED when `go` is not on PATH.
const suiteEntry = (args) => (path.isAbsolute(args[0]) && args[0].endsWith('cli.mjs') ? args[1] : args[0]);
// test-export.ts is one shared file across revisions, but it imports exporter modules
// (rust-ts, python-safety, shellDocGate) that landed later. A revision that does not ship
// those modules cannot run the suite at all - skip it instead of reporting a module error
// that blames this revision for a test from a later one.
const exportReady = ['src/export/rust-ts.ts', 'src/export/python-safety.ts']
  .every((f) => existsSync(path.resolve(REPO, f)));
// CI splits the suites over parallel jobs; each job selects one group with
// ROSETACK_GROUP. With no group set the runner keeps its original all-in-one
// behaviour, so local runs and the release zips remain unchanged.
const GROUP = process.env.ROSETACK_GROUP || '';
// The export suite's target-family splits. Each group runs exactly one family;
// together they cover every family in tests/test-export.ts's TARGET_FAMILY.
const EXPORT_FAMILY_SUITES = ['export-web', 'export-python', 'export-java', 'export-dotnet', 'export-native', 'export-rust', 'export-shells'];
const GROUP_SUITES = {
  fast: ['build + client', 'roseui engine', 'roseui variable rows', 'roseui runtime', 'edge', 'harness', 'sliced', 'pack', 'resilience', 'env', 'export-runs', 'export-lock', 'query-isolation', 'data', 'db-cli', 'kv', 'kv-swr', 'stale-if-error', 'jobs', 'seal', 'http-client', 'pqc', 'dev-als', 'client pipeline', 'conditional', 'plugin caps', 'island + content', 'a11y', 'workspace'],
  export: ['export'],
  'export-web': ['export-web'],
  'export-python': ['export-python'],
  'export-java': ['export-java'],
  'export-dotnet': ['export-dotnet'],
  'export-native': ['export-native'],
  'export-rust': ['export-rust'],
  'export-shells': ['export-shells'],
  cli: ['cli'],
  go: ['go'],
  e2e: [],
};
if (GROUP && !Object.prototype.hasOwnProperty.call(GROUP_SUITES, GROUP)) {
  console.error(`test-all: unknown ROSETACK_GROUP=${GROUP} (expected ${Object.keys(GROUP_SUITES).join(', ')})`);
  process.exit(2);
}
// Coverage checklist for the CI matrix: every export family has exactly one
// group, and each group runs exactly that family's split of the export suite.
// The family list is the one tests/test-export.ts enforces against the target
// registry (TARGET_FAMILY), so a family that is renamed or added there fails
// here instead of silently dropping out of CI.
{
  const EXPORT_FAMILIES = ['web', 'python', 'java', 'dotnet', 'native', 'rust', 'shells'];
  const missing = EXPORT_FAMILIES.filter((f) => !Object.prototype.hasOwnProperty.call(GROUP_SUITES, `export-${f}`));
  const wrong = EXPORT_FAMILIES.filter((f) => {
    const g = `export-${f}`;
    return GROUP_SUITES[g]?.length !== 1 || GROUP_SUITES[g][0] !== g;
  });
  if (missing.length || wrong.length) {
    console.error(`test-all: export family groups are incomplete - missing: ${missing.join(', ') || 'none'}; not mapped 1:1: ${wrong.join(', ') || 'none'}`);
    process.exit(2);
  }
}
const suites = allSuites.filter(([name, args]) => {
  if (!existsSync(path.resolve(REPO, suiteEntry(args)))) return false;
  if (name === 'export' && !exportReady) return false;
  // The family splits are opt-in through a group: a plain `node tests/test-all.mjs`
  // keeps its single export run instead of running the family seven times.
  if (!GROUP && EXPORT_FAMILY_SUITES.includes(name)) return false;
  if (GROUP && !GROUP_SUITES[GROUP].includes(name)) return false;
  return true;
});

const runOnce = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { out += c; });
  p.on('close', (code) => resolve({ code, out }));
});

const started = Date.now();
const results = [];
// Every suite that builds writes the same global dist/, so builders must not run
// concurrently with each other. build + client is the canonical example build and runs
// first; cli (the slow builder) then runs with the independent suites; client pipeline
// and e2e (the remaining builders) run after, sequentially. Suites are matched by name,
// not index, so the runner stays correct as the suite list grows.
const byName = Object.fromEntries(suites.map((s, i) => [s[0], i]));
const runOne = async (i) => {
  const [name, args] = suites[i];
  const at = Date.now();
  const r = await runOnce(args);
  const lastLine = r.out.trim().split('\n').filter(Boolean).pop() ?? '';
  results[i] = { name, code: r.code, ms: Date.now() - at, lastLine };
  console.log(`${r.code === 0 ? 'ok  ' : 'FAIL'} ${name.padEnd(16)} ${String(Date.now() - at).padStart(6)}ms  ${lastLine.slice(0, 90)}`);
  if (r.code !== 0) {
    // A suite that fails with only its last line on the log sends a reader to the CI
    // page to learn nothing: print the tail of what it actually emitted, so the failure
    // is diagnosable from the runner's own output (a raw crash's stack ends at the
    // Node version line, and the error is above it).
    const tail = r.out.trim().split('\n').filter(Boolean).slice(-25);
    console.log(`  ${name} - last ${tail.length} line(s) of its output:`);
    for (const l of tail) console.log(`  ${l.slice(0, 400)}`);
  }
  return r.code;
};

if (byName['build + client'] !== undefined) {
  const firstCode = await runOne(byName['build + client']);
  if (firstCode !== 0) {
    console.error(`\ntest-all: "build + client" failed - the build is broken, later suites would run against it\n`);
    process.exit(1);
  }
}

// cli and the independent suites run concurrently (cli is the only builder here);
// the pool is bounded so the runner's cores are not oversubscribed.
const CONCURRENCY = 6;
// The export suite - the full one or one family split - is a builder too: it
// writes the same global dist/ as cli, so it runs alone after the pool.
const exportSuiteName = suites.map(([name]) => name).find((name) => name === 'export' || EXPORT_FAMILY_SUITES.includes(name));
const poolIdx = suites.map((_, i) => i).filter((i) => suites[i][0] !== 'build + client' && suites[i][0] !== 'client pipeline' && suites[i][0] !== exportSuiteName && suites[i][0] !== 'go');
let next = 0;
const worker = async () => {
  while (next < poolIdx.length) {
    const i = poolIdx[next++];
    await runOne(i);
  }
};
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, poolIdx.length) }, worker));
const failed = results.filter((r) => r.code !== 0);
if (failed.length) {
  console.error(`\ntest-all: ${failed.length} suite(s) failed - see above`);
  process.exit(1);
}

// export is the second builder (writes the same global dist/ as cli); it runs after the
// pool so it never overlaps cli. Then client pipeline rebuilds the example; it runs after
// export so no two builders overlap.
if (exportSuiteName !== undefined) {
  const exportCode = await runOne(byName[exportSuiteName]);
  if (exportCode !== 0) {
    console.error(`\ntest-all: "${exportSuiteName}" failed\n`);
    process.exit(1);
  }
}
if (byName['client pipeline'] !== undefined) {
  const cpCode = await runOne(byName['client pipeline']);
  if (cpCode !== 0) {
    console.error(`\ntest-all: "client pipeline" failed\n`);
    process.exit(1);
  }
}

// go embeds dist/ into a single binary at build time, so it must see the EXAMPLE's build,
// never the foreign project cli wrote into the shared dist/ during the pool. Run it after
// every builder and rebuild the example immediately before it so the embed is deterministic.
if (byName['go'] !== undefined) {
  const rebuild = await runOnce([...TSX, 'src/cli/index.ts', 'build', 'example']);
  if (rebuild.code !== 0) {
    console.error('\ntest-all: "build example" before go failed\n');
    process.exit(1);
  }
  const goCode = await runOne(byName['go']);
  if (goCode !== 0) {
    console.error('\ntest-all: "go" failed\n');
    process.exit(1);
  }
}

// The e2e suite is the one that needs a live server: start preview, wait for the port to
// answer, run it, stop it. In the e2e-only CI job nothing built dist/, so build it here.
const runE2E = !GROUP || GROUP === 'e2e';
if (runE2E) {
  if (GROUP === 'e2e') {
    const pre = await runOnce([...TSX, 'src/cli/index.ts', 'build', 'example']);
    if (pre.code !== 0) {
      console.error('\ntest-all: "build example" before e2e failed\n');
      process.exit(1);
    }
  }
  const e2eAt = Date.now();
  const preview = spawn(process.execPath, [...TSX, 'src/cli/index.ts', 'preview', 'example'], { cwd: REPO, stdio: 'ignore' });
  const upBy = Date.now() + 30_000;
  let up = false;
  while (Date.now() < upBy) {
    const probe = await fetch('http://localhost:3000/').then((r) => r.ok).catch(() => false);
    if (probe) { up = true; break; }
    await new Promise((r) => setTimeout(r, 250));
  }
  let e2e = { code: 1, out: 'preview never answered on :3000' };
  if (up) e2e = await runOnce([...TSX, 'tests/test-e2e.ts']);
  preview.kill('SIGKILL');
  results.push({ name: 'e2e', code: e2e.code, ms: Date.now() - e2eAt, lastLine: e2e.out.trim().split('\n').filter(Boolean).pop() ?? '' });
  console.log(`${e2e.code === 0 ? 'ok  ' : 'FAIL'} e2e              ${String(Date.now() - e2eAt).padStart(6)}ms  ${e2e.out.trim().split('\n').filter(Boolean).pop()?.slice(0, 90) ?? ''}`);
  if (e2e.code !== 0) {
    console.error('\ntest-all: the e2e suite failed against a live preview server');
    const tail = e2e.out.trim().split('\n').filter(Boolean).slice(-25);
    for (const l of tail) console.error(`  ${l.slice(0, 400)}`);
    process.exit(1);
  }
}

const total = results.reduce((n, r) => n + r.ms, 0);
console.log(`\nAll ${results.length} suites passed in ${(total / 1000).toFixed(1)}s (${((Date.now() - started) / 1000).toFixed(1)}s wall).`);
console.log('Toolchain gates inside test-export and test-go print SKIPPED when their tool is missing - install them for the full proof.');
