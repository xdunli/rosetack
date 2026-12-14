/**
 * test-cli.mjs - the CLI builds ANY project
 *
 * The gate that makes rosetack a framework instead of a demo: `rosetack
 * build [dir]` compiles a project that is not this repository, defaults to
 * the current directory, reads that project's rosetack.config.js, and fails
 * loudly instead of silently emitting an empty dist/.
 *
 * Run: node tests/test-cli.mjs   (needs the repo's node_modules; run from the repo root)
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { cleanupTmp, rmTree } from './cleanup.mjs';
import * as dns from 'node:dns';

// The dev/preview/serve servers bind loopback IPv4. On Windows `localhost`
// resolves to ::1 first, and a connect to an unbound ::1 can hang instead of
// refusing, which stalls every fetch below. Prefer the address actually bound.
dns.setDefaultResultOrder('ipv4first');

const REPO = process.cwd();
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'src/cli/index.ts')];

let checks = 0;
function assert(cond, msg) {
  checks++;
  if (!cond) {
    console.error('FAIL: ' + msg);
    process.exit(1);
  }
  console.log('ok - ' + msg);
}

/** Run the CLI with args, in cwd; resolve with { code, out, err }.
 *  The streams decode as utf8 across chunk boundaries: a pipe chunk can end
 *  mid-character (the OS pipe buffer splits a multi-byte glyph), and appending
 *  raw Buffers decodes each chunk alone, so the halves become U+FFFD. */
function run(args, cwd, env, timeoutMs = 15 * 60_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [...TSX, ...args], { cwd, env: env ? { ...process.env, ...env } : undefined });
    let out = '';
    let err = '';
    let settled = false;
    let timer;
    const finish = (code, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Keep whatever the pipes already delivered: it is the only diagnosis a
      // crash leaves behind.
      if (why) err += `\n[test-cli] ${why}`;
      resolve({ code, out, err });
    };
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
    p.on('close', (code) => finish(code));
    // A grandchild that inherited the stdio handles keeps 'close' from ever
    // firing after the child itself died. 'exit' is the truth of the child, so
    // resolve one second later (enough for the pipes to drain) instead of
    // hanging the suite on a process that no longer exists.
    p.on('exit', (code, signal) => setTimeout(() => finish(code ?? (signal ? 1 : 0), `exited (code ${code}, signal ${signal}) without close`), 1000));
    timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch { /* already gone */ }
      finish(124, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
  });
}

/** True when the child is gone: a clean exit (exitCode) or a signal death.
 *  On Windows a kill() terminates the process outright, so a spawned server
 *  dies with signalCode set and exitCode null - checking only exitCode made
 *  this wait for a second 'close' that can never arrive. */
function childDone(p) {
  return p.exitCode !== null || p.signalCode !== null;
}

async function stopChild(p) {
  if (!p || childDone(p)) return;
  p.kill();
  await Promise.race([
    new Promise((resolve) => p.once('close', resolve)),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (childDone(p)) return;
  p.kill('SIGKILL');
  await Promise.race([
    new Promise((resolve) => p.once('close', resolve)),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
}

// The shared retrying remove (tests/cleanup.mjs) under the name this suite used;
// it retries every Windows lock code, not only ENOTEMPTY.
const rmTreeStable = rmTree;

// Regression: child output arrives as bytes, and a pipe chunk can split a
// multi-byte character. Appending raw Buffers decodes each chunk on its own and
// the halves become U+FFFD; a utf8 decoder holds the partial sequence until the
// rest arrives. ⟧ (U+27E7) is E2 9F A7 - exactly what a split HTML comment marker
// delivered - so the failure compared two different texts that were one text.
{
  const GLYPH = '\u27E7';
  const bytes = Buffer.from(GLYPH, 'utf8');
  const code = `process.stdout.write(Buffer.from([${bytes[0]}])); setTimeout(() => process.stdout.write(Buffer.from([${bytes[1]}, ${bytes[2]}])), 100);`;
  const decoded = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', code]);
    let out = '';
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.on('close', () => resolve(out));
  });
  assert(decoded === GLYPH && !decoded.includes('\uFFFD'), 'a multi-byte glyph split across pipe chunks decodes whole, never as U+FFFD');
}

const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'rosetack-cli-'));
const app = path.join(tmp, 'myapp');
fs.cpSync(path.join(REPO, 'example'), app, { recursive: true });
assert(fs.existsSync(path.join(app, 'rosetack.config.js')), 'the copied project carries its own rosetack.config.js');

const built = await run(['build', app], REPO);
assert(built.code === 0, `rosetack build <dir> exits 0 on a foreign project (stderr: ${built.err.slice(0, 200)})`);
// Which tree was compiled used to be invisible: a staged build pointed at the wrong
// directory and nothing in the output said so.
const banner = built.out.split('\n')[0];
assert([`rosetack build ${fs.realpathSync(app)}`, `rosetack build ${app}`, `build ${fs.realpathSync(app)}`, `build ${app}`].some((p) => banner.startsWith(p)), `the build names the tree it compiles (${banner})`);
// whatever the brand prefix, the banner MUST name the project dir (and its realpath when it
// resolves through a symlink).
assert(banner.includes(fs.realpathSync(app)) || banner.includes(app), `the build banner names the tree (${banner})`);
const home = path.join(REPO, 'dist', 'index.html');
assert(fs.existsSync(home), 'the build wrote dist/index.html');
assert(fs.readFileSync(home, 'utf-8').includes('Guestbook'), 'the foreign project really rendered (its home page is in dist/)');

const garden = path.join(REPO, 'dist', 'garden', 'index.html');
assert(fs.existsSync(garden), 'the foreign project prerendered its content routes');
const gardenHtml = fs.readFileSync(garden, 'utf-8');
assert(gardenHtml.includes('\u{1F339}') && !gardenHtml.includes('@thorn'), 'the project\'s own rosetack.config.js plugin transformed the build');
assert(fs.readFileSync(path.join(app, 'src', 'pages', 'garden.rose'), 'utf-8').includes('@thorn'), 'the source on disk keeps its token (the transform never mutated it)');

const cwdBuilt = await run(['build'], app);
assert(cwdBuilt.code === 0, 'rosetack build with no dir exits 0');
assert(fs.existsSync(path.join(app, 'dist', 'index.html')), 'the default project dir is the cwd (dist landed inside it)');

const parentBuilt = await run(['build', app], tmp);
assert(parentBuilt.code === 0, 'rosetack build <dir> works from any cwd');
assert(fs.existsSync(path.join(tmp, 'dist', 'index.html')), 'the output lands in ./dist of the cwd, wherever the project lives');
// The bake-ready document shell: a build that never prerendered still leaves the three bake
// points behind …
const bakedShell = fs.readFileSync(path.join(tmp, 'dist', 'shell.html'), 'utf8');
assert(bakedShell.includes('<!--rosetack:app-->') && bakedShell.includes('<!--rosetack:tail-->') && bakedShell.includes('<!--rosetack:head-->'), 'every build ships dist/shell.html with the three bake points');
assert(bakedShell.toLowerCase().includes('<!doctype html>') && bakedShell.includes('<style>'), 'the baked shell carries the document head and the compiled styles');

const bare = path.join(tmp, 'bare');
fs.mkdirSync(path.join(bare, 'src', 'pages'), { recursive: true });
const failed = await run(['build', bare], REPO);
assert(failed.code !== 0, 'a project with no pages fails the build (non-zero exit)');
assert(failed.err.includes('no .rose pages found'), 'the failure says what is wrong');
assert(failed.err.includes(path.join(bare, 'src', 'pages')), 'the failure names the directory it looked in');
assert(failed.err.includes('rosetack build <dir>'), 'the failure names the fix');

