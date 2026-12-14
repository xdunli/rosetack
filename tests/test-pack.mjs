/**
 * test-pack.mjs - the PUBLISHED package, not the repo.
 *
 * `npm i -g rosetack` has to work with nothing but Node on the machine: no
 * tsx, no TypeScript, no repo. So this suite packs the real tarball, installs
 * it into a scratch project exactly as a user would, and then:
 *
 *   1. the tarball carries what it must (the five bundles, the runtime source
 *      the compiler feeds esbuild, deploy templates, LICENSE, docs) and none
 *      of what it must not (tests, the demo, dist/, node_modules).
 *   2. the bin builds a project from OUTSIDE this repo (the same gate the
 *      cli suite holds for the source tree, now through the installed bin).
 *   3. `rosetack/edge` - the import every deploy template promises - resolves
 *      from the installed package and serves the built dist through a Web
 *      Standard handler (the exact call Vercel/Cloudflare make).
 *
 * Run: npm run test:pack   (packs first, so it never tests a stale bundle)
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupTmp } from './cleanup.mjs';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const assert = (cond, msg) => {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const npmBin = process.env.ROSETACK_NPM || (process.platform === 'win32' ? 'npm.cmd' : 'npm');
const npm = process.platform === 'win32' && /\s/.test(npmBin) ? `"${npmBin}"` : npmBin;
const shell = process.platform === 'win32';

console.log('packing...');
const bundle = spawn(npm, ['run', 'pack'], { cwd: REPO, stdio: 'inherit', shell });
assert(await new Promise((r) => bundle.on('close', (c) => r(c === 0))), 'npm run pack succeeded (the bundles are fresh)');

const pack = spawn(npm, ['pack', '--json'], { cwd: REPO, encoding: 'utf8', shell });
let packOut = '';
pack.stdout.on('data', (c) => { packOut += c; });
const packedInfo = await new Promise((resolve) => pack.on('close', (code) => {
  try {
    // The prepack script prints its own progress on stdout, so the JSON answer
    // is the last array in the stream, not the whole of it.
    const from = packOut.lastIndexOf('\n[');
    const json = from >= 0 ? packOut.slice(from + 1) : packOut;
    // npm <= 11 answers an array; npm 12 answers an object keyed by package name.
    const parsed = JSON.parse(json);
    resolve(Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]);
  } catch { resolve(null); }
}));
assert(packedInfo && packedInfo.filename, `npm pack produced a tarball (${packOut.trim().slice(0, 120)})`);
// `npm pack` does NOT run prepublishOnly - only prepack. Without it the tarball ships
// whatever dist-cli happened to hold …
assert(JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts.prepack, 'package.json runs the bundle step on pack, not only on publish');
const tgz = packedInfo.filename;

const packed = packedInfo.files.map((f) => f.path);
const has = (p) => packed.includes(p);
assert(has('dist-cli/rosetack.mjs') && has('dist-cli/edge.mjs') && has('dist-cli/runtime.mjs') && has('dist-cli/compiler.mjs') && has('dist-cli/test.mjs') && has('dist-cli/pqc.mjs'), 'the tarball ships all six bundles');
assert(has('dist-cli/workspace.mjs'), 'the tarball ships the workspace bundle behind `rosetack/workspace`');
assert(has('src/runtime/index.ts'), 'the tarball ships the runtime source the compiler feeds esbuild');
assert(has('src/FRAMEWORK_VERSION'), 'the tarball ships the framework version stamp');
const stamp = fs.readFileSync(path.join(REPO, 'src', 'FRAMEWORK_VERSION'), 'utf8').trim();
const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
assert(stamp === pkgVersion, `the version stamp matches package.json (${stamp} vs ${pkgVersion})`);
assert(has('deploy/api/rosetack.ts') && has('deploy/vercel.json'), 'the tarball ships the deploy templates');
assert(has('deploy/netlify.toml') && has('deploy/netlify/functions/rosetack.ts'), 'the tarball ships the Netlify template');
assert(has('deploy/cloudflare/wrangler.toml') && has('deploy/cloudflare/functions/[[path]].ts'), 'the tarball ships the Cloudflare Pages template');
assert(has('LICENSE'), 'the tarball ships the license');
// The templates and the browser extension are NOT in the tarball: a user fetches the
// templates (git clone or the release download) and passes the path …
assert(!packed.some((p) => p.startsWith('templates/')), 'the tarball ships no templates (the user passes a path)');
assert(!packed.some((p) => p.startsWith('devtools/')), 'the tarball ships no browser extension');
assert(!packed.some((p) => p.startsWith('src/compiler/') || p.startsWith('src/export/')), 'the tarball ships no compiler or exporter source (the bundles carry it)');
// ...but it does ship exactly the src files the runtime reads.
for (const rel of ['src/types/rosetack.d.ts', 'src/cli/content.ts', 'src/cli/prod-server.ts', 'src/cli/limit.ts', 'src/runtime/lorawan.ts', 'src/runtime/workspace.ts', 'src/hash.ts']) {
  assert(has(rel), `the tarball ships ${rel} (the runtime reads it)`);
}
const typeEntries = ['rosetack', 'runtime', 'compiler', 'export', 'roseui', 'pqc', 'workspace'];
for (const name of typeEntries) {
  assert(has(`src/types/${name}.d.ts`), `the tarball ships the ${name} type declarations`);
}
const packedManifest = JSON.parse(fs.readFileSync(path.join(REPO, 'devtools', 'manifest.json'), 'utf8'));
assert(packedManifest.devtools_page === 'devtools.html' && packedManifest.manifest_version === 3, 'the devtools manifest is a valid MV3 entry');
assert(!packed.some((p) => p.startsWith('dist/') || p.startsWith('node_modules/') || p.startsWith('example/')), 'the tarball ships no demo, no build output, no deps');
assert(!packed.some((p) => p.startsWith('test-') || p === 'benchmark.ts'), 'the tarball ships no test suites');
console.log(`tarball contents: ${packed.length} files`);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-pack-'));
const project = path.join(scratch, 'my-app');
fs.mkdirSync(path.join(project, 'src', 'pages'), { recursive: true });
fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({
  name: 'my-app', private: true, type: 'module', dependencies: { rosetack: `file:${path.join(REPO, tgz)}` },
}, null, 2));
fs.writeFileSync(path.join(project, 'src', 'pages', 'index.rose'),
  '<h1>Hello from the installed package</h1>\n<p>The pack test built me.</p>\n');

const install = spawn(npm, ['install', '--no-audit', '--no-fund', '--loglevel', 'error'], { cwd: project, stdio: 'inherit', shell });
assert(await new Promise((r) => install.on('close', (c) => r(c === 0))), 'npm install of the tarball succeeded');
assert(fs.existsSync(path.join(project, 'node_modules', 'rosetack', 'dist-cli', 'rosetack.mjs')), 'the package installed its bundles');
for (const name of typeEntries) {
  const text = fs.readFileSync(path.join(project, 'node_modules', 'rosetack', 'src', 'types', `${name}.d.ts`), 'utf8');
  assert(text.trim().length > 0, `the installed ${name}.d.ts is not empty`);
  if (name !== 'roseui' && name !== 'pqc') {
    assert(/^\/\/\/ <reference /m.test(text), `the installed ${name}.d.ts keeps its triple-slash directives live`);
  }
}
const runtimeTypes = fs.readFileSync(path.join(project, 'node_modules', 'rosetack', 'src', 'types', 'runtime.d.ts'), 'utf8');
assert(runtimeTypes.includes('/// <reference path="./rosetack.d.ts" />'), 'runtime.d.ts references the ambient declarations the generated code reads');

const shebang = fs.readFileSync(path.join(project, 'node_modules', 'rosetack', 'dist-cli', 'rosetack.mjs'), 'utf8').split('\n')[0];
assert(shebang === '#!/usr/bin/env node', `the bin bundle starts with a shebang (${JSON.stringify(shebang)})`);

const bin = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'rosetack.cmd' : 'rosetack');
assert(fs.existsSync(bin), 'npm linked the rosetack bin');
const pqcCli = spawn(bin, ['pqc', 'info'], { cwd: project, encoding: 'utf8', shell });
let pqcCliOut = '';
pqcCli.stdout.on('data', (c) => { pqcCliOut += c; });
pqcCli.stderr.on('data', (c) => { pqcCliOut += c; });
const pqcCliCode = await new Promise((r) => pqcCli.on('close', r));
assert(pqcCliCode === 0, `the installed bin ran pqc info (${pqcCliOut.trim().slice(-160)})`);
const pqcCliInfo = JSON.parse(pqcCliOut.trim());
assert(pqcCliInfo.kem?.pqc === 'ml-kem-768', 'the installed bin dispatches to the pqc command');
const built = spawn(bin, ['build'], { cwd: project, stdio: 'inherit', shell });
assert(await new Promise((r) => built.on('close', (c) => r(c === 0))), 'the installed bin built the project (bare command, cwd default)');
const html = fs.readFileSync(path.join(project, 'dist', 'index.html'), 'utf8');
assert(html.includes('Hello from the installed package'), 'the built document carries the project page');
assert((html.match(/<script/g) || []).length === 0, 'the built document is zero-JS (the compiler found the runtime source from inside the package)');

const consumer = path.join(project, 'consumer.mjs');
fs.writeFileSync(consumer, `
import { createEdgeHandler } from 'rosetack/edge';
import { fileURLToPath } from 'node:url';
const handle = await createEdgeHandler(fileURLToPath(new URL('./dist', import.meta.url)));
const home = await handle(new Request('http://localhost/'));
const body = await home.text();
const missing = await handle(new Request('http://localhost/api/missing'));
const missingType = missing.headers.get('content-type') || '';
console.log(JSON.stringify({
  edgeStatus: home.status, edgeBody: body.includes('Hello from the installed package'),
  missingStatus: missing.status, missingJson: missingType.includes('application/json') && (await missing.text()).includes('not found'),
}));
`);
const ran = spawn(process.execPath, ['consumer.mjs'], { cwd: project, encoding: 'utf8' });
let out = '';
ran.stdout.on('data', (c) => { out += c; });
ran.stderr.on('data', (c) => { out += c; });
const code = await new Promise((r) => ran.on('close', r));
assert(code === 0, `the consumer ran (${out.trim().slice(-200)})`);
const r = JSON.parse(out.trim().split('\n').pop() || '{}');
assert(r.edgeStatus === 200 && r.edgeBody, 'rosetack/edge served the built document (200, the project content)');
assert(r.missingStatus === 404 && r.missingJson, 'rosetack/edge answers a JSON 404 for an unknown api path');

const pqcConsumer = path.join(project, 'pqc-consumer.mjs');
fs.writeFileSync(pqcConsumer, `
import { generateKeyPair, publicKey, seal, open, sign, verify } from 'rosetack/pqc';
const kem = generateKeyPair('kem', 'hybrid');
const env = seal('pqc-pack', publicKey(kem));
const signer = generateKeyPair('sign', 'pqc');
const sig = sign('pqc-pack', signer);
console.log(JSON.stringify({
  pqcOpened: open(env, kem).toString(),
  pqcMode: env.mode,
  pqcVerified: verify('pqc-pack', sig, publicKey(signer)),
}));
`);
const pqcRan = spawn(process.execPath, ['pqc-consumer.mjs'], { cwd: project, encoding: 'utf8' });
let pqcOut = '';
pqcRan.stdout.on('data', (c) => { pqcOut += c; });
pqcRan.stderr.on('data', (c) => { pqcOut += c; });
const pqcCode = await new Promise((r) => pqcRan.on('close', r));
assert(pqcCode === 0, `rosetack/pqc consumer ran (${pqcOut.trim().slice(-200)})`);
const pqcResult = JSON.parse(pqcOut.trim().split('\\n').pop() || '{}');
assert(pqcResult.pqcOpened === 'pqc-pack' && pqcResult.pqcMode === 'hybrid', 'rosetack/pqc sealed and opened from the installed package');
assert(pqcResult.pqcVerified === true, 'rosetack/pqc signed and verified from the installed package');

const tester = path.join(project, 'tester.mjs');
fs.writeFileSync(tester, `
import { test } from 'rosetack/test';
const app = await test('src/pages/index.rose');
const home = await app.get('/');
console.log(JSON.stringify({
  testStatus: home.status,
  testContent: home.html.includes('Hello from the installed package'),
  testState: home.state && typeof home.state === 'object',
}));
`);
const tested = spawn(process.execPath, ['tester.mjs'], { cwd: project, encoding: 'utf8' });
let testOut = '';
tested.stdout.on('data', (c) => { testOut += c; });
tested.stderr.on('data', (c) => { testOut += c; });
const testCode = await new Promise((r) => tested.on('close', r));
assert(testCode === 0, `the testing API ran (${testOut.trim().slice(-200)})`);
const t = JSON.parse(testOut.trim().split('\n').pop() || '{}');
assert(t.testStatus === 200 && t.testContent, 'rosetack/test compiled and rendered the project page (200, the content)');
assert(t.testState, 'rosetack/test handed back the parsed state the client resumes');

const scaffolded = spawn(bin, ['new', 'app2'], { cwd: project, stdio: 'inherit', shell });
assert(await new Promise((r) => scaffolded.on('close', (c) => r(c === 0))), 'rosetack new created a project');
const app2 = path.join(project, 'app2');
assert(fs.existsSync(path.join(app2, 'src', 'pages', 'index.rose')), 'the scaffold has a page');
const dep = JSON.parse(fs.readFileSync(path.join(app2, 'package.json'), 'utf8')).dependencies?.rosetack;
assert(dep && dep.startsWith('^'), `the scaffold depends on the rosetack package (${dep})`);
const built2 = spawn(bin, ['build'], { cwd: app2, stdio: 'inherit', shell });
assert(await new Promise((r) => built2.on('close', (c) => r(c === 0))), 'the scaffolded project builds (bare command, cwd default)');
const html2 = fs.readFileSync(path.join(app2, 'dist', 'index.html'), 'utf8');
assert(html2.includes('rosetack') && html2.includes('Increment'), 'the scaffolded document carries the page');
assert((html2.match(/<script/g) || []).length === 2, 'the scaffolded interactive page carries the state script and the inlined bundle');
assert(html2.includes('id="__rosetack_state"'), 'the scaffolded document carries its state');

const blocked = spawn(process.execPath, ['--input-type=module', '-e', "import 'rosetack/dist-cli/edge.mjs'"], { cwd: project, encoding: 'utf8' });
const blockedCode = await new Promise((res) => blocked.on('close', res));
assert(blockedCode !== 0, 'a deep import outside the exports map is refused (ERR_PACKAGE_PATH_NOT_EXPORTED)');

// ...and the documented subpath resolves from the installed package, not only from src/:
// a `rosetack/workspace` that only exists in the repo would ship broken.
const workspaceProbe = spawn(process.execPath, ['--input-type=module', '-e',
  "const m = await import('rosetack/workspace'); console.log(typeof m.workspaceFS, typeof m.WorkspaceError);"], { cwd: project, encoding: 'utf8' });
let workspaceOut = '';
workspaceProbe.stdout.on('data', (c) => { workspaceOut += c; });
const workspaceCode = await new Promise((res) => workspaceProbe.on('close', res));
assert(workspaceCode === 0 && workspaceOut.trim() === 'function function', `rosetack/workspace resolves from the installed package (${workspaceOut.trim() || 'no output'})`);

cleanupTmp(scratch, 'rosetack-pack');
cleanupTmp(path.join(REPO, tgz), tgz);
console.log(`\nAll package checks passed - ${packed.length} files packed, installed, built, and served`);
