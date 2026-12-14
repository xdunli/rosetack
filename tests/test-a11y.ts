/**
 * tests/test-a11y.ts - `rosetack a11y` end to end: the five literal-only rules,
 * the clean project that must stay silent, --json, and --strict's exit code.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI = path.join(REPO, 'src', 'cli', 'index.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-a11y-'));

interface CliResult { code: number | null; out: string; err: string }
function run(args: string[]): CliResult {
  const r = spawnSync(process.execPath, [TSX, CLI, ...args], { cwd: REPO, encoding: 'utf8', shell: false });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function project(name: string, page: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'src', 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'pages', 'index.rose'), page);
  return dir;
}
function builtProject(name: string, page: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'index.html'), page);
  return dir;
}
let checks = 0;
function check(what: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${what}`);
}

try {
  const bad = project('bad', `<html lang="">
<head><title>x</title></head>
<body>
  <img src="/a.png">
  <iframe title="" src="/b"></iframe>
  <div id="dup"></div><div id="dup"></div>
  <button tabindex="2">go</button>
  <input type="text">
  <input id="ok-id" type="email">
  <label for="ok-id">email</label>
  <label><input type="checkbox"> wrapped implicitly</label>
  <img alt="" src="/decor.png">
  <img alt={caption} src="/c.png">
  <input type="submit" value="send">
  <!-- <img src="/ghost.png"> <input> <div id="dup"></div> -->
  <input aria-label="">
  <select><option>Free</option></select>
  <textarea></textarea>
  <input type="image" src="/go.png">
  <button></button>
  <a href="/x"></a>
</body>
</html>`);

  const result = run(['a11y', bad, '--json']);
  check('a11y exit code is 0 without --strict', () => assert.equal(result.code, 0));
  check('the JSON is one array of findings', () => {
    const parsed = JSON.parse(result.out) as Array<{ code: string; file: string; line: number }>;
    assert.ok(Array.isArray(parsed));
    const codes = parsed.map((f) => f.code);
    for (const code of ['W-A11Y-HTML-LANG', 'W-A11Y-IMG-ALT', 'W-A11Y-IFRAME-TITLE', 'W-A11Y-DUP-ID', 'W-A11Y-TABINDEX', 'W-A11Y-INPUT-LABEL', 'W-A11Y-INPUT-IMAGE-ALT', 'W-A11Y-BUTTON-EMPTY', 'W-A11Y-LINK-EMPTY']) {
      assert.ok(codes.includes(code), `expected ${code}, got ${codes.join(', ')}`);
    }
    const lines = parsed.map((f) => f.line);
    assert.deepEqual(lines, [...lines].sort((a, b) => a - b), 'findings are in source order');
  });
  check('the decorative and expression alts and a commented-out tag are not reported, the labelled input is not reported', () => {
    const parsed = JSON.parse(result.out) as Array<{ code: string; message: string; line: number }>;
    const imgAlt = parsed.filter((f) => f.code === 'W-A11Y-IMG-ALT');
    assert.equal(imgAlt.length, 1, 'only the alt-less img is reported');
    assert.equal(imgAlt[0]!.line, 4);
    assert.equal(parsed.filter((f) => f.code === 'W-A11Y-INPUT-LABEL').length, 4, 'the unlabelled input, select and textarea are reported');
  });
  check('--strict makes the same findings a failing exit code', () => {
    const strict = run(['a11y', bad, '--strict']);
    assert.equal(strict.code, 1);
    assert.match(strict.out, /W-A11Y-IMG-ALT/);
  });
  check('a duplicate id points at the second element, not the first', () => {
    const parsed = JSON.parse(result.out) as Array<{ code: string; line: number }>;
    const dup = parsed.filter((f) => f.code === 'W-A11Y-DUP-ID');
    assert.equal(dup.length, 1);
    assert.equal(dup[0]!.line, 6);
  });

  const baseline = path.join(tmp, 'baseline.json');
  const all = JSON.parse(result.out) as Array<{ code: string; file: string; message: string }>;
  fs.writeFileSync(baseline, JSON.stringify(all.filter((f) => f.code === 'W-A11Y-IMG-ALT')));
  check('--baseline suppresses a recorded finding and keeps the rest', () => {
    const r = run(['a11y', bad, '--baseline', baseline, '--json']);
    assert.equal(r.code, 0);
    const fresh = JSON.parse(r.out) as Array<{ code: string }>;
    assert.equal(fresh.length, all.length - 1);
    assert.ok(!fresh.some((f) => f.code === 'W-A11Y-IMG-ALT'));
  });
  check('--baseline with a missing or malformed file fails loudly', () => {
    const missing = run(['a11y', bad, '--baseline', path.join(tmp, 'nope.json')]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /cannot use baseline/);
    const badFile = path.join(tmp, 'bad-baseline.json');
    fs.writeFileSync(badFile, '{"not":"an array"}');
    const malformed = run(['a11y', bad, '--baseline', badFile]);
    assert.equal(malformed.code, 1);
    assert.match(malformed.err, /does not hold the array/);
  });
  check('--sarif emits one SARIF 2.1.0 run with a result per finding', () => {
    const r = run(['a11y', bad, '--sarif']);
    assert.equal(r.code, 0);
    const sarif = JSON.parse(r.out) as {
      version: string;
      runs: Array<{ tool: { driver: { name: string } }; results: Array<{ ruleId: string; message: { text: string }; locations: Array<{ physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number; startColumn: number } } }> }> }>;
    };
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs.length, 1);
    assert.equal(sarif.runs[0]!.tool.driver.name, 'rosetack a11y');
    assert.equal(sarif.runs[0]!.results.length, all.length);
    assert.ok(sarif.runs[0]!.results.some((x) => x.ruleId === 'W-A11Y-IMG-ALT'));
    const first = sarif.runs[0]!.results[0]!;
    assert.equal(first.locations[0]!.physicalLocation.artifactLocation.uri, 'src/pages/index.rose');
    assert.ok(first.locations[0]!.physicalLocation.region.startLine >= 1);
  });
  check('--json and --sarif cannot be combined', () => {
    const r = run(['a11y', bad, '--json', '--sarif']);
    assert.equal(r.code, 1);
    assert.match(r.err, /pick one/);
  });

  const good = project('good', `<html lang="en">
<body>
  <img alt="A cat" src="/cat.png">
  <iframe title="Player" src="/player"></iframe>
  <div id="a"></div><div id="b"></div>
  <input id="name" type="text"><label for="name">Name</label>
  <input aria-label="Search" type="search">
  <span tabindex="0">focusable</span><span tabindex="-1">programmatic</span>
  <select id="plan"><option>Free</option></select><label for="plan">Plan</label>
  <textarea aria-label="Notes"></textarea>
  <input type="image" alt="Go" src="/go.png">
  <button aria-label="Close"></button>
  <a href="/x">Home</a>
</body>
</html>`);
  const clean = run(['a11y', good, '--json']);
  check('a clean project reports zero findings and exits 0', () => {
    assert.equal(clean.code, 0);
    assert.deepEqual(JSON.parse(clean.out), []);
  });
  check('the plain output names the file, line and column', () => {
    const text = run(['a11y', bad]);
    assert.match(text.out, /src\/pages\/index\.rose:4:3/);
  });

  const builtBad = builtProject('built-bad', `<html>
<body><div id="x"></div><div id="x"></div><input></body>
</html>`);
  check('--built audits rendered pages under dist/', () => {
    const r = run(['a11y', builtBad, '--built', '--json']);
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out) as Array<{ code: string; file: string }>;
    assert.deepEqual(parsed.map((f) => f.code).sort(), ['W-A11Y-DUP-ID', 'W-A11Y-HTML-LANG', 'W-A11Y-INPUT-LABEL'].sort());
    assert.ok(parsed.every((f) => f.file === 'index.html'));
  });
  check('--built without a dist/ fails loudly instead of passing silently', () => {
    const r = run(['a11y', good, '--built']);
    assert.equal(r.code, 1);
    assert.match(r.err, /no \.html files under/);
  });

  console.log(`\n${checks} a11y checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