// The bundle mode is an app-level switch: a leaf page exporting it used to
// silently flip every document to the external-runtime mode.
const bundleLeaf = path.join(tmp, 'bundle-leaf');
fs.mkdirSync(path.join(bundleLeaf, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(bundleLeaf, 'src', 'pages', 'index.rose'), '<h1>home</h1>\n');
fs.writeFileSync(path.join(bundleLeaf, 'src', 'pages', 'leaf.rose'), "<script>\n  export const bundle = 'split';\n</script>\n<h1>leaf</h1>\n");
const leafFailed = await run(['build', bundleLeaf], REPO);
assert(leafFailed.code !== 0, 'a leaf page exporting bundle fails the build (the mode is per-app)');
assert(leafFailed.err.includes('leaf.rose') && leafFailed.err.includes('_layout.rose'), 'the failure names the file and the right place for the export');

const bundleRoot = path.join(tmp, 'bundle-root');
fs.mkdirSync(path.join(bundleRoot, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(bundleRoot, 'src', 'pages', 'index.rose'), "<script>\n  let n = $state(0);\n  function bump() { $setState('n', n() + 1); }\n</script>\n<h1>home</h1>\n<button on:click={bump}>bump</button>\n<p>{n}</p>\n");
fs.writeFileSync(path.join(bundleRoot, 'src', 'pages', '_layout.rose'), "<script>\n  export const bundle = 'split';\n</script>\n<main>{children}</main>\n");
const rootBuilt = await run(['build', bundleRoot], REPO);
assert(rootBuilt.code === 0, `the root layout exporting bundle builds (stderr: ${rootBuilt.err.slice(0, 200)})`);
const rootHome = path.join(REPO, 'dist', 'index.html');
assert(/modulepreload[^>]+client\.js\?v=/.test(fs.readFileSync(rootHome, 'utf-8')), 'split mode from the root layout emits the external runtime reference');
assert(fs.existsSync(path.join(REPO, 'dist', 'chunks')), 'split mode emits route chunks');

const usage = await run([], REPO);
assert(usage.out.includes('[dir]') && usage.out.includes('current directory'), 'the usage line documents the dir argument and its default');
// A native target is a build artifact: the edit loop is "save a .rose, get a
// new tree", so the export grew a watcher instead of one-shot-only.
assert(usage.out.includes('--watch') && usage.out.includes('--build'), 'the usage line documents the export watcher and its build step');
assert(usage.out.includes('--install'), 'the usage line documents the one-command device install');

{
  const watchRoot = path.join(tmp, 'watch-proj');
  fs.mkdirSync(path.join(watchRoot, 'src', 'pages'), { recursive: true });
  const watchPage = path.join(watchRoot, 'src', 'pages', 'index.rose');
  fs.writeFileSync(watchPage, '<h1>watch</h1>\n');
  const watchOut = path.join(tmp, 'watch-out');
  let log = '';
  const child = spawn(process.execPath, [...TSX, 'export', 'android', watchRoot, '--out', watchOut, '--watch'], { cwd: REPO, env: { ...process.env, NO_COLOR: '1' } });
  child.stdout.setEncoding('utf8').on('data', (d) => { log += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { log += d; });
  const waitFor = async (needle, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (log.includes(needle)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return log.includes(needle);
  };
  const first = await waitFor('watching', 30_000);
  assert(first, `the export watcher starts and says what it watches (${log.slice(-200)})`);
  // The announcement must be BEFORE the first export (a build lock held by
  // another process used to delay it past the startup timeout).
  const watcherSrc = fs.readFileSync(path.join(REPO, 'src', 'cli', 'index.ts'), 'utf8');
  const announceAt = watcherSrc.indexOf("console.log(`  watching ");
  const exportAt = watcherSrc.indexOf('const result = await exportProject(target, projectRoot, {');
  assert(announceAt !== -1 && exportAt !== -1 && announceAt < exportAt, 'the watcher announces itself before the first export');
  fs.writeFileSync(watchPage, '<h1>watch again</h1>\n');
  const second = await waitFor('\u21bb', 30_000);
  assert(second, `the watcher re-exports on a save (${log.slice(-200)})`);
  assert(fs.readFileSync(path.join(watchOut, 'android', 'app/src/main/java/dev/rosetack/app/pages/IndexPage.kt'), 'utf8').includes('watch again'), 'the re-export wrote the edited page');
  child.kill();
}
// BUG 73: --watch on a WebView shell syncs the native project on every rebuild - www is
// new, and without the sync the device still runs the old copy.
if (process.platform !== 'win32') {
  const shellWatchRoot = path.join(tmp, 'shell-watch-proj');
  fs.mkdirSync(path.join(shellWatchRoot, 'src', 'pages'), { recursive: true });
  fs.mkdirSync(path.join(shellWatchRoot, 'dist'), { recursive: true });
  const shellPage = path.join(shellWatchRoot, 'src', 'pages', 'index.rose');
  fs.writeFileSync(shellPage, '<h1>shell watch</h1>\n');
  fs.writeFileSync(path.join(shellWatchRoot, 'dist/index.html'), '<!DOCTYPE html><html><head></head><body>hi</body></html>');
  fs.writeFileSync(path.join(shellWatchRoot, 'rosetack.app.json'), JSON.stringify({ id: 'com.example.myapp', name: 'My App', version: '1.0.0', slug: 'my-app' }));
  const shellWatchOut = path.join(tmp, 'shell-watch-out');
  await run(['export', 'capacitor', shellWatchRoot, '--out', shellWatchOut], REPO);
  const shellCapDir = path.join(shellWatchOut, 'capacitor');
  const shellBin = path.join(shellCapDir, 'node_modules', '.bin');
  fs.mkdirSync(shellBin, { recursive: true });
  const shellFakeCap = path.join(shellBin, 'cap');
  fs.writeFileSync(shellFakeCap, `#!/bin/sh\necho "$@" >> "$(dirname "$0")/sync-args.txt"\nexit 0\n`);
  fs.chmodSync(shellFakeCap, 0o755);
  fs.mkdirSync(path.join(shellCapDir, 'android'), { recursive: true });
  let shellLog = '';
  const shellChild = spawn(process.execPath, [...TSX, 'export', 'capacitor', shellWatchRoot, '--out', shellWatchOut, '--watch'], { cwd: REPO, env: { ...process.env, NO_COLOR: '1' } });
  shellChild.stdout.setEncoding('utf8').on('data', (d) => { shellLog += d; });
  shellChild.stderr.setEncoding('utf8').on('data', (d) => { shellLog += d; });
  const waitForShell = async (needle, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (shellLog.includes(needle)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return shellLog.includes(needle);
  };
  await waitForShell('watching', 30_000);
  fs.writeFileSync(shellPage, '<h1>shell watch again</h1>\n');
  await waitForShell('\u21bb', 30_000);
  await new Promise((r) => setTimeout(r, 2500));
  shellChild.kill();
  const shellSyncArgs = fs.existsSync(path.join(shellBin, 'sync-args.txt')) ? fs.readFileSync(path.join(shellBin, 'sync-args.txt'), 'utf8') : '';
  assert(shellSyncArgs.includes('sync'), `the shell watch syncs the native project on a rebuild (${JSON.stringify(shellSyncArgs)})`);
}
// BUG 68: one version number for every platform - the bump writes the app identity and the
// webapp package.json …
{
  const verProj = path.join(tmp, 'version-proj');
  fs.mkdirSync(path.join(verProj, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(verProj, 'src/pages/index.rose'), '<h1>version</h1>\n');
  fs.writeFileSync(path.join(verProj, 'rosetack.app.json'), JSON.stringify({ id: 'com.example.myapp', name: 'My App', version: '1.2.3', slug: 'my-app' }, null, 2) + '\n');
  fs.writeFileSync(path.join(verProj, 'package.json'), JSON.stringify({ name: 'my-app', version: '1.2.3' }, null, 2) + '\n');
  const verRun = (args) => run(['version', ...args, verProj], REPO);
  const printed = await verRun([]);
  assert(printed.out.includes('app: 1.2.3'), 'rosetack version prints what is on record');
  const bumped = await verRun(['patch']);
  const appVer = JSON.parse(fs.readFileSync(path.join(verProj, 'rosetack.app.json'), 'utf8')).version;
  const pkgVer = JSON.parse(fs.readFileSync(path.join(verProj, 'package.json'), 'utf8')).version;
  assert(bumped.code === 0 && appVer === '1.2.4' && pkgVer === '1.2.4', `the patch bump writes both files (${appVer}/${pkgVer})`);
  await verRun(['minor']); await verRun(['major']);
  assert(JSON.parse(fs.readFileSync(path.join(verProj, 'rosetack.app.json'), 'utf8')).version === '2.0.0', 'the major bump resets minor and patch');
  await verRun(['9.9.9']);
  assert(JSON.parse(fs.readFileSync(path.join(verProj, 'rosetack.app.json'), 'utf8')).version === '9.9.9', 'an explicit semver is taken verbatim');
  const noIdentity = await run(['version', 'major', tmp], REPO);
  assert(noIdentity.code !== 0 && noIdentity.err.includes('no rosetack.app.json'), 'a project without an app identity is refused, not silently skipped');
}
// BUG 77: `rosetack doctor` walks the whole toolchain and says what is missing
// before an export discovers it mid-build - and never downloads anything.
{
  const doc = await run(['doctor'], REPO);
  assert(doc.code === 0 && doc.out.includes('rosetack doctor:'), 'doctor runs and reports');
  assert(doc.out.includes('✓ node'), 'doctor reports the node it runs on');
  assert(doc.out.includes('· javac') || doc.out.includes('✓ javac'), 'doctor checks the JDK the android gate needs');
  assert(/toolchain is present|tool\(s\) missing/.test(doc.out), 'doctor ends with the verdict');
  // In this repo's own node_modules cap/cordova/ionic are absent: the report
  // says so and names the install command, without downloading anything.
  assert(doc.out.includes('the export will not download it'), 'doctor names the shell CLIs without downloading them');
  const docJson = await run(['doctor', '--json'], REPO);
  const docRows = JSON.parse(docJson.out);
  assert(Array.isArray(docRows) && docRows.every((r) => 'name' in r && 'ok' in r && 'requiredBy' in r), 'doctor --json is a machine-readable row list');
  const docStrict = await run(['doctor', '--strict'], REPO);
  if (docRows.some((r) => !r.ok)) assert(docStrict.code === 1, 'doctor --strict exits 1 when a tool is missing');
  // Project health, not just the toolchain: two pages claiming one route.
  const clash = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-doctor-clash-'));
  try {
    fs.mkdirSync(path.join(clash, 'src', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(clash, 'src', 'pages', 'index.rose'), '<p>a</p>');
    fs.writeFileSync(path.join(clash, 'src', 'pages', '(home).rose'), '<p>b</p>');
    const clashDoc = await run(['doctor'], clash);
    const clashJson = JSON.parse((await run(['doctor', '--json'], clash)).out);
    const routeRow = clashJson.find((r) => r.name === 'routes');
    assert(routeRow && routeRow.ok === false, 'doctor flags two pages claiming one route');
    assert(clashDoc.out.includes('/ <-'), 'the clashing pattern is named with its files');
    const strict = await run(['doctor', '--strict'], clash);
    assert(strict.code === 1, 'doctor --strict fails on a duplicate route');
  } finally {
    rmTree(clash);
  }
  // db query is the ad-hoc SQL escape hatch, read-only SELECT included.
  const dbQuery = await run(['db', 'query', 'SELECT 1 AS n', 'example'], REPO);
  assert(dbQuery.code === 0 && /n/.test(dbQuery.out) && /1/.test(dbQuery.out), 'rosetack db query runs a SELECT and prints its rows');
  const dbTables = await run(['db', 'tables', 'example'], REPO);
  assert(dbTables.code === 0, 'rosetack db tables lists the database');
  const dbSchema = await run(['db', 'schema', 'example'], REPO);
  assert(dbSchema.code === 0, 'rosetack db schema prints the table definitions');
}

// --install closes the native loop: export writes the Gradle tree, gradle puts it on the
// attached device.
if (process.platform !== 'win32') {
  const binDir = path.join(tmp, 'fake-gradle-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeGradle = path.join(binDir, 'gradle');
  fs.writeFileSync(fakeGradle, `#!/bin/sh\npwd > "$(dirname "$0")/install-cwd.txt"\necho "$@" > "$(dirname "$0")/install-args.txt"\nexit 0\n`);
  fs.chmodSync(fakeGradle, 0o755);
  const installProj = path.join(tmp, 'install-proj');
  fs.mkdirSync(path.join(installProj, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(installProj, 'src', 'pages', 'index.rose'), '<h1>install</h1>\n');
  const installOut = path.join(tmp, 'install-out');
  // A stub adb records the launch: installing an APK replaces it, but only a
  // start shows the earlier pass, so --install closes the loop with `am start`.
  const fakeAdb = path.join(binDir, 'adb');
  fs.writeFileSync(fakeAdb, `#!/bin/sh\necho "$@" > "$(dirname "$0")/launch-args.txt"\nexit 0\n`);
  fs.chmodSync(fakeAdb, 0o755);
  const inst = await run(['export', 'android', installProj, '--out', installOut, '--install'], REPO, { PATH: binDir + path.delimiter + process.env.PATH });
  const instCwd = fs.existsSync(path.join(binDir, 'install-cwd.txt')) ? fs.readFileSync(path.join(binDir, 'install-cwd.txt'), 'utf8').trim() : '';
  const instArgs = fs.existsSync(path.join(binDir, 'install-args.txt')) ? fs.readFileSync(path.join(binDir, 'install-args.txt'), 'utf8').trim() : '';
  assert(inst.code === 0 && inst.out.includes('installed on the connected device'), `--install runs the device build (${inst.err.slice(-160)})`);
  assert(instArgs.includes('installDebug'), '--install asks gradle for installDebug');
  const sameDir = instCwd && fs.existsSync(instCwd) && fs.realpathSync(instCwd) === fs.realpathSync(path.join(installOut, 'android'));
  assert(sameDir, `--install runs inside the exported tree (${instCwd})`);
  const launchArgs = fs.existsSync(path.join(binDir, 'launch-args.txt')) ? fs.readFileSync(path.join(binDir, 'launch-args.txt'), 'utf8').trim() : '';
  assert(launchArgs === 'shell am start -n dev.rosetack.app/dev.rosetack.app.MainActivity', `--install launches the app it just installed (${launchArgs})`);
  assert(inst.out.includes('launched dev.rosetack.app on the device'), '--install says the app is on screen');
}
// BUG 72: --install covers the three WebView shells too - the shell CLI's own device build
// (`cap run android` and friends) is the install.
if (process.platform !== 'win32') {
  for (const [target, cli] of [['capacitor', 'cap'], ['cordova', 'cordova'], ['ionic', 'ionic']]) {
    const shellInstallBin = path.join(tmp, `install-${target}-bin`);
    fs.mkdirSync(shellInstallBin, { recursive: true });
    const shellFake = path.join(shellInstallBin, cli);
    fs.writeFileSync(shellFake, `#!/bin/sh\necho "$@" > "$(dirname "$0")/${target}-args.txt"\nexit 0\n`);
    fs.chmodSync(shellFake, 0o755);
    const shellInstallProj = path.join(tmp, `install-${target}-proj`);
    fs.mkdirSync(path.join(shellInstallProj, 'src', 'pages'), { recursive: true });
    fs.mkdirSync(path.join(shellInstallProj, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(shellInstallProj, 'src/pages/index.rose'), '<h1>install</h1>\n');
    fs.writeFileSync(path.join(shellInstallProj, 'dist/index.html'), '<!DOCTYPE html><html><head></head><body>hi</body></html>');
    const shellInstallOut = path.join(tmp, `install-${target}-out`);
    const shellInst = await run(['export', target, shellInstallProj, '--out', shellInstallOut, '--install'], REPO, { PATH: shellInstallBin + path.delimiter + process.env.PATH });
    const shellArgs = fs.existsSync(path.join(shellInstallBin, `${target}-args.txt`)) ? fs.readFileSync(path.join(shellInstallBin, `${target}-args.txt`), 'utf8').trim() : '';
    assert(shellInst.code === 0 && shellInst.out.includes('installed on the connected device'), `${target}: --install runs the shell CLI's device build (${shellInst.err.slice(-120)})`);
    assert(shellArgs === 'run android', `${target}: --install asks ${cli} for run android (${shellArgs})`);
  }
}
// BUG 71: the re-export loop closes itself. Once `cap add` has made the native dirs and the
// shell's own CLI is installed in the export, the NEXT export runs the sync by itself …
if (process.platform !== 'win32') {
  const syncProj = path.join(tmp, 'sync-proj');
  fs.mkdirSync(path.join(syncProj, 'src', 'pages'), { recursive: true });
  fs.mkdirSync(path.join(syncProj, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(syncProj, 'src/pages/index.rose'), '<h1>sync</h1>\n');
  fs.writeFileSync(path.join(syncProj, 'dist/index.html'), '<!DOCTYPE html><html><head></head><body>hi</body></html>');
  fs.writeFileSync(path.join(syncProj, 'rosetack.app.json'), JSON.stringify({ id: 'com.example.myapp', name: 'My App', version: '1.0.0', slug: 'my-app' }));
  const syncOut = path.join(tmp, 'sync-out');
  const first = await run(['export', 'capacitor', syncProj, '--out', syncOut, '--json'], REPO);
  assert(first.code === 0, 'the first shell export succeeds');
  const capDir = path.join(syncOut, 'capacitor');
  assert(!fs.existsSync(path.join(capDir, 'node_modules/.bin/sync-cwd.txt')), 'the first export runs no sync - `cap add` still owns the first run');
  const binDir = path.join(capDir, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCap = path.join(binDir, 'cap');
  fs.writeFileSync(fakeCap, `#!/bin/sh\npwd > "$(dirname "$0")/sync-cwd.txt"\necho "$@" > "$(dirname "$0")/sync-args.txt"\nexit 0\n`);
  fs.chmodSync(fakeCap, 0o755);
  fs.mkdirSync(path.join(capDir, 'android'), { recursive: true });
  const second = await run(['export', 'capacitor', syncProj, '--out', syncOut, '--json'], REPO);
  assert(second.code === 0 && second.out.trim().startsWith('{'), '--json stays a clean envelope (the sync note goes to stderr)');
  const syncCwd = fs.existsSync(path.join(binDir, 'sync-cwd.txt')) ? fs.readFileSync(path.join(binDir, 'sync-cwd.txt'), 'utf8').trim() : '';
  const syncArgs = fs.existsSync(path.join(binDir, 'sync-args.txt')) ? fs.readFileSync(path.join(binDir, 'sync-args.txt'), 'utf8').trim() : '';
  assert(syncArgs === 'sync', `the re-export syncs (${syncArgs})`);
  assert(syncCwd && fs.realpathSync(syncCwd) === fs.realpathSync(capDir), `the sync runs inside the exported tree (${syncCwd})`);
  assert(fs.existsSync(path.join(capDir, 'android')), 'the platform dir survives the re-export (node_modules and android are kept)');
}
// `rosetack build <dir>` must compile the DIR it was given, never the project the installed
// package happens to live in.
{
  const realDir = path.join(tmp, 'link-real');
  const stageDir = path.join(tmp, 'link-stage');
  for (const [dir, word] of [[realDir, 'REAL COPY'], [stageDir, 'STAGED COPY']]) {
    fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), `<h1>${word}</h1>\n`);
  }
  // Windows needs a junction for directory links without developer mode;
  // POSIX keeps its ordinary dir symlink.
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(stageDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const staged = await run(['build', stageDir], stageDir);
  assert(staged.code === 0, `a staged project (node_modules is a symlink) builds (${staged.err.slice(-160)})`);
  const stagedIndex = fs.readFileSync(path.join(stageDir, 'dist', 'index.html'), 'utf8');
  assert(stagedIndex.includes('STAGED COPY') && !stagedIndex.includes('REAL COPY'), 'the dir argument decides what is compiled, not the package location');
}

// The export copy named the native targets "on the way" long after all 17 shipped - a
// first-time reader could conclude the exporter stops at mini programs.
assert(/\d+ targets, one source tree/.test(usage.out) && usage.out.includes('export <target|all>') && !usage.out.includes('on the way'), 'the usage line names the full export surface, not a promise');

// An export ends with where to go next - the doc the tree actually ships, so
// the pointer cannot go stale the way a hardcoded command would.
{
  const nextProj = path.join(tmp, 'next-proj');
  fs.mkdirSync(path.join(nextProj, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(nextProj, 'src', 'pages', 'index.rose'), '<h1>next</h1>\n');
  const nextOut = path.join(tmp, 'next-out');
  const nextRun = await run(['export', 'weapp', nextProj, '--out', nextOut], REPO);
  assert(nextRun.code === 0, `the export runs for the next-step check (stderr: ${nextRun.err.slice(0, 160)})`);
  // --json is a promise: the envelope is the only thing on stdout, even when a
  // child build runs first. Inheriting that child's output broke it once.
  const jsonOut = path.join(tmp, 'next-json');
  const jsonRun = await run(['export', 'android', nextProj, '--out', jsonOut, '--build', '--json'], REPO);
  let envelopeOk = false;
  try { const env = JSON.parse(jsonRun.out.trim()); envelopeOk = env.ok === true && env.target === 'android'; } catch { envelopeOk = false; }
  assert(jsonRun.code === 0 && envelopeOk, `--build --json keeps stdout pure JSON (${jsonRun.out.trim().slice(0, 80)})`);
  // `export all --json` stages the site for the desktop shells, and that build
  // printed its zero-JS report onto stdout - the envelope was unparseable.
  const allJsonRun = await run(['export', 'all', nextProj, '--out', path.join(tmp, 'all-json'), '--json'], REPO);
  let allEnvelopeOk = false;
  try {
    const env = JSON.parse(allJsonRun.out.trim());
    allEnvelopeOk = env.ok === true && Array.isArray(env.targets) && env.targets.length > 1;
  } catch { allEnvelopeOk = false; }
  assert(allJsonRun.code === 0 && allEnvelopeOk, `export all --json keeps stdout pure JSON (${allJsonRun.out.trim().slice(0, 80)})`);
  const docLine = nextRun.out.split('\n').find((l) => l.trim().startsWith('next: read ')) ?? '';
  assert(docLine.includes('README.md') && fs.existsSync(path.join(nextOut, 'weapp', 'README.md')), `the export points at the doc it ships (${docLine.trim()})`);
}

const newUsage = await run(['new'], REPO);
assert(newUsage.out.includes('rosetack new <name>'), 'rosetack new with no name prints its usage');
const scaffoldDir = path.join(tmp, 'my-app');
const scaffolded = await run(['new', scaffoldDir], REPO);
assert(scaffolded.code === 0, 'rosetack new <name> exits 0');
assert(fs.existsSync(path.join(scaffoldDir, 'src', 'pages', 'index.rose')), 'the scaffold writes src/pages/index.rose');
assert(JSON.parse(fs.readFileSync(path.join(scaffoldDir, 'package.json'), 'utf8')).dependencies.rosetack.startsWith('^'), 'the scaffold depends on the rosetack package');
assert(JSON.parse(fs.readFileSync(path.join(scaffoldDir, 'rosetack.app.json'), 'utf8')).id.startsWith('dev.rosetack.'), 'the scaffold writes rosetack.app.json - a new app does not inherit the framework default store id');
const again = await run(['new', scaffoldDir], REPO);
assert(again.code !== 0 && again.err.includes('already exists'), 'rosetack new refuses to overwrite an existing directory');
const scaffoldBuilt = await run(['build'], scaffoldDir);
assert(scaffoldBuilt.code === 0, 'the scaffolded project builds from its own directory');
const scaffoldHtml = fs.readFileSync(path.join(scaffoldDir, 'dist', 'index.html'), 'utf-8');
assert(scaffoldHtml.includes('Increment'), 'the scaffolded document carries its page');
// A template copy must not carry build residue: a stale compile cache in a
// fresh project is the kind of bug that takes a day to trace.
{
  const tplDir = path.join(tmp, 'tpl-app');
  const made = await run(['new', tplDir, '--template', 'admin'], REPO);
  assert(made.code === 0, 'rosetack new --template admin exits 0');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(d, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
  const files = walk(tplDir);
  assert(!files.some((f) => /[\\/]\.rosetack([\\/]|$)|[\\/]\.rosetack-build[\\/]/.test(f)), 'the template copy carries no .rosetack cache or build output');
}
assert((scaffoldHtml.match(/<script/g) || []).length === 2, 'the scaffolded page ships the state script and the inlined bundle (its click handler needs the client)');
assert(fs.existsSync(path.join(scaffoldDir, 'rosetack-env.d.ts')), 'the scaffold carries the env reference');
assert(fs.readFileSync(path.join(scaffoldDir, 'rosetack-env.d.ts'), 'utf8').includes('reference types="rosetack"'), 'the env reference points at the package');
const tsconfig = JSON.parse(fs.readFileSync(path.join(scaffoldDir, 'tsconfig.json'), 'utf8'));
assert(tsconfig.compilerOptions?.strict === true, 'the scaffold tsconfig is strict');
assert((tsconfig.include ?? []).includes('rosetack-env.d.ts'), 'the tsconfig includes the env reference (so tsc sees the globals)');
const scaffoldPkg = JSON.parse(fs.readFileSync(path.join(scaffoldDir, 'package.json'), 'utf8'));
assert(scaffoldPkg.scripts.check === 'rosetack check', 'the scaffold has a check script');
assert(scaffoldPkg.scripts['check:strict'] === 'rosetack check --strict', 'the scaffold ships the strict check as an opt-in script');
assert(scaffoldPkg.devDependencies?.typescript, 'the scaffold depends on typescript (check needs the project\'s own copy)');

// An installed package keeps its templates under node_modules/, so the copy filter must
// judge the path RELATIVE to the template root.
const npmTpl = path.join(tmp, 'node_modules', 'rosetack', 'templates', 'blog');
fs.mkdirSync(path.join(npmTpl, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(npmTpl, 'package.json'), JSON.stringify({ name: 'blog', dependencies: { rosetack: '^0.0.0' } }));
fs.writeFileSync(path.join(npmTpl, 'src', 'pages', 'index.rose'), '<h1>npm template</h1>\n');
const npmApp = path.join(tmp, 'npm-app');
const npmScaffold = await run(['new', npmApp, '--template', npmTpl], REPO);
assert(npmScaffold.code === 0, `rosetack new --template copies a template under node_modules (stderr: ${npmScaffold.err.slice(0, 200)})`);
assert(fs.existsSync(path.join(npmApp, 'src', 'pages', 'index.rose')), 'the npm-shaped template lands in the new project');
assert(fs.existsSync(path.join(npmApp, 'rosetack-env.d.ts')), 'the npm-shaped scaffold still gets the env reference');

// Every shipped template must type-check: `rosetack new --template blog` used to hand users
// a project that failed its own `rosetack check` …
const tsPkgDir = path.join(REPO, 'node_modules', 'typescript');
const typesNodeDir = path.join(REPO, 'node_modules', '@types', 'node');
for (const t of ['blog', 'api', 'admin', 'site']) {
  const dir = path.join(tmp, `tpl-${t}`);
  const made = await run(['new', dir, '--template', t], REPO);
  assert(made.code === 0, `rosetack new --template ${t} exits 0 (stderr: ${made.err.slice(0, 200)})`);
  fs.mkdirSync(path.join(dir, 'node_modules', '@types'), { recursive: true });
  fs.symlinkSync(tsPkgDir, path.join(dir, 'node_modules', 'typescript'), 'junction');
  // The scaffold declares @types/node but `new` does not run npm install; wire
  // the repo's copy in so node:sqlite and process resolve during the check.
  fs.symlinkSync(path.join(REPO, 'node_modules', '@types', 'node'),
    path.join(dir, 'node_modules', '@types', 'node'), 'junction');
  const checked = await run(['check', dir], REPO);
  assert(checked.code === 0, `the ${t} template type-checks (stderr: ${checked.err.slice(0, 300)})`);
  const tplPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert(tplPkg.scripts?.check === 'rosetack check', `the ${t} template carries the check script`);
  assert(Boolean(tplPkg.devDependencies?.['@types/node']), `the ${t} template declares the node types its routes need`);
}

const relBuilt = await run(['build', 'example'], REPO);
assert(relBuilt.code === 0, `a relative dir argument builds the repo demo (stderr: ${relBuilt.err.slice(0, 300)})`);

// --out moves the deploy dir, so two builds can run side by side.
const explicitOut = path.join(tmp, 'explicit-out');
rmTree(explicitOut);
const outBuilt = await run(['build', 'example', '--out', explicitOut], REPO);
assert(outBuilt.code === 0, `build --out writes where it is told (stderr: ${outBuilt.err.slice(0, 300)})`);
assert(fs.existsSync(path.join(explicitOut, 'index.html')), 'build --out wrote index.html in the named dir');
assert(fs.existsSync(path.join(explicitOut, 'server.js')), 'build --out wrote server.js in the named dir');

const tsDir = path.join(REPO, '.tmp-ts-check');
rmTree(tsDir);
const tsPage = path.join(tsDir, 'src', 'pages', 'index.rose');
fs.mkdirSync(path.dirname(tsPage), { recursive: true });
const writeTyped = (bad) => fs.writeFileSync(tsPage, `<script>
  interface Post { id: number; title: string }

  let count = $state(0);
  let posts = $state<Post[]>([{ id: 1, title: 'typed' }, { id: 2, title: 'generics' }]);
  let first = $data(async (): Promise<Post> => JSON.parse('{"id":3,"title":"cast"}') as Post);
  let broken: number = ${bad ? "'oops'" : '0'};

  function bump(): void { $setState('count', count() + 1); }
</script>

<h1>{count()} {first().title} {broken}</h1>
<ul>{#each posts() as p}<li>{p.id}: {p.title}</li>{/each}</ul>
`);
try {
  writeTyped(false);
  const tsBuilt = await run(['build'], tsDir);
  assert(tsBuilt.code === 0, `a typed .rose script builds - interface, generics, cast and all (stderr: ${tsBuilt.err.slice(0, 300)})`);
  const tsHtml = fs.readFileSync(path.join(tsDir, 'dist', 'index.html'), 'utf8');
  assert(tsHtml.includes('typed') && tsHtml.includes('generics') && tsHtml.includes('cast'), 'the typed page renders every value');
  const tsClient = fs.readFileSync(path.join(tsDir, 'dist', 'client.js'), 'utf8');
  for (const syntax of ['interface Post', 'Promise<Post>', ' as Post', ': number']) {
    assert(!tsClient.includes(syntax), `the client bundle carries no \`${syntax}\` - the types were erased`);
  }
  const tsChecked = await run(['check'], tsDir);
  assert(tsChecked.code === 0, `rosetack check passes on a typed project (stderr: ${tsChecked.err.slice(0, 300)})`);
  assert(tsChecked.out.includes('no errors'), 'the check says so out loud');
  writeTyped(true);
  const stillBuilds = await run(['build'], tsDir);
  assert(stillBuilds.code === 0, 'the build still succeeds with a wrong type - esbuild strips types, it does not check them');
  const tsBad = await run(['check'], tsDir);
  assert(tsBad.code !== 0, 'rosetack check fails on a type error');
  const badNamesLine = tsBad.err.includes('index.rose(7,');
  if (!badNamesLine) console.error(tsBad.err);
  assert(badNamesLine, 'the error names the file and the exact .rose line');
  assert(tsBad.err.includes('TS2322'), 'the error is the real TypeScript diagnostic');
  assert(/type error/.test(tsBad.err), 'the summary counts the errors');
  writeTyped(false);
  fs.mkdirSync(path.join(tsDir, 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(tsDir, 'src', 'components', 'Greet.rose'), `<script>
  export let name = 'world';
</script>

<p>hello {name}</p>
`);
  const writeComps = (bad) => fs.writeFileSync(path.join(tsDir, 'src', 'pages', 'comps.rose'), `<script>
  import Greet from '../components/Greet.rose';

  let who = $state('rose');
  Greet([], '', { name: ${bad ? '42' : 'who()'} });
</script>

<h1>comps</h1>
`);
  writeComps(false);
  const compsChecked = await run(['check'], tsDir);
  assert(compsChecked.code === 0, `rosetack check passes with an imported .rose component (stderr: ${compsChecked.err.slice(0, 300)})`);
  writeComps(true);
  const compsBad = await run(['check'], tsDir);
  assert(compsBad.code !== 0, 'a wrong prop type through a component import is a type error');
  const compsNamed = compsBad.err.includes('comps.rose(') && /TS2322|TS2345/.test(compsBad.err);
  if (!compsNamed) console.error(compsBad.err);
  assert(compsNamed, 'the error names the file and the real diagnostic');
  assert(compsBad.err.includes("is not assignable to type 'string'"), 'the synthesized declaration types the prop from the component\'s own export let');
  fs.rmSync(path.join(tsDir, 'src', 'pages', 'comps.rose'));
  const noTsDir = path.join(tmp, 'no-ts');
  fs.mkdirSync(path.join(noTsDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(noTsDir, 'src', 'pages', 'index.rose'), '<h1>no typescript here</h1>\n');
  let tsResolvable = true;
  try { createRequire(path.join(noTsDir, 'package.json')).resolve('typescript'); } catch { tsResolvable = false; }
  if (tsResolvable) {
    console.log('note: typescript resolves from the TEMP fixture - the no-typescript path is skipped');
  } else {
    const noTs = await run(['check'], noTsDir);
    assert(noTs.code !== 0 && noTs.err.includes('npm i -D typescript'), 'a project without typescript gets the fix, not silence');
  }
} finally {
  cleanupTmp(tsDir, 'rosetack-cli-ts-check');
}

// check --baseline: a project with a known backlog gates CI on NEW findings.
// The key ignores line/column, so an edit above a known finding (the 30k-line
// page case) does not resurrect it.
{
  const dir = path.join(tmp, 'baseline-check');
  fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), '<script>\n  let s = $state(\'\');\n</script>\n<p>{titel}</p>\n<p>{s()}</p>\n');
  const first = await run(['check', '--json'], dir);
  const doc = JSON.parse(first.out);
  assert(Array.isArray(doc.issues) && doc.issues.length > 0, 'check --json names the issues, warnings included, so a baseline can be written from it');
  const known = doc.issues.find((i) => i.code === 'W-TMPL');
  assert(!!known && known.message.includes('titel'), 'the baseline candidate is the unproven name, with its message');
  const baseline = path.join(dir, 'baseline.json');
  fs.writeFileSync(baseline, first.out);
  const clean = await run(['check', '--baseline', baseline], dir);
  assert(clean.code === 0 && clean.out.includes('no new errors'), 'a finding the baseline already has does not fail the run');
  assert(clean.out.includes('known suppressed'), 'the summary says how many findings the baseline absorbed');
  // The same finding shifted down a few lines is still the same finding.
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), '<script>\n  let s = $state(\'\');\n</script>\n<!-- a new line above -->\n<p>{titel}</p>\n<p>{s()}</p>\n');
  const shifted = await run(['check', '--baseline', baseline], dir);
  assert(shifted.code === 0, 'a known finding moved down the file stays suppressed (the key is code + file + message)');
  // A NEW unproven name is not in the baseline, and --strict makes it fail.
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'other.rose'), '<p>{mssg}</p>\n');
  const fresh = await run(['check', '--baseline', baseline, '--strict'], dir);
  assert(fresh.code !== 0 && fresh.err.includes('mssg'), 'a finding the baseline does not have still fails a --strict run');
  // A second copy of a known finding is new: the baseline is a multiset.
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'copy.rose'), '<p>{titel}</p>\n');
  const dupe = await run(['check', '--baseline', baseline, '--strict'], dir);
  assert(dupe.code !== 0 && dupe.err.includes('copy.rose'), 'a second copy of a known finding is new - the baseline is a multiset, not a set');
}

const takePort = async (fixed) => {
  const { createServer } = await import('node:net');
  return new Promise((resolve) => {
    const srv = createServer();
    const on = () => { const p = srv.address().port; srv.close(() => resolve(p)); };
    if (fixed) { srv.once('error', () => resolve(null)); srv.listen(fixed, on); } else srv.listen(0, on);
  });
};

/** Raw HTTP, so the assertions see the wire framing (transfer-encoding, content-length) Node wrote. */
const rawGet = (base, pathname, headers = {}) => new Promise((resolve, reject) => {
  const where = new URL(base);
  const req = request({ host: where.hostname, port: Number(where.port), path: pathname, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

const hooksDir = path.join(tmp, 'hooked');
fs.mkdirSync(path.join(hooksDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(hooksDir, 'rosetack.config.js'), `
export default [
  {
    name: 'guard',
    capabilities: ['hooks:request', 'hooks:serve'],
    onRequest(ctx) {
      if (ctx.pathname === '/blocked') {
        return new Response('blocked by the guard plugin', { status: 418, headers: { 'content-type': 'text/plain' } });
      }
      ctx.state.hits = (ctx.state.hits || 0) + 1;
    },
    onResponse(ctx, res) {
      const headers = new Headers(res.headers);
      headers.set('x-plugin-hits', String(ctx.state.hits ?? 0));
      return new Response(res.body, { status: res.status, headers });
    },
    onServe(meta) {
      console.log('guard onServe port=' + meta.port + ' workers=' + meta.workers);
    },
    onShutdown() {
      console.log('guard onShutdown');
    },
  },
];
`);
fs.writeFileSync(path.join(hooksDir, 'src', 'pages', 'index.rose'), `<script>\n  let n = $state(1);\n</script>\n\n<h1>hooked {n()}</h1>\n`);
fs.writeFileSync(path.join(hooksDir, 'src', 'pages', 'store.rose'), `<script>\n  const box = $store('hits', 0);\n</script>\n\n<h1>store {box.get()}</h1>\n`);
fs.writeFileSync(path.join(hooksDir, 'src', 'pages', 'api', 'ping.rose'), `<script>\n  export async function GET() {\n    return { pong: true };\n  }\n</script>\n`);
const hookedBuilt = await run(['build'], hooksDir);
assert(hookedBuilt.code === 0, `a project with runtime hooks builds (stderr: ${hookedBuilt.err.slice(0, 200)})`);
const hookedServer = fs.readFileSync(path.join(hooksDir, 'dist', 'server.js'), 'utf8');
assert(hookedServer.includes('blocked by the guard plugin'), 'the runtime hooks are bundled into dist/server.js (the config itself is never deployed)');
assert(hookedServer.includes('runRequestHooks') && hookedServer.includes('runResponseHooks'), 'the generated server exports the hook runners');
const hookPort = await takePort(0);
const prev = spawn(process.execPath, [...TSX, 'preview'], {
  cwd: hooksDir,
  env: { ...process.env, PORT: String(hookPort) },
});
let prevOut = '';
prev.stdout.setEncoding('utf8').on('data', (c) => { prevOut += c; });
prev.stderr.setEncoding('utf8').on('data', (c) => { prevOut += c; });
const hookBase = `http://localhost:${hookPort}`;
try {
  for (let i = 0; i < 100; i++) {
    try { await fetch(hookBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const hooked = await fetch(hookBase + '/');
  assert(hooked.status === 200 && hooked.headers.get('x-plugin-hits') === '1', 'onResponse runs on the prerendered-file path (a header plugin sees EVERY response)');
  const ranged = await fetch(hookBase + '/', { headers: { range: 'bytes=0-99' } });
  const rangedText = await ranged.text();
  const rangeTotal = Number(/^bytes \d+-\d+\/(\d+)$/.exec(ranged.headers.get('content-range') ?? '')?.[1] ?? 0);
  assert(
    ranged.status === 206 && rangeTotal > 0 && rangedText.length === 100,
    `a byte range answers 206 with the requested slice (got ${ranged.status}, ${ranged.headers.get('content-range')}, ${rangedText.length}B)`,
  );
  const suffix = await fetch(hookBase + '/', { headers: { range: 'bytes=-10' } });
  assert(
    suffix.status === 206 && suffix.headers.get('content-range') === `bytes ${rangeTotal - 10}-${rangeTotal - 1}/${rangeTotal}`,
    `a suffix range answers the last N bytes (got ${suffix.headers.get('content-range')})`,
  );
  const past = await fetch(hookBase + '/', { headers: { range: `bytes=${rangeTotal + 10}-` } });
  assert(
    past.status === 416 && past.headers.get('content-range') === `bytes */${rangeTotal}`,
    'a range past the end answers 416 with the real size',
  );
  const multi = await fetch(hookBase + '/', { headers: { range: 'bytes=0-1,4-5' } });
  assert(multi.status === 200 && (await multi.text()).length > 0, 'a multi-range request falls back to the whole file');
  const coldAsset = await fetch(hookBase + '/client.js');
  assert(coldAsset.headers.get('x-rosetack-cache') === 'MISS', `the first read of a static file says MISS (got ${coldAsset.headers.get('x-rosetack-cache')})`);
  const warmAsset = await fetch(hookBase + '/client.js');
  assert(warmAsset.headers.get('x-rosetack-cache') === 'HIT', `the second read of the same file says HIT (got ${warmAsset.headers.get('x-rosetack-cache')})`);
  const blocked = await fetch(hookBase + '/blocked');
  assert(blocked.status === 418, 'onRequest short-circuits the request with its own Response (418)');
  assert((await blocked.text()).includes('blocked by the guard plugin'), 'the short-circuit body is the hook\'s own');
  assert(blocked.headers.get('x-plugin-hits') === '0', 'the short-circuit rides through onResponse (its context state is visible there)');
  const ping = await fetch(hookBase + '/api/ping');
  assert(ping.status === 200 && (await ping.text()).includes('pong'), 'the API route still answers under a hook');
  assert(ping.headers.get('x-plugin-hits') === '1', 'onResponse runs on API responses');
  const stored = await fetch(hookBase + '/store');
  assert(stored.status === 200 && stored.headers.get('x-plugin-hits') === '1', 'onResponse runs on the streamed path (status + headers, before the first flush)');
  const missing = await fetch(hookBase + '/nope');
  assert(missing.status === 404 && missing.headers.get('x-plugin-hits') === '1', 'onResponse runs on the buffered 404 render');
  // A buffered document is complete before its first byte leaves: it must declare its
  // length instead of falling back to chunked framing (which reads as a stream on the
  // wire and costs caches/download progress their size). /nope is the buffered 404
  // render; /store is streamed, and a real stream must stay chunked.
  const bufferedIdentity = await rawGet(hookBase, '/nope', { 'accept-encoding': 'identity' });
  assert(
    bufferedIdentity.headers['content-length'] === String(bufferedIdentity.body.length) && bufferedIdentity.headers['transfer-encoding'] === undefined,
    `a buffered HTML page declares its exact Content-Length and is not chunked (cl=${bufferedIdentity.headers['content-length']}, body=${bufferedIdentity.body.length}B, te=${bufferedIdentity.headers['transfer-encoding']})`,
  );
  const bufferedGzip = await rawGet(hookBase, '/nope', { 'accept-encoding': 'gzip' });
  assert(
    bufferedGzip.headers['content-encoding'] === 'gzip'
      && bufferedGzip.headers['content-length'] === String(bufferedGzip.body.length)
      && bufferedGzip.headers['transfer-encoding'] === undefined,
    `the compressed buffered page declares the compressed Content-Length and is not chunked (cl=${bufferedGzip.headers['content-length']}, body=${bufferedGzip.body.length}B, te=${bufferedGzip.headers['transfer-encoding']})`,
  );
  const streamedPage = await rawGet(hookBase, '/store');
  assert(
    streamedPage.headers['transfer-encoding'] === 'chunked' && streamedPage.headers['content-length'] === undefined,
    `a streamed page stays chunked with no Content-Length (te=${streamedPage.headers['transfer-encoding']}, cl=${streamedPage.headers['content-length']})`,
  );
} finally {
  prev.kill();
}
const hookServePort = await takePort(0);
const srv2 = spawn(process.execPath, [...TSX, 'serve'], {
  cwd: hooksDir,
  env: { ...process.env, PORT: String(hookServePort), rosetack_WORKERS: '1' },
});
let hookServeOut = '';
srv2.stdout.setEncoding('utf8').on('data', (c) => { hookServeOut += c; });
srv2.stderr.setEncoding('utf8').on('data', (c) => { hookServeOut += c; });
try {
  for (let i = 0; i < 100 && !hookServeOut.includes('onServe'); i++) {
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(hookServeOut.includes(`guard onServe port=${hookServePort} workers=1`), 'onServe runs in the worker with the port and the worker count');
  const served2 = await fetch(`http://localhost:${hookServePort}/`);
  assert(served2.status === 200 && served2.headers.get('x-plugin-hits') === '1', 'the served document carries the hook header too');
} finally {
  srv2.kill();
}
const tOnly = path.join(tmp, 'transform-only');
fs.mkdirSync(path.join(tOnly, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(tOnly, 'rosetack.config.js'), `export default [{ name: 'marker-transform-only', capabilities: ['compiler:transform'], transform(code) { return code; } }];\n`);
fs.writeFileSync(path.join(tOnly, 'src', 'pages', 'index.rose'), `<script>\n  let n = $state(1);\n</script>\n\n<h1>plain {n()}</h1>\n`);
const tBuilt = await run(['build'], tOnly);
assert(tBuilt.code === 0, 'a transform-only project builds');
const tServer = fs.readFileSync(path.join(tOnly, 'dist', 'server.js'), 'utf8');
assert(!tServer.includes('marker-transform-only'), 'a transform-only config is NOT bundled into the server (no runtime hook, no config import)');
assert(tServer.includes('runRequestHooks'), 'the no-op runners are still exported, so the servers call them unconditionally');

const plugCache = path.join(tmp, 'plugcache');
fs.mkdirSync(path.join(plugCache, 'src', 'pages'), { recursive: true });
const plugCounter = path.join(plugCache, 'calls.log');
const plugSrc = (marker) => `import { appendFileSync } from 'node:fs';\nconst counter = ${JSON.stringify(plugCounter)};\nexport default [{ name: 'marker-cache', capabilities: ['compiler:transform'], transform(code) { appendFileSync(counter, 'x'); return code.replaceAll('MARKER', '${marker}'); } }];\n`;
fs.writeFileSync(path.join(plugCache, 'my-plugin.mjs'), plugSrc('PLUGINIZED'));
fs.writeFileSync(path.join(plugCache, 'rosetack.config.js'), `export { default } from './my-plugin.mjs';\n`);
fs.writeFileSync(path.join(plugCache, 'src', 'pages', 'index.rose'), `<p>MARKER page</p>\n`);
const pc1 = await run(['build'], plugCache);
assert(pc1.code === 0, `a transform-plugin project builds (stderr: ${pc1.err.slice(0, 200)})`);
assert(fs.readFileSync(path.join(plugCache, 'dist', 'index.html'), 'utf8').includes('PLUGINIZED'), 'the plugin transform lands in the built page');
const callsAfterCold = fs.existsSync(plugCounter) ? fs.readFileSync(plugCounter, 'utf8').length : 0;
assert(callsAfterCold >= 1, 'the transform ran on the cold build');
const pc2 = await run(['build'], plugCache);
assert(pc2.code === 0, 'the transform-plugin project rebuilds');
assert(fs.readFileSync(path.join(plugCache, 'dist', 'index.html'), 'utf8').includes('PLUGINIZED'), 'the cached result still carries the transform (no stale pre-plugin output)');
const callsAfterWarm = fs.existsSync(plugCounter) ? fs.readFileSync(plugCounter, 'utf8').length : 0;
assert(callsAfterWarm === callsAfterCold, 'the rebuild hit the compile cache: the transform did not run again (plugin projects are cached too)');
fs.writeFileSync(path.join(plugCache, 'my-plugin.mjs'), plugSrc('PLUGINIZED2'));
const pc3 = await run(['build'], plugCache);
assert(pc3.code === 0, 'the project rebuilds after the plugin changed');
assert(fs.readFileSync(path.join(plugCache, 'dist', 'index.html'), 'utf8').includes('PLUGINIZED2'), 'editing the plugin transform invalidates the cache (the new transform lands)');

{
  const dbDir = path.join(tmp, 'doublebuild');
  fs.mkdirSync(path.join(dbDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dbDir, 'src', 'pages', 'index.rose'), `<p>db-marker</p>\n`);
  fs.writeFileSync(path.join(dbDir, 'src', 'pages', 'two.rose'), `<p>second page</p>\n`);
  const dbOut = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'tests', 'double-build.mts'), dbDir], { cwd: REPO });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  assert(dbOut.code === 0, `the in-process double build runs (stderr: ${dbOut.err.slice(0, 200)})`);
  const db = JSON.parse(dbOut.out.trim().split('\n').pop());
  assert(db.mtimeAfterFirst > 0, 'the first build wrote the intermediates');
  assert(db.mtimeAfterSecond === db.mtimeAfterFirst, 'the hot rebuild left unchanged intermediates untouched (no rewrite, same mtime)');
  assert(db.serverUnchanged, 'the hot rebuild still produced the identical server bundle (the skip never serves stale bytes)');
}

{
  const prDir = path.join(tmp, 'prerender-skip');
  fs.mkdirSync(path.join(prDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(prDir, 'src', 'pages', 'index.rose'), `<p>pr-marker</p>\n`);
  fs.writeFileSync(path.join(prDir, 'src', 'pages', 'gone.rose'), `<p>will be deleted</p>\n`);
  const pr1 = await run(['build'], prDir);
  assert(pr1.code === 0, 'the prune-skip fixture builds');
  const prHome = path.join(prDir, 'dist', 'index.html');
  assert(fs.existsSync(prHome) && fs.readFileSync(prHome, 'utf8').includes('pr-marker'), 'the home route prerendered');
  const prGone = path.join(prDir, 'dist', 'gone', 'index.html');
  assert(fs.existsSync(prGone), 'the second route prerendered');
  const prMtime = fs.statSync(prHome).mtimeMs;
  await new Promise((r) => setTimeout(r, 25));
  const pr2 = await run(['build'], prDir);
  assert(pr2.code === 0, 'the fixture rebuilds');
  assert(fs.statSync(prHome).mtimeMs === prMtime, 'an unchanged route was not rewritten (the prune no longer deletes what the write pass recreates)');
  assert(fs.readFileSync(prHome, 'utf8').includes('pr-marker'), 'the skipped route still carries its content');
  fs.rmSync(path.join(prDir, 'src', 'pages', 'gone.rose'));
  const pr3 = await run(['build'], prDir);
  assert(pr3.code === 0, 'the fixture rebuilds after a route was removed');
  assert(!fs.existsSync(prGone), "a removed route's prerendered file is pruned (no stale page served)");
}

const compsDir = path.join(tmp, 'comps');
fs.mkdirSync(path.join(compsDir, 'src', 'components', 'ui'), { recursive: true });
fs.mkdirSync(path.join(compsDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(compsDir, 'src', 'components', 'ui', 'Card.rose'), `<script>
  export let title = 'untitled';
  export let tone = 'calm';
  export let onLike = null;
  let likes = $state(0);
  function like() {
    $setState('likes', likes() + 1);
    if (onLike) onLike(likes());
  }
</script>

<style>
  .card { border: 1px solid #ccc; padding: 0.5rem; }
  .card h3 { margin: 0 0 0.25rem; }
</style>

<div class="card">
  <h3>{title}</h3>
  <p>tone: {tone} - likes {likes()}</p>
  <button on:click={like}>like</button>
  <slot />
  <footer><slot name="foot" note={tone} /></footer>
</div>
`);
fs.writeFileSync(path.join(compsDir, 'src', 'components', 'Badge.rose'), `<script>
  export let label = 'badge';
</script>

<span class="badge">{label}</span>
`);
fs.writeFileSync(path.join(compsDir, 'src', 'components', 'Unused.rose'), `<style>.unused { color: red; }</style>\n<div class="unused">never imported</div>\n`);
fs.writeFileSync(path.join(compsDir, 'src', 'pages', 'index.rose'), `<script>
  import Card from '../components/ui/Card.rose';
  import Badge from '../components/Badge.rose';

  let liked = $state('nobody yet');
  function onLike(n) {
    $setState('liked', 'liked ' + n + ' times');
  }
</script>

<h1>components</h1>
<Card title="hello" tone="many" onLike={onLike}>
  <Badge label="inside the default slot" />
  <p>{liked}</p>
  <strong slot="foot">the foot sees note: {note}</strong>
</Card>
`);
fs.writeFileSync(path.join(compsDir, 'src', 'pages', 'list.rose'), `<script>
  import Card from '../components/ui/Card.rose';

  let rows = $data(async () => [{ id: 1, t: 'one' }, { id: 2, t: 'two' }]);
</script>

<h1>a list of cards</h1>
{#each rows() as row}
  <Card title={row.t}>
    <p>row {row.id}</p>
  </Card>
{/each}
`);
const compsBuilt = await run(['build'], compsDir);
assert(compsBuilt.code === 0, `a project with imported components builds (stderr: ${compsBuilt.err.slice(0, 300)})`);
const compsHome = fs.readFileSync(path.join(compsDir, 'dist', 'index.html'), 'utf8');
const compsStyles = fs.readFileSync(path.join(compsDir, 'dist', 'styles.css'), 'utf8');
const compsServer = fs.readFileSync(path.join(compsDir, 'dist', 'server.js'), 'utf8');
assert(compsHome.includes('<h3><!--') && compsHome.includes('hello</h3>'), 'a passed prop renders inside the component');
assert(/tone: <!--[^>]*-->many/.test(compsHome), 'an expression prop is evaluated in the PARENT scope and passed down');
assert(compsHome.includes('calm'), 'the component\'s own default applies when the prop is omitted');
assert(compsHome.includes('<span class="badge">') && compsHome.includes('inside the default slot'), 'a component nested in the default slot renders (the import graph is followed transitively)');
assert(compsHome.includes('the foot sees note: ') && /the foot sees note: <!--[^>]*-->many/.test(compsHome), 'a named slot receives the child\'s scoped prop (note = tone)');
assert(compsHome.includes('nobody yet'), 'a bare state read in the template auto-calls ({liked}, not {liked()})');
assert(/likes <!--[^>]*-->0/.test(compsHome), 'component state is namespaced per component (two Cards do not share one signal)');
assert(/data-on-click="like#/.test(compsHome), 'the component\'s own on:click handler is wired like any other (the component-scope suffix is part of the wiring)');
assert(compsStyles.includes('[data-rosetack-c="components/ui/Card"] .card'), 'the component\'s styles are scoped by its own file path');
assert(!compsStyles.includes('.unused'), 'an unimported component\'s styles never reach the stylesheet');
assert(!compsServer.includes('never imported'), 'an unimported component is in neither bundle');
assert(!fs.existsSync(path.join(compsDir, 'dist', 'components')), 'a component is not a route (no dist/components/)');
assert(compsBuilt.out.includes('/  client JS') && compsBuilt.out.includes('imported component Card.rose needs the client'), 'needsClient propagates up the import graph and the report names the component');
assert(compsHome.includes('__rosetack_state'), 'the page that renders an interactive component ships the bundle');
const compsList = fs.readFileSync(path.join(compsDir, 'dist', 'list', 'index.html'), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '');
assert((compsList.match(/class="card"/g) ?? []).length === 2, 'a component inside {#each} renders once per row');
assert(compsList.includes('one') && compsList.includes('two'), 'each row passes its own prop value');
assert(/row <!--[^>]*-->1/.test(compsList) && /row <!--[^>]*-->2/.test(compsList), 'the loop item resolves in the slot content and stays out of the prose');
assert(!compsHome.includes('[object Promise]'), 'a component renders synchronously inside its parent (no Promise in the document)');

// A nested {#each} reads the OUTER item: before the unique-scope fix the inner rename
// reused __s/__i and shadowed the outer row …
const nestDir = path.join(tmp, 'nestedeach');
fs.mkdirSync(path.join(nestDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(nestDir, 'src', 'pages', 'index.rose'), `
<script>
  const rows = [
    { name: 'alpha', cells: [{ v: 'a1' }, { v: 'a2' }] },
    { name: 'beta', cells: [{ v: 'b1' }] },
  ];
</script>
{#each rows as row}
  <div class="row">{row.name}</div>
  {#each row.cells as cell}
    <span class="cell" data-row={row.name}>{cell.v}</span>
  {/each}
{/each}
`);
const nestBuilt = await run(['build'], nestDir);
assert(nestBuilt.code === 0, `a nested {#each} builds (stderr: ${nestBuilt.err.slice(0, 300)})`);
const nestHome = fs.readFileSync(path.join(nestDir, 'dist', 'index.html'), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '');
assert(nestHome.includes('alpha') && nestHome.includes('beta'), 'the outer rows render');
assert(nestHome.includes('a1') && nestHome.includes('b1'), 'the inner rows render');
assert(nestHome.includes('data-row="alpha"') && nestHome.includes('data-row="beta"'),
  'a nested row still sees the OUTER item (no __s shadowing)');
assert(nestHome.includes('data-row="a1"') === false, 'the inner item never bleeds into the outer read');

// A typed function parameter that shares a state name is a SHADOW, not a state read:
// bindingNames used to take the type annotation as the binding name …
const typedDir = path.join(tmp, 'typedparam');
fs.mkdirSync(path.join(typedDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(typedDir, 'src', 'pages', 'index.rose'), `
<script>
  let q = $state('typed');

  function kind(q: string) { return q === 'typed'; }
</script>
<p>q is {q}</p>
`);
const typedBuilt = await run(['build'], typedDir);
assert(typedBuilt.code === 0, `a typed parameter builds (stderr: ${typedBuilt.err.slice(0, 300)})`);
const typedHome = fs.readFileSync(path.join(typedDir, 'dist', 'index.html'), 'utf8');
assert(!/q\(\)\s*===/.test(typedHome), 'a typed function parameter is never callified');
assert(typedHome.includes('typed'), 'the state still renders its value');

const badBase = path.join(tmp, 'badcomps');
const badCase = async (name, files, needle) => {
  const dir = path.join(badBase, name);
  fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const r = await run(['build'], dir);
  assert(r.code !== 0 && r.err.includes(needle), `${name}: ${needle}`);
};
await badCase('data-in-component', {
  'src/components/Widget.rose': `<script>\n  let v = $data(async () => 1);\n</script>\n<div>{v()}</div>\n`,
  'src/pages/index.rose': `<script>\n  import Widget from '../components/Widget.rose';\n</script>\n<Widget />\n`,
}, '$data() is not allowed in a component');
await badCase('missing-import', {
  'src/pages/index.rose': `<script>\n  import Ghost from '../components/Ghost.rose';\n</script>\n<Ghost />\n`,
}, "cannot import '../components/Ghost.rose'");
await badCase('unclosed-tag', {
  'src/components/Widget.rose': `<script>\n  export let label = 'w';\n</script>\n<span>{label}</span>\n`,
  'src/pages/index.rose': `<script>\n  import Widget from '../components/Widget.rose';\n</script>\n<Widget label="x">\n`,
}, 'unclosed <Widget>');
await badCase('nested-slot-attr', {
  'src/components/Widget.rose': `<script>\n  export let label = 'w';\n</script>\n<div><slot /></div>\n`,
  'src/pages/index.rose': `<script>\n  import Widget from '../components/Widget.rose';\n</script>\n<Widget><span slot="cell"><b slot="cell">x</b></span></Widget>\n`,
}, 'slot=');

const actDir = path.join(tmp, 'actions');
fs.mkdirSync(path.join(actDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(actDir, 'src', 'pages', 'index.rose'), `<script>
  export async function beforeAction(name, form) {
    if (name === 'sign' && !String(form.get('name') ?? '').trim()) {
      throw new ActionError('A signature needs a name.', 422, 'name');
    }
  }

  export async function sign(form) {
    const name = String(form.get('name') ?? '').trim();
    return { guests: $prepend(name), meta: $merge({ last: name }) };
  }

  let guests = $state(['seed']);
  let meta = $state({ hits: 0 });
</script>

<h1>actions</h1>
{#boundary}
  <form method="POST">
    <input name="name" aria-label="name">
    <button type="submit">sign</button>
  </form>
{/boundary}
<p>last: {meta().last ?? 'none'}</p>
<ul>
  {#each guests() as g}<li>{g}</li>{/each}
</ul>
`);
const actBuilt = await run(['build'], actDir);
assert(actBuilt.code === 0, `a project using the action model builds (stderr: ${actBuilt.err.slice(0, 300)})`);
const actServer = await import(pathToFileURL(path.join(actDir, 'dist', 'server.js')).href);
const post = (name, fields) => {
  const form = new FormData();
  form.append('__action', name);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return actServer.renderPage('/', form);
};
const veto = await post('sign', { name: '   ' });
assert(veto.status === 422, `a guard veto answers 422, not a 500 (got ${veto.status})`);
assert(JSON.parse(veto.state).actionError?.field === 'name', 'the failure names the offending field for the form UI');
assert(veto.html.includes('A signature needs a name.'), 'the page renders with the failure message in it');
assert(!veto.html.includes('<form'), 'the boundary around the action contains the failure instead of rendering the form');
const signed = await post('sign', { name: 'Ada' });
assert(signed.status === 200, 'a successful action answers 200');
const signedLis = [...signed.html.matchAll(/<li><!--[^>]*-->([^<]*)</g)].map((m) => m[1]);
assert(signedLis.join(',') === 'Ada,seed', `the prepend patch applies exactly once, to the declared state (${signedLis.join(',')})`);
assert(/last: <!--[^>]*-->Ada/.test(signed.html), 'the merge patch fills the key the action set and keeps the rest');
assert(signed.html.includes('<form'), 'the boundary renders the form when the action succeeded');
const plain = await actServer.renderPage('/');
assert(plain.status === 200 && !plain.html.includes('Ada'), 'a plain GET re-renders from scratch: no stale delta survives the request');
assert(/last: <!--[^>]*-->none/.test(plain.html), 'the merged key is gone on the next request too');

const bugDir = path.join(tmp, 'bugfix');
fs.mkdirSync(path.join(bugDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(bugDir, 'src', 'pages', 'index.rose'), `<script>
  // P0-1: the query is read through $query(); routing itself matches the
  // pathname. P1-2: {@html} is trusted markup. The title below carries a
  // template literal INSIDE the expression - the case the old flat regex
  
  let q = $state($query().q ?? '');
  // The rune variants: $state.raw is plain state here (no deep proxy) and
  // $derived.by(fn) is $derived(fn()).
  let rawCount = $state.raw(2);
  let byDouble = $derived.by(() => rawCount() * 2);
  let snap = $state.snapshot({ a: 42 });
  let picked = $state(null);
  let boxW = $state(0);
  let boxH = $state(0);
  let topY = $state(0);
  let boxInd = $state(false);
  let note = $state('n');
  $inspect(q());
  $inspect(q()).with((...a) => void a);
  let hits = $data(async () => {
    const rows = [{ title: 'alpha', body: 'one <strong>bold</strong> word' }, { title: 'beta', body: 'two <em>tilted</em> words' }];
    const t = q().toLowerCase();
    return t ? rows.filter((r) => r.title.includes(t)) : rows;
  });
</script>

<head>
  <title>{q() ? \`term: \${q()}\` : 'all terms'} - RoseTack</title>
  <!-- A head-level <style> and a JSON-LD data block (bug report 2026.9.22
       11:46): a CMS theme system ships its per-request CSS and its structured
       data in <head>. Both used to be dropped by the server's head merge and
       by the client's applyHead. -->
  <style>.hit { color: #2e7d32; }</style>
  <script type="application/ld+json">{"@type":"SearchResultsPage"}</script>
</head>

<h1>term: {q() || 'none'}</h1>
<p class="raw">{rawCount()}+{byDouble()}</p>
<p class="snap">{snap.a}</p>
<input type="file" bind:files={picked}>
<div bind:clientWidth={boxW} bind:offsetHeight={boxH}>box</div>
<div bind:scrollTop={topY}>scroller</div>
<input type="checkbox" bind:indeterminate={boxInd}>
<div contenteditable="true" bind:textContent={note}>note</div>
<p>{@html hits()[0]?.body ?? ''}</p>
<ul>{#each hits() as h}<li>{@html h.body}</li>{/each}</ul>
<form method="GET" action="/">
  <input name="q" aria-label="q" value={q()}>
  <button type="submit">go</button>
</form>
`);
fs.writeFileSync(path.join(bugDir, 'src', 'pages', 'native.rose'), `<script>
  export async function action(form) {
    const name = String(form.get('name') ?? '').trim();
    if (!name) throw new ActionError('A name is needed.', 422, 'name');
    $setState('signed', [...(hasState('signed') ? signed() : []), name]);
  }
  let signed = $state([]);
</script>

{#if $actionError()}<p><strong>{$actionError().message}</strong></p>{/if}
<form method="POST">
  <input name="name" aria-label="name">
  <button type="submit">Sign</button>
</form>
<ul>{#each signed() as s}<li>{s}</li>{/each}</ul>
`);
fs.writeFileSync(path.join(bugDir, 'src', 'pages', 'buffered.rose'), `<script>
  export const buffer = true;
  let slow = $data(async () => 'buffered body');
</script>

<h1>buffered</h1><p>{slow()}</p>
`);
fs.writeFileSync(path.join(bugDir, 'src', 'pages', 'api', 'echo.rose'), `<script>
  export function GET(request) {
    return { said: new URL(request.url).searchParams.get('say') ?? '', viaQuery: $query().say ?? '' };
  }
</script>
`);
const bugBuilt = await run(['build'], bugDir);
assert(bugBuilt.code === 0, `the bug-report fixture builds (stderr: ${bugBuilt.err.slice(0, 300)})`);
const bugServer = await import(pathToFileURL(path.join(bugDir, 'dist', 'server.js')).href);
const text = (h) => h.replace(/<!--\u27e6[^>]*?\u27e7-->/g, '');

bugServer.setQuery({ q: 'alpha' });
const q1 = await bugServer.renderPage('/');
assert(q1.status === 200, 'a route rendered with a query answers 200');
assert(text(q1.html).includes('term: alpha'), '$query() reaches the render');
assert(q1.html.includes('<strong>bold</strong>'), '{@html} emits trusted markup verbatim');
assert(!q1.html.includes('&lt;strong&gt;'), '{@html} does not escape');
assert(text(q1.html).includes('<li>one <strong>bold</strong> word</li>'), '{@html} resolves inside an {#each} against the row');
assert(text(q1.html).includes('2+4'), '$state.raw and $derived.by compile to a signal and a thunk');
assert(text(q1.html).includes('42'), '$state.snapshot compiles to its plain argument');
assert(/<input type="file"[^>]*data-on-change/.test(q1.html), 'bind:files wires a change handler and writes no value back');
assert(q1.html.includes('data-bind-size-clientWidth="boxW"') && q1.html.includes('data-bind-size-offsetHeight="boxH"'), 'size bindings render one hook per kind, both on one element');
assert(q1.html.includes('data-bind-scroll-top="topY"'), 'bind:scrollTop renders the two-way scroll hook');
assert(q1.html.includes('data-bind-prop-indeterminate="boxInd"'), 'bind:indeterminate renders the property hook');
assert(q1.html.includes('data-bind-content-text="note"'), 'bind:textContent renders the content hook');
assert((q1.head ?? []).join('').includes('<title>term: alpha - RoseTack</title>'), 'a template literal inside a template expression compiles (it used to emit `term: $alpha`)');
assert((q1.head ?? []).join('').includes('<style>.hit { color: #2e7d32; }</style>'), 'a head-level <style> reaches the rendered document (the merge used to drop it)');
assert((q1.head ?? []).join('').includes('application/ld+json'), 'a JSON-LD data block reaches the rendered document');
assert(!(q1.head ?? []).join('').includes('<!--'), 'head comments are notes, not content (they are dropped at compile time)');
bugServer.setQuery({});
const q0 = await bugServer.renderPage('/');
assert(text(q0.html).includes('term: none'), 'a render with no query sees an empty one');
bugServer.setQuery({ say: 'hi' });
const echo = await bugServer.handleApi('GET', '/api/echo', new Request('http://localhost/api/echo?say=hi'));
const echoJson = await echo.json();
assert(echo.status === 200 && echoJson.said === 'hi' && echoJson.viaQuery === 'hi', 'an api handler reads the query from its Request and through $query()');
assert(bugServer.isBuffered('/buffered') === true, 'isBuffered() is true for a buffer = true route');
assert(bugServer.isBuffered('/') === false, 'isBuffered() is false for a normal route');
assert((bugServer.dynamicRoutes ?? []).includes('/buffered'), 'a buffer = true route is never prerendered (it must render per request to be buffered)');
const nativeBaked = fs.readFileSync(path.join(bugDir, 'dist', 'native', 'index.html'), 'utf8');
assert((nativeBaked.match(/<script/g) ?? []).length === 0, 'a pure native form page bakes with zero script tags');
assert(!nativeBaked.includes('id="app"'), 'the zero-JS document carries no #app wrapper');
// A zero-JS document still ships the shell's base stylesheet: the compiler's
// "no client runtime" verdict is about JavaScript, not CSS. What it must NOT
// carry is a hydration wrapper or any script (both checked above). Assert the
// typography is present exactly once so a duplicate app+shell style tag fails.
assert(nativeBaked.includes('font-family'), 'the zero-JS document keeps the shell typography');
assert((nativeBaked.match(/<style>/g) ?? []).length === 1, 'the zero-JS document carries exactly one stylesheet');
const formOf = (name) => {
  const f = new FormData();
  f.append('__action', 'action');
  if (name !== null) f.append('name', name);
  return f;
};
const adopted = await bugServer.renderPage('/native', formOf('ada'));
assert(adopted.status === 200 && text(adopted.html).includes('<li>ada</li>'), "an action's $setState seeds the state the re-render adopts");
const vetoed = await bugServer.renderPage('/native', formOf(''));
assert(vetoed.status === 422, 'a business failure answers 422 without JS');
assert(text(vetoed.html).includes('A name is needed.'), 'the failure is visible in the page');

const { createServer } = await import('node:net');
const occupied = await takePort(0);
const squatter = createServer(() => {});
// Bind the same loopback address the server uses: on Windows a socket on :: does
// not stop a second bind of 127.0.0.1 on the same port, and the hop would not happen.
await new Promise((r) => squatter.listen(occupied, '127.0.0.1', r));
const hopDir = path.join(tmp, 'hop');
fs.cpSync(path.join(REPO, 'example'), hopDir, { recursive: true });
try {
  const hop = spawn(process.execPath, [...TSX, 'preview'], {
    cwd: hopDir,
    env: { ...process.env, PORT: String(occupied) },
  });
  let hopOut = '';
  hop.stdout.setEncoding('utf8').on('data', (c) => { hopOut += c; });
  hop.stderr.setEncoding('utf8').on('data', (c) => { hopOut += c; });
  try {
    // Read the port out of the banner instead of guessing +1/+2: another listener on this
    // machine can own the next port too …
    let answered = null;
    for (let i = 0; i < 120; i++) {
      const m = hopOut.match(/preview at http:\/\/(localhost|127\.0\.0\.1):(\d+)/) ?? hopOut.match(/http:\/\/(localhost|127\.0\.0\.1):(\d+)/);
      if (m) {
        const bound = Number(m[2]);
        // Fetch the host the banner names: the dev server binds loopback only, and on
        // Windows `localhost` resolves to ::1 first, where a connect can hang.
        try {
          if ((await fetch(`http://${m[1]}:${bound}/`)).status === 200) { answered = bound; break; }
        } catch {  }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert(answered !== null, `a preview whose port is taken hops to a free one, says which, and serves (squatter still owns ${occupied})`);
    assert(answered !== occupied, `the hopped port is not the one the squatter holds (${occupied})`);
    assert(hopOut.includes(String(answered)), `the banner names the port it actually bound (${answered})`);
    assert(/compiler [0-9a-f]{8}/.test(hopOut), 'the banner names the compiler fingerprint (the "my fix did not ship" check)');
  } finally {
    hop.kill('SIGKILL');
  }
} finally {
  squatter.close();
  cleanupTmp(hopDir, 'rosetack-cli-hop-port');
}

// --strict-port: the same squatter, the opposite contract - a deploy script that checks a
// fixed URL must find its server THERE or not at all …
{
  const strictDir = path.join(tmp, 'strict-port');
  fs.cpSync(path.join(REPO, 'example'), strictDir, { recursive: true });
  const squatter2 = createServer(() => {});
  // Same loopback address as the server: on Windows a :: socket does not stop a
  // second bind of 127.0.0.1, and --strict-port would then start instead of failing.
  await new Promise((r) => squatter2.listen(occupied, '127.0.0.1', r));
  let strict;
  try {
    strict = spawn(process.execPath, [...TSX, 'preview', '--strict-port'], {
      cwd: strictDir,
      env: { ...process.env, PORT: String(occupied) },
    });
    let strictOut = '';
    strict.stdout.setEncoding('utf8').on('data', (c) => { strictOut += c; });
    strict.stderr.setEncoding('utf8').on('data', (c) => { strictOut += c; });
    const strictCode = await new Promise((resolve) => strict.on('exit', (code) => resolve(code)));
    assert(strictCode !== 0, `--strict-port exits non-zero when the port is taken (${occupied})`);
    assert(strictOut.includes(`port ${occupied} is in use`), 'the strict failure names the port');
    assert(strictOut.includes('--strict-port'), 'the strict failure names the flag and the way out');
    // No second listen to check: the process already EXITED with the strict
    // error - a hop would have kept it alive and listening instead.
  } finally {
    // Never leave a live server behind if the exit assertion never fired.
    if (strict && strict.exitCode === null) strict.kill('SIGKILL');
    squatter2.close();
    cleanupTmp(strictDir, 'rosetack-cli-strict-port');
  }
}

await badCase('node-import-in-page', {
  'src/pages/index.rose': `<script>\n  import { readFileSync } from 'node:fs';\n  let body = $state('x');\n</script>\n<p>{body}</p>\n`,
}, "cannot import 'node:fs' in a page or component");
await badCase('driver-import-in-component', {
  'src/components/Widget.rose': `<script>\n  import Database from 'better-sqlite3';\n  export let label = 'w';\n</script>\n<span>{label}</span>\n`,
  'src/pages/index.rose': `<script>\n  import Widget from '../components/Widget.rose';\n</script>\n<Widget />\n`,
}, "cannot import 'better-sqlite3' in a page or component");
const nodeMsg = await (async () => {
  const dir = path.join(badBase, 'node-msg');
  fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), `<script>\n  import pg from 'pg';\n</script>\n<p>x</p>\n`);
  return (await run(['build'], dir)).err;
})();
assert(nodeMsg.includes('src/pages/_middleware.rose') && nodeMsg.includes('pages/api/*.rose'), 'the failure names where the import belongs instead');
assert(nodeMsg.includes('index.rose'), 'the failure names the offending file');
const okDir = path.join(tmp, 'npmok');
fs.mkdirSync(path.join(okDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(okDir, 'src', 'pages', '_middleware.rose'), `<script>\n  import { readFileSync } from 'node:fs';\n  export async function handle(request) { getContext().build = typeof readFileSync === 'function'; }\n</script>\n`);
fs.writeFileSync(path.join(okDir, 'src', 'pages', 'index.rose'), `<script>\n  import type { Stats } from 'node:fs';\n  import { sparkle } from 'sparkle-fx';\n  let label = $state('typed import');\n  let s: Stats | null = null;\n  let fx = sparkle(3);\n</script>\n<p>{label} {fx}</p>\n`);
fs.writeFileSync(path.join(okDir, 'src', 'pages', 'api', 'stats.rose'), `<script>\n  import { readFileSync } from 'node:fs';\n  export function GET() { return { ok: typeof readFileSync === 'function' };\n}\n</script>\n`);
const pkgDir = path.join(okDir, 'node_modules', 'sparkle-fx');
fs.mkdirSync(pkgDir, { recursive: true });
fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'sparkle-fx', version: '1.0.0', type: 'module', main: 'index.mjs' }));
fs.writeFileSync(path.join(pkgDir, 'index.mjs'), `export function sparkle(n) { return 'x'.repeat(n); }\n`);
const okBuilt = await run(['build'], okDir);
assert(okBuilt.code === 0, `a page may import a browser-safe npm package (stderr: ${okBuilt.err.slice(0, 300)})`);
const okHome = fs.readFileSync(path.join(okDir, 'dist', 'index.html'), 'utf-8');
assert(text(okHome).includes('typed import xxx'), 'the npm package ships inside the single document, like every other dependency');
assert((okHome.match(/<script/g) ?? []).length === 0, 'an npm import does not by itself put the bundle in the document (the compiler still decides zero-JS)');

const servePort = await takePort(0);
const srv = spawn(process.execPath, [...TSX, 'serve'], {
  cwd: REPO,
  env: { ...process.env, PORT: String(servePort), rosetack_WORKERS: '2', rosetack_MAX_BODY: '200' },
});
let serveOut = '';
srv.stdout.setEncoding('utf8').on('data', (c) => { serveOut += c; });
srv.stderr.setEncoding('utf8').on('data', (c) => { serveOut += c; });
const serveBase = `http://localhost:${servePort}`;
try {
  // The first boot compiles the demo, and a cold compile cache (any src change
  // busts it) is the slowest thing this suite does - 15s was a coin flip on a
  // loaded machine and read as ECONNREFUSED instead of "still compiling".
  let up = false;
  for (let i = 0; i < 400; i++) {
    try { await fetch(serveBase + '/'); up = true; break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert(up, `rosetack serve comes up within 60s (output: ${serveOut.slice(-400)})`);
  const served = await fetch(serveBase + '/');
  assert(served.status === 200, 'rosetack serve answers the built home page');
  assert((await served.text()).includes('Guestbook'), 'the served document is the built one (serve never rebuilds on the fly)');
  assert(serveOut.includes('2 workers'), 'the banner names the worker count');
  await new Promise((r) => setTimeout(r, 250));
  const getLines = serveOut.split('\n').filter((l) => l.includes(' GET / 200 '));
  assert(getLines.length > 0, 'every request writes an access line');
  const last = getLines[getLines.length - 1];
  // The request id is an optional suffix: present when the render assigned one,
  // absent for a static asset. The line ends with `rid=<request id>` when the
  // render assigned one, so a log line joins the client's error report; the
  // shape before it is unchanged.
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \[w\d+\] GET \/ 200 \d+B [\d.]+(ms|us)( rid=[A-Za-z0-9._-]+)?$/.test(last), `the access line is greppable and worker-tagged: ${last}`);
  const http = await import('node:http');
  const get = (url) => new Promise((resolve, reject) => {
    http.get(url, { agent: new http.Agent({ keepAlive: false }) }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  const listening = serveOut.match(/worker (\d+) listening/g) ?? [];
  assert(listening.length === 2, `two worker processes are listening (${listening.length})`);
  const pids = () => new Set([...serveOut.matchAll(/\[w(\d+)\]/g)].map((m) => m[1]));
  for (let i = 0; i < 200 && pids().size < 2; i++) {
    await get(serveBase + '/');
    if (i % 20 === 19) await new Promise((r) => setTimeout(r, 200));
  }
  assert(pids().size === 2, `both workers answered traffic (distinct pids: ${[...pids()].join(', ')})`);
  const http2 = await import('node:http');
  const pin = () => new http2.Agent({ keepAlive: true, maxSockets: 1 });
  const req = (agent, url, init = {}) => new Promise((resolve, reject) => {
    const r = http2.request(url, { agent, ...init }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    if (init.body) r.write(init.body);
    r.end();
  });
  const signLines = () => serveOut.split('\n').filter((l) => l.includes('GET /sign 200'));
  const waitForSignPid = async (before) => {
    for (let i = 0; i < 100; i++) {
      const lines = signLines();
      if (lines.length > before) return lines[lines.length - 1].match(/\[w(\d+)\]/)?.[1] ?? null;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  };
  let agentA = pin();
  let agentB = pin();
  let pidA = null;
  let pidB = null;
  for (let i = 0; i < 50 && (!pidA || !pidB || pidA === pidB); i++) {
    agentA.destroy();
    agentB.destroy();
    agentA = pin();
    agentB = pin();
    const beforeA = signLines().length;
    await req(agentA, serveBase + '/sign');
    pidA = await waitForSignPid(beforeA);
    const beforeB = signLines().length;
    await req(agentB, serveBase + '/sign');
    pidB = await waitForSignPid(beforeB);
  }
  assert(!!pidA && !!pidB && pidA !== pidB, `two pinned sockets ride two different workers (${pidA}, ${pidB})`);
  const posted = await req(agentA, serveBase + '/sign', {
    method: 'POST',
    body: new URLSearchParams({ name: 'Cross Worker' }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert(posted.status === 200 && posted.body.includes('Cross Worker'), 'the action response on worker A carries the new signature');
  let crossed = false;
  for (let i = 0; i < 40 && !crossed; i++) {
    const r = await req(agentB, serveBase + '/sign');
    if (r.body.includes('Cross Worker')) crossed = true;
    else await new Promise((res) => setTimeout(res, 50));
  }
  assert(crossed, 'the signature crossed workers: worker B renders what worker A wrote ($store broadcast through the primary)');
  agentA.destroy();
  agentB.destroy();
  const big = await fetch(serveBase + '/api/hello', { method: 'POST', body: 'x'.repeat(400) });
  assert(big.status === 413, `an oversized body is refused with 413 (got ${big.status})`);
  const small = await fetch(serveBase + '/api/hello', {
    method: 'POST',
    body: new URLSearchParams({ name: 'x'.repeat(30) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert(small.status === 200, 'a body under the limit still runs');
} finally {
  srv.kill();
}
let bindable = false;
for (let i = 0; i < 20 && !bindable; i++) {
  bindable = (await takePort(servePort)) !== null;
  if (!bindable) await new Promise((r) => setTimeout(r, 250));
}
assert(bindable, 'no orphan worker holds the port after the primary dies');

// The prod server's hot cache replays memoized headers captured from the edge response …
const hotDir = path.join(tmp, 'hotserve');
fs.mkdirSync(path.join(hotDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(hotDir, 'src', 'pages', 'index.rose'), `<script>\n  const ctx = getContext();\n</script>\n<h1>hot head</h1>\n<p>${'x'.repeat(2000)}</p>\n<p>{ctx ? 'ctx' : 'no'}</p>\n`);
const hotBuilt = await run(['build'], hotDir);
assert(hotBuilt.code === 0, `the hot-cache fixture builds (stderr: ${hotBuilt.err.slice(0, 200)})`);
assert(!fs.existsSync(path.join(hotDir, 'dist', 'index.html')), 'the fixture route is dynamic (nothing baked, every request renders)');
// Static roots are public directories only: the project beside dist/ carries
// build config and source, and none of it may answer 200. dist/package.json is
// {"type":"module"} metadata, not a public asset either.
fs.writeFileSync(path.join(hotDir, 'package.json'), JSON.stringify({ name: 'hotserve-secret', version: '9.9.9' }));
fs.writeFileSync(path.join(hotDir, 'rosetack.config.js'), 'export default [];\n');
fs.writeFileSync(path.join(hotDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
fs.writeFileSync(path.join(hotDir, 'robots.txt'), 'User-agent: *\nDisallow: /private\n');
fs.mkdirSync(path.join(hotDir, '.git'), { recursive: true });
fs.writeFileSync(path.join(hotDir, '.git', 'config.json'), '{"token":"git-secret"}\n');
fs.mkdirSync(path.join(hotDir, 'node_modules', 'leak'), { recursive: true });
fs.writeFileSync(path.join(hotDir, 'node_modules', 'leak', 'index.js'), 'module.exports = "leak";\n');
fs.writeFileSync(path.join(hotDir, 'src', 'secret.json'), '{"token":"src-secret"}\n');
fs.mkdirSync(path.join(hotDir, 'public'), { recursive: true });
fs.writeFileSync(path.join(hotDir, 'public', 'after-build.txt'), 'public file written after the build\n');
fs.writeFileSync(path.join(hotDir, 'public', '.hidden.json'), '{"token":"dot-secret"}\n');
fs.writeFileSync(path.join(hotDir, 'dist', 'probe.txt'), 'dist asset\n');
const hotPort = await takePort(0);
const hot = spawn(process.execPath, [path.join(hotDir, 'dist', 'prod.mjs')], {
  cwd: hotDir,
  env: { ...process.env, PORT: String(hotPort), rosetack_WORKERS: '1' },
});
try {
  const hotBase = `http://localhost:${hotPort}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(hotBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  for (const [p, why] of [
    ['/package.json', 'the project package.json'],
    ['/rosetack.config.js', 'the project config'],
    ['/tsconfig.json', 'the project tsconfig'],
    ['/.git/config.json', 'the git metadata'],
    ['/node_modules/leak/index.js', 'a dependency file'],
    ['/src/secret.json', 'the app source'],
    ['/.hidden.json', 'a dotfile under public/'],
  ]) {
    const s = (await fetch(hotBase + p)).status;
    assert(s !== 200, `${why} is not a static asset (${p} -> ${s})`);
  }
  const hotRobots = await fetch(hotBase + '/robots.txt');
  assert(hotRobots.status === 200 && (await hotRobots.text()).includes('User-agent:'), 'a root-level robots.txt is still served');
  const hotPub = await fetch(hotBase + '/after-build.txt');
  assert(hotPub.status === 200 && (await hotPub.text()).includes('public file'), 'public/ stays a static root');
  const probe = await fetch(hotBase + '/probe.txt');
  const probeEtag = probe.headers.get('etag');
  assert(probe.status === 200 && Boolean(probeEtag), 'a normal dist asset still serves with its ETag');
  const notModified = await fetch(hotBase + '/probe.txt', { headers: { 'if-none-match': probeEtag } });
  assert(notModified.status === 304, 'the ETag still revalidates to 304');
  const http3 = await import('node:http');
  const gzHead = (url) => new Promise((resolve, reject) => {
    http3.get(url, { agent: new http3.Agent({ keepAlive: false }), headers: { 'accept-encoding': 'gzip' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.headers));
    }).on('error', reject);
  });
  const miss = await gzHead(hotBase + '/');
  assert(miss['content-encoding'] === 'gzip', 'the prod server negotiates gzip on the rendered path');
  assert(miss['vary'] === 'Accept-Encoding', `the rendered path declares the negotiation dimension (got ${miss['vary']})`);
  await new Promise((r) => setTimeout(r, 400));
  const hit = await gzHead(hotBase + '/');
  assert(hit['content-encoding'] === 'gzip', 'the hot-cache path negotiates gzip too');
  assert(hit['vary'] === 'Accept-Encoding', `the hot-cache replay declares the negotiation dimension (got ${hit['vary']})`);
} finally {
  hot.kill();
}

// The invalidation race: a POST used to clear the hot cache at the TOP of its handler -
// before the app's write, which commits inside handle() …
const raceDir = path.join(tmp, 'hotrace');
fs.mkdirSync(path.join(raceDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(raceDir, 'src', 'pages', 'slow.rose'), `<script>\n  const ctx = getContext();\n  const g = globalThis;\n  g.__rosetack_t_r56_slow = (g.__rosetack_t_r56_slow ?? 0) + 1;\n  let slow = $data(async () => { await new Promise((r) => setTimeout(r, 300)); return 'slow'; });\n</script>\n<h1>n {g.__rosetack_t_r56_slow}</h1>\n<p>{slow()}</p>\n`);
fs.writeFileSync(path.join(raceDir, 'src', 'pages', 'ping.rose'), `<script>\n  const ctx = getContext();\n</script>\n<h1>ping</h1>\n`);
fs.mkdirSync(path.join(raceDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(raceDir, 'src', 'pages', 'api', 'touch.rose'), `<script>\n  export async function POST() { return { ok: true }; }\n</script>\n`);
// A public max-age route stays hot-cacheable, so the revalidate endpoint below still has
// a hot entry to drop (a no-cache document is never stored any more).
fs.writeFileSync(path.join(raceDir, 'src', 'pages', 'rev.rose'), `<script>\n  export const headers = { 'cache-control': 'public, max-age=60' };\n  const ctx = getContext();\n  const g = globalThis;\n  g.__rosetack_t_r56_rev = (g.__rosetack_t_r56_rev ?? 0) + 1;\n</script>\n<h1>r {g.__rosetack_t_r56_rev}</h1>\n`);
const raceBuilt = await run(['build'], raceDir);
assert(raceBuilt.code === 0, `the race fixture builds (stderr: ${raceBuilt.err.slice(0, 200)})`);
const racePort = await takePort(0);
const race = spawn(process.execPath, [path.join(raceDir, 'dist', 'prod.mjs')], {
  cwd: raceDir,
  env: { ...process.env, PORT: String(racePort), rosetack_REVALIDATE_TOKEN: 'r56-token' },
});
let raceOut = '';
race.stdout.setEncoding('utf8').on('data', (c) => { raceOut += c; });
race.stderr.setEncoding('utf8').on('data', (c) => { raceOut += c; });
const countOf = (html, letter) => {
  const m = new RegExp(letter + ' <!--⟦m:\\d+⟧-->(\\d+)').exec(html);
  return m ? Number(m[1]) : -1;
};
try {
  const raceBase = `http://localhost:${racePort}`;
  for (let i = 0; i < 100; i++) {
    // Cookied on purpose: a cookieless first hit would fire the warm storm and
    // render every route once more, outside the counts below.
    try { await fetch(raceBase + '/ping', { headers: { cookie: 'ready=1' } }); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  // The boot warm renders every warmList route once through the handler (no cache involved) …
  for (let i = 0; i < 150; i++) {
    if (/\[rosetack\] warm \/slow /.test(raceOut) && /\[rosetack\] warm \/rev /.test(raceOut)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const get = (p, cookie) => fetch(raceBase + p, { headers: { cookie } }).then((r) => r.text());
  // The straddle: a second cookie's miss renders while a POST invalidates.
  const first = await get('/slow', 'a=1');
  const firstN = countOf(first, 'n');
  assert(firstN > 0, `the first miss renders and memoizes (got: ${first.slice(0, 80)})`);
  const mid = get('/slow', 'b=1');
  await new Promise((r) => setTimeout(r, 100));
  const posted = await fetch(raceBase + '/api/touch', { method: 'POST', headers: { cookie: 'a=1', 'content-type': 'application/json' }, body: '{}' });
  assert(posted.status < 500, `the mutating POST answers (got ${posted.status})`);
  await mid;
  const third = await get('/slow', 'b=1');
  assert(countOf(third, 'n') === firstN + 2, `a render that straddled an invalidation does not store its stale bytes (first ${firstN}, after ${countOf(third, 'n')})`);
  // The revalidate endpoint short-circuited ahead of the non-GET clear, so it used to drop
  // only the render memo and leave the hot cache serving the pre-revalidation bytes for a …
  const rev1 = await get('/rev', 'a=1');
  const rev1N = countOf(rev1, 'r');
  assert(rev1N > 0, `the revalidate fixture renders and memoizes (got: ${rev1.slice(0, 80)})`);
  const revHit = await get('/rev', 'a=1');
  assert(countOf(revHit, 'r') === rev1N, 'the second read is the hot replay (same bytes)');
  const revalidated = await fetch(raceBase + '/__rosetack/revalidate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rosetack-token': 'r56-token' },
    body: JSON.stringify({ all: true }),
  });
  assert(revalidated.status === 200, `the revalidate endpoint answers (got ${revalidated.status})`);
  const rev2 = await get('/rev', 'a=1');
  assert(countOf(rev2, 'r') === rev1N + 1, `an explicit revalidation drops the hot entry too, not just the render memo (before ${rev1N}, after ${countOf(rev2, 'r')})`);
} finally {
  race.kill();
}

// The response exit used to write set-cookie with one setHeader per forEach value:
// setHeader replaces, so a multi-cookie response (session + csrf, say) kept only the last
// one …
const cookieDir = path.join(tmp, 'multicookie');
fs.mkdirSync(path.join(cookieDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(cookieDir, 'src', 'pages', 'api', 'login.rose'), `<script>
  export async function POST() {
    const res = new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    res.headers.append('set-cookie', 'session=abc; Path=/; HttpOnly');
    res.headers.append('set-cookie', 'csrf=xyz; Path=/');
    res.headers.append('set-cookie', 'theme=dark; Path=/; Max-Age=600');
    return res;
  }
</script>
`);
fs.writeFileSync(path.join(cookieDir, 'src', 'pages', 'api', 'prefs.rose'), `<script>
  export async function GET() {
    const res = new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    res.headers.append('set-cookie', 'seen=one; Path=/');
    res.headers.append('set-cookie', 'seen2=two; Path=/');
    return res;
  }
</script>
`);
const cookieBuilt = await run(['build'], cookieDir);
assert(cookieBuilt.code === 0, `the cookie fixture builds (stderr: ${cookieBuilt.err.slice(0, 200)})`);
const cookiePort = await takePort(0);
const cookieSrv = spawn(process.execPath, [path.join(cookieDir, 'dist', 'prod.mjs')], {
  cwd: cookieDir,
  env: { ...process.env, PORT: String(cookiePort) },
});
let cookieOut = '';
cookieSrv.stdout.setEncoding('utf8').on('data', (c) => { cookieOut += c; });
cookieSrv.stderr.setEncoding('utf8').on('data', (c) => { cookieOut += c; });
try {
  const cookieBase = `http://localhost:${cookiePort}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(cookieBase + '/api/prefs'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const loginRes = await fetch(cookieBase + '/api/login', { method: 'POST' });
  assert(loginRes.status === 200, `the cookie fixture answers (got ${loginRes.status})`);
  const loginCookies = loginRes.headers.getSetCookie?.() ?? [];
  assert(loginCookies.length === 3, `the multi-cookie response keeps every Set-Cookie header (got ${loginCookies.length}: ${loginCookies.join(' | ')})`);
  const cookieNames = loginCookies.map((c) => c.split('=')[0]);
  assert(cookieNames.includes('session') && cookieNames.includes('csrf') && cookieNames.includes('theme'), 'the session, csrf and theme cookies all survive the exit');
  assert(loginCookies.some((c) => c.startsWith('session=abc') && /HttpOnly/i.test(c)), 'the session cookie keeps its value and its attributes');
  const prefs1 = await fetch(cookieBase + '/api/prefs');
  const prefs1Cookies = prefs1.headers.getSetCookie?.() ?? [];
  assert(prefs1Cookies.length === 2, `the GET response carries both cookies (got ${prefs1Cookies.length}: ${prefs1Cookies.join(' | ')})`);
  const prefs2 = await fetch(cookieBase + '/api/prefs');
  const prefs2Cookies = prefs2.headers.getSetCookie?.() ?? [];
  assert(prefs2Cookies.length === 2, `the hot-cache replay keeps both cookies (got ${prefs2Cookies.length}: ${prefs2Cookies.join(' | ')})`);
} finally {
  cookieSrv.kill();
}

// The hot cache is a SHARED store, and its key used to name only the path and the cookie -
// so the first language rendered was replayed to every other language for a whole TTL …
const langDir = path.join(tmp, 'hotlang');
fs.mkdirSync(path.join(langDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'echo.rose'), `<script>
  export async function GET(request) {
    const al = request.headers.get('accept-language') || 'none';
    const g = globalThis;
    g.__rosetack_t_r58_echo = (g.__rosetack_t_r58_echo ?? 0) + 1;
    return new Response(JSON.stringify({ al, n: g.__rosetack_t_r58_echo }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
</script>
`);
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'varyroute.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_vary = (g.__rosetack_t_r58_vary ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_vary }), { status: 200, headers: { 'content-type': 'application/json', vary: 'x-custom' } });
  }
</script>
`);
// A route can make its own private negotiation header safe by declaring it: `export const
// hotVary` folds the header into the cache key AND into the warm render that fills it …
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'hotdim.rose'), `<script>
  export const hotVary = ['x-rv-url'];
  export async function GET(request) {
    const rv = request.headers.get('x-rv-url') || 'none';
    const g = globalThis;
    g.__rosetack_t_r59_dim = (g.__rosetack_t_r59_dim ?? 0) + 1;
    return new Response(JSON.stringify({ rv, n: g.__rosetack_t_r59_dim }), { status: 200, headers: { 'content-type': 'application/json', vary: 'x-rv-url' } });
  }
</script>
`);
// The other half of the same rule: accept-language is a dimension the key has
// always carried, so a route that declares Vary on it must stay cacheable -
// partitioned per language - rather than lose the cache for the whole route.
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'langvary.rose'), `<script>
  export async function GET(request) {
    const al = request.headers.get('accept-language') || 'none';
    const g = globalThis;
    g.__rosetack_t_r59_lang = (g.__rosetack_t_r59_lang ?? 0) + 1;
    return new Response(JSON.stringify({ al, n: g.__rosetack_t_r59_lang }), { status: 200, headers: { 'content-type': 'application/json', vary: 'accept-language' } });
  }
</script>
`);
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'nostore.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_nostore = (g.__rosetack_t_r58_nostore ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_nostore }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
</script>
`);
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'encvary.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_encvary = (g.__rosetack_t_r58_encvary ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_encvary }), { status: 200, headers: { 'content-type': 'application/json', vary: 'accept-encoding' } });
  }
</script>
`);
// The boundary on the other side: the framework's own dynamic documents carry
// `cache-control: no-cache` (browsers revalidate HTML every visit) …
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'nocache.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_nocache = (g.__rosetack_t_r58_nocache ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_nocache }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' } });
  }
</script>
`);
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'mustrevalidate.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_mustrevalidate = (g.__rosetack_t_r58_mustrevalidate ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_mustrevalidate }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, must-revalidate, max-age=60' } });
  }
</script>
`);
fs.writeFileSync(path.join(langDir, 'src', 'pages', 'api', 'zeroage.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r58_zeroage = (g.__rosetack_t_r58_zeroage ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r58_zeroage }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=0' } });
  }
</script>
`);
const langBuilt = await run(['build'], langDir);
assert(langBuilt.code === 0, `the hot-language fixture builds (stderr: ${langBuilt.err.slice(0, 200)})`);
const langPort = await takePort(0);
const lang = spawn(process.execPath, [path.join(langDir, 'dist', 'prod.mjs')], {
  cwd: langDir,
  env: { ...process.env, PORT: String(langPort), rosetack_WORKERS: '1' },
});
let langOut = '';
lang.stdout.setEncoding('utf8').on('data', (c) => { langOut += c; });
lang.stderr.setEncoding('utf8').on('data', (c) => { langOut += c; });
try {
  const langBase = `http://localhost:${langPort}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(langBase + '/api/echo', { headers: { cookie: 'a=1' } }); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const getJson = (p, al) => fetch(langBase + p, { headers: { cookie: 'a=1', 'accept-language': al } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const dimJson = (p, rv) => fetch(langBase + p, { headers: { cookie: 'a=1', 'accept-language': 'en-US', 'x-rv-url': rv } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  // The language partition: the same path + cookie, negotiated differently,
  // must render its own bytes - not replay the first language's.
  const en = await getJson('/api/echo', 'en-US');
  assert(en.status === 200 && en.body.al === 'en-US', `the first language renders (got ${en.status} ${JSON.stringify(en.body)})`);
  const fr = await getJson('/api/echo', 'fr-FR');
  assert(fr.body.al === 'fr-FR', `a second language gets its own render, not the first language's replay (got ${JSON.stringify(fr.body)})`);
  // The positive lock on the same route: an identical negotiation profile is still replayed
  // - the cache works, it is just partitioned correctly now.
  const frAgain = await getJson('/api/echo', 'fr-FR');
  assert(frAgain.body.n === fr.body.n, `the same language replays the hot entry (the cache still works: ${fr.body.n} then ${frAgain.body.n})`);
  // A response that varies on a dimension the key does not carry never enters
  // the store: both reads render.
  const v1 = await getJson('/api/varyroute', 'en-US');
  const v2 = await getJson('/api/varyroute', 'en-US');
  assert(v2.body.n === v1.body.n + 1, `a route that varies beyond accept-encoding is never hot-cached (first ${v1.body.n}, second ${v2.body.n})`);
  // The same for a response that declares itself uncacheable.
  const n1 = await getJson('/api/nostore', 'en-US');
  const n2 = await getJson('/api/nostore', 'en-US');
  assert(n2.body.n === n1.body.n + 1, `a no-store response is never hot-cached (first ${n1.body.n}, second ${n2.body.n})`);
  // The boundary: accept-encoding is the one declared dimension the store already handles
  // (raw bytes, per-request re-negotiation), so it stays cacheable …
  const e1 = await getJson('/api/encvary', 'en-US');
  const e2 = await getJson('/api/encvary', 'en-US');
  assert(e2.body.n === e1.body.n, 'a route that varies only on accept-encoding stays hot-cached');
  // A shared store must not replay a response that demands revalidation before every
  // reuse. no-cache, must-revalidate and max-age=0 all forbid a hot replay …
  const c1 = await getJson('/api/nocache', 'en-US');
  const c2 = await getJson('/api/nocache', 'en-US');
  assert(c2.body.n === c1.body.n + 1, `a no-cache response is never hot-cached (first ${c1.body.n}, second ${c2.body.n})`);
  const mr1 = await getJson('/api/mustrevalidate', 'en-US');
  const mr2 = await getJson('/api/mustrevalidate', 'en-US');
  assert(mr2.body.n === mr1.body.n + 1, `a must-revalidate response is never hot-cached (first ${mr1.body.n}, second ${mr2.body.n})`);
  const z1 = await getJson('/api/zeroage', 'en-US');
  const z2 = await getJson('/api/zeroage', 'en-US');
  assert(z2.body.n === z1.body.n + 1, `a max-age=0 response is never hot-cached (first ${z1.body.n}, second ${z2.body.n})`);
  // A declared dimension is a carried dimension: the route below states Vary: x-rv-url AND
  // names the header with `export const hotVary` …
  const d1 = await dimJson('/api/hotdim', '/admin/posts');
  assert(d1.body.rv === '/admin/posts', `the declared header reaches the render (got ${JSON.stringify(d1.body)})`);
  const d2 = await dimJson('/api/hotdim', '/admin/settings');
  assert(d2.body.n === d1.body.n + 1, `a declared header partitions the hot cache: two values, two renders (first ${d1.body.n}, second ${d2.body.n})`);
  const d3 = await dimJson('/api/hotdim', '/admin/posts');
  assert(d3.body.n === d1.body.n, `the declared-dimension entry replays - the cache still works (${d1.body.n} then ${d3.body.n})`);
  // The half that only a real TTL expiry can reach: the warm render that refills this
  // partition must negotiate the declared header too.
  await new Promise((r) => setTimeout(r, 10_500));
  await dimJson('/api/hotdim', '/admin/posts');
  await new Promise((r) => setTimeout(r, 3_000));
  const d4 = await dimJson('/api/hotdim', '/admin/posts');
  assert(d4.body.rv === '/admin/posts', `the refreshed entry was rendered WITH the declared header (got ${JSON.stringify(d4.body)})`);
  // accept-language is the dimension the key has always carried, so declaring
  // Vary on it must not cost the route its cache: cached, and partitioned.
  const l1 = await getJson('/api/langvary', 'en-US');
  const l2 = await getJson('/api/langvary', 'fr-FR');
  assert(l2.body.al === 'fr-FR' && l2.body.n === l1.body.n + 1, `a Vary: accept-language route is cached per language (${l1.body.n} then ${l2.body.n}, got ${JSON.stringify(l2.body)})`);
  const l3 = await getJson('/api/langvary', 'en-US');
  assert(l3.body.n === l1.body.n, `and replays within one language - it is cached, not merely correct (${l1.body.n} then ${l3.body.n})`);
} finally {
  lang.kill();
}

// the hot cache used to store and replay responses that carry a Set-Cookie. The key folds
// the cookie principal, and anonymous visitors share the empty-cookie slot …
const scDir = path.join(tmp, 'setcookie');
fs.mkdirSync(path.join(scDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(scDir, 'src', 'pages', 'api', 'issue.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r60_issue = (g.__rosetack_t_r60_issue ?? 0) + 1;
    const res = new Response(JSON.stringify({ n: g.__rosetack_t_r60_issue }), { status: 200, headers: { 'content-type': 'application/json' } });
    res.headers.append('set-cookie', 'sid=' + g.__rosetack_t_r60_issue + '; Path=/; HttpOnly');
    return res;
  }
</script>
`);
fs.writeFileSync(path.join(scDir, 'src', 'pages', 'api', 'plain.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r60_plain = (g.__rosetack_t_r60_plain ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r60_plain }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
</script>
`);
const scBuilt = await run(['build'], scDir);
assert(scBuilt.code === 0, `the set-cookie fixture builds (stderr: ${scBuilt.err.slice(0, 200)})`);
const scPort = await takePort(0);
const scSrv = spawn(process.execPath, [path.join(scDir, 'dist', 'prod.mjs')], {
  cwd: scDir,
  env: { ...process.env, PORT: String(scPort), rosetack_WORKERS: '1' },
});
let scOut = '';
scSrv.stdout.setEncoding('utf8').on('data', (c) => { scOut += c; });
scSrv.stderr.setEncoding('utf8').on('data', (c) => { scOut += c; });
try {
  const scBase = `http://localhost:${scPort}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(scBase + '/api/plain'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const anonGet = (p) => fetch(scBase + p).then(async (r) => ({ status: r.status, body: await r.json(), sid: (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('sid=')) ?? null }));
  // First anonymous visitor gets a freshly issued cookie.
  const a1 = await anonGet('/api/issue');
  assert(a1.status === 200 && a1.sid && a1.sid.startsWith('sid='), `the first anonymous visitor is issued a cookie (got ${a1.status} ${a1.sid})`);
  // Second anonymous visitor must get its OWN cookie - not a replay of the
  // first visitor's (the cross-visitor leak described above).
  const a2 = await anonGet('/api/issue');
  assert(a2.status === 200, `the second anonymous request answers (got ${a2.status})`);
  assert(a2.sid !== a1.sid, `a Set-Cookie is never replayed across anonymous visitors - each gets its own (first ${a1.sid}, second ${a2.sid})`);
  // And both were real renders, not a cached replay: the counter advanced.
  assert(a2.body.n === a1.body.n + 1, `the issue route still renders per request - the guard refuses storage, not service (${a1.body.n} then ${a2.body.n})`);
  // Positive control: a no-cookie response on the same server IS cached.
  const p1 = await anonGet('/api/plain');
  const p2 = await anonGet('/api/plain');
  assert(p1.status === 200 && p2.status === 200, 'the plain route answers');
  assert(p2.body.n === p1.body.n, `a no-cookie response is still cached - the AC guard is targeted, not a blanket cache-off (${p1.body.n} then ${p2.body.n})`);
} finally {
  scSrv.kill();
}

// the conditional-request layer was HTML-only. A feed, a sitemap, a robots.txt or a JSON
// API is the most-polled dynamic document there is …
const tagDir = path.join(tmp, 'condtag');
fs.mkdirSync(path.join(tagDir, 'src', 'pages', 'api'), { recursive: true });
fs.writeFileSync(path.join(tagDir, 'rosetack.config.js'), `export default [];\nexport const site = 'https://tag.example';\n`);
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'index.rose'), `<script>
  let n = $state(0);
</script>
<h1>tag home {n()}</h1>`);
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'hidden.rose'), `<script>
  export const sitemap = false;
</script>
<h1>hidden</h1>
`);
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'api', 'feed.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r197_feed = (g.__rosetack_t_r197_feed ?? 0) + 1;
    const seq = String(g.__rosetack_t_r197_feed).padStart(4, '0');
    return new Response('<rss><item seq="' + seq + '"/></rss>', { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  }
</script>
`);
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'api', 'own.rose'), `<script>
  export async function GET() {
    const g = globalThis;
    g.__rosetack_t_r197_own = (g.__rosetack_t_r197_own ?? 0) + 1;
    return new Response(JSON.stringify({ n: g.__rosetack_t_r197_own }), { status: 200, headers: { 'content-type': 'application/json', etag: 'W/"app-picks-this"' } });
  }
</script>
`);
// Opt-in rate limit: two writes per minute per caller. The harness proves the
// budget is spent once per request and answered with Retry-After.
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'api', 'limited.rose'), `<script>
  export const limit = { window: 60, max: 2 };
  export async function POST() {
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  export async function GET() {
    return new Response('get', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
</script>
`);
fs.writeFileSync(path.join(tagDir, 'src', 'pages', 'limited-action.rose'), `<script>
  export const limit = { window: 60, max: 1 };
  export async function action(form) {
    return { seen: String(form.get('v') ?? '') };
  }
</script>
<form method="POST"><input name="v" value="1"><button>send</button></form>
`);
const tagBuilt = await run(['build', '--analyze', '--sourcemap'], tagDir);
assert(tagBuilt.code === 0, `the conditional-tag fixture builds (stderr: ${tagBuilt.err.slice(0, 200)})`);
const clientMap = path.join(tagDir, 'dist', 'client.js.map');
assert(fs.existsSync(clientMap), '--sourcemap writes client.js.map beside the bundle');
const clientMapJson = JSON.parse(fs.readFileSync(clientMap, 'utf8'));
assert(Array.isArray(clientMapJson.sources) && clientMapJson.sources.length > 0, 'the sourcemap names its sources');
assert(fs.readFileSync(path.join(tagDir, 'dist', 'client.js'), 'utf8').includes('sourceMappingURL=client.js.map'), 'the bundle points at its map');
const tagHeaders = JSON.parse(fs.readFileSync(path.join(tagDir, 'dist', 'headers.json'), 'utf8'));
assert(/sha256-/.test(tagHeaders.default['Content-Security-Policy'] ?? ''), 'the CSP still pins the inline script by hash');
// A root layout that exports onError opts into global error reporting; the same
// layout without it must not grow the bootstrap at all.
const errDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-onerror-'));
fs.mkdirSync(path.join(errDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(errDir, 'src', 'pages', '_layout.rose'), `<script>
  export function onError(err, info) { globalThis.__lastError = { message: err.message, route: info.route, source: info.source }; }
</script>
<slot />
`);
fs.writeFileSync(path.join(errDir, 'src', 'pages', 'index.rose'), '<h1>home</h1>');
const errBuilt = await run(['build'], errDir);
assert(errBuilt.code === 0, `the onError fixture builds (stderr: ${errBuilt.err.slice(0, 200)})`);
const errClient = fs.readFileSync(path.join(errDir, 'dist', 'client.js'), 'utf8');
assert(errClient.includes('unhandledrejection') && errClient.includes('location.pathname+location.search'), 'a layout-level onError installs the window error hooks');
const plainClient = fs.readFileSync(path.join(tagDir, 'dist', 'client.js'), 'utf8');
assert(!plainClient.includes('unhandledrejection'), 'a layout without onError pays nothing for the hook');
cleanupTmp(errDir, 'rosetack-onerror');
assert(tagBuilt.out.includes('largest assets:'), 'build --analyze lists the largest assets');
const analyzeReport = JSON.parse(fs.readFileSync(path.join(tagDir, '.rosetack-build', 'analyze.json'), 'utf8'));
assert(Array.isArray(analyzeReport.top) && analyzeReport.top.length > 0, 'the analyze report ranks the assets');
assert(analyzeReport.routes.every((r) => typeof r.jsBytes === 'number'), 'every route reports its JS bytes');
assert(analyzeReport.routes.some((r) => r.pattern === '/hidden'), 'the report covers the routes that were built');
const tagSitemap = fs.readFileSync(path.join(tagDir, 'dist', 'sitemap.xml'), 'utf8');
assert(tagSitemap.includes('<loc>https://tag.example/</loc>'), 'the sitemap uses the configured site origin');
assert(tagSitemap.includes('<loc>https://tag.example/limited-action</loc>'), 'a prerendered page is listed');
assert(!tagSitemap.includes('/hidden'), 'export const sitemap = false keeps a page out of the sitemap');
const tagRobots = fs.readFileSync(path.join(tagDir, 'dist', 'robots.txt'), 'utf8');
assert(tagRobots.includes('Sitemap: https://tag.example/sitemap.xml'), 'robots.txt points at the sitemap');
const routesJson = await run(['routes', '--json'], tagDir);
assert(routesJson.code === 0, `routes --json reads the manifest the build wrote (stderr: ${routesJson.err.slice(0, 200)})`);
const routeManifest = JSON.parse(routesJson.out);
const limitedRoute = routeManifest.routes.find((r) => r.pattern === '/api/limited');
assert(limitedRoute && limitedRoute.limit && limitedRoute.limit.max === 2, 'routes reports the api limit');
const actionRoute = routeManifest.routes.find((r) => r.pattern === '/limited-action');
assert(actionRoute && actionRoute.limit && actionRoute.limit.max === 1, 'routes reports a page action limit');
assert(routeManifest.routes.some((r) => r.pattern === '/' && r.csr === true), 'routes lists the home page as csr');
assert(routeManifest.routes.some((r) => r.api === true), 'routes marks api handlers');

// `routes --json` is the CI contract: every route carries the render facts the
// compiler decided (renderMode, streaming, buffering, bake, tags, headers), and
// `--diff` pins them against a saved snapshot.
const routesCmdDir = path.join(tmp, 'routes-cmd');
fs.mkdirSync(path.join(routesCmdDir, 'src', 'pages', 'api'), { recursive: true });
fs.mkdirSync(path.join(routesCmdDir, 'src', 'pages', 'blog'), { recursive: true });
fs.writeFileSync(path.join(routesCmdDir, 'rosetack.config.js'), `export default [];\nexport const routeRules = [
  { pattern: '/docs', render: 'stream', headers: { 'x-section': 'docs' } },
  { pattern: '/blog/:slug', render: 'isr', cache: { maxAge: 60, tags: ['blog'] } },
];
`);
fs.writeFileSync(path.join(routesCmdDir, 'src', 'pages', 'index.rose'), `<script>
  let n = $state(0);
</script>
<h1>home {n()}</h1>`);
fs.writeFileSync(path.join(routesCmdDir, 'src', 'pages', 'zero.rose'), '<h1>no runtime here</h1>');
fs.writeFileSync(path.join(routesCmdDir, 'src', 'pages', 'docs.rose'), '<h1>docs</h1>');
fs.writeFileSync(path.join(routesCmdDir, 'src', 'pages', 'blog', '[slug].rose'), `<script>
  export const tags = ['posts', 'post:' + id];
</script>
<h1>post</h1>`);
fs.writeFileSync(path.join(routesCmdDir, 'src', 'pages', 'api', 'ping.rose'), `<script>
  export async function GET() { return Response.json({ ok: true }); }
</script>
`);
const routesCmdBuilt = await run(['build'], routesCmdDir);
assert(routesCmdBuilt.code === 0, `the routes-cmd fixture builds (stderr: ${routesCmdBuilt.err.slice(0, 200)})`);
const routesCmdJson = await run(['routes', '--json'], routesCmdDir);
assert(routesCmdJson.code === 0, `routes --json reads the new fixture (stderr: ${routesCmdJson.err.slice(0, 200)})`);
const routesCmdManifest = JSON.parse(routesCmdJson.out);
const routeFactFields = ['pattern', 'routePath', 'file', 'layer', 'renderMode', 'isApi', 'isNoJs', 'isBuffered', 'canStream', 'prerender', 'revalidate', 'headers', 'cacheTags'];
for (const r of routesCmdManifest.routes) {
  const missing = routeFactFields.filter((f) => !(f in r));
  assert(missing.length === 0, `routes --json carries ${routeFactFields.length} render facts for ${r.pattern} (missing: ${missing.join(', ') || 'none'})`);
}
const docRoute = routesCmdManifest.routes.find((r) => r.pattern === '/docs');
const blogRoute = routesCmdManifest.routes.find((r) => r.pattern === '/blog/:slug');
const zeroRoute = routesCmdManifest.routes.find((r) => r.pattern === '/zero');
const apiRoute = routesCmdManifest.routes.find((r) => r.pattern === '/api/ping');
assert(docRoute && docRoute.renderMode === 'stream' && docRoute.canStream === true, 'routes --json reports the stream rule as renderMode/canStream');
assert(docRoute && docRoute.headers['x-section'] === 'docs', 'routes --json carries the rule headers the server sends');
assert(blogRoute && blogRoute.renderMode === 'isr' && blogRoute.revalidate === 60, 'routes --json reports isr with its revalidate window');
assert(blogRoute && Array.isArray(blogRoute.cacheTags) && blogRoute.cacheTags.includes('blog') && blogRoute.cacheTags.includes('posts'), 'routes --json carries rule and literal page cache tags');
assert(zeroRoute && zeroRoute.isNoJs === true && zeroRoute.renderMode === 'zero-js', 'routes --json marks a zero-JS document');
assert(apiRoute && apiRoute.isApi === true && apiRoute.renderMode === null, 'routes --json marks api handlers and gives them no document mode');
const routesHuman = await run(['routes'], routesCmdDir);
assert(routesHuman.code === 0, 'routes prints the human table');
assert(/stream\s+\/docs\s+src[\\/]pages[\\/]docs\.rose/.test(routesHuman.out), 'the human table gained a mode column');
assert(routesHuman.out.includes('tag:blog') && routesHuman.out.includes('tag:posts'), 'the human table gained a per-tag column');
const routesSnap = path.join(tmp, 'routes-snapshot.json');
fs.writeFileSync(routesSnap, routesCmdJson.out);
const routesSame = await run(['routes', '--diff', routesSnap], routesCmdDir);
assert(routesSame.code === 0, `routes --diff exits 0 when nothing changed (stderr: ${routesSame.err.slice(0, 200)})`);
assert(routesSame.out.includes('no change'), 'routes --diff says the route table is unchanged');
const routesDrift = JSON.parse(routesCmdJson.out);
routesDrift.routes = routesDrift.routes.filter((r) => r.pattern !== '/docs');
routesDrift.routes.push({ pattern: '/ghost', routePath: '/ghost', file: 'src/pages/ghost.rose', layer: null, renderMode: 'ssr', isApi: false, isNoJs: false, isBuffered: false, canStream: true, prerender: false, revalidate: null, headers: {}, cacheTags: [] });
routesDrift.routes.find((r) => r.pattern === '/blog/:slug').revalidate = 5;
const routesDriftFile = path.join(tmp, 'routes-drift.json');
fs.writeFileSync(routesDriftFile, JSON.stringify(routesDrift));
const routesDiff = await run(['routes', '--diff', routesDriftFile], routesCmdDir);
assert(routesDiff.code === 1, `routes --diff exits 1 when the route table changed (got ${routesDiff.code})`);
assert(routesDiff.out.includes('+ /docs'), 'routes --diff reports an added route');
assert(routesDiff.out.includes('- /ghost'), 'routes --diff reports a removed route');
assert(routesDiff.out.includes('~ /blog/:slug') && routesDiff.out.includes('revalidate'), 'routes --diff names a changed route and the field that moved');
const routesJsonDiff = await run(['routes', '--json', '--diff', routesDriftFile], routesCmdDir);
assert(routesJsonDiff.code === 1, 'routes --json --diff keeps the CI exit code');
const routesJsonDiffBody = JSON.parse(routesJsonDiff.out);
assert(routesJsonDiffBody.hasChanges === true && routesJsonDiffBody.added.length === 1 && routesJsonDiffBody.removed.length === 1, 'routes --json --diff is machine-readable (added/removed/changed)');
assert(routesJsonDiffBody.changed.some((c) => c.pattern === '/blog/:slug' && c.fields.includes('revalidate')), 'the JSON diff names the changed fields');
const routesStdin = await new Promise((resolve) => {
  const p = spawn(process.execPath, [...TSX, 'routes', '--diff', '-'], { cwd: routesCmdDir });
  let out = '';
  let err = '';
  p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
  p.on('close', (code) => resolve({ code, out, err }));
  p.stdin.end(JSON.stringify(routesDrift));
});
assert(routesStdin.code === 1 && routesStdin.out.includes('+ /docs'), 'routes --diff - reads the snapshot from stdin');
const tagPort = await takePort(0);
const tagSrv = spawn(process.execPath, [path.join(tagDir, 'dist', 'prod.mjs')], {
  cwd: tagDir,
  env: { ...process.env, PORT: String(tagPort), rosetack_WORKERS: '1' },
});
let tagOut = '';
tagSrv.stdout.setEncoding('utf8').on('data', (c) => { tagOut += c; });
tagSrv.stderr.setEncoding('utf8').on('data', (c) => { tagOut += c; });
try {
  const tagBase = `http://localhost:${tagPort}`;
  for (let i = 0; i < 100; i++) {
    try { await fetch(tagBase + '/api/own'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const raw = async (p, init) => {
    const r = await fetch(tagBase + p, init);
    return { status: r.status, etag: r.headers.get('etag'), cache: r.headers.get('x-rosetack-cache'), text: await r.text() };
  };
  // Half one, cold path: a machine-read document now publishes a validator at
  // all, and it is weak + content-derived rather than absent.
  const f1 = await raw('/api/feed');
  assert(f1.status === 200 && /^W\/"[A-Za-z0-9_-]{16,}"$/.test(f1.etag || ''), `a non-HTML dynamic response publishes a weak content ETag (got ${f1.status} ${JSON.stringify(f1.etag)})`);
  assert(f1.cache === 'MISS', `a cold render says MISS on x-rosetack-cache (got ${f1.cache})`);
  const f1warm = await raw('/api/feed');
  assert(f1warm.cache === 'HIT', `the next read of the same render says HIT (got ${f1warm.cache})`);
  // Half two, hot replay: the conditional GET answers a bodiless 304 that still names the
  // representation it revalidated …
  const f2 = await raw('/api/feed', { headers: { 'if-none-match': f1.etag } });
  assert(f2.status === 304 && f2.text === '', `a matching If-None-Match answers a bodiless 304 (got ${f2.status}, ${f2.text.length}B)`);
  assert(f2.etag === f1.etag, `the 304 names the representation it revalidated (${JSON.stringify(f2.etag)} vs ${JSON.stringify(f1.etag)})`);
  const f3 = await raw('/api/feed', { headers: { 'if-none-match': 'W/"other-tag", ' + f1.etag } });
  assert(f3.status === 304, `an If-None-Match list is matched element by element (got ${f3.status})`);
  const f4 = await raw('/api/feed', { headers: { 'if-none-match': '*' } });
  assert(f4.status === 304, `'*' revalidates whatever the representation is (got ${f4.status})`);
  const f5 = await raw('/api/feed', { headers: { 'if-none-match': '"W/app-picks-this"' } });
  assert(f5.status === 200 && f5.text === f1.text, `a non-matching validator gets the full body back (got ${f5.status})`);
  // The false-304 lock. A POST is what clears the hot cache; the next GET then re-renders
  // and the counter moves - one character, same byte length.
  await fetch(tagBase + '/api/feed', { method: 'POST' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
  const f6 = await raw('/api/feed');
  assert(f6.status === 200 && f6.text !== f1.text && f6.text.length === f1.text.length, `the refreshed feed is different bytes of the SAME length (${JSON.stringify(f1.text)} -> ${JSON.stringify(f6.text)})`);
  assert(f6.etag !== f1.etag, `a content-derived tag moves when the bytes move - a length-derived one could not tell them apart (${JSON.stringify(f1.etag)} vs ${JSON.stringify(f6.etag)})`);
  const f7 = await raw('/api/feed', { headers: { 'if-none-match': f1.etag } });
  assert(f7.status === 200 && f7.text === f6.text, `the stale validator no longer revalidates into a false 304 (got ${f7.status} ${JSON.stringify(f7.text)})`);
  // The ownership rule: an app that published its own validator keeps it, so a hand-tuned
  // tag …
  const o1 = await raw('/api/own');
  assert(o1.etag === 'W/"app-picks-this"', `the app's own ETag survives - the server does not overwrite its validator (got ${JSON.stringify(o1.etag)})`);
  const o2 = await raw('/api/own', { headers: { 'if-none-match': 'W/"app-picks-this"' } });
  assert(o2.status === 304 && o2.etag === o1.etag, `the app's validator revalidates on the replay path too (got ${o2.status} ${JSON.stringify(o2.etag)})`);
  const limitPost = (ip) => fetch(tagBase + '/api/limited', { method: 'POST', headers: { 'x-forwarded-for': ip } });
  const l1 = await limitPost('203.0.113.5');
  const l2 = await limitPost('203.0.113.5');
  const l3 = await limitPost('203.0.113.5');
  assert(l1.status === 200 && l2.status === 200, `the first two writes of the window pass (got ${l1.status}, ${l2.status})`);
  assert(l3.status === 429 && Number(l3.headers.get('retry-after')) > 0, `the third write answers 429 with Retry-After (got ${l3.status}, ${l3.headers.get('retry-after')})`);
  const otherCaller = await limitPost('203.0.113.6');
  assert(otherCaller.status === 200, 'another caller address keeps its own budget');
  const limitGet = await fetch(tagBase + '/api/limited');
  assert(limitGet.status === 200, 'a GET does not spend the write budget');
  const actionPost = () => fetch(tagBase + '/limited-action', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.7' },
    body: 'v=1',
  });
  const pa1 = await actionPost();
  const pa2 = await actionPost();
  assert(pa1.status === 200 && pa2.status === 429, `a page action is guarded by the same limit (got ${pa1.status}, ${pa2.status})`);
} finally {
  tagSrv.kill();
}
// The other three servers share the same rule. dev/preview front the app with a Node
// pipeline …
{
  const cliSrc = fs.readFileSync(path.join(REPO, 'src/cli/index.ts'), 'utf8');
  assert(!/req\.headers\['if-none-match'\]\s*===/.test(cliSrc), 'every server compares validators through ifNoneMatch - no exact string equality left');
  assert(cliSrc.includes('const etag = responseEtag(web, raw);'), 'a short-circuiting middleware/hook Response publishes a content-derived validator (dev + preview)');
  assert(cliSrc.includes('const apiEtag = responseEtag(apiRes, apiRaw);'), 'an /api route answers conditional GETs under dev and preview too');
  assert(cliSrc.includes('const etag = responseEtag(response, raw);'), 'the serve worker validates every buffered edge response, not only the HTML it compresses');
  assert(cliSrc.includes('shouldCompressResponse({ method: req.method, status: response.status') && cliSrc.includes('pickContentEncoding(accept, raw.length)'), 'dynamic compression negotiates q-values across compressible types, not only HTML');
  const prodSrc = fs.readFileSync(path.join(REPO, 'src/cli/prod-server.ts'), 'utf8');
  assert(!/W\/"\$\{raw\.length\}/.test(prodSrc), 'no length-derived validator is minted anywhere in the prod server');
  assert(prodSrc.includes('etag: responseEtag(response, raw),'), 'the warm render stores the validator the request path would have derived');
  assert(prodSrc.includes('warmList.splice(1, 0,'), 'the app warmUrls queue ahead of the fixed dynamic routes');
  assert(prodSrc.includes('warmList.filter((r) => bootStatus.get(r) === 200)'), 'a route with nothing to cache leaves the warm list after the boot pass');
}

// The render memo (`export const cache = N`) is the OTHER shared store in the request path …
const compilerSrc = fs.readFileSync(path.join(REPO, 'src/compiler/index.ts'), 'utf8');
assert(/function __dynKey\(pathname: string, cookieHeader: string, search: string, dims: string\)/.test(compilerSrc), 'the render memo has one shared key builder that takes the negotiation dimensions');
assert(compilerSrc.includes("const c = (cookieHeader || '') + '\\\\u0000' + (dims || '');"), 'the memo key folds the dimensions in beside the cookie');
assert(compilerSrc.includes("export function peekRenderCache(pathname: string, cookieHeader: string, search = '', dims = '')"), 'the memo peek takes the dimensions');
assert(compilerSrc.includes("export async function renderPageCached(pathname: string, cookieHeader: string, search = '', dims = '')"), 'the memo render takes the dimensions');
assert(compilerSrc.includes('__dynCache.get(__dynKey(pathname, cookieHeader, search, dims))'), 'the memo peek hashes the dimensions into its key');
assert(compilerSrc.includes('const key = __dynKey(pathname, cookieHeader, search, dims);'), 'the memo render hashes the dimensions into its key');
const edgeSrc = fs.readFileSync(path.join(REPO, 'src/cli/edge.ts'), 'utf8');
assert(edgeSrc.includes('hotVaryValues(pathname, (mod as any).hotVaryFor'), 'the edge adapter builds the fingerprint from the live request');
assert(edgeSrc.includes('renderPageCached(pathname, cookieHeader, qs, dims)'), 'the edge adapter passes the fingerprint into the memo');
const prodSrc = fs.readFileSync(path.join(REPO, 'src/cli/prod-server.ts'), 'utf8');
assert(prodSrc.includes('headers[names[i]!] = dims[i + 1]!;'), 'the warm render replays the declared headers the entry it fills is keyed by');
assert(/if \(d === 'accept-language' \|\| carried\.includes\(d\)\) continue;/.test(prodSrc), 'the store guard exempts every dimension the key carries, not just accept-encoding');
assert(prodSrc.includes("path.join(dist, 'headers.json')") && prodSrc.includes('bakedHeadersFor(pathname)'), 'the prod server applies baked per-route headers to prerendered documents');

const vercel = JSON.parse(fs.readFileSync(path.join(REPO, 'deploy/vercel.json'), 'utf8'));
assert(vercel.outputDirectory === 'dist', 'vercel.json builds into dist/');
assert(vercel.buildCommand === 'npm run build', 'vercel.json builds the app the documented way');
// BUG-009's open layer: the platform picks dist/server.js as the ROOT entrypoint by
// filename and hands every request to it - vercel.json's functions and rewrites never fire …
assert(vercel.outputDirectory === 'dist' && vercel.buildCommand === 'npm run build', 'vercel.json builds the app the documented way');
assert(!vercel.rewrites && !vercel.functions, 'the template carries no rewrites or functions (the root entrypoint handles every path; a rewrite corrupted it)');
const fn = fs.readFileSync(path.join(REPO, 'deploy/api/rosetack.ts'), 'utf8');
assert(fn.includes("from '../src/cli/edge.ts'"), 'the function imports the edge adapter that ships in this repo');
assert(fn.includes('requestOrigin(req') && !fn.includes("new URL(req.url ?? '/', 'http://localhost')"), 'the classic Node bridge builds the request URL from Host/forwarded headers, not localhost');
// The default export must be a FUNCTION: the Vercel Node runtime rejects the { fetch }
// object shape at boot …
assert(fn.includes('export default async function rosetack') && fn.includes('a instanceof Request'), 'the Vercel entry is a dual-mode function (the { fetch } object is rejected by the Node runtime)');
assert(fs.existsSync(path.join(REPO, 'src/cli/edge.ts')), 'the imported adapter file exists');
const nodeDocker = fs.readFileSync(path.join(REPO, 'deploy/Dockerfile.node'), 'utf8');
assert(nodeDocker.includes('npm run build') && nodeDocker.includes('"serve"'), 'the Node container builds, then runs rosetack serve (the cluster runner)');
assert(JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts.serve, 'npm run serve exists for the platforms that call it');
const fly = fs.readFileSync(path.join(REPO, 'deploy/fly.toml'), 'utf8');
assert(fly.includes('Dockerfile.node') && /internal_port\s*=\s*3000/.test(fly), 'fly.toml runs the Node container on the port rosetack serve listens on');
assert(/^app = "\S+"/m.test(fly), 'fly.toml names an app (fly launch fills the rest)');
const k8s = fs.readFileSync(path.join(REPO, 'deploy/k8s/rosetack.yaml'), 'utf8');
assert((k8s.match(/kind: Deployment/g) ?? []).length === 2, 'the k8s manifests declare the two tiers (static binary + dynamic node)');
assert(/name: rosetack-static/.test(k8s) && /name: rosetack-dynamic/.test(k8s), 'both tiers are named, and the UPSTREAM target is one of them');
assert(/UPSTREAM\s*\n\s*value: http:\/\/rosetack-dynamic:3000/.test(k8s), 'the static tier proxies the dynamic half through the in-cluster Service DNS');
assert(/value: "8080"/.test(k8s) && /value: "3000"/.test(k8s), 'each tier listens on the port its container documents');
assert(/command: \["rosetack", "serve"\]/.test(k8s), 'the dynamic tier runs the cluster runner');
assert(/type: ClusterIP/.test(k8s), 'the dynamic Service is cluster-internal (it is reached through the static proxy, never directly)');
assert(/prometheus\.io\/scrape/.test(k8s) && /prometheus\.io\/port: "8080"/.test(k8s), 'the static tier advertises the /metrics endpoint the binary serves');
const goSrc = fs.readFileSync(path.join(REPO, 'main.go'), 'utf8');
assert(goSrc.includes('UPSTREAM') && goSrc.includes('PORT'), 'the binary reads the two env vars the manifests set');
const netlifyToml = fs.readFileSync(path.join(REPO, 'deploy/netlify.toml'), 'utf8');
assert(/publish\s*=\s*"dist"/.test(netlifyToml), 'netlify.toml publishes the build output as static assets');
assert(/directory\s*=\s*"netlify\/functions"/.test(netlifyToml), 'netlify.toml names the functions directory');
assert(/included_files\s*=\s*\["dist\/\*\*"\]/.test(netlifyToml), 'the Netlify function bundle carries dist/ (the Lambda runtime has a filesystem)');
assert(/to = "\/\.netlify\/functions\/rosetack"/.test(netlifyToml) && /status = 200/.test(netlifyToml), 'every non-asset path is rewritten (not redirected) to the function');
const netlifyFn = fs.readFileSync(path.join(REPO, 'deploy/netlify/functions/rosetack.ts'), 'utf8');
assert(netlifyFn.includes("from '../../src/cli/edge.ts'"), 'the Netlify function imports the edge adapter that ships in this repo');
assert(netlifyFn.includes('export default async function rosetack'), 'the Netlify function uses the v2 Web-standard signature');
assert(netlifyFn.includes('createEdgeHandler'), 'the Netlify function reuses createEdgeHandler');
const cfToml = fs.readFileSync(path.join(REPO, 'deploy/cloudflare/wrangler.toml'), 'utf8');
assert(/pages_build_output_dir\s*=\s*"\.\/dist"/.test(cfToml), 'the Pages wrangler file builds into dist/');
assert(/nodejs_compat/.test(cfToml), 'the Pages config sets nodejs_compat (the adapter imports node:url / node:path)');
const cfFn = fs.readFileSync(path.join(REPO, 'deploy/cloudflare/functions/[[path]].ts'), 'utf8');
assert(cfFn.includes("import * as server from '../dist/server.js'"), 'the Pages function STATICALLY imports the server bundle (the deploy compiler bundles it in)');
assert(cfFn.includes("from '../src/cli/edge.ts'"), 'the Pages function imports the edge adapter that ships in this repo');
assert(cfFn.includes('export const onRequest'), 'the Pages function uses the onRequest signature');
assert(/fetch\(new URL\('\/client\.js', base\)\)/.test(cfFn), 'the Pages function fetches the client bundle from its own static assets (workerd has no filesystem)');
assert(cfFn.includes('createEdgeHandler'), 'the Pages function reuses createEdgeHandler with the preloaded modules');
assert(cfFn.includes('/headers.json') && cfFn.includes('cspTailFromHeaders'), 'the Pages function preloads the baked CSP tail (workerd has no filesystem)');

const analysis = (await run(['build', 'example'], REPO)).out;
assert(/(?:rosetack )?build analysis \(measured from dist\//.test(analysis), 'the build prints its wire analysis');
assert(/\/bare\s+[\d.]+ KB raw\s+[\d.]+ KB gzip\s+[\d.]+ KB br\s+bundle inlined/.test(analysis), 'an interactive route reports raw/gzip/br from its own file');
assert(/\/garden\s+[\d.]+ KB raw\s+[\d.]+ KB gzip\s+[\d.]+ KB br\s+zero-JS/.test(analysis), 'a zero-JS route reports its three sizes too (the moat, measured)');
assert(/shared bundle\s+[\d.]+ KB raw\s+[\d.]+ KB gzip\s+[\d.]+ KB br/.test(analysis), 'the shared bundle reports its own size');
assert(/dynamic \(rendered per request, measured live by `npm run benchmark`\): .*\/feed/.test(analysis), 'the dynamic routes are listed, not measured (they are not baked)');
const homeGzip = zlib.gzipSync(fs.readFileSync(path.join(REPO, 'dist', 'index.html')), { level: 9 }).length;
assert(analysis.includes(`${(homeGzip / 1024).toFixed(1)} KB gzip`), 'the analysis column matches the file on disk');

const apiDir = path.join(REPO, 'api');
rmTree(apiDir);
fs.mkdirSync(apiDir, { recursive: true });
fs.copyFileSync(path.join(REPO, 'deploy/api/rosetack.ts'), path.join(apiDir, 'rosetack.ts'));
const scratch = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'rosetack-vercel-'));
fs.writeFileSync(path.join(scratch, 'runner.mjs'), `
import { pathToFileURL } from 'node:url';
import http from 'node:http';
const fs2 = await import('node:fs');
const step = (s) => { try { fs2.appendFileSync('D:/BaiduSyncdisk/work/RoseTack/RoseTack/.runner-trace.log', s + String.fromCharCode(10)); } catch {} };
setTimeout(() => { console.error('RUNNER-HUNG'); process.exit(3); }, 40000).unref();
const mod = await import(pathToFileURL(${JSON.stringify(path.join(apiDir, 'rosetack.ts'))}).href);
const out = [];
// Mode 1 - a web-standard Request (edge runtimes call the entry this way).
const call = async (p, init) => {
  const r = await mod.default(new Request('http://localhost' + p, init));
  const text = await r.text();
  return { status: r.status, text, cookie: r.headers.get('set-cookie') ?? '' };
};
out.push(['/', await call('/')]);
out.push(['/sign', await call('/sign')]);
out.push(['/api/posts', await call('/api/posts')]);
out.push(['/api/login', await call('/api/login', {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }).toString(),
})]);
// Mode 2 - the classic (req, res) pair, over real HTTP: exactly the shape the
// Vercel Node runtime hands a function (BUG-009).
const server = http.createServer((req, res) => { void mod.default(req, res); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const nodeCall = async (p, init) => {
  const r = await fetch(base + p, init);
  const text = await r.text();
  return { status: r.status, text, cookie: r.headers.get('set-cookie') ?? '' };
};
out.push(['n/', await nodeCall('/')]);
out.push(['n/sign', await nodeCall('/sign')]);
out.push(['n/api/posts', await nodeCall('/api/posts')]);
out.push(['n/api/login', await nodeCall('/api/login', {
  method: 'POST', headers: {
    'content-type': 'application/x-www-form-urlencoded',
    origin: base,
  },
  body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }).toString(),
})]);
// The undici keep-alive sockets from the fetch loop hold the runner's event
// loop open after the work is done - write the answer, then exit.
process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
`);
const vercelRun = await new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(scratch, 'runner.mjs')], { cwd: scratch });
  let out = '';
  let err = '';
  p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
  p.on('close', (code) => resolve({ code, out, err }));
});
cleanupTmp(apiDir, 'rosetack-vercel-api');
// The child's WORK is the contract. On Windows a process.exit over a closing keep-alive
// handle can abort after the bytes are out …
let calls = [];
try { calls = JSON.parse(vercelRun.out.trim()); } catch { }
assert(calls.length === 8, `the function module loads and answers both conventions (8 calls, got ${calls.length})`);
const byPath = new Map(calls.map(([p, r]) => [p, r]));
assert(byPath.get('/')?.status === 200 && byPath.get('/')?.text.includes('Guestbook'), 'the function serves the built home document');
assert(byPath.get('/sign')?.status === 200 && byPath.get('/sign')?.text.includes('Ada Lovelace'), 'the function renders a dynamic $store route (never a static file)');
assert(byPath.get('/api/posts')?.status === 200 && byPath.get('/api/posts')?.text.includes('"posts"'), 'the function runs an unbaked /api route');
const login = byPath.get('/api/login');
assert(login?.status === 200 && /session=/.test(login.cookie) && /HttpOnly/i.test(login.cookie), `the function logs in and sets the session cookie (${login?.status} ${login?.cookie})`);
// The (req, res) bridge answers identically - nothing is lost in the write-back.
assert(byPath.get('n/')?.status === 200 && byPath.get('n/')?.text.includes('Guestbook'), 'the (req, res) bridge serves the same home document');
assert(byPath.get('n/sign')?.status === 200 && byPath.get('n/sign')?.text.includes('Ada Lovelace'), 'the bridge renders the dynamic $store route');
assert(byPath.get('n/api/posts')?.status === 200 && byPath.get('n/api/posts')?.text.includes('"posts"'), 'the bridge runs an unbaked /api route');
const nodeLogin = byPath.get('n/api/login');
assert(nodeLogin?.status === 200 && /session=/.test(nodeLogin.cookie) && /HttpOnly/i.test(nodeLogin.cookie), 'the bridge logs in and the session cookie survives the write-back');
// The ENGINE bundle's own default export: the very file Vercel's scan named in BUG-009
// (/var/task/server.js).
fs.writeFileSync(path.join(scratch, 'engine-check.mjs'), `
import http from 'node:http';
const engine = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'dist', 'server.js')).href)});
const server = http.createServer((req, res) => { void engine.default(req, res); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const out = [];
for (const p of ['/', '/garden']) {
  const r = await fetch(base + p);
  out.push([p, r.status, (await r.text()).includes('__rosetack_state')]);
}
server.close();
process.stdout.write(JSON.stringify(out) + '\\n', () => process.exit(0));
`);
const engineRun = await new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(scratch, 'engine-check.mjs')], { cwd: scratch });
  let out = '';
  let err = '';
  p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
  p.on('close', (code) => resolve({ code, out, err }));
});
assert(engineRun.code === 0, `the engine bundle answers as the scanned default export (stderr: ${engineRun.err.slice(-300)})`);
const engineCalls = JSON.parse(engineRun.out.trim());
assert(engineCalls[0][1] === 200 && engineCalls[0][2] === true, 'the engine floor serves the home document with its resume state (the /var/task/server.js file)');
assert(engineCalls[1][1] === 200, 'the engine floor renders a zero-JS route too');
// BUG-009's open layer, framework-side: under VERCEL the artifact names swap …
{
  const vDir = path.join(tmp, 'vercel-build');
  fs.cpSync(path.join(REPO, 'example'), vDir, { recursive: true });
  const vBuild = await run(['build', '.'], vDir, { VERCEL: '1' });
  assert(vBuild.code === 0, 'a VERCEL=1 build succeeds');
  assert(fs.existsSync(path.join(vDir, 'dist', 'engine.js')), 'VERCEL: the engine ships as engine.js');
  const wrapper = fs.readFileSync(path.join(vDir, 'dist', 'server.js'), 'utf8');
  assert(wrapper.includes("export * from './engine.js'") && wrapper.includes("export { default } from './prod.mjs'"), 'VERCEL: server.js is the wrapper (the engine named exports + the prod server as default)');
  assert(fs.existsSync(path.join(vDir, 'dist', 'prod.mjs')), 'VERCEL: prod.mjs still ships (the wrapper default imports it)');
  rmTree(path.join(vDir, 'dist'));
  const plain = await run(['build', '.'], vDir);
  assert(plain.code === 0 && fs.existsSync(path.join(vDir, 'dist', 'server.js')) && !fs.existsSync(path.join(vDir, 'dist', 'engine.js')), 'without VERCEL the engine is server.js and no wrapper exists');
  cleanupTmp(vDir, 'rosetack-vercel-build');
}

const devDir = path.join(tmp, 'devapp');
fs.mkdirSync(path.join(devDir, 'src', 'pages'), { recursive: true });
const devPage = path.join(devDir, 'src', 'pages', 'index.rose');
const devBody = (label) => `<script>\n  let n = $state(0);\n  let name = $state('');\n</script>\n<h1>count {n} ${label}</h1>\n<input value={name()} aria-label="name">\n<button on:click={() => $setState('n', n() + 1)}>+1</button>\n`;
fs.writeFileSync(devPage, devBody(''));
const devPort = await takePort(0);
const devSrv = spawn(process.execPath, [...TSX, 'dev'], { cwd: devDir, env: { ...process.env, PORT: String(devPort) } });
let devOut = '';
devSrv.stdout.setEncoding('utf8').on('data', (c) => { devOut += c; });
devSrv.stderr.setEncoding('utf8').on('data', (c) => { devOut += c; });
const devBase = await new Promise((resolve) => {
  const t = setInterval(() => {
    const m = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(devOut);
    if (m) { clearInterval(t); resolve(`http://localhost:${m[1]}`); }
  }, 100);
  setTimeout(() => { clearInterval(t); resolve(null); }, 30000);
});
try {
  assert(devBase !== null, `the dev server starts and prints its port (got: ${devOut.slice(-200)})`);
  const devDoc = await (await fetch(devBase + '/')).text();
  assert(devDoc.includes("EventSource('/__rosetack_reload')"), 'a dev document carries the reload bridge');
  assert(devDoc.includes('window.__rosetack='), 'the dev document carries the state seam the bridge reads');
  const devHeaders = await fetch(devBase + '/');
  assert(devHeaders.headers.get('content-security-policy') === null, 'dev drops the hash CSP (the injected bridge is not hashed)');
  assert(devHeaders.headers.get('content-encoding') === null, 'dev answers uncompressed (a compressed body has no <head> to inject into)');
  // names a synthetic handler after its module (the bare __h0 of every page
  // overwrote every other page's handler in the global registry).
  assert(/data-on-click="__h_[\w]+_\d+"/.test(devDoc), 'an inline on: handler gets a synthetic name in the markup');
  const sse = await fetch(devBase + '/__rosetack_reload');
  assert(sse.headers.get('content-type')?.includes('text/event-stream'), 'the reload channel is an SSE stream');
  const reader = sse.body.getReader();
  await reader.read();
  let pushed = '';
  const pump = (async () => {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      pushed += new TextDecoder().decode(r.value);
      if (pushed.includes('rebuild')) break;
    }
  })();
  await new Promise((r) => setTimeout(r, 400));
  fs.writeFileSync(devPage, devBody('(edited)'));
  await Promise.race([pump, new Promise((r) => setTimeout(r, 20000))]);
  assert(pushed.includes('data: rebuild'), 'editing a file pushes the rebuild signal to the open tab');
  const edited = await (await fetch(devBase + '/')).text();
  assert(text(edited).includes('count 0 (edited)'), 'the tab that reloads gets the new code');
  const snap = JSON.stringify({ n: 7, name: 'ada', __route: '/' });
  const posted = await fetch(devBase + '/__rosetack_state', { method: 'POST', body: snap, headers: { 'content-type': 'application/json' } });
  assert(posted.status === 204, 'the bridge can post its snapshot back');
  const resumed = await (await fetch(devBase + '/')).text();
  assert(resumed.includes(`<script>window.__rosetack_resume=${JSON.stringify(snap)}</script>`), 'the next document carries the snapshot back (the edit lands on the live state)');
  // the shell reads the seed with JSON.parse(window.__rosetack_resume), so the injected
  // value must be a STRING …
  const seedM = /<script>window\.__rosetack_resume=([\s\S]*?)<\/script>/.exec(resumed);
  assert(seedM, 'the resume seed is injected');
  const seedValue = new Function('window', 'return ' + seedM[1])({});
  assert(typeof seedValue === 'string', 'the seed arrives as a JSON string, not an object literal');
  assert(JSON.stringify(JSON.parse(seedValue)) === snap, 'the seed round-trips through the shell\'s parse');
  const after = await (await fetch(devBase + '/')).text();
  assert(!after.includes(`window.__rosetack_resume=${JSON.stringify(snap)}`), 'the snapshot is one-shot (it is not served twice)');
  fs.writeFileSync(path.join(devDir, 'src', 'pages', 'fresh.rose'), '<h1>fresh route</h1>\n');
  await new Promise((r) => setTimeout(r, 150));
  const fresh = await fetch(devBase + '/fresh');
  const freshHtml = await fresh.text();
  assert(fresh.status === 200 && freshHtml.includes('fresh route'), `a route added mid-session answers 200 on the first try (got ${fresh.status}: ${freshHtml.slice(0, 80)})`);

  // --- HMR: a style-only edit swaps <style> in place; anything else reloads with scroll kept ---
  const bridgeSrc = /<script>\/\*rosetack-dev-bridge\*\/([\s\S]*?)<\/script>/.exec(devDoc)?.[1];
  assert(!!bridgeSrc, 'the dev document carries the HMR bridge (marker + script)');
  assert(/sessionStorage/.test(bridgeSrc) && /swapStyles/.test(bridgeSrc), 'the bridge restores scroll and swaps styles');
  // One SSE connection feeding messages in order: the dev server pushes exactly one message
  // per rebuild ('css' or 'rebuild'), so each write below is answered by exactly one.
  const openMessages = async () => {
    const res = await fetch(devBase + '/__rosetack_reload');
    const rd = res.body.getReader();
    // One pending read for the reader's whole life: racing read() against a timer and
    // abandoning the loser would let that read swallow the next chunk.
    let pending = rd.read();
    let buf = '';
    let raw = '';
    return {
      next: async () => {
        for (let i = 0; i < 600; i++) {
          const r = await Promise.race([pending, new Promise((res2) => setTimeout(() => res2('tick'), 100))]);
          if (r === 'tick') continue;
          if (r.done) return null;
          pending = rd.read();
          buf += new TextDecoder().decode(r.value);
          raw += buf;
          const m = /data: (\w+)\n\n/.exec(buf);
          if (m) { buf = buf.slice(m.index + m[0].length); return m[1]; }
        }
        console.error(`no SSE message in 60s (raw: ${JSON.stringify(raw.slice(-200))}; server: ${devOut.slice(-800)})`);
        return null;
      },
      close: () => rd.cancel().catch(() => {}),
    };
  };
  const stylePage = (color) => devBody('(hmr)') + `<style>h1 { color: ${color}; }</style>\n`;
  const feed = await openMessages();
  try {
    fs.writeFileSync(devPage, stylePage('#112233'));
    await feed.next(); // baseline: the style block appears
    fs.writeFileSync(devPage, stylePage('#445566'));
    const cssKind = await feed.next();
    assert(cssKind === 'css', `a style-only edit pushes 'css' (got ${cssKind})`);
    const styled = await (await fetch(devBase + '/')).text();
    assert(styled.includes('#445566'), 'the dev document serves the edited style');
    fs.writeFileSync(devPage, devBody('(edited more)'));
    const rebuildKind = await feed.next();
    assert(rebuildKind === 'rebuild', `a non-style edit pushes 'rebuild' (got ${rebuildKind})`);
  } finally {
    feed.close();
  }
  // The bridge itself, executed in jsdom ('outside-only': no real network, no real reload).
  {
    const { JSDOM } = await import('jsdom');
    const newDom = (html) => new JSDOM(html, { url: devBase + '/', runScripts: 'outside-only', pretendToBeVisual: true });
    // location.reload is read-only on a jsdom Window, so the bridge runs with shadowed globals.
    const runBridge = (w, loc, fakeFetch) => new Function('window', 'document', 'location', 'history', 'sessionStorage', 'EventSource', 'fetch', 'DOMParser', 'setTimeout', bridgeSrc)(
      w, w.document, loc, w.history, w.sessionStorage, w.EventSource, fakeFetch, w.DOMParser, setTimeout);
    const dom = newDom('<!DOCTYPE html><html><head><style>.a{color:red}</style></head><body><h1 class="a">keep</h1></body></html>');
    const w = dom.window;
    let reloads = 0;
    let fetches = 0;
    let source = null;
    w.EventSource = class { constructor() { source = this; } };
    const freshDocument = '<!DOCTYPE html><html><head><style>.a{color:blue}</style></head><body><h1 class="a">keep</h1></body></html>';
    runBridge(w, { href: devBase + '/', reload: () => { reloads++; } }, async () => { fetches++; return { text: async () => freshDocument }; });
    Object.defineProperty(w, 'scrollY', { value: 480, configurable: true });
    const liveH1 = w.document.querySelector('h1');
    source.onmessage({ data: 'css' });
    await new Promise((r) => setTimeout(r, 100));
    assert(fetches === 1, "a 'css' message re-fetches the document");
    assert(reloads === 0, "a 'css' message does not reload the page");
    assert(w.document.querySelector('h1') === liveH1, "a 'css' message keeps the live DOM (no page swap)");
    assert(w.document.querySelector('style').textContent.includes('blue'), "a 'css' message replaces the <style> text in place");
    source.onmessage({ data: 'rebuild' });
    await new Promise((r) => setTimeout(r, 100));
    assert(reloads === 1, "a 'rebuild' message reloads the page");
    assert(w.sessionStorage.getItem('__rosetack_scroll') === '480', "a 'rebuild' message saves the scroll offset before reloading");
    const dom2 = newDom('<!DOCTYPE html><html><head></head><body>x</body></html>');
    const w2 = dom2.window;
    w2.sessionStorage.setItem('__rosetack_scroll', '480');
    let restored = null;
    w2.scrollTo = (_x, y) => { restored = y; };
    w2.EventSource = class {};
    runBridge(w2, { href: devBase + '/', reload: () => {} }, async () => ({ text: async () => '' }));
    if (w2.document.readyState !== 'complete') w2.dispatchEvent(new w2.Event('load'));
    assert(restored === 480, 'a reloaded document restores the saved scroll offset');
    assert(w2.sessionStorage.getItem('__rosetack_scroll') === null, 'the saved offset is consumed once');
  }

  const prodDoc = fs.readFileSync(path.join(REPO, 'dist', 'index.html'), 'utf8');
  assert(!prodDoc.includes('__rosetack_reload'), 'a built document carries no reload bridge');
  assert(!prodDoc.includes('rosetack-dev-bridge'), 'a built document carries no HMR bridge (production bytes unchanged)');
  assert(!prodDoc.includes('<script>window.__rosetack_resume='), 'a built document carries no resume seed');
} finally {
  devSrv.kill('SIGKILL');
}

// A runtime (non-bundled) bare-specifier import must resolve under dev. The per-version
// server copy used to live in the OS temp dir, where ESM's walk-up finds no node_modules …
const bareDir = path.join(tmp, 'devbare');
fs.mkdirSync(path.join(bareDir, 'src', 'pages'), { recursive: true });
fs.mkdirSync(path.join(bareDir, 'node_modules', 'dev-bare-probe'), { recursive: true });
fs.writeFileSync(path.join(bareDir, 'node_modules', 'dev-bare-probe', 'package.json'), JSON.stringify({ name: 'dev-bare-probe', version: '1.0.0', main: 'index.js' }));
fs.writeFileSync(path.join(bareDir, 'node_modules', 'dev-bare-probe', 'index.js'), 'export const token = "bare-specifier-resolved";\n');
fs.writeFileSync(path.join(bareDir, 'src', 'pages', 'index.rose'), `<script>\n  let probe = $data(async () => {\n    const spec = 'dev-bare-' + 'probe';\n    const m = await import(spec);\n    return m.token;\n  });\n</script>\n<h1>probe {probe()}</h1>\n`);
const barePort = await takePort(0);
const bareSrv = spawn(process.execPath, [...TSX, 'dev'], { cwd: bareDir, env: { ...process.env, PORT: String(barePort) } });
let bareOut = '';
bareSrv.stdout.setEncoding('utf8').on('data', (c) => { bareOut += c; });
bareSrv.stderr.setEncoding('utf8').on('data', (c) => { bareOut += c; });
const bareBase = await new Promise((resolve) => {
  const t = setInterval(() => {
    const m = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(bareOut);
    if (m) { clearInterval(t); resolve(`http://localhost:${m[1]}`); }
  }, 100);
  setTimeout(() => { clearInterval(t); resolve(null); }, 30000);
});
try {
  assert(bareBase !== null, `the bare-specifier dev server starts (got: ${bareOut.slice(-200)})`);
  const bareDoc = await (await fetch(bareBase + '/')).text();
  assert(bareDoc.includes('bare-specifier-resolved'), 'a split bare-specifier import resolves under dev (the server copy lives in the project, so ESM walk-up finds its node_modules)');
  const devCopies = fs.readdirSync(path.join(bareDir, '.rosetack-dev'));
  assert(devCopies.some((f) => /^server-\d+-\d+\.mjs$/.test(f)), 'the dev server copy lands in <project>/.rosetack-dev/, one per version');
} finally {
  bareSrv.kill('SIGKILL');
}

const vitalsDir = path.join(tmp, 'vitals');
fs.mkdirSync(path.join(vitalsDir, 'src', 'pages'), { recursive: true });
const vitalsPage = `<script>\n  export const vitals = true;\n  let n = $state(0);\n</script>\n<h1>vitals {n}</h1>\n<button on:click={() => $setState('n', n() + 1)}>+1</button>\n`;
fs.writeFileSync(path.join(vitalsDir, 'src', 'pages', 'index.rose'), vitalsPage);
const vitalsBuilt = await run(['build'], vitalsDir);
assert(vitalsBuilt.code === 0, `a project exporting vitals = true builds (stderr: ${vitalsBuilt.err.slice(0, 200)})`);
const vitalsBundle = fs.readFileSync(path.join(vitalsDir, 'dist', 'client.js'), 'utf8');
assert(vitalsBundle.includes('rosetack:vitals'), 'the opted-in bundle carries the vitals hook');
assert(/__rosetack_vitals/.test(vitalsBundle), 'the live values are exposed for a devtools read');
const plainDir = path.join(tmp, 'plainvitals');
fs.mkdirSync(path.join(plainDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(plainDir, 'src', 'pages', 'index.rose'), `<script>\n  let n = $state(0);\n</script>\n<h1>{n}</h1>\n<button on:click={() => $setState('n', n() + 1)}>+1</button>\n`);
await run(['build'], plainDir);
const plainBundle = fs.readFileSync(path.join(plainDir, 'dist', 'client.js'), 'utf8');
assert(!plainBundle.includes('rosetack:vitals'), 'a bundle without the export carries no vitals hook (esbuild drops it)');
const badVitals = path.join(tmp, 'badvitals');
fs.mkdirSync(path.join(badVitals, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(badVitals, 'src', 'pages', 'index.rose'), `<script>\n  export const vitals = 'yes';\n</script>\n<p>x</p>\n`);
const badRun = await run(['build'], badVitals);
assert(badRun.code !== 0 && badRun.err.includes('export const vitals must be true'), 'a non-boolean vitals value fails the build');
const { JSDOM } = await import('jsdom');
const vitalsHtml = fs.readFileSync(path.join(vitalsDir, 'dist', 'index.html'), 'utf8');
let classic = vitalsHtml.replace('<script type="module">', '<script>');
const exp = classic.match(/\bexport\{([^}]*)\};?/);
if (exp) {
  const decls = exp[1].split(',').map((s) => { const [o, a] = s.split(/\s+as\s+/); return `${a || o}=${o}`; }).join(',');
  classic = classic.replace(exp[0], `const ${decls};`);
}
const seen = [];
const dom = new JSDOM(classic, {
  runScripts: 'dangerously',
  url: 'http://localhost/vitals',
  pretendToBeVisual: true,
  beforeParse(w) {
    w.performance.getEntriesByType = (type) => type === 'navigation' ? [{ responseStart: 123 }] : type === 'paint' ? [{ name: 'first-contentful-paint', startTime: 200 }] : [];
    let cb = null;
    w.PerformanceObserver = class {
      constructor(fn) { cb = fn; }
      observe() { this.cb = cb; }
    };
    w.__fire = (entries) => cb({ getEntries: () => entries });
    w.addEventListener('rosetack:vitals', (e) => seen.push(e.detail));
  },
});
const w = dom.window;
await new Promise((r) => setTimeout(r, 50));
const val = (name) => { for (let i = seen.length - 1; i >= 0; i--) if (seen[i].name === name) return seen[i].value; return undefined; };
const first = (name) => seen.find((d) => d.name === name);
assert(val('ttfb') === 123, 'ttfb is reported from the navigation entry');
assert(val('fcp') === 200, 'fcp is reported from the paint entry');
assert(first('ttfb')?.route === '/vitals', 'each event names the route it was measured on');
w.__fire([{ entryType: 'largest-contentful-paint', startTime: 640 }]);
assert(val('lcp') === 640, 'lcp is reported from the observer');
w.__fire([{ entryType: 'layout-shift', value: 0.05, hadRecentInput: false }, { entryType: 'event', duration: 180, interactionId: 1 }]);
Object.defineProperty(w.document, 'visibilityState', { value: 'hidden', configurable: true });
w.document.dispatchEvent(new w.Event('visibilitychange'));
assert(val('cls') === 0.05, 'cls accumulates and is flushed when the page is hidden');
assert(val('inp') === 180, 'inp reports the worst interaction duration');
assert(w.__rosetack_vitals.lcp === 640, 'the live values stay readable for a devtools extension');

const tdzDir = path.join(tmp, 'tdz');
fs.mkdirSync(path.join(tdzDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(tdzDir, 'src', 'pages', 'index.rose'), `<script>
  let st = $data(() => ({ counts: { posts: 1 } }));
  const counts = st().counts;
</script>
<p>{counts.posts}</p>
`);
const tdzBuilt = await run(['build'], tdzDir);
assert(tdzBuilt.code === 0, `a page reading its $data state at the top level builds (stderr: ${tdzBuilt.err.slice(0, 200)})`);
assert(!/Cannot access|before initialization/.test(tdzBuilt.err), 'the build reports no TDZ crash');
const tdzHtml = fs.readFileSync(path.join(tdzDir, 'dist', 'index.html'), 'utf8');
assert(!/render failed/i.test(tdzHtml), 'the page is not the error page');
assert(/<p><!--⟦m:0⟧-->1<\/p>/.test(tdzHtml), 'the top-level read renders the state value (declaration first, read after)');
// The textual assertions below read compiler output: minification renames locals …
const tdzDebug = await run(['build', '--no-minify'], tdzDir);
assert(tdzDebug.code === 0, `the same page builds unminified (stderr: ${tdzDebug.err.slice(0, 200)})`);
const tdzServer = fs.readFileSync(path.join(tdzDir, 'dist', 'server.js'), 'utf8');
const declAt = tdzServer.indexOf('const [st, setSt] = state("st"');
const readAt = tdzServer.indexOf('const counts = st().counts');
assert(declAt > 0 && readAt > declAt, 'the SSR module emits the declaration before the top-level read');
assert(!tdzServer.includes('__rvdecl') && !fs.readFileSync(path.join(tdzDir, 'dist', 'client.js'), 'utf8').includes('__rvdecl'), 'no splice placeholder survives into the bundles');
fs.writeFileSync(path.join(tdzDir, 'src', 'pages', 'corpus.rose'), `<script>
  const corpus = ['a', 'b'];
  let items = $state(corpus);
</script>
<p>{items().join(',')}</p>
`);
const corpusBuilt = await run(['build'], tdzDir);
assert(corpusBuilt.code === 0, `a $state initializer reading a script value above it builds (stderr: ${corpusBuilt.err.slice(0, 200)})`);
const corpusHtml = fs.readFileSync(path.join(tdzDir, 'dist', 'corpus', 'index.html'), 'utf8');
assert(/<p><!--⟦m:0⟧-->a,b<\/p>/.test(corpusHtml), 'the initializer sees the script value (both keep their source order)');
fs.writeFileSync(path.join(tdzDir, 'src', 'pages', 'nested.rose'), `<script>
  let n = $state(0);
  onMount(() => {
    let local = $state(7);
    console.log(local());
  });
</script>
<p>{n()}</p>
`);
const nestedBuilt = await run(['build', '--no-minify'], tdzDir);
assert(nestedBuilt.code === 0, `a declaration inside onMount still builds (stderr: ${nestedBuilt.err.slice(0, 200)})`);
const nestedHtml = fs.readFileSync(path.join(tdzDir, 'dist', 'nested', 'index.html'), 'utf8');
assert(/<p><!--⟦m:0⟧-->0<\/p>/.test(nestedHtml), 'the page with the nested declaration renders');
assert(fs.readFileSync(path.join(tdzDir, 'dist', 'server.js'), 'utf8').includes('const [local, setLocal] = state("local", 7)'), 'the nested declaration is hoisted to render scope (not rewritten in place)');

const errContractDir = path.join(tmp, 'errcontract');
fs.mkdirSync(path.join(errContractDir, 'src', 'pages'), { recursive: true });
const badExport = (body) => fs.writeFileSync(path.join(errContractDir, 'src', 'pages', 'index.rose'), body);
badExport(`<script>\n  export const vitals = 'yes';\n</script>\n<p>x</p>\n`);
const errHuman = await run(['build'], errContractDir);
assert(errHuman.code === 1, 'a build error exits 1 (a silent success is the worst failure mode)');
assert(errHuman.err.includes('export const vitals must be true'), 'the human output still names the error');
assert(errHuman.err.includes('hint: omit the export entirely, or set it to exactly true'), 'the human output names the fix');
assert(/:1$/.test(errHuman.err.trim().split('\n').pop()), `the human output names the file and line (got: ${errHuman.err.trim().split('\n').pop()})`);
const errJson = await run(['build', '--json'], errContractDir);
assert(errJson.code === 1 && errJson.err === '', '--json keeps stderr empty (the envelope is the output)');
const envelope = JSON.parse(errJson.out.trim());
assert(envelope.ok === false && envelope.errors.length === 1, 'the envelope is { ok: false, errors: [...] }');
const e0 = envelope.errors[0];
assert(e0.code === 'E-EXPORT' && e0.line === 1 && e0.file.endsWith('index.rose') && e0.hint, 'the error object carries code, file, line, message and hint');
fs.mkdirSync(path.join(errContractDir, 'src', 'components'), { recursive: true });
fs.writeFileSync(path.join(errContractDir, 'src', 'components', 'Widget.rose'), `<script>\n  export let label = 'w';\n</script>\n<span>{label}</span>\n`);
badExport(`<script>\n  import Widget from '../components/Widget.rose';\n</script>\n<Widget label="x">\n`);
const tplJson = await run(['build', '--json'], errContractDir);
assert(JSON.parse(tplJson.out.trim()).errors[0].code === 'E-TEMPLATE', 'an unclosed tag reports E-TEMPLATE');
const bare2 = path.join(errContractDir, 'bare');
fs.mkdirSync(path.join(bare2, 'src', 'pages'), { recursive: true });
const bareJson = await run(['build', bare2, '--json'], REPO);
const bareErr = JSON.parse(bareJson.out.trim()).errors[0];
assert(bareErr.code === 'E-ROUTE' && bareErr.file.endsWith('pages'), 'a project with no pages reports E-ROUTE naming the directory');
const prompt = await run(['prompt'], REPO);
assert(prompt.code === 0 && prompt.out.includes('# rosetack authoring contract'), 'rosetack prompt prints the contract');
for (const rule of ['There is NO {:else}', 'export const csr', '$data() is banned in components', 'E-NODE-ONLY', 'ONE request with ZERO hydration', 'Server-only helpers', '$seal.seal', '$dispatch', '$kv(compute']) {
  assert(prompt.out.includes(rule), `the contract states the rule: ${rule}`);
}
const usageOut = await run([], REPO);
assert(usageOut.out.includes('prompt') && usageOut.out.includes('--json'), 'the usage line documents the new command and the flag');
assert(['fmt', 'doc', 'jobs', 'doctor', 'ui', 'version'].every((c) => usageOut.out.includes(c)), 'the usage line lists every command');
const uiHelp = await run(['ui', '--help'], REPO);
assert(uiHelp.code === 0 && uiHelp.out.includes('rosetack ui [options]'), 'rosetack ui --help prints usage instead of building');

const pubDir = path.join(tmp, 'publicdir');
fs.mkdirSync(path.join(pubDir, 'src', 'pages'), { recursive: true });
fs.mkdirSync(path.join(pubDir, 'public', 'icons'), { recursive: true });
fs.mkdirSync(path.join(pubDir, 'public', 'fonts', 'sub'), { recursive: true });
fs.writeFileSync(path.join(pubDir, 'src', 'pages', 'index.rose'), `<h1>assets</h1>\n`);
fs.writeFileSync(path.join(pubDir, 'public', 'logo.svg'), `<svg id="logo"></svg>\n`);
fs.writeFileSync(path.join(pubDir, 'public', 'icons', 'rose.svg'), `<svg id="rose"></svg>\n`);
fs.writeFileSync(path.join(pubDir, 'public', 'fonts', 'sub', 'deep.txt'), `nested twice\n`);
const pubBuilt = await run(['build'], pubDir);
assert(pubBuilt.code === 0, `a project with nested public/ directories builds (stderr: ${pubBuilt.err.slice(0, 200)})`);
assert(!/EPERM|EISDIR/.test(pubBuilt.err), 'the build reports no EPERM/EISDIR from the asset copy');
assert(fs.readFileSync(path.join(pubDir, 'dist', 'public', 'icons', 'rose.svg'), 'utf8').includes('id="rose"'), 'the nested icon lands in dist/public/icons/ with its bytes');
assert(fs.readFileSync(path.join(pubDir, 'dist', 'public', 'fonts', 'sub', 'deep.txt'), 'utf8').trim() === 'nested twice', 'a twice-nested asset keeps the whole relative path');
assert(fs.existsSync(path.join(pubDir, 'dist', 'public', 'logo.svg')), 'the flat asset still lands beside the nested ones');
assert(fs.existsSync(path.join(pubDir, 'dist', 'public', 'icons', 'rose.svg.br')), 'the nested asset gets its precompressed brotli sibling too');
{
  // The precompression pass runs in worker threads now: every text file must still get a
  // sibling, and every sibling must decode back to the exact raw bytes.
  const brExt = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
  const walkAll = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkAll(path.join(d, e.name)) : [path.join(d, e.name)]));
  let checked = 0;
  for (const f of walkAll(path.join(pubDir, 'dist'))) {
    if (!brExt.has(path.extname(f).toLowerCase())) continue;
    assert(fs.existsSync(f + '.br'), `${path.relative(pubDir, f)} gets its precompressed sibling`);
    assert(zlib.brotliDecompressSync(fs.readFileSync(f + '.br')).equals(fs.readFileSync(f)), `${path.relative(pubDir, f)}.br decodes to the raw bytes`);
    checked++;
  }
  assert(checked > 0, 'the fixture build precompressed its text files');
}
const pubPort = await takePort(0);
const pubProc = spawn(process.execPath, [...TSX, 'serve'], {
  cwd: pubDir,
  env: { ...process.env, PORT: String(pubPort), rosetack_WORKERS: '1' },
});
try {
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://localhost:${pubPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const icon = await fetch(`http://localhost:${pubPort}/public/icons/rose.svg`);
  assert(icon.status === 200, 'serve answers a nested public/ path');
  assert((await icon.text()).includes('id="rose"'), 'the nested asset is served with its bytes');
  const deep = await fetch(`http://localhost:${pubPort}/public/fonts/sub/deep.txt`);
  assert(deep.status === 200 && (await deep.text()).trim() === 'nested twice', 'a twice-nested asset is served by its full subpath');
  const flat = await fetch(`http://localhost:${pubPort}/public/logo.svg`);
  assert(flat.status === 200, 'a flat public/ asset still serves');
  const missing = await fetch(`http://localhost:${pubPort}/public/missing.txt`);
  assert(missing.status === 404, 'an unknown public/ subpath answers 404 (not the HTML shell)');
} finally {
  pubProc.kill();
}

{
const mntDir = path.join(tmp, 'mount');
fs.mkdirSync(path.join(mntDir, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(mntDir, 'src', 'pages', 'index.rose'), `<script>
  export const csr = true;
  export const store = $store('mount-hits', 0);
  let n = $state(0);
  // the store seeds state per render (the demo's guestbook pattern): the
  // value then rides the state script, so an adopted response carries it
  let hits = $state(store.get());
  export async function action() { store.update((v) => v + 1); }
</script>

<head>
  <title>Mounted home</title>
</head>

<h1>Mounted home</h1>
<button on:click={() => $setState('n', n() + 1)}>+1</button>
<p>count <strong>{n()}</strong></p>
<form method="POST"><button type="submit">hit</button></form>
<p>hits <strong>{hits()}</strong></p>
<a href="/about">about</a>
`);
fs.writeFileSync(path.join(mntDir, 'src', 'pages', 'about.rose'), `<h1>Mounted about</h1>\n<p>the second route</p>\n`);
fs.writeFileSync(path.join(mntDir, 'src', 'pages', 'plain.rose'), `<h1>Plain mount</h1>\n<p>a zero-JS route, mounted</p>\n`);
const mntBuilt = await run(['build'], mntDir);
assert(mntBuilt.code === 0, `the mount fixture project builds (stderr: ${mntBuilt.err.slice(0, 200)})`);
const mountSrc = fs.readFileSync(path.join(mntDir, 'dist', 'mount.js'), 'utf8');
assert(mountSrc.includes('[data-rosetack]') && /from '\/client\.js(\?v=[0-9a-z]+)?'/.test(mountSrc), 'the build emits dist/mount.js (the embeddable entry)');
const mntPort = await takePort(0);
const mntProc = spawn(process.execPath, [...TSX, 'serve'], {
  cwd: mntDir,
  env: { ...process.env, PORT: String(mntPort), rosetack_WORKERS: '1' },
});
const mntBase = `http://localhost:${mntPort}`;
try {
  for (let i = 0; i < 100; i++) {
    try { await fetch(mntBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  const homeDoc = await (await fetch(mntBase + '/')).text();
  const hostHtml = `<html><head><title>Legacy host page</title></head><body><h1>Legacy shell</h1><a id="hostlink" href="/legacy-route">host link</a><div data-rosetack="/" id="m1"></div><div data-rosetack="/plain" id="m2"></div></body></html>`;
  let client = fs.readFileSync(path.join(mntDir, 'dist', 'client.js'), 'utf8');
  const exp = client.match(/\bexport\{([^}]*)\};?/);
  if (exp) {
    const decls = exp[1].split(',').map((s) => { const [o, a] = s.split(/\s+as\s+/); return `${a || o}=${o}`; }).join(',');
    client = client.replace(exp[0], `const ${decls};`);
  }
  const mountBody = mountSrc.replace(/^import \{[^}]*\} from '\/client\.js(\?v=[0-9a-z]+)?';$/m, '');
  const classic = `${client}\n;(async () => {\n${mountBody}\n})();`;
  const requests = [];
  let hostPrevented = true;
  const dom = new JSDOM(hostHtml, {
    runScripts: 'dangerously',
    url: mntBase + '/legacy-shell',
    pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (input, init) => {
        const url = new URL(String(input), mntBase).href;
        requests.push(`${init && init.method ? init.method : 'GET'} ${url}`);
        if (init && init.body && typeof init.body.getAll === 'function') {
          const params = new URLSearchParams();
          for (const [k, v] of init.body.entries()) params.append(k, String(v));
          init = { ...init, body: params.toString(), headers: { ...(init.headers || {}), 'content-type': 'application/x-www-form-urlencoded' } };
        }
        return fetch(url, init);
      };
    },
  });
  const w = dom.window;
  w.document.getElementById('hostlink').addEventListener('click', (e) => { hostPrevented = e.defaultPrevented; });
  const m1 = w.document.getElementById('m1');
  const m2 = w.document.getElementById('m2');
  w.eval(classic);
  for (let i = 0; i < 80 && !(m1.__rosetack_bound && m2.__rosetack_bound); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(!!m1.__rosetack_bound && !!m2.__rosetack_bound, 'both mounts finished wiring (events bound, state resumed)');
  // The server document's managed segment: everything from the first rosetack element to
  // the state script (or the end of the body when the route bakes no state).
  const segStart = homeDoc.indexOf('<h1');
  const stateAt = homeDoc.indexOf('id="__rosetack_state"');
  // The segment ends where the managed content does: at the state script when the route
  // bakes one, otherwise at the managed host's own closing tag …
  let segEnd;
  if (stateAt >= 0) {
    segEnd = homeDoc.lastIndexOf('<script', stateAt);
  } else {
    const bodyEnd = homeDoc.indexOf('</body>');
    segEnd = bodyEnd >= 0 ? bodyEnd : homeDoc.length;
  }
  // The managed content may be wrapped (a host <div id="app"> around it); the client
  // reports its innerHTML …
  const appSegment = homeDoc.slice(segStart, segEnd).replace(/<\/div>\s*$/, '');
  // Attribute-separator spacing is the one thing the two sides may differ on (the SSR
  // emitter can write a double space where the DOM normalizes to one) …
  const fold = (t) => t.replace(/ {2,}/g, ' ');
  if (fold(m1.innerHTML) !== fold(appSegment)) console.log('MOUNT-DIFF\n  client:', JSON.stringify(fold(m1.innerHTML)), '\n  server:', JSON.stringify(fold(appSegment)));
  assert(fold(m1.innerHTML) === fold(appSegment), 'the mount adopts the server document (zero hydration, no re-render - content byte-for-byte, attribute spacing folded)');
  assert(m1.querySelector('#__rosetack_state') === null, 'the state script is dropped once the resume read it');
  assert(w.document.title === 'Legacy host page', 'the host page title survives a mounted route that declares its own');
  assert(w.document.querySelector('head').innerHTML.includes('Legacy host page'), 'the host head carries no rosetack-managed elements');
  assert(m2.textContent.includes('Plain mount'), 'a zero-JS route mounts through the body-children path (no #app wrapper)');
  assert(m2.querySelectorAll('script').length === 0, 'the mounted zero-JS route carries no script');
  (m1.querySelector('[data-on-click]')).click();
  await new Promise((r) => setTimeout(r, 60));
  assert(m1.querySelector('p strong').textContent === '1', 'a click inside the mount patches the count node (the bundle is wired)');
  const before = requests.length;
  const mountForm = m1.querySelector('form');
  mountForm.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 40 && !m1.textContent.includes('hits 1'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(m1.textContent.includes('hits 1'), 'a form POST inside the mount runs the action and adopts in place');
  const posted = requests.slice(before);
  assert(posted.length === 1 && posted[0].startsWith('POST'), `the mounted action costs exactly one POST (got: ${posted.join(', ')})`);
  assert(/\/$/.test(posted[0]), 'the POST targets the MOUNTED route, not the host URL');
  (m1.querySelector('a[href="/about"]')).click();
  for (let i = 0; i < 40 && !m1.textContent.includes('Mounted about'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(m1.textContent.includes('Mounted about'), 'an internal link navigates inside the mount');
  assert(w.location.pathname === '/legacy-shell', 'the host page URL is untouched by the mount navigation');
  (w.document.getElementById('hostlink')).click();
  assert(hostPrevented === false, 'a click on the host page link is not intercepted by the mount');
  const gets = requests.filter((r) => r.startsWith('GET'));
  assert(gets.length === 2, `two containers, two document fetches, no extra requests (got: ${gets.join(' | ')})`);
  dom.window.close();
 } finally {
   mntProc.kill();
 }
}

{
  const isoScratch = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'rosetack-isolate-'));
  fs.writeFileSync(path.join(isoScratch, 'runner.mjs'), `
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
const RT = await import(pathToFileURL(${JSON.stringify(path.join(REPO, 'src/runtime/index.ts'))}).href);
const als = new AsyncLocalStorage();
RT.installContextStore({ getStore: () => als.getStore(), run: (s, fn) => als.run(s, fn) });
const render = (name, delay) => als.run({}, () => RT.isolateRender(async () => {
  RT.setState('route', name);
  await new Promise((r) => setTimeout(r, delay));
  RT.setState('afterAwait', name);
  return JSON.parse(RT.serializeState());
}));
const [a, b] = await Promise.all([render('A', 5), render('B', 30)]);
console.log(JSON.stringify({ a, b, leak: RT.hasState('route') }));
`);
  const isoRun = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(isoScratch, 'runner.mjs')], { cwd: isoScratch });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  cleanupTmp(isoScratch, 'rosetack-cli-isolation');
  assert(isoRun.code === 0, `the isolation runner loads the runtime (stderr: ${isoRun.err.slice(-300)})`);
  const iso = JSON.parse(isoRun.out.trim());
  assert(iso.a.route === 'A' && iso.a.afterAwait === 'A', `an overlapping render keeps its own state across awaits (got ${JSON.stringify(iso.a)})`);
  assert(iso.b.route === 'B' && iso.b.afterAwait === 'B', `the second overlapping render is not wiped by the first one's restore (got ${JSON.stringify(iso.b)})`);
  assert(iso.leak === false, 'no render state survives into the process-wide map');
}

{
  const staticOk = path.join(tmp, 'static-ok');
  fs.mkdirSync(path.join(staticOk, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(staticOk, 'src', 'pages', 'index.rose'), `<h1>pure static</h1>\n<p>no server anywhere</p>\n`);
  fs.writeFileSync(path.join(staticOk, 'src', 'pages', 'about.rose'), `<h1>about</h1>\n`);
  const okRun = await run(['build', '--static'], staticOk);
  assert(okRun.code === 0, `a fully static project passes the --static gate (stderr: ${okRun.err.slice(0, 300)})`);
  assert(okRun.out.includes('static export verified'), 'the gate says the dist needs no server');
  assert(fs.existsSync(path.join(staticOk, 'dist', 'about', 'index.html')), 'the verified export still carries every baked route');

  const staticDyn = path.join(tmp, 'static-dyn');
  fs.mkdirSync(path.join(staticDyn, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(staticDyn, 'src', 'pages', 'index.rose'), `<script>\n  export const store = $store('hits', 0);\n  let hits = $state(store.get());\n</script>\n<h1>dynamic</h1>\n<p>hits {hits}</p>\n`);
  fs.writeFileSync(path.join(staticDyn, 'src', 'pages', 'plain.rose'), `<h1>plain</h1>\n`);
  const dynRun = await run(['build', '--static'], staticDyn);
  assert(dynRun.code !== 0, 'a project with a $store route is refused by --static');
  assert(dynRun.err.includes('--static export refused'), 'the refusal says which mode was asked for');
  assert(dynRun.err.includes('$store'), 'the refusal names why the route needs a server');
  const dynPlain = await run(['build'], staticDyn);
  assert(dynPlain.code === 0, `the same dynamic project builds normally without --static (stderr: ${dynPlain.err.slice(0, 200)})`);
  assert(dynPlain.out.includes('dynamic route /'), 'the normal build reports the dynamic route as on-demand');

  const staticApi = path.join(tmp, 'static-api');
  fs.mkdirSync(path.join(staticApi, 'src', 'pages', 'api'), { recursive: true });
  fs.writeFileSync(path.join(staticApi, 'src', 'pages', 'index.rose'), `<h1>api host</h1>\n`);
  fs.writeFileSync(path.join(staticApi, 'src', 'pages', 'api', 'posts.rose'), `<script>\n  export function GET() { return { posts: [] }; }\n</script>\n`);
  const apiRun = await run(['build', '--static'], staticApi);
  assert(apiRun.code !== 0, 'a live /api route is refused by --static');
  assert(apiRun.err.includes('/api/posts'), 'the refusal names the unbaked api route');
  fs.writeFileSync(path.join(staticApi, 'src', 'pages', 'api', 'posts.rose'), `<script>\n  export const prerender = true;\n  export function GET() { return { posts: [] }; }\n</script>\n`);
  const apiBaked = await run(['build', '--static'], staticApi);
  assert(apiBaked.code === 0, `the baked api route passes the gate (stderr: ${apiBaked.err.slice(0, 200)})`);
  assert(fs.existsSync(path.join(staticApi, 'dist', 'api', 'posts.json')), 'the baked api body is in the export');

  const staticParam = path.join(tmp, 'static-param');
  fs.mkdirSync(path.join(staticParam, 'src', 'pages', 'post'), { recursive: true });
  fs.writeFileSync(path.join(staticParam, 'src', 'pages', 'index.rose'), `<h1>params host</h1>\n`);
  fs.writeFileSync(path.join(staticParam, 'src', 'pages', 'post', '[id].rose'), `<script>\n  let id = $state('1');\n</script>\n<h1>post {id}</h1>\n`);
  const paramRun = await run(['build', '--static'], staticParam);
  assert(paramRun.code !== 0, 'a param route with no params export is refused by --static');
  assert(paramRun.err.includes('/post/:id'), 'the refusal names the unenumerated param route');
  fs.writeFileSync(path.join(staticParam, 'src', 'pages', 'post', '[id].rose'), `<script>\n  let id = $state('1');\n  export const params = { id: ['1', '2'] };\n</script>\n<h1>post {id}</h1>\n`);
  const paramBaked = await run(['build', '--static'], staticParam);
  assert(paramBaked.code === 0, `the enumerated param route passes the gate (stderr: ${paramBaked.err.slice(0, 200)})`);
  assert(fs.existsSync(path.join(staticParam, 'dist', 'post', '2', 'index.html')), 'every enumerated param path is a baked file in the export');

  const staticUsage = await run([], REPO);
  assert(staticUsage.out.includes('[--static]'), 'the usage line documents --static');
  assert(staticUsage.out.includes('[--static-routes'), 'the usage line documents --static-routes');

  // --static-routes: a middleware-walled route bakes when the caller names it (and supplies
  // the cookie an authenticated visit carries).
  const staticWall = path.join(tmp, 'static-wall');
  fs.mkdirSync(path.join(staticWall, 'src', 'pages', 'api'), { recursive: true });
  fs.writeFileSync(path.join(staticWall, 'src', 'pages', '_middleware.rose'), `<script>
  export async function handle(request) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/login' && !request.headers.get('cookie')?.includes('dv_auth=1')) {
      return new Response(null, { status: 307, headers: { location: '/login' } });
    }
  }
</script>\n`);
  fs.writeFileSync(path.join(staticWall, 'src', 'pages', 'login.rose'), `<h1>login</h1>\n`);
  fs.writeFileSync(path.join(staticWall, 'src', 'pages', 'index.rose'), `<h1>walled home</h1>\n`);
  fs.writeFileSync(path.join(staticWall, 'src', 'pages', 'api', 'db.rose'), `<script>\n  export function GET() { return { ok: true }; }\n</script>\n`);
  const wallBare = await run(['build', '--static-routes', '/'], staticWall);
  assert(wallBare.code === 0, `a walled route without a cookie still builds (stderr: ${wallBare.err.slice(0, 200)})`);
  assert(wallBare.err.includes('supply --bake-cookie'), 'the anonymous forced bake names the cookie it needs');
  assert(!fs.existsSync(path.join(staticWall, 'dist', 'index.html')), 'a wall the probe cannot pass is not baked');
  const wallCookie = await run(['build', '--static-routes', '/', '--bake-cookie', 'dv_auth=1'], staticWall);
  assert(wallCookie.code === 0, `the authenticated forced bake passes the wall (stderr: ${wallCookie.err.slice(0, 200)})`);
  assert(wallCookie.out.includes('forced prerender of /'), 'the forced bake says so out loud');
  assert(fs.readFileSync(path.join(staticWall, 'dist', 'index.html'), 'utf8').includes('walled home'), 'the gated route is a baked document');
  const wallApi = await run(['build', '--static-routes', '/api/db'], staticWall);
  assert(wallApi.err.includes("an api route bakes through its own 'export const prerender = true'"), 'an api route is never forced into an HTML document');
  const wallStatic = await run(['build', '--static'], staticWall);
  assert(wallStatic.code !== 0, '--static keeps its guarantee: a gated route is still a refusal');
}

{
  const { createServer } = await import('node:http');
  const assetPort = await takePort(0);
  const assetServer = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = path.join(REPO, 'dist', urlPath === '/' ? 'index.html' : urlPath);
      const body = await fs.promises.readFile(file);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not an asset');
    }
  });
  await new Promise((r) => assetServer.listen(assetPort, r));

  const cfDir = path.join(REPO, 'functions');
  const nlDir = path.join(REPO, 'netlify', 'functions');
  rmTree(cfDir);
  rmTree(path.join(REPO, 'netlify'));
  fs.mkdirSync(cfDir, { recursive: true });
  fs.mkdirSync(nlDir, { recursive: true });
  fs.copyFileSync(path.join(REPO, 'deploy/cloudflare/functions/[[path]].ts'), path.join(cfDir, '[[path]].ts'));
  fs.copyFileSync(path.join(REPO, 'deploy/netlify/functions/rosetack.ts'), path.join(nlDir, 'rosetack.ts'));

  const dualRunner = path.join(tmp, 'dual-runner.mjs');
  fs.writeFileSync(dualRunner, `
import { pathToFileURL } from 'node:url';
const base = process.argv[2];
const nl = await import(pathToFileURL(${JSON.stringify(path.join(nlDir, 'rosetack.ts'))}).href);
const cf = await import(pathToFileURL(${JSON.stringify(path.join(cfDir, '[[path]].ts'))}).href);
const call = async (fn, p, init) => {
  const r = await fn(new Request(base + p, init));
  const text = await r.text();
  return { status: r.status, text, cookie: r.headers.get('set-cookie') ?? '', csp: r.headers.get('content-security-policy') ?? '' };
};
const out = { netlify: {}, cloudflare: {} };
for (const [name, fn] of [['netlify', nl.default], ['cloudflare', (req) => cf.onRequest({ request: req })]]) {
  out[name]['/'] = await call(fn, '/');
  out[name]['/sign'] = await call(fn, '/sign');
  out[name]['/api/posts'] = await call(fn, '/api/posts');
  out[name]['/api/login'] = await call(fn, '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }).toString(),
  });
}
console.log(JSON.stringify(out));
`);
  const dualRun = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), dualRunner, `http://localhost:${assetPort}`]);
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    p.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  cleanupTmp(cfDir, 'functions');
  cleanupTmp(path.join(REPO, 'netlify'), 'netlify');
  assetServer.close();
  assert(dualRun.code === 0, `both functions load and answer (stderr: ${dualRun.err.slice(-400)})`);
  const dual = JSON.parse(dualRun.out.trim());
  for (const target of ['netlify', 'cloudflare']) {
    const got = dual[target];
    assert(got['/']?.status === 200 && got['/'].text.includes('Guestbook'), `the ${target} function serves the built home document`);
    assert(got['/sign']?.status === 200 && got['/sign'].text.includes('Ada Lovelace'), `the ${target} function renders a dynamic $store route (never a static file)`);
    assert(got['/api/posts']?.status === 200 && got['/api/posts'].text.includes('"posts"'), `the ${target} function runs an unbaked /api route`);
    const login = got['/api/login'];
    assert(login?.status === 200 && /session=/.test(login.cookie) && /HttpOnly/i.test(login.cookie), `the ${target} function logs in and sets the session cookie (${login?.status} ${login?.cookie})`);
  }
  const stripNonce = (s) => s.replace(/nonce-[A-Za-z0-9+/=]+/g, 'nonce-X').replace(/nonce="[^"]*"/g, 'nonce="X"');
  for (const p of ['/', '/api/posts']) {
    assert(dual.netlify[p].text === dual.cloudflare[p].text, `the Pages function answers ${p} byte-for-byte like the filesystem path`);
    assert(dual.netlify[p].csp === dual.cloudflare[p].csp, `the Pages function sends the same strict CSP for ${p} (hashed over the same fetched bundle)`);
  }
  assert(stripNonce(dual.netlify['/sign'].text) === stripNonce(dual.cloudflare['/sign'].text), 'the nonce route differs between the two paths in its nonce and nothing else');
  assert(dual.netlify['/sign'].csp.includes('nonce-') && dual.cloudflare['/sign'].csp.includes('nonce-'), 'both paths mint the nonce policy for the route that asked for it');
  assert(dual.netlify['/sign'].csp !== dual.cloudflare['/sign'].csp, 'the two nonces are per-response values, as the policy requires');
}

{
  const bridgeDir = path.join(tmp, 'store-bridge');
  fs.mkdirSync(path.join(bridgeDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(bridgeDir, 'src', 'pages', 'index.rose'), `<script>
  export const store = $store('hits', 0);
  export const echo = $store('echo', 0);
  let hits = $state(store.get());
  let echoed = $state(echo.get());
  export async function action() { store.update((v) => v + 1); }
</script>
<h1>bridge</h1>
<p>hits {hits()} echo {echoed()}</p>
<form method="POST"><button type="submit">bump</button></form>
`);
  const busLog = path.join(bridgeDir, 'bus.log');
  fs.writeFileSync(path.join(bridgeDir, 'rosetack.config.js'), `
import { appendFileSync } from 'node:fs';
export default [{
  name: 'bus',
  capabilities: ['hooks:serve'],
  onServe({ store }) {
    
    store.install((name, value) => {
      appendFileSync(${JSON.stringify(busLog)}, name + '=' + value + '\\n');
      
      
      store.deliver('echo', value * 10);
    });
  },
}];
`);
  const bridgeBuilt = await run(['build'], bridgeDir);
  assert(bridgeBuilt.code === 0, `the bridge fixture builds (stderr: ${bridgeBuilt.err.slice(0, 200)})`);
  assert(fs.readFileSync(path.join(bridgeDir, 'dist', 'server.js'), 'utf8').includes('__installStoreTransport'), 'the server bundle exports the store bridge');
  const bridgePort = await takePort(0);
  const bridgeProc = spawn(process.execPath, [...TSX, 'serve'], {
    cwd: bridgeDir,
    env: { ...process.env, PORT: String(bridgePort), rosetack_WORKERS: '1' },
  });
  const bridgeBase = `http://localhost:${bridgePort}`;
  const textOf = (html) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '');
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(bridgeBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const before = textOf(await (await fetch(bridgeBase + '/')).text());
    assert(before.includes('hits 0') && before.includes('echo 0'), 'the page renders both stores before anything happens');
    const posted = await fetch(bridgeBase + '/', {
      method: 'POST',
      body: new URLSearchParams({}),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const after = textOf(await posted.text());
    assert(posted.status === 200 && after.includes('hits 1'), 'the action wrote the store through the page');
    assert(after.includes('echo 10'), 'the delivered patch landed in the SAME store map the page reads (deliver works)');
    let log = '';
    for (let i = 0; i < 40 && !log.includes('hits=1'); i++) {
      try { log = fs.readFileSync(busLog, 'utf8'); } catch {  }
      if (!log.includes('hits=1')) await new Promise((r) => setTimeout(r, 100));
    }
    assert(log.includes('hits=1'), `the sender received the write with its name and value (got: ${JSON.stringify(log)})`);
  } finally {
    bridgeProc.kill();
  }
}

{
  const pgDir = path.join(REPO, 'examples', 'blog-pg');
  assert(fs.existsSync(path.join(pgDir, 'src', 'pages', 'api', 'posts.rose')), 'the Postgres example exists with the same file shape as the SQLite blog');
  const pgBuilt = await run(['build', 'examples/blog-pg'], REPO);
  assert(pgBuilt.code === 0, `the Postgres example builds (stderr: ${pgBuilt.err.slice(0, 300)})`);
  assert(pgBuilt.out.includes('/  zero-JS') && pgBuilt.out.includes('/post/:id  zero-JS'), 'the list and the post routes stay zero-JS on a database-backed app');
  assert(pgBuilt.out.includes('/admin  client JS'), 'the write page keeps the client bundle it needs');
  const pgServer = fs.readFileSync(path.join(REPO, 'dist', 'server.js'), 'utf8');
  assert(!/require\(|from ['"]node:|from ['"]fs['"]/.test(pgServer), 'the Postgres app\'s server bundle keeps the edge-loadable shape (zero Node built-ins)');
  assert(pgServer.length < 64 * 1024, `the pg driver is NOT bundled into the server bundle (${(pgServer.length / 1024).toFixed(1)} KB, a bundled pg would be ~200 KB)`);
  assert(pgServer.includes('__installStoreTransport'), 'the server bundle carries the store bridge the config driver installs');

  const pgPort = await takePort(0);
  const pgProc = spawn(process.execPath, [...TSX, 'serve', 'examples/blog-pg'], {
    cwd: REPO,
    env: { ...process.env, PORT: String(pgPort), rosetack_WORKERS: '1' },
  });
  let pgErr = '';
  pgProc.stderr.setEncoding('utf8').on('data', (c) => { pgErr += c; });
  const pgBase = `http://localhost:${pgPort}`;
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(pgBase + '/nope'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const missing = await fetch(pgBase + '/nope');
    assert(missing.status === 404 && (await missing.text()).includes('not in the garden'), 'a route that needs no data answers 404 with the custom page (the middleware ran, the pool never opened)');
    const bad = await fetch(pgBase + '/api/login', {
      method: 'POST', body: new URLSearchParams({}), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert(bad.status === 400 && (await bad.json()).error === 'user and pass are required', 'a malformed login is a 400 answered without touching the database');
    const nodb = await fetch(pgBase + '/api/login', {
      method: 'POST', body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert(nodb.status === 500, `a database query without DATABASE_URL answers 500 (got ${nodb.status})`);
    const alive = await fetch(pgBase + '/nope');
    assert(alive.status === 404, 'the worker is still alive after the failed query (one bad request costs one response, not the process)');
    const pgHome = await fetch(pgBase + '/');
    assert(pgHome.status === 500, 'the list page needs its rows, so it answers 500 without a database');
    assert(/DATABASE_URL/.test(pgErr), `the failure names the missing variable on stderr (got: ${pgErr.slice(0, 200)})`);
    assert(/pg-store/.test(pgErr), 'the store driver\'s connection failure is logged by name, and the worker kept serving');
  } finally {
    pgProc.kill();
  }
}

{
  const oauthBuilt = await run(['build', 'examples/oauth'], REPO);
  assert(oauthBuilt.code === 0, `the OAuth example builds (stderr: ${oauthBuilt.err.slice(0, 300)})`);
  assert(/\/\s+zero-JS/.test(oauthBuilt.out) && /\/dashboard\s+zero-JS/.test(oauthBuilt.out), 'the public and the gated pages both ship zero JS');
  assert(!fs.existsSync(path.join(REPO, 'dist', 'dashboard', 'index.html')), 'the gated page is dynamic by construction - never baked into the static deploy');

  const { createServer } = await import('node:http');
  const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const seen = { authorize: null, tokenHits: 0, tokenBody: null, profileHits: 0 };
  const fakePort = await takePort(0);
  const fake = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/authorize') {
      seen.authorize = Object.fromEntries(url.searchParams);
      const back = new URL(seen.authorize.redirect_uri);
      back.searchParams.set('code', 'fake-code');
      back.searchParams.set('state', seen.authorize.state);
      res.writeHead(302, { location: back.href });
      res.end();
      return;
    }
    if (url.pathname === '/token') {
      seen.tokenHits++;
      let body = '';
      req.setEncoding('utf8');
      for await (const c of req) body += c;
      seen.tokenBody = Object.fromEntries(new URLSearchParams(body));
      const { createHash } = await import('node:crypto');
      const challenge = b64url(createHash('sha256').update(seen.tokenBody.code_verifier ?? '').digest());
      if (challenge !== seen.authorize.code_challenge) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":"pkce mismatch"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'fake-token' }));
      return;
    }
    if (url.pathname === '/profile') {
      seen.profileHits++;
      if (req.headers.authorization !== 'Bearer fake-token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: '42', login: 'ada', name: 'Ada Lovelace' }));
      return;
    }
    res.writeHead(404);
    res.end('no such endpoint');
  });
  await new Promise((r) => fake.listen(fakePort, r));

  const oauthPort = await takePort(0);
  const oauthProc = spawn(process.execPath, [...TSX, 'serve', 'examples/oauth'], {
    cwd: REPO,
    env: {
      ...process.env,
      PORT: String(oauthPort),
      rosetack_WORKERS: '1',
      OAUTH_AUTHORIZE_URL: `http://localhost:${fakePort}/authorize`,
      OAUTH_TOKEN_URL: `http://localhost:${fakePort}/token`,
      OAUTH_USER_URL: `http://localhost:${fakePort}/profile`,
      OAUTH_CLIENT_ID: 'test-client',
      OAUTH_CLIENT_SECRET: 'test-secret',
      OAUTH_SCOPE: 'read:user',
      OAUTH_NAME_FIELD: 'login',
    },
  });
  const oauthBase = `http://localhost:${oauthPort}`;
  const cookieOf = (res, name) => {
    const raw = res.headers.getSetCookie?.().find((c) => c.startsWith(name + '=')) ?? '';
    return /;[^;]*/.test(raw) ? raw.split(';')[0].split('=').slice(1).join('=') : '';
  };
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(oauthBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const login = await fetch(oauthBase + '/api/auth/login', { redirect: 'manual' });
    assert(login.status === 302, 'the login route answers a redirect');
    const authorizeUrl = new URL(login.headers.get('location'));
    assert(authorizeUrl.origin === `http://localhost:${fakePort}`, 'the authorize URL points at the fake provider');
    const q = authorizeUrl.searchParams;
    assert(q.get('response_type') === 'code' && q.get('client_id') === 'test-client', 'the authorize URL carries response_type and client_id');
    assert(q.get('scope') === 'read:user' && q.get('redirect_uri') === oauthBase + '/api/auth/callback', 'the scope and the callback address ride along');
    assert((q.get('state') ?? '').length >= 40 && /^[A-Za-z0-9_-]+$/.test(q.get('state') ?? ''), 'the state is a long url-safe random value');
    assert(q.get('code_challenge_method') === 'S256' && (q.get('code_challenge') ?? '').length === 43, 'the PKCE challenge is S256 and 43 chars of base64url');
    const stateCookie = cookieOf(login, 'oauth_state');
    const verifierCookie = cookieOf(login, 'oauth_verifier');
    assert(stateCookie === q.get('state'), 'the state cookie carries exactly the value in the URL');
    assert((verifierCookie ?? '').length >= 40, 'the PKCE verifier rides its own cookie');
    assert(/HttpOnly/i.test(login.headers.getSetCookie?.().find((c) => c.startsWith('oauth_state=')) ?? ''), 'the state cookie is HttpOnly');
    const flowCookie = `oauth_state=${stateCookie}; oauth_verifier=${verifierCookie}`;

    const bounced = await fetch(authorizeUrl.href, { redirect: 'manual' });
    assert(bounced.status === 302, 'the fake provider answers the authorize request with a redirect');
    const callbackUrl = new URL(bounced.headers.get('location'));
    assert(callbackUrl.origin === oauthBase && callbackUrl.pathname === '/api/auth/callback', 'the bounce targets this app\'s callback');
    assert(callbackUrl.searchParams.get('code') === 'fake-code' && callbackUrl.searchParams.get('state') === stateCookie, 'the bounce carries the code and echoes the state');

    const cb = await fetch(oauthBase + callbackUrl.pathname + callbackUrl.search, { redirect: 'manual', headers: { cookie: flowCookie } });
    assert(cb.status === 302 && cb.headers.get('location') === '/dashboard', 'the callback redirects into the app');
    assert(seen.tokenHits === 1, 'the token exchange ran exactly once');
    assert(seen.tokenBody.grant_type === 'authorization_code' && seen.tokenBody.code === 'fake-code', 'the token body is an authorization-code grant for the bounced code');
    assert(seen.tokenBody.client_id === 'test-client' && seen.tokenBody.client_secret === 'test-secret', 'the confidential client authenticates in the body');
    assert(seen.tokenBody.code_verifier === verifierCookie, 'the PKCE verifier is the one from the cookie (the fake verified it hashes to the challenge)');
    assert(seen.profileHits === 1, 'the profile fetch ran with the Bearer token');
    const sessionCookie = cookieOf(cb, 'session');
    assert(sessionCookie.includes('%7B') && /HttpOnly/i.test(cb.headers.getSetCookie?.().find((c) => c.startsWith('session=')) ?? ''), 'the session cookie is HttpOnly and carries the profile');
    assert(/Max-Age=0/.test(cb.headers.getSetCookie?.().find((c) => c.startsWith('oauth_state=')) ?? ''), 'the one-time cookies die with the flow');

    const walled = await fetch(oauthBase + '/dashboard', { headers: { cookie: `session=${sessionCookie}` } });
    const walledHtml = await walled.text();
    assert(walled.status === 200 && walledHtml.includes('ada'), 'the dashboard renders the profile name for the signed-in visitor');
    const anon = await fetch(oauthBase + '/dashboard');
    const anonHtml = await anon.text();
    assert(anon.status === 200 && anonHtml.includes('Sign in') && !anonHtml.includes('Ada Lovelace'), 'without the session the gated content never exists in the response');

    const hitsBefore = seen.tokenHits;
    const forged = await fetch(`${oauthBase}/api/auth/callback?code=fake-code&state=forged`, { headers: { cookie: flowCookie } });
    assert(forged.status === 403 && (await forged.json()).error.includes('state mismatch'), 'a mismatched state is a 403');
    assert(seen.tokenHits === hitsBefore, 'the provider was never contacted for the forged callback');
    const noCode = await fetch(`${oauthBase}/api/auth/callback?state=${stateCookie}`, { headers: { cookie: flowCookie } });
    assert(noCode.status === 400, 'a callback without a code is a 400');
    const denied = await fetch(`${oauthBase}/api/auth/callback?error=access_denied&state=${stateCookie}`, { headers: { cookie: flowCookie } });
    assert(denied.status === 403 && (await denied.json()).error.includes('access_denied'), 'the provider\'s own refusal is passed through');

    const out = await fetch(oauthBase + '/api/auth/logout', { redirect: 'manual' });
    assert(out.status === 302 && out.headers.get('location') === '/' && /Max-Age=0/.test(out.headers.getSetCookie?.().find((c) => c.startsWith('session=')) ?? ''), 'logout redirects home and expires the session cookie');
  } finally {
    oauthProc.kill();
    fake.close();
  }

  const barePort = await takePort(0);
  const bareEnv = { ...process.env, PORT: String(barePort), rosetack_WORKERS: '1' };
  for (const k of Object.keys(bareEnv)) if (k.startsWith('OAUTH_')) delete bareEnv[k];
  const bareProc = spawn(process.execPath, [...TSX, 'serve', 'examples/oauth'], { cwd: REPO, env: bareEnv });
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(`http://localhost:${barePort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const unset = await fetch(`http://localhost:${barePort}/api/auth/login`);
    assert(unset.status === 500, `an unconfigured provider answers 500 (got ${unset.status})`);
    const body = await unset.json();
    assert(body.error.includes('OAUTH_AUTHORIZE_URL') && body.error.includes('OAUTH_CLIENT_ID'), 'the 500 names the missing variables');
  } finally {
    bareProc.kill();
  }
}

{
  const apiDir = path.join(tmp, 'api-surface');
  fs.mkdirSync(path.join(apiDir, 'src', 'pages', 'api'), { recursive: true });
  fs.writeFileSync(path.join(apiDir, 'src', 'pages', 'index.rose'), `<h1>surface</h1>\n`);
  fs.writeFileSync(path.join(apiDir, 'src', 'pages', 'api', 'whoami.rose'), `<script>
  export function GET(req: Request) {
    return { session: $cookies(req).session ?? null, hasContext: typeof getContext() === 'object' };
  }
</script>
`);
  fs.writeFileSync(path.join(apiDir, 'src', 'pages', 'api', 'whoami2.rose'), `<script>
  import { $cookies } from './runtime.js';
  export function GET(req: Request) {
    return { session: $cookies(req).session ?? null };
  }
</script>
`);
  fs.writeFileSync(path.join(apiDir, 'src', 'pages', 'api', 'boom.rose'), `<script>
  export function GET() {
    throw new Error('the handler knows why it failed');
  }
</script>
`);
  const apiBuilt = await run(['build'], apiDir);
  assert(apiBuilt.code === 0, `the api-surface fixture builds (stderr: ${apiBuilt.err.slice(0, 300)})`);
  const surfacePort = await takePort(0);
  const surfaceProc = spawn(process.execPath, [...TSX, 'serve'], {
    cwd: apiDir,
    env: { ...process.env, PORT: String(surfacePort), rosetack_WORKERS: '1' },
  });
  let surfaceErr = '';
  surfaceProc.stderr.setEncoding('utf8').on('data', (c) => { surfaceErr += c; });
  const surfaceBase = `http://localhost:${surfacePort}`;
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(surfaceBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const who = await fetch(surfaceBase + '/api/whoami', { headers: { cookie: 'session=abc' } });
    assert(who.status === 200, `the api route answers 200 without importing anything (got ${who.status})`);
    const whoJson = await who.json();
    assert(whoJson.session === 'abc', '$cookies works in an api route exactly like in a middleware');
    assert(whoJson.hasContext === true, 'getContext works in an api route');
    const who2 = await fetch(surfaceBase + '/api/whoami2', { headers: { cookie: 'session=xyz' } });
    assert(who2.status === 200 && (await who2.json()).session === 'xyz', 'a file that imports the helper itself still builds (no duplicate binding)');
    const boom = await fetch(surfaceBase + '/api/boom');
    assert(boom.status === 500, 'a throwing handler answers 500');
    assert(surfaceErr.includes('the handler knows why it failed'), `the reason reaches stderr (got: ${surfaceErr.slice(0, 160)})`);
  } finally {
    surfaceProc.kill();
  }
}

{
  // BN-6: a .rose api route imports a REAL local TypeScript module from the project tree.
  const dir = path.join(tmp, 'local-ts-import');
  fs.mkdirSync(path.join(dir, 'src', 'pages', 'api'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'local-ts-import', private: true, type: 'module' }));
  fs.writeFileSync(path.join(dir, 'src', 'lib', 'core.ts'),
    `export const answer = 42;
export function label(name: string): string { return name + ':' + answer; }
`);
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), `<h1>local ts</h1>\n`);
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'api', 'direct.rose'), `<script>
  import { answer } from '../../lib/core.ts';
  export function GET() { return { answer }; }
</script>
`);
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'api', 'jsspec.rose'), `<script>
  import { label } from '../../lib/core.js';
  export function GET() { return { text: label('rosetack') }; }
</script>
`);
  const built = await run(['build'], dir);
  assert(built.code === 0, `BN-6: a local .ts import builds (stderr: ${built.err.slice(0, 400)})`);
  const port = await takePort(0);
  const proc = spawn(process.execPath, [...TSX, 'serve'], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), rosetack_WORKERS: '1' },
  });
  const base = `http://localhost:${port}`;
  try {
    for (let i = 0; i < 100; i++) {
      try { await fetch(base + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    const a = await fetch(base + '/api/direct');
    assert(a.status === 200 && (await a.json()).answer === 42, 'BN-6: a local .ts module is bundled into the api route');
    const b = await fetch(base + '/api/jsspec');
    assert(b.status === 200 && (await b.json()).text === 'rosetack:42', 'BN-6: a .js specifier resolves to the .ts source');
  } finally {
    proc.kill();
  }
}

{
  const tplRoot = path.join(tmp, 'tpl');
  fs.mkdirSync(tplRoot, { recursive: true });
  const scaffoldTpl = async (tpl, dirName) => {
    const dir = path.join(tplRoot, dirName);
    const r = await run(['new', dir, '--template', tpl], REPO);
    assert(r.code === 0, `rosetack new --template ${tpl} exits 0 (stderr: ${r.err.slice(0, 200)})`);
    return dir;
  };

  const siteDir = await scaffoldTpl('site', 'my-site');
  const sitePkg = JSON.parse(fs.readFileSync(path.join(siteDir, 'package.json'), 'utf8'));
  const repoVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
  assert(sitePkg.dependencies.rosetack === `^${repoVersion}`, 'the scaffolded project depends on the PUBLISHED package, not this checkout');
  const stamp = fs.readFileSync(path.join(REPO, 'src', 'FRAMEWORK_VERSION'), 'utf8').trim();
  assert(stamp === repoVersion, `src/FRAMEWORK_VERSION matches package.json (${stamp} vs ${repoVersion})`);
  assert(sitePkg.devDependencies?.typescript === '^5.6.0', 'the scaffolded project is TypeScript-ready (npm run check works)');
  assert(fs.existsSync(path.join(siteDir, 'rosetack-env.d.ts')) && fs.existsSync(path.join(siteDir, 'tsconfig.json')), 'the scaffolded project carries the env reference and the strict tsconfig');
  const siteBuilt = await run(['build', '--static'], siteDir);
  assert(siteBuilt.code === 0, `the site template builds and PASSES --static (stderr: ${siteBuilt.err.slice(0, 300)})`);
  assert(siteBuilt.out.includes('static export verified'), 'the site is deployable to any static host with no server');
  assert((siteBuilt.out.match(/zero-JS/g) ?? []).length >= 3, 'every site route ships zero JavaScript');
  assert(!fs.existsSync(path.join(siteDir, 'dist', 'node_modules')), 'a template\'s own build output never rides along');

  const apiDir = await scaffoldTpl('api', 'my-api');
  const apiBuilt = await run(['build'], apiDir);
  assert(apiBuilt.code === 0 && !/render failed/.test(apiBuilt.err), `the api template builds cleanly (stderr: ${apiBuilt.err.slice(0, 200)})`);
  const apiPort = await takePort(0);
  const apiProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: apiDir, env: { ...process.env, PORT: String(apiPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${apiPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const health = await fetch(`http://localhost:${apiPort}/api/health`);
    assert(health.status === 200 && (await health.json()).ok === true, 'the api template serves its health endpoint');
    const list = await fetch(`http://localhost:${apiPort}/api/items`);
    assert(list.status === 200 && (await list.json()).items.length === 2, 'the public read answers the seeded rows');
    const anonWrite = await fetch(`http://localhost:${apiPort}/api/items`, { method: 'POST', body: new URLSearchParams({ label: 'x' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(anonWrite.status === 401, 'a write without a session is a 401');
    const badLogin = await fetch(`http://localhost:${apiPort}/api/login`, { method: 'POST', body: new URLSearchParams({ user: 'admin', pass: 'nope' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(badLogin.status === 401, 'a wrong password is a 401');
    const login = await fetch(`http://localhost:${apiPort}/api/login`, { method: 'POST', body: new URLSearchParams({ user: 'admin', pass: 'admin' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const session = (login.headers.getSetCookie?.().find((c) => c.startsWith('session=')) ?? '').split(';')[0];
    assert(login.status === 200 && /HttpOnly/i.test(login.headers.getSetCookie?.().find((c) => c.startsWith('session=')) ?? ''), 'the demo login sets the HttpOnly session cookie');
    const write = await fetch(`http://localhost:${apiPort}/api/items`, { method: 'POST', body: new URLSearchParams({ label: 'third' }), headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session } });
    assert(write.status === 201 && (await write.json()).id === 3, 'the session-walled write answers 201 with the new row');
    const after = await fetch(`http://localhost:${apiPort}/api/items`);
    assert((await after.json()).items.length === 3, 'the store carried the write (one box per name, shared by every request)');
    const del = await fetch(`http://localhost:${apiPort}/api/items?id=3`, { method: 'DELETE', headers: { cookie: session } });
    assert(del.status === 200 && (await del.json()).deleted === 3, 'the delete answers with the deleted id');
  } finally {
    apiProc.kill();
  }

  const adminDir = await scaffoldTpl('admin', 'my-admin');
  const adminBuilt = await run(['build'], adminDir);
  assert(adminBuilt.code === 0 && !/render failed/.test(adminBuilt.err), `the admin template builds cleanly (stderr: ${adminBuilt.err.slice(0, 200)})`);
  const bodyOf = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '');
  const adminPort = await takePort(0);
  const adminProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: adminDir, env: { ...process.env, PORT: String(adminPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${adminPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const anon = bodyOf(await (await fetch(`http://localhost:${adminPort}/`)).text());
    assert(anon.includes('Sign in to manage'), 'the anonymous dashboard renders the login form');
    assert(!anon.includes('Signed in as') && !anon.includes('first'), 'the gated half never exists in the anonymous response');
    const login = await fetch(`http://localhost:${adminPort}/api/login`, { method: 'POST', body: new URLSearchParams({ user: 'admin', pass: 'admin' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const session = (login.headers.getSetCookie?.().find((c) => c.startsWith('session=')) ?? '').split(';')[0];
    const walled = bodyOf(await (await fetch(`http://localhost:${adminPort}/`, { headers: { cookie: session } })).text());
    assert(walled.includes('Signed in as') && walled.includes('first') && walled.includes('second'), 'with the session the dashboard renders the manager and the seeded rows');
  } finally {
    adminProc.kill();
  }

  const blogDir = await scaffoldTpl('blog', 'my-blog');
  const blogBuilt = await run(['build'], blogDir);
  assert(blogBuilt.code === 0, `the blog template builds (stderr: ${blogBuilt.err.slice(0, 200)})`);
  assert(/\/\s+zero-JS/.test(blogBuilt.out), 'the blog template keeps its zero-JS list page');
  const blogPort = await takePort(0);
  const blogProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: blogDir, env: { ...process.env, PORT: String(blogPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${blogPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const home = await (await fetch(`http://localhost:${blogPort}/`)).text();
    assert(home.includes('One request, zero hydration'), 'the blog template serves its seeded database rows');
  } finally {
    blogProc.kill();
  }

  const unknown = await run(['new', path.join(tplRoot, 'nope'), '--template', 'nope'], REPO);
  assert(unknown.code !== 0 && unknown.err.includes('no template'), 'an unknown template fails the scaffold');
  assert(unknown.err.includes('blog') && unknown.err.includes('api') && unknown.err.includes('admin') && unknown.err.includes('site'), 'the failure lists the available templates');
  const fromPath = await run(['new', path.join(tplRoot, 'from-path'), '--template', 'templates/site'], REPO);
  assert(fromPath.code === 0 && fs.existsSync(path.join(tplRoot, 'from-path', 'src', 'pages', 'pricing.rose')), 'a path to any project directory works as a template');
  const flipped = await run(['new', '--template', 'api', path.join(tplRoot, 'flipped')], REPO);
  assert(flipped.code === 0 && fs.existsSync(path.join(tplRoot, 'flipped', 'src', 'pages', 'api', 'items.rose')), 'the flag may come before the name');
  const plain = await run(['new', path.join(tplRoot, 'plain')], REPO);
  assert(plain.code === 0 && fs.existsSync(path.join(tplRoot, 'plain', 'src', 'pages', 'index.rose')), 'rosetack new without --template still writes the one-page starter');
  const tplUsage = await run(['new'], REPO);
  assert(tplUsage.out.includes('rosetack new <name> [--template <name|path>]'), 'the usage line documents the template flag and accepts a path');
}

{
  const dt = path.join(REPO, 'devtools');
  assert(fs.existsSync(path.join(dt, 'manifest.json')), 'devtools/manifest.json ships');
  const manifest = JSON.parse(fs.readFileSync(path.join(dt, 'manifest.json'), 'utf8'));
  assert(manifest.manifest_version === 3 && manifest.devtools_page === 'devtools.html', 'the manifest is a valid MV3 devtools entry');
  const devtoolsJs = fs.readFileSync(path.join(dt, 'devtools.js'), 'utf8');
  assert(devtoolsJs.includes("chrome.devtools.panels.create('rosetack'") && devtoolsJs.includes('panel.html'), 'the devtools page registers the rosetack panel');
  const panel = fs.readFileSync(path.join(dt, 'panel.js'), 'utf8');
  assert(panel.includes('window.__rosetack') && panel.includes('r.state()') && panel.includes('r.prefetch()'), 'the panel reads the two seams the bootstrap installs');
  assert(panel.includes('rosetack: false'), 'the panel answers honestly when the page carries no runtime (a zero-JS document)');
  assert(panel.includes('setInterval(read, 1000)'), 'the panel refreshes once a second');
  const panelHtml = fs.readFileSync(path.join(dt, 'panel.html'), 'utf8');
  assert(panelHtml.includes('panel.js') && /Signal graph/.test(panelHtml) && /Prefetch/.test(panelHtml), 'the panel page mounts the script and names both sections');
  const pkgFiles = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).files;
  // The extension is a Chrome devtools panel, not a runtime dependency: it is a release
  // asset …
  assert(!pkgFiles.includes('devtools') && !pkgFiles.some((f) => f.startsWith('devtools/')), 'the npm package does not ship the browser extension');
  // The templates are not shipped either: a user fetches them (git clone or
  // the release download) and passes the path - `rosetack new x --template
  // ./path` accepts any directory.
  assert(!pkgFiles.includes('templates') && !pkgFiles.some((f) => f.startsWith('templates/')), 'the npm package does not ship the templates');
  // What it DOES ship: the bundles, and exactly the src files the runtime reads …
  assert(pkgFiles.includes('dist-cli'), 'the npm package ships the built bundles');
  for (const rel of ['src/FRAMEWORK_VERSION', 'src/types/rosetack.d.ts', 'src/cli/content.ts', 'src/cli/prod-server.ts', 'src/runtime/index.ts']) {
    assert(pkgFiles.includes(rel), `the npm package ships ${rel} (the runtime reads it)`);
  }
}

{
  const mentionDir = path.join(tmp, 'mentions');
  fs.mkdirSync(path.join(mentionDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(mentionDir, 'src', 'pages', '_layout.rose'), `<script>
  // This comment mentions the <head> block, a <style> rule and a <slot />
  // on purpose: none of them is a real block, and the scanners must not
  // treat this text as one.
  let label = $state('mention');
</script>

<style>
  .m { color: teal; }
</style>

<head>
  <title>The real head</title>
</head>

<div class="m">
  <h1>{label()}</h1>
  <slot />
</div>
`);
  fs.writeFileSync(path.join(mentionDir, 'src', 'pages', 'index.rose'), `<p>the page</p>\n`);
  const mentionBuilt = await run(['build'], mentionDir);
  assert(mentionBuilt.code === 0, `a script that mentions <head>/<style>/<slot> in a comment builds (stderr: ${mentionBuilt.err.slice(0, 300)})`);
  const home = fs.readFileSync(path.join(mentionDir, 'dist', 'index.html'), 'utf8');
  assert(home.includes('<title>The real head</title>'), 'the real head block lands in the document');
  assert(!home.includes('mentions the'), 'the script text did NOT leak into the head');
  assert(home.includes('teal') && home.includes('data-rosetack-c'), 'the scoped style still lands in the document (rewritten with its scope attribute)');
  assert(home.includes('<p>the page</p>'), 'the page body still renders through the layout');
}

{
  const jwtBuilt = await run(['build', 'examples/jwt'], REPO);
  assert(jwtBuilt.code === 0 && !/render failed/.test(jwtBuilt.err), `the JWT example builds cleanly (stderr: ${jwtBuilt.err.slice(0, 200)})`);
  const jwtServer = fs.readFileSync(path.join(REPO, 'dist', 'server.js'), 'utf8');
  assert(!/require\(|from ['"]node:|from ['"]fs['"]/.test(jwtServer), 'the JWT app\'s server bundle keeps the edge-loadable shape (Web Crypto, no node: import)');

  const { createHmac } = await import('node:crypto');
  const b64url = (s) => Buffer.from(s).toString('base64url');
  const signWith = (secret, payload) => {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify(payload));
    const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${sig}`;
  };

  const jwtPort = await takePort(0);
  const jwtProc = spawn(process.execPath, [...TSX, 'serve', 'examples/jwt'], {
    cwd: REPO,
    env: { ...process.env, PORT: String(jwtPort), rosetack_WORKERS: '1', JWT_SECRET: 'test-secret' },
  });
  const jwtBase = `http://localhost:${jwtPort}`;
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(jwtBase + '/'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }

    const badShape = await fetch(jwtBase + '/api/token', { method: 'POST', body: new URLSearchParams({}), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(badShape.status === 400, 'a malformed login is a 400 before any credential check');
    const badCreds = await fetch(jwtBase + '/api/token', { method: 'POST', body: new URLSearchParams({ user: 'ada', pass: 'nope' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(badCreds.status === 401, 'wrong credentials are a 401');
    const mint = await fetch(jwtBase + '/api/token', { method: 'POST', body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(mint.status === 200, 'the demo account mints a token');
    const body = await mint.json();
    assert(body.token_type === 'Bearer' && body.expires_in === 3600, 'the mint answers the OAuth2 token shape');
    const parts = String(body.access_token).split('.');
    assert(parts.length === 3, 'the token has three segments');
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    assert(header.alg === 'HS256' && header.typ === 'JWT', 'the header names HS256');
    assert(claims.sub === '1' && claims.name === 'ada' && typeof claims.exp === 'number' && claims.exp > Date.now() / 1000, 'the claims carry the user and an expiry in the future');

    const anon = await fetch(jwtBase + '/api/me');
    assert(anon.status === 401 && (await anon.json()).error === 'no token presented', 'no token is a 401 naming why');
    const me = await fetch(jwtBase + '/api/me', { headers: { authorization: `Bearer ${body.access_token}` } });
    assert(me.status === 200 && (await me.json()).name === 'ada', 'the signed token answers its claims');

    const tampered = `${parts[0]}.${b64url(JSON.stringify({ ...claims, name: 'attacker' }))}.${parts[2]}`;
    const tamperedRes = await fetch(jwtBase + '/api/me', { headers: { authorization: `Bearer ${tampered}` } });
    assert(tamperedRes.status === 401, 'a tampered payload fails the signature');
    const foreign = await fetch(jwtBase + '/api/me', { headers: { authorization: `Bearer ${signWith('another-secret', claims)}` } });
    assert(foreign.status === 401, 'a token signed with another secret is refused');
    const expired = await fetch(jwtBase + '/api/me', { headers: { authorization: `Bearer ${signWith('test-secret', { ...claims, exp: Math.floor(Date.now() / 1000) - 10 })}` } });
    assert(expired.status === 401, 'an expired token is refused even though its signature is valid');
    const malformed = await fetch(jwtBase + '/api/me', { headers: { authorization: 'Bearer not.a.jwt' } });
    assert(malformed.status === 401, 'a malformed token is a 401, not a crash');
  } finally {
    jwtProc.kill();
  }

  const barePort = await takePort(0);
  const bareEnv = { ...process.env, PORT: String(barePort), rosetack_WORKERS: '1' };
  delete bareEnv.JWT_SECRET;
  const bareProc = spawn(process.execPath, [...TSX, 'serve', 'examples/jwt'], { cwd: REPO, env: bareEnv });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${barePort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const mint = await fetch(`http://localhost:${barePort}/api/token`, { method: 'POST', body: new URLSearchParams({ user: 'ada', pass: 'lovelace' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert(mint.status === 500 && (await mint.json()).error.includes('JWT_SECRET'), 'an unconfigured mint answers 500 naming the variable');
    const me = await fetch(`http://localhost:${barePort}/api/me`);
    assert(me.status === 500 && (await me.json()).error.includes('JWT_SECRET'), 'the walled route refuses to guess a secret either');
  } finally {
    bareProc.kill();
  }
}

{
  const tpBuilt = await run(['build', 'examples/third-party'], REPO);
  assert(tpBuilt.code === 0 && !/render failed/.test(tpBuilt.err), `the third-party example builds cleanly (stderr: ${tpBuilt.err.slice(0, 200)})`);
  const tpPort = await takePort(0);
  const tpProc = spawn(process.execPath, [...TSX, 'serve', 'examples/third-party'], {
    cwd: REPO,
    env: { ...process.env, PORT: String(tpPort), rosetack_WORKERS: '1' },
  });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${tpPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const res = await fetch(`http://localhost:${tpPort}/`);
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    const headerNonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    assert(!!headerNonce && csp.includes("'strict-dynamic'"), 'the route answers a nonce + strict-dynamic policy');
    const scriptSrc = /script-src ([^;]*)/.exec(csp)?.[1] ?? '';
    assert(!scriptSrc.includes('unsafe-inline'), 'the script policy still has no unsafe-inline');
    const bundleTag = /<script type="module"([^>]*)>/.exec(html)?.[1] ?? '';
    assert(bundleTag.includes(`nonce="${headerNonce}"`), 'the bundle tag carries the header nonce');
    assert(html.includes('window.partytown') && html.includes('text/partytown'), 'the route\'s head markup rides the document (the bootstrap applies it at boot)');
    assert(html.includes('Third-party scripts, the rosetack shape') && html.includes('data-on-click'), 'the page renders with its own interaction wired');
    const nonces = [...html.matchAll(/nonce="([^"]+)"/g)].map((m) => m[1]);
    assert(nonces.length >= 1 && nonces.every((n) => n === headerNonce), `every stamped tag carries the one nonce (got ${nonces.length} tags)`);
    const res2 = await fetch(`http://localhost:${tpPort}/`);
    const nonce2 = /'nonce-([^']+)'/.exec(res2.headers.get('content-security-policy') ?? '')?.[1];
    assert(nonce2 && nonce2 !== headerNonce, 'every response mints a fresh nonce');
  } finally {
    tpProc.kill();
  }

  const tpBuf = path.join(tmp, 'tp-buffered');
  fs.mkdirSync(path.join(tpBuf, 'src', 'pages'), { recursive: true });
  const bufHead = `<head>
  <title>buffered nonce</title>
  <script>window.__loader = { lib: '/vendor/x.js' };</script>
  <script src="/vendor/x.js"></script>
  <script type="application/ld+json">{"@type":"Thing"}</script>
</head>`;
  fs.writeFileSync(path.join(tpBuf, 'src', 'pages', 'index.rose'), `<script>
  export const csp = { nonce: true };
</script>

${bufHead}

<h1>buffered nonce route</h1>
<p>no events, no forms: the compiler ships this document complete.</p>
`);
  fs.writeFileSync(path.join(tpBuf, 'src', 'pages', 'plain.rose'), `<script>
  let n = $state(0);
</script>

${bufHead.replace('buffered nonce', 'plain head')}

<h1>plain route</h1>
<button data-on-click="n++">clicked ${'${n}'} times</button>
<p>the default policy, no stamping.</p>
`);
  const tpBufBuilt = await run(['build'], tpBuf);
  assert(tpBufBuilt.code === 0 && !/render failed/.test(tpBufBuilt.err), `the buffered nonce fixture builds cleanly (stderr: ${tpBufBuilt.err.slice(0, 200)})`);
  const bufPort = await takePort(0);
  const bufProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: tpBuf, env: { ...process.env, PORT: String(bufPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${bufPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const bres = await fetch(`http://localhost:${bufPort}/`);
    const bhtml = await bres.text();
    const bnonce = /'nonce-([^']+)'/.exec(bres.headers.get('content-security-policy') ?? '')?.[1];
    assert(!!bnonce, 'the buffered route answers a nonce policy');
    assert(bhtml.includes('window.__loader'), 'the buffered document carries the inline script literally');
    const inline = /<script[^>]*>window\.__loader[^<]*<\/script>/.exec(bhtml)?.[0] ?? '';
    assert(inline.includes(`nonce="${bnonce}"`), 'the inline head script carries the header nonce');
    const external = /<script[^>]*src="\/vendor\/x\.js"[^>]*>/.exec(bhtml)?.[0] ?? '';
    assert(external.includes(`nonce="${bnonce}"`), 'the external head script carries the nonce too');
    const jsonld = /<script[^>]*type="application\/ld\+json"[^>]*>/.exec(bhtml)?.[0] ?? '';
    assert(jsonld.includes(`nonce="${bnonce}"`), 'a non-executed script type is stamped too (harmless, and uniform)');
    const bnonces = [...bhtml.matchAll(/nonce="([^"]+)"/g)].map((m) => m[1]);
    assert(bnonces.every((n) => n === bnonce), 'every stamped tag carries the one nonce, nothing else');
    const pres = await fetch(`http://localhost:${bufPort}/plain`);
    const phtml = await pres.text();
    const pcsp = pres.headers.get('content-security-policy') ?? '';
    assert(/script-src 'sha256-/.test(pcsp), 'the hashed route answers a sha256 policy');
    assert(!/<script[^>]*\snonce=/.test(phtml), "the hashed route's document carries no nonce-stamped tag");
  } finally {
    bufProc.kill();
  }
}

{
  const waDir = path.join(tmp, 'warn-agg');
  fs.mkdirSync(path.join(waDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(waDir, 'src', 'pages', '_layout.rose'), `<script>
  // the admin chrome wires itself from public/admin.js; this block only
  // mirrors the current section for the server-rendered nav
  const here = () => location.pathname;
  function syncNav() { document.title = 'admin'; }
</script>

<nav><a href="/a">a</a> <a href="/b">b</a></nav>
<slot />
`);
  for (const name of ['a', 'b', 'c', 'd']) {
    fs.writeFileSync(path.join(waDir, 'src', 'pages', `${name}.rose`), `<h1>${name}</h1>\n<p>zero-JS by the compiler's verdict.</p>\n`);
  }
  fs.writeFileSync(path.join(waDir, 'src', 'pages', 'e.rose'), `<script>
  function boot() { window.__e = 1; }
</script>

<h1>e</h1>
`);
  const waBuilt = await run(['build'], waDir);
  assert(waBuilt.code === 0 && !/render failed/.test(waBuilt.err), `the aggregation fixture builds cleanly (stderr: ${waBuilt.err.slice(0, 200)})`);
  const warnLines = waBuilt.err.split('\n').filter((l) => l.includes('rosetack warning:'));
  assert(warnLines.length === 1, `one line per reason, not one per route per file (got ${warnLines.length}: ${warnLines.join(' | ').slice(0, 300)})`);
  assert(/5 routes ship zero JavaScript while their chain contains browser-only code/.test(waBuilt.err), 'the line names how many routes the cause reaches');
  assert(waBuilt.err.includes('src/pages/_layout.rose (5 routes)'), 'the widest-reaching file is named with its route count');
  assert(waBuilt.err.includes('src/pages/e.rose (/e)'), 'a single-route file is named with its route');
  for (const r of ['/a', '/b', '/c', '/d', '/e']) {
    assert(new RegExp(`${r}\\s+zero-JS`).test(waBuilt.out), `${r} still reports zero-JS`);
  }
}

{
  const udDir = path.join(tmp, 'unknown-directives');
  fs.mkdirSync(path.join(udDir, 'src', 'pages'), { recursive: true });
  const fail = async (name, body, expect) => {
    fs.writeFileSync(path.join(udDir, 'src', 'pages', 'index.rose'), body);
    const r = await run(['build'], udDir);
    assert(r.code !== 0, `${name}: the build fails instead of shipping broken code`);
    assert(r.err.includes(expect), `${name}: the failure names the construct (got: ${r.err.split('\n').find((l) => l.includes(name === 'a closer that closes nothing' ? 'does not close' : 'rosetack'))?.slice(0, 160) ?? r.err.slice(0, 160)})`);
    assert(/\.rose:\d+/.test(r.err), `${name}: the failure carries the file and the line`);
  };
  {
    fs.writeFileSync(path.join(udDir, 'src', 'pages', 'index.rose'), `<script>\n  let ok = $state(false);\n</script>\n<h1>x</h1>\n{#if ok}<span>yes</span>\n{:else}\n<span>no</span>\n{/if}\n`);
    const elseBuilt = await run(['build'], udDir);
    assert(elseBuilt.code === 0 && !/render failed/.test(elseBuilt.err), `an {:else} chain builds as F2 complementary ifs (stderr: ${elseBuilt.err.slice(0, 200)})`);
    const elsePort = await takePort(0);
    const elseProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: udDir, env: { ...process.env, PORT: String(elsePort), rosetack_WORKERS: '1' } });
    try {
      for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${elsePort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
      const elseHtml = await (await fetch(`http://localhost:${elsePort}/`)).text();
      assert(elseHtml.includes('<span>no</span>') && !elseHtml.includes('<span>yes</span>'), 'the {:else} branch renders the complement of the condition');
    } finally {
      elseProc.kill();
    }
  }
  {
    fs.writeFileSync(path.join(udDir, 'src', 'pages', 'index.rose'), `<script>\n  let rows = $state([]);\n</script>\n<ul>{#each rows as r}<li>{r}</li>{:else}<li class="none">nothing yet</li>{/each}</ul>\n`);
    const eeBuilt = await run(['build'], udDir);
    assert(eeBuilt.code === 0 && !/render failed/.test(eeBuilt.err), `an each-else builds cleanly (stderr: ${eeBuilt.err.slice(0, 200)})`);
    const eePort = await takePort(0);
    const eeProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: udDir, env: { ...process.env, PORT: String(eePort), rosetack_WORKERS: '1' } });
    try {
      for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${eePort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
      const eeHtml = await (await fetch(`http://localhost:${eePort}/`)).text();
      assert(eeHtml.includes('nothing yet') && !eeHtml.includes('<li>{r}</li>'), 'the empty-list {:else} branch renders');
    } finally {
      eeProc.kill();
    }
  }
  await fail('a template with {:then}', `<h1>x</h1>\n{#if ok}<span>yes</span>{:then}<span>no</span>{/if}\n`, 'with no {#await} above it');
  await fail('a template with {/else}', `<h1>x</h1>\n{#if ok}<span>yes</span>{/else}\n`, 'does not close anything');
  await fail('an {#each} with no item name', `<p>{#each rows}</p>\n`, 'missing its item name');
  await fail('an unclosed {#if}', `<p>{#if ok}<span>yes</span></p>\n`, 'unclosed {#if}');
  await fail('an unclosed {#each}', `<p>{#each rows as r}<span>{r}</span></p>\n`, 'unclosed {#each}');
  await fail('a tag that repeats an attribute', `<div id="a" id="b">x</div>\n`, 'repeats the attribute id');
  await fail('a value attribute next to bind:value', `<script>\n  let name = $state('');\n</script>\n<input value="x" bind:value={name} />\n`, 'has both value and bind:value');
  await fail('a Svelte 5 $bindable prop', `<script>\n  export let value = $bindable(0);\n</script>\n<p>{value}</p>\n`, 'is not a rosetack rune');
  await fail('bind:files on a non-file element', `<script>\n  let f = $state(null);\n</script>\n<div bind:files={f}></div>\n`, 'only for <input type="file">');
  await fail('bind:clientWidth without $state', `<script>\n  let w = 0;\n</script>\n<div bind:clientWidth={w}></div>\n`, 'must name a $state declaration');
  {
    fs.writeFileSync(path.join(udDir, 'src', 'pages', 'index.rose'), `<script>\n  let ok = $state(true);\n</script>\n\n<!-- a note: {#if never} this is prose {/if} -->\n{#if ok}<p>shown</p>{/if}\n`);
    const noteBuilt = await run(['build'], udDir);
    assert(noteBuilt.code === 0 && !/render failed/.test(noteBuilt.err), `a comment mentioning a block builds cleanly (stderr: ${noteBuilt.err.slice(0, 200)})`);
    const notePort = await takePort(0);
    const noteProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: udDir, env: { ...process.env, PORT: String(notePort), rosetack_WORKERS: '1' } });
    try {
      for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${notePort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
      const noteRes = await fetch(`http://localhost:${notePort}/`);
      const noteHtml = await noteRes.text();
      assert(noteRes.status === 200 && noteHtml.includes('<p>shown</p>'), 'the page renders with its comment intact');
      assert(noteHtml.includes('<!-- a note: {#if never} this is prose {/if} -->'), 'the comment rides the document verbatim');
    } finally {
      noteProc.kill();
    }
  }
  fs.writeFileSync(path.join(udDir, 'src', 'pages', 'index.rose'), `<script>
  let on = $state(true);
  const cfg = { ':else': 1, other: 2 };
</script>

<h1>{on ? 'on' : 'off'}</h1>
<div style="background:{on ? 'rgba(79,70,229,.15)' : 'var(--panel)'};">styled</div>
<a href="/x?a=1&amp;b=2">link</a>
<script type="application/ld+json">{"@type":"Thing","x":{"a":1}}</script>
<p>{cfg[':else']}</p>
`);
  const okBuilt = await run(['build'], udDir);
  assert(okBuilt.code === 0 && !/render failed/.test(okBuilt.err), `the legal shapes still build (stderr: ${okBuilt.err.slice(0, 200)})`);
  const okPort = await takePort(0);
  const okProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: udDir, env: { ...process.env, PORT: String(okPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${okPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const okHtml = await (await fetch(`http://localhost:${okPort}/`)).text();
    assert(okHtml.includes('<script type="application/ld+json">{"@type":"Thing","x":{"a":1}}</script>'), 'the body\'s JSON-LD block rides the document verbatim');
    assert(okHtml.includes('rgba(79,70,229,.15)') && !okHtml.includes('var(--panel)'), 'the ternary attribute still resolves (its value rides the patch markers)');
    assert(!/class="<!--/.test(okHtml) && !/href="[^"]*<!--/.test(okHtml), 'no reactive marker ever lands inside an attribute value');
  } finally {
    okProc.kill();
  }
}

{
  const caDir = path.join(tmp, 'catch-all');
  fs.mkdirSync(path.join(caDir, 'src', 'pages', 'blog'), { recursive: true });
  fs.mkdirSync(path.join(caDir, 'src', 'pages', 'api', 'plugin', '[slug]'), { recursive: true });
  fs.writeFileSync(path.join(caDir, 'src', 'pages', '[[...slug]].rose'), `<script>\n  let slug = $state([]);\n</script>\n\n<h1>root</h1>\n<p>segments: {slug().join('/') || '(none)'}</p>\n`);
  fs.writeFileSync(path.join(caDir, 'src', 'pages', 'blog', '[id].rose'), `<script>\n  let id = $state('');\n</script>\n\n<h1>post</h1>\n<p>id: {id()}</p>\n`);
  fs.writeFileSync(path.join(caDir, 'src', 'pages', 'blog', '[...rest].rose'), `<script>\n  let rest = $state([]);\n</script>\n\n<h1>rest</h1>\n<p>rest: {rest().join('/')}</p>\n`);
  fs.writeFileSync(path.join(caDir, 'src', 'pages', 'api', 'plugin', '[slug]', '[...path].rose'), `<script>\n  export async function GET(request) {\n    const parts = new URL(request.url).pathname.split('/').filter(Boolean);\n    return { plugin: parts[2], path: parts.slice(3).join('/') };\n  }\n</script>\n`);
  const caBuilt = await run(['build'], caDir);
  assert(caBuilt.code === 0 && !/render failed/.test(caBuilt.err), `the catch-all fixture builds cleanly (stderr: ${caBuilt.err.slice(0, 200)})`);
  const caPort = await takePort(0);
  const caProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: caDir, env: { ...process.env, PORT: String(caPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${caPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const text = async (u) => (await (await fetch(`http://localhost:${caPort}${u}`)).text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    assert((await text('/')).includes('segments: (none)'), 'the optional catch-all matches the parent path (/) with an empty array');
    assert((await text('/hello')).includes('segments: hello'), 'the optional catch-all matches one segment');
    assert((await text('/a/b/c')).includes('segments: a/b/c'), 'the optional catch-all absorbs many segments into the array');
    assert((await text('/blog/7')).includes('id: 7'), 'a specific param route wins over the root catch-all (specificity order)');
    assert((await text('/blog/x/y')).includes('rest: x/y'), 'a prefixed catch-all absorbs the tail');
    const api = await fetch(`http://localhost:${caPort}/api/plugin/seo-schema/sitemap.xml`);
    assert(api.status === 200, 'the api catch-all gateway answers 200');
    assert(JSON.stringify(await api.json()) === '{"plugin":"seo-schema","path":"sitemap.xml"}', 'the api gateway route splits its param and its tail');
    const noTail = await fetch(`http://localhost:${caPort}/api/plugin/x`);
    assert(noTail.status === 404, 'a catch-all with no tail to absorb does not match (404, not a crash)');
  } finally {
    caProc.kill();
  }
  fs.writeFileSync(path.join(caDir, 'src', 'pages', 'blog', '[...rest].rose'), `<script>\n  let rest = $state([]);\n  export const params = { rest: ['docs/start', 'docs/advanced/config'] };\n</script>\n\n<h1>rest</h1>\n<p>rest: {rest().join('/')}</p>\n`);
  const caBaked = await run(['build'], caDir);
  assert(caBaked.code === 0, `the catch-all with params builds (stderr: ${caBaked.err.slice(0, 200)})`);
  assert(fs.existsSync(path.join(caDir, 'dist', 'blog', 'docs', 'start', 'index.html')), 'a multi-segment catch-all value bakes to its nested path');
  assert(fs.existsSync(path.join(caDir, 'dist', 'blog', 'docs', 'advanced', 'config', 'index.html')), 'a deeper catch-all value bakes too');
}

{
  const sigDir = path.join(tmp, 'signals');
  fs.mkdirSync(path.join(sigDir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(sigDir, 'src', 'pages', 'index.rose'), `<h1>home</h1>\n<a href="/gone">gone</a>\n<a href="/moved">moved</a>\n`);
  fs.writeFileSync(path.join(sigDir, 'src', 'pages', 'gone.rose'), `<script>\n  $data(() => { notFound(); });\n</script>\n\n<p>never rendered</p>\n`);
  fs.writeFileSync(path.join(sigDir, 'src', 'pages', 'moved.rose'), `<script>\n  $data(() => { redirect('/'); });\n</script>\n\n<p>never rendered</p>\n`);
  fs.writeFileSync(path.join(sigDir, 'src', 'pages', 'login.rose'), `<script>\n  export async function action() { redirect('/', 303); }\n</script>\n\n<form method="POST"><button>go</button></form>\n`);
  fs.writeFileSync(path.join(sigDir, 'src', 'pages', '404.rose'), `<h1>app 404</h1>\n<p>this url has no content</p>\n`);
  const sigBuilt = await run(['build'], sigDir);
  assert(sigBuilt.code === 0 && !/render failed/.test(sigBuilt.err), `the signal fixture builds cleanly (stderr: ${sigBuilt.err.slice(0, 200)})`);
  assert(/dynamic route \/gone/.test(sigBuilt.out) && /dynamic route \/moved/.test(sigBuilt.out) && /dynamic route \/login/.test(sigBuilt.out), 'a route calling redirect()/notFound() is dynamic by construction (never baked)');
  const sigPort = await takePort(0);
  const sigProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: sigDir, env: { ...process.env, PORT: String(sigPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${sigPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const gone = await fetch(`http://localhost:${sigPort}/gone`);
    const goneHtml = await gone.text();
    assert(gone.status === 404, `notFound() answers a real 404 (got ${gone.status})`);
    assert(goneHtml.includes('app 404') && goneHtml.includes('this url has no content'), "notFound() renders the app's own 404 route");
    const moved = await fetch(`http://localhost:${sigPort}/moved`, { redirect: 'manual' });
    assert(moved.status === 307 && moved.headers.get('location') === '/', `redirect() answers a 30x with the Location (got ${moved.status} ${moved.headers.get('location')})`);
    assert((await moved.text()).includes('Redirecting'), 'the redirect carries a small HTML body for a no-JS visitor');
    const posted = await fetch(`http://localhost:${sigPort}/login`, { method: 'POST', redirect: 'manual' });
    assert(posted.status === 303 && posted.headers.get('location') === '/', `an action's redirect answers 303 (got ${posted.status} ${posted.headers.get('location')})`);
  } finally {
    sigProc.kill();
  }
}

{
  const tsDir = path.join(tmp, 'trailing-slash');
  fs.mkdirSync(path.join(tsDir, 'src', 'pages', 'admin'), { recursive: true });
  fs.writeFileSync(path.join(tsDir, 'src', 'pages', 'index.rose'), '<h1>home</h1>\n');
  fs.writeFileSync(path.join(tsDir, 'src', 'pages', 'admin', 'index.rose'), '<h1>dash</h1>\n');
  const tsBuilt = await run(['build'], tsDir);
  assert(tsBuilt.code === 0 && !/render failed/.test(tsBuilt.err), `the fixture builds cleanly (stderr: ${tsBuilt.err.slice(0, 200)})`);
  const tsMod = await import(pathToFileURL(path.join(tsDir, 'dist', 'server.js')).href);
  assert(tsMod.matchRoute('/admin', '/admin/') === true, 'matchRoute: /admin/ matches /admin');
  assert(tsMod.matchRoute('/admin', '/admin//') === true, 'matchRoute: repeated slashes collapse');
  assert(tsMod.matchRoute('/', '/') === true && tsMod.matchRoute('/', '//') === true, 'matchRoute: the root stays the root');
  assert(tsMod.matchRoute('/:id', '/x/') === true, 'matchRoute: a param segment tolerates the slash');
  assert(tsMod.matchRoute('/**slug', '/a/b/') === true, 'matchRoute: a catch-all absorbs the slashed tail');
  assert(tsMod.matchRoute('/a', '/b/') === false, 'matchRoute: the slash never makes a wrong route match');
  const tsClient = fs.readFileSync(path.join(tsDir, 'dist', 'client.js'), 'utf8');
  assert(/\.replace\(\/\\\/\+\$/.test(tsClient), 'the client bundle normalizes the trailing slash too');
  const tsPort = await takePort(0);
  const tsProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: tsDir, env: { ...process.env, PORT: String(tsPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${tsPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const bare = await fetch(`http://localhost:${tsPort}/admin`);
    assert(bare.status === 200, `the bare path still answers 200 (got ${bare.status})`);
    const slash = await fetch(`http://localhost:${tsPort}/admin/`, { redirect: 'manual' });
    assert(slash.status === 308, `the slashed path answers 308 (got ${slash.status})`);
    assert(slash.headers.get('location') === '/admin', `the Location is the bare path (got ${slash.headers.get('location')})`);
    const q = await fetch(`http://localhost:${tsPort}/admin/?tab=posts&x=1`, { redirect: 'manual' });
    assert(q.headers.get('location') === '/admin?tab=posts&x=1', `the query rides along (got ${q.headers.get('location')})`);
    const root = await fetch(`http://localhost:${tsPort}/`);
    assert(root.status === 200, `the root is exempt (got ${root.status})`);
    const followed = await fetch(`http://localhost:${tsPort}/admin/`);
    assert(followed.status === 200 && (await followed.text()).includes('dash'), 'following the redirect lands on the route');
  } finally {
    tsProc.kill();
  }
}

{
  const gDir = path.join(tmp, 'guard-scan');
  fs.mkdirSync(path.join(gDir, 'src', 'pages'), { recursive: true });
  const warnOn = async (name, script, expect) => {
    fs.writeFileSync(path.join(gDir, 'src', 'pages', '_layout.rose'), `<script>\n${script}</script>\n\n<slot />\n`);
    fs.writeFileSync(path.join(gDir, 'src', 'pages', 'index.rose'), '<p>home</p>\n');
    const r = await run(['build'], gDir);
    assert(r.code === 0, `${name}: the build succeeds (stderr: ${r.err.slice(0, 160)})`);
    const warns = /browser-only code/.test(r.err);
    assert(warns === expect, `${name}: ${expect ? 'warns' : 'stays silent'} (got ${warns ? 'a warning' : 'silence'})`);
  };
  await warnOn('the isomorphic ternary', 'function p() {\n  return typeof window !== "undefined" ? window.location.pathname : String(getContext().pathname || "");\n}\n', false);
  await warnOn('the && guard', 'function t() { return typeof document !== "undefined" && document.title; }\n', false);
  await warnOn('the if-block guard', 'if (typeof window !== "undefined") {\n  window.scrollTo(0, 0);\n}\n', false);
  await warnOn('the === alternate', 'const p = typeof window === "undefined" ? "s" : window.location.href;\n', false);
  await warnOn('browser code in a !== else', 'if (typeof window !== "undefined") {\n  var b = 1;\n} else {\n  var w = window.x;\n}\n', true);
  await warnOn('browser code in a === consequent', 'if (typeof window === "undefined") {\n  var t = document.title;\n}\n', true);
  await warnOn('unguarded browser code', 'const p = window.location.pathname;\n', true);
  await warnOn('a guard inside a string literal', 'const doc = "typeof window !== \\"undefined\\" ? a : b";\nconst p = window.location.pathname;\n', true);
  await warnOn('a quote-carrying regex before the guards', 'function esc(v) {\n  return String(v).replace(/[&<>"\']/g, (c) => ({ "&": "&amp;" }[c]));\n}\nfunction q() {\n  return typeof window !== "undefined" ? new URLSearchParams(window.location.search) : getContext().query;\n}\n', false);
  await warnOn('the same regex, then UNGUARDED code', 'function esc(v) {\n  return String(v).replace(/[&<>"\']/g, (c) => ({ "&": "&amp;" }[c]));\n}\nconst p = window.location.pathname;\n', true);
  fs.writeFileSync(path.join(gDir, 'src', 'pages', '_layout.rose'), `<script>\n  function here() {\n    return typeof window !== "undefined" ? window.location.pathname : "srv:" + String(getContext().pathname || "");\n  }\n</script>\n\n<p>at {here()}</p>\n<slot />\n`);
  const gBuilt = await run(['build'], gDir);
  assert(gBuilt.code === 0 && !/browser-only code/.test(gBuilt.err), `the guarded layout builds silently (stderr: ${gBuilt.err.slice(0, 200)})`);
  const gMod = await import(pathToFileURL(path.join(gDir, 'dist', 'server.js')).href);
  const gPage = await gMod.renderPage('/');
  assert(gPage.status === 200 && gPage.html.includes('at <!--\u27e6m:0\u27e7-->srv:'), `the guarded layout renders through the server branch (status ${gPage.status}, html: ${gPage.html.slice(0, 120)})`);
}

{
  const nfDir = path.join(tmp, 'segment-notfound');
  fs.mkdirSync(path.join(nfDir, 'src', 'pages', 'admin', 'posts'), { recursive: true });
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', '_layout.rose'), '<header>PUBLIC-CHROME</header>\n<slot />\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', '404.rose'), '<h1>ROOT-404</h1>\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'index.rose'), '<h1>home</h1>\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'admin', '_layout.rose'), '<header>ADMIN-CHROME</header>\n<slot />\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'admin', '_notfound.rose'), '<h1>ADMIN-404</h1>\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'admin', 'index.rose'), '<h1>admin home</h1>\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'admin', 'posts', '_notfound.rose'), '<h1>POSTS-404</h1>\n');
  fs.writeFileSync(path.join(nfDir, 'src', 'pages', 'admin', 'posts', '[id].rose'), `<script>\n  let id = $state('1');\n  $data(() => { if (id() === '9') notFound(); });\n</script>\n{#if id() === '1'}<h1>post 1</h1>{/if}\n`);
  const nfBuilt = await run(['build'], nfDir);
  assert(nfBuilt.code === 0 && !/render failed/.test(nfBuilt.err), `the fixture builds cleanly (stderr: ${nfBuilt.err.slice(0, 200)})`);
  const nfMod = await import(pathToFileURL(path.join(nfDir, 'dist', 'server.js')).href);
  const miss = await nfMod.renderPage('/nope');
  assert(miss.status === 404 && miss.html.includes('ROOT-404') && miss.html.includes('PUBLIC-CHROME'), `a public miss answers the root 404 in the public chrome (got ${miss.status})`);
  const adminMiss = await nfMod.renderPage('/admin/nope');
  assert(adminMiss.status === 404 && adminMiss.html.includes('ADMIN-404') && adminMiss.html.includes('ADMIN-CHROME') && !adminMiss.html.includes('ROOT-404'), 'an admin miss answers the segment 404 in the ADMIN chrome');
  const deepMiss = await nfMod.renderPage('/admin/posts/a/b');
  assert(deepMiss.status === 404 && deepMiss.html.includes('POSTS-404') && deepMiss.html.includes('ADMIN-CHROME'), 'the deepest segment wins (a nested _notfound.rose beats its parent)');
  const home = await nfMod.renderPage('/');
  assert(home.status === 200 && home.html.includes('home'), 'the home route still renders');
  const nfClient = fs.readFileSync(path.join(nfDir, 'dist', 'client.js'), 'utf8');
  assert(nfClient.includes('/admin/posts') && nfClient.includes('ROOT-404'), 'the client bundle carries the segment table');
  const nfPort = await takePort(0);
  const nfProc = spawn(process.execPath, [...TSX, 'serve'], { cwd: nfDir, env: { ...process.env, PORT: String(nfPort), rosetack_WORKERS: '1' } });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://localhost:${nfPort}/`); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
    const thrown = await fetch(`http://localhost:${nfPort}/admin/posts/9`);
    const thrownHtml = await thrown.text();
    assert(thrown.status === 404 && thrownHtml.includes('POSTS-404'), `a notFound() thrown under a segment answers that segment's 404 (got ${thrown.status})`);
    const httpMiss = await fetch(`http://localhost:${nfPort}/admin/nope`);
    assert(httpMiss.status === 404 && (await httpMiss.text()).includes('ADMIN-404'), 'the server answers the segment 404 over HTTP too');
    const publicMiss = await fetch(`http://localhost:${nfPort}/nope`);
    assert(publicMiss.status === 404 && (await publicMiss.text()).includes('ROOT-404'), 'the public miss still answers the root 404');
  } finally {
    await stopChild(nfProc);
  }
}

// `build --pages` prunes the tree to a route subset: a desktop client ships no /admin
// document and no admin render function …
{
  const prunedDir = path.join(tmp, 'pruned-app');
  fs.cpSync(path.join(REPO, 'example'), prunedDir, { recursive: true, filter: (src2) => !src2.includes('.rosetack-export') });
  for (const junk of ['dist', '.rosetack-export']) rmTree(path.join(prunedDir, junk));
  const pruned = await run(['build', '--pages', '/,/about'], prunedDir);
  assert(pruned.code === 0, `build --pages exits 0 (stderr: ${pruned.err.slice(0, 200)})`);
  assert(fs.existsSync(path.join(prunedDir, 'dist/index.html')) && fs.existsSync(path.join(prunedDir, 'dist/about/index.html')), 'the named routes are baked');
  assert(!fs.existsSync(path.join(prunedDir, 'dist/admin')), 'the pruned route ships no document');
  const prunedClient = fs.readFileSync(path.join(prunedDir, 'dist/client.js'), 'utf8');
  assert(!/pattern:"\/admin"/.test(prunedClient), 'the pruned route has no render function in the client bundle');
  const unknown = await run(['build', '--pages', '/nope'], prunedDir);
  assert(unknown.code !== 0 && unknown.err.includes('no such route'), 'an unknown --pages pattern fails the build');
}

// `build --br-only` ships each prerendered document once (its .br sibling) and
// both node servers decompress it on first read - the desktop package saves the
// raw copy of every page.
{
  const brDir = path.join(tmp, 'br-only-app');
  fs.cpSync(path.join(REPO, 'example'), brDir, { recursive: true, filter: (src2) => !src2.includes('.rosetack-export') });
  for (const junk of ['dist', '.rosetack-export']) rmTree(path.join(brDir, junk));
  const built = await run(['build', '--br-only'], brDir);
  assert(built.code === 0, `build --br-only exits 0 (stderr: ${built.err.slice(0, 200)})`);
  assert(!fs.existsSync(path.join(brDir, 'dist/index.html')) && fs.existsSync(path.join(brDir, 'dist/index.html.br')), 'a br-only tree keeps the document once, as .br');
  const probe = await new Promise(async (resolve) => {
    const cp2 = spawn(process.execPath, [...TSX, 'preview'], { cwd: brDir, env: { ...process.env, PORT: '46851' }, stdio: 'ignore', detached: true });
    cp2.unref();
    let body = '';
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        body = await (await fetch('http://localhost:46851/')).text();
        if (body) break;
      } catch { /* not up yet */ }
    }
    try { process.kill(cp2.pid); } catch { /* already gone */ }
    resolve(body);
  });
  assert(String(probe).includes('Welcome to'), 'a br-only tree still serves its documents (decompressed on read)');
}

// `build --cjs` also emits the CommonJS server half (server.cjs) and a CJS production entry
// (prod.cjs): a desktop package can require()/fs them from inside Electron's asar …
{
  const cjsDir = path.join(tmp, 'cjs-app');
  fs.cpSync(path.join(REPO, 'example'), cjsDir, { recursive: true, filter: (src2) => !src2.includes('.rosetack-export') });
  for (const junk of ['dist', '.rosetack-export']) rmTree(path.join(cjsDir, junk));
  const built = await run(['build', '--cjs'], cjsDir);
  assert(built.code === 0, `build --cjs exits 0 (stderr: ${built.err.slice(0, 200)})`);
  assert(fs.existsSync(path.join(cjsDir, 'dist/server.cjs')) && fs.existsSync(path.join(cjsDir, 'dist/prod.cjs')), 'the cjs build writes server.cjs and prod.cjs');
  const mod = createRequire(path.join(cjsDir, 'package.json'))(path.join(cjsDir, 'dist/server.cjs'));
  assert(typeof mod.renderPage === 'function' && Array.isArray(mod.dynamicRoutes), 'server.cjs exports the server surface through require()');
  const served = await new Promise(async (resolve) => {
    const cp = spawn(process.execPath, ['prod.cjs'], { cwd: path.join(cjsDir, 'dist'), env: { ...process.env, PORT: '46852' }, stdio: 'ignore', detached: true });
    cp.unref();
    let body = '';
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        body = await (await fetch('http://localhost:46852/')).text();
        if (body) break;
      } catch { /* not up yet */ }
    }
    try { process.kill(cp.pid); } catch { /* already gone */ }
    resolve(body);
  });
  assert(String(served).includes('Welcome to'), 'prod.cjs serves the app (CJS entry boots the CJS server half)');
}

// A dev rebuild reuses esbuild contexts, so the cache key must name the OUTPUT, not just
// the entry: the ESM server half (server.js) and the CJS one (server.cjs) are two builds of
// the same entry. The witness runs both formats in ONE process, edits a page, rebuilds,
// and reports the outputs plus the cached key set.
{
  const hotDir = path.join(tmp, 'hot-cache-app');
  fs.mkdirSync(hotDir, { recursive: true });
  const hot = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'tests', 'hot-build-cache.mts'), hotDir], { cwd: REPO });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  assert(hot.code === 0, `the in-process hot build runs (stderr: ${hot.err.slice(0, 200)})`);
  const h = JSON.parse(hot.out.trim().split('\n').pop());
  assert(h.firstCjsWritten, 'the CJS server half and its production entry are written');
  assert(h.serverJsEsm && h.serverCjsCjs, 'each format gets its own output (server.js ESM, server.cjs CJS)');
  assert(h.formatKeys === 2 && h.esmKey && h.cjsKey, 'the server half has one cache key per output format');
  assert(h.prodKey, 'the production entry key names its format and output too');
  assert(h.cacheHits, 'a same-format rebuild hits every cached context (no new key)');
  assert(h.serverJsFresh && h.serverCjsFresh, 'after a page edit the hot rebuild refreshes BOTH formats (no stale ESM server)');
}

// The compile memo persists across processes in .rosetack/cache/compile: a second build of
// an unchanged project must hit every entry, every semantic input (source bytes, plugin
// transform, public asset, compiler version) must miss, and a corrupt entry must never be
// a wrong hit. The witness clears the in-process memo between builds, so only disk can hit.
{
  const ccDir = path.join(tmp, 'compile-cache-app');
  fs.mkdirSync(ccDir, { recursive: true });
  const cc = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'tests', 'compile-cache.mts'), ccDir], { cwd: REPO });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  assert(cc.code === 0, `the compile-cache witness runs (stderr: ${cc.err.slice(0, 200)})`);
  const c = JSON.parse(cc.out.trim().split('\n').pop());
  assert(c.firstWrites >= 2 && c.secondHits === c.firstWrites && c.secondMisses === 0 && c.secondWrites === 0, 'a second build of an unchanged project hits every persistent memo entry');
  assert(c.sameBytes, 'a cache hit compiles to exactly the bytes a fresh compile wrote');
  assert(c.entryShape, 'entries carry the format version, the compiler fingerprint and the full memo key');
  assert(c.afterSourceMisses === 1 && c.afterSourceHits === c.firstWrites - 1 && c.sourceCompiled, 'editing one page misses exactly that page (mtime/size are in the key)');
  assert(c.pluginV1Misses === c.firstWrites && c.pluginV1Compiled && c.pluginHitHits === c.firstWrites, 'a plugin transform is part of the key: a new transform misses, the same one hits');
  assert(c.pluginV2Misses === c.firstWrites && c.pluginV2Compiled, 'changing the transform body invalidates every entry');
  assert(c.afterPublicMisses === c.firstWrites && c.afterPublicHits === 0, 'editing a public/ asset invalidates every entry (it may be inlined)');
  assert(c.corruptHits === 0 && c.corruptMisses === c.firstWrites && c.rewrittenValid, 'a corrupted entry is ignored and rebuilt as valid JSON');
  assert(c.offDir === null && c.offWrites === 0 && c.envOffDir === null && c.offUntouched, 'cache:false and ROSETACK_NO_COMPILE_CACHE=1 skip the cache and leave it untouched');
}

// `rosetack export` is a tool as much as a command: no target lists the matrix,
// --json is machine-readable, and the human output groups its warnings.
const matrix = await run(['export'], REPO);
assert(matrix.code === 0 && matrix.out.includes('export targets') && matrix.out.includes('weapp') && matrix.out.includes('cpp'), 'rosetack export with no target lists the matrix instead of failing');
const matrixJson = await run(['export', '--json'], REPO);
const parsedMatrix = JSON.parse(matrixJson.out.trim().split('\n').pop());
const targetCount = parsedMatrix.targets.length;
assert(parsedMatrix.ok === true && targetCount >= 27 && parsedMatrix.targets.every((t) => t.status === 'ready'), `the matrix is machine-readable (${targetCount} ready targets)`);
assert(parsedMatrix.targets.some((t) => t.name === 'vue' && t.status === 'ready'), 'the Vue 3/Vite target is in the machine-readable matrix');
const oneJson = await run(['export', 'weapp', path.join(REPO, 'example'), '--json'], REPO);
const parsedOne = JSON.parse(oneJson.out.trim().split('\n').pop());
assert(parsedOne.ok === true && parsedOne.target === 'weapp' && parsedOne.pages.length >= 30 && Array.isArray(parsedOne.warnings), 'a single export reports its pages, components and warnings as JSON');
const groupedHuman = await run(['export', 'weapp', path.join(REPO, 'example')], REPO);
assert(groupedHuman.out.includes('server calls with no --api endpoint'), 'the grouped output collapses the missing-endpoint warning to its fact, not its file list');
assert(!groupedHuman.out.includes('+8 more'), 'the grouped output does not print the file list the --json output already carries');
const allJson = await run(['export', 'all', path.join(REPO, 'example'), '--build', '--json'], REPO);
const parsedAll = JSON.parse(allJson.out.trim().split('\n').pop());
const allDiagnostics = `exit=${allJson.code} failed=${JSON.stringify(parsedAll.failed ?? [])} stderr=${allJson.err.slice(-400)}`;
assert(parsedAll.ok === true && parsedAll.targets.length === targetCount && parsedAll.targets.every((t) => t.pages >= 0), `export all reports every target as JSON (${allDiagnostics})`);
// `export all` writes the index a CI reads: one file saying where each tree is.
const allManifest = JSON.parse(fs.readFileSync(path.join(REPO, 'example', '.rosetack-export', 'rosetack-export-all.json'), 'utf8'));
assert(allManifest.targets.length === targetCount && allManifest.targets.every((t) => typeof t.outDir === 'string' && !t.outDir.split('').some((c) => c.charCodeAt(0) === 92)), 'export all writes a portable manifest of every tree it produced');
const human = await run(['export', 'weapp', path.join(REPO, 'example')], REPO);
assert(human.out.includes('warning(s) -') && human.out.includes('kind(s)'), 'the human exporter groups its warnings by kind instead of dumping 40 lines');

// a vendored copy of this tree sits on a live sync, so a gate that compares BYTES flaps.
const surfHuman = await run(['export', 'surface'], REPO);
assert(surfHuman.code === 0 && surfHuman.out.includes('public surface') && surfHuman.out.includes('kit/RoseKit.kt'), 'export surface names every target kit in its human output');
const surfJson = JSON.parse((await run(['export', 'surface', '--json'], REPO)).out.trim().split('\n').pop());
assert(surfJson.ok === true && /^[0-9a-f]{64}$/.test(surfJson.hash), 'the surface hash is a sha256 over the canonical manifest');
assert(surfJson.modules.runtime.includes('state') && surfJson.modules.export.includes('exportProject') && surfJson.modules.edge.includes('createEdgeHandler'), 'the manifest carries the real named exports of every entry point');
assert(Object.keys(surfJson.targets).length === targetCount && surfJson.targets.weapp.kit === 'utils/rosetack.js', 'every export target is in the manifest with the kit file it writes');
const surfAgain = JSON.parse((await run(['export', 'surface', '--json'], REPO)).out.trim().split('\n').pop());
assert(surfAgain.hash === surfJson.hash, 'the hash is canonical - two reads of an unchanged tree agree (no timestamps, no paths)');
// The manifest cannot drift from the emitters: every kit path it names is a
// path that target actually writes, and every verb it lists is dispatched.
const EMITTER_OF = {
  weapp: 'miniprogram', qq: 'miniprogram', alipay: 'miniprogram', baidu: 'miniprogram', toutiao: 'miniprogram',
  flutter: 'dart', xcode: 'swift',
};
for (const [name, info] of Object.entries(surfJson.targets)) {
  if (!info.kit) continue;
  const emitter = fs.readFileSync(path.join(REPO, 'src', 'export', `${EMITTER_OF[name] || name}.ts`), 'utf8');
  const leaf = info.kit.split('/').pop();
  assert(emitter.includes(leaf), `the surface names ${info.kit} for ${name}, and that emitter writes it`);
}
const cliSource = fs.readFileSync(path.join(REPO, 'src', 'cli', 'index.ts'), 'utf8');
for (const verb of surfJson.cli) {
  assert(cliSource.includes(`cmd === '${verb}'`), `the surface lists the ${verb} verb and the dispatch answers it`);
}

await cleanupTmp(tmp, 'rosetack-cli final');
// (BUG AK): source hygiene - a debug probe that landed in src/ once shipped as a hard
// syntax error (a heredoc escape split a single-quoted literal across lines) …
{
  const { default: esbuild } = await import('esbuild');
  const srcFiles = [];
  const walkSrc = (d) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) { walkSrc(p); continue; }
      if (p.endsWith('.ts') || p.endsWith('.mjs')) srcFiles.push(p);
    }
  };
  walkSrc(path.join(REPO, 'src'));
  checks++;
  const probeHits = [];
  for (const f of srcFiles) {
    const text = fs.readFileSync(f, 'utf8');
    if (/PROBE|DEBUG_AUTH|UNCONDITIONAL-BODY|r1\\d\\d-probe/.test(text)) probeHits.push(f);
  }
  if (probeHits.length > 0) {
    console.error(`FAIL: src/ carries debug-probe residue (${probeHits.slice(0, 3).join(
)}) - a probe that parses can still ship; remove it`);
    process.exit(1);
  }
  checks++;
  const transformBad = [];
  for (const f of srcFiles) {
    try { esbuild.transformSync(fs.readFileSync(f, 'utf8'), { loader: f.endsWith('.mjs') ? 'js' : 'ts' }); }
    catch (err) {
 // a backtick in a `///` comment opens a template literal and the failure surfaces hundreds
 // of lines away, so the message must name the file AND the offending line …
      const first = err?.errors?.[0];
      const where = first?.location ? `${f}:${first.location.line}:${first.location.column}` : f;
      transformBad.push(`${where} ${first?.text ?? String(err?.message ?? err)}`);
    }
  }
  if (transformBad.length > 0) {
    console.error(`FAIL: ${transformBad.length} src file(s) do not transform - the dev server and every vendored consumer would fail to boot:\n  ${transformBad.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`ok - src hygiene: ${srcFiles.length} files, no probe residue, all transform`);
}
// A batch must collect every target's failure instead of stopping at the first.
const badProj = path.join(tmp, 'exportall-badid');
fs.mkdirSync(path.join(badProj, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(badProj, 'src', 'pages', 'index.rose'), '<p>home</p>');
fs.writeFileSync(path.join(badProj, 'rosetack.app.json'), JSON.stringify({ id: 'not a valid id!' }));
const badAll = await run(['export', 'all', badProj, '--json'], REPO);
const badParsed = JSON.parse(badAll.out.trim().split(String.fromCharCode(10)).pop());
assert(badAll.code === 1 && badParsed.ok === false && badParsed.failed.length === targetCount - 1, 'a batch reports every failed target and exits 1');
assert(badParsed.failed[0].error.includes('rosetack.app.json'), 'the batch names the cause, not just the target');
// four exports of the SAME target into the SAME out dir at once. The cross-process export
// lock must serialize them: every child exits 0 …
{
  const sameOut = path.join(tmp, 'same-target');
  rmTree(sameOut);
  const lockPath = path.join(process.env.HOME ?? os.homedir(), '.rosetack-export.lock');
  fs.rmSync(lockPath, { force: true });
  let sawLock = false;
  const watcher = setInterval(() => { if (fs.existsSync(lockPath)) sawLock = true; }, 10);
  const children = Array.from({ length: 4 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [...TSX, 'export', 'rust', path.join(REPO, 'example'), '--out', sameOut, '--json', '--force'], {
      cwd: REPO, stdio: 'ignore', env: { ...process.env, CARGO_NET_OFFLINE: 'true' },
    });
    child.on('close', (code) => resolve(code));
  }));
  const codes = await Promise.all(children);
  clearInterval(watcher);
  assert(codes.every((c) => c === 0), `four concurrent same-target exports all succeed (${codes.join(',')})`);
  assert(sawLock, 'the cross-process export lock is acquired during the race');
  assert(!fs.existsSync(lockPath), 'the export lock is released after the last writer');
  const tree = fs.readdirSync(path.join(sameOut, 'rust')).sort();
  for (const f of ['Cargo.toml', 'src', 'frontend', 'rosetack-export.json']) {
    assert(tree.includes(f), `the final tree keeps ${f}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(sameOut, 'rust', 'rosetack-export.json'), 'utf8'));
  assert(manifest.target === 'rust' && manifest.pages.length >= 1 && manifest.files >= 1, 'the final manifest is complete, not torn');
  checks += 7;
}

// EXACT zero-overlap timing. the earlier pass only polled the lock file; this gate uses the
// emitter's env-gated trace to pair acquire/release timestamps and assert no two held …
{
  const N = 2;
  const loader = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-lock-race-'));
  const out = path.join(tmp, 'out');
  const trace = path.join(tmp, 'trace.jsonl');
  const lock = path.join(os.homedir(), '.rosetack-export.lock');
  fs.rmSync(lock, { force: true });
  const env = { ...process.env, CARGO_NET_OFFLINE: 'true', ROSETACK_LOCK_TRACE: trace };
  const writers = Array.from({ length: N }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', loader, path.join(REPO, 'src', 'cli', 'index.ts'), 'export', 'rust', path.join(REPO, 'example'), '--out', out, '--json', '--force'], {
      cwd: REPO, stdio: 'ignore', env,
    });
    child.on('close', (code) => resolve(code));
  }));
  const codes = await Promise.all(writers);
  const rows = fs.existsSync(trace)
    ? fs.readFileSync(trace, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const acquired = new Map();
  const intervals = [];
  for (const row of rows) {
    if (row.event === 'acquire') acquired.set(row.token, row.t);
    else if (row.event === 'release' && acquired.has(row.token)) {
      intervals.push({ token: row.token, from: acquired.get(row.token), to: row.t });
      acquired.delete(row.token);
    }
  }
  intervals.sort((a, b) => a.from - b.from);
  let overlaps = 0;
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].from < intervals[i - 1].to) overlaps++;
  }
  const manifest = path.join(out, 'rust', 'rosetack-export.json');
  const m = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null;
  const r = {
    writers: N, intervals: intervals.length, overlaps,
    lockReleased: !fs.existsSync(lock),
    manifestOk: !!m && Array.isArray(m.pages) && m.pages.length > 0,
    codes,
  };
  cleanupTmp(tmp, 'rosetack-lock-race');
  assert(codes.every((c) => c === 0) && r.intervals === r.writers && r.overlaps === 0, `locked intervals never overlap (${JSON.stringify(r)})`);
  assert(r.lockReleased === true && r.manifestOk === true, 'the lock is released and the surviving manifest is intact');
  checks += 4;
}

console.log(`\nAll CLI checks passed - the framework builds any project, not just its own demo - ${checks} assertions.`);
process.exit(0);

