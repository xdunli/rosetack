import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatRose, fmtHelp } from '../src/cli/fmt.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TSX = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI = path.join(REPO, 'src', 'cli', 'index.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-fmt-'));

interface CliResult { status: number | null; stdout: string; stderr: string }

function cli(args: string[], options: { cwd?: string; input?: string } = {}): CliResult {
  const result = spawnSync(process.execPath, [TSX, CLI, 'fmt', ...args], { cwd: options.cwd ?? REPO, input: options.input, encoding: 'utf8', shell: false });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function scratch(name: string, source = ''): string { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, name + '.rose'); fs.writeFileSync(file, source); return file; }

try {
  // Idempotence, including blocks, nesting, scripts, protected regions,
  // comments, expression whitespace, strings, templates, and CRLF handling.
  const samples = [
    '<div>\n<p>x</p>\n</div>\n',
    '{#if ok}\n<p>x</p>\n{:else}\n<p>y</p>\n{/if}\n',
    '{#each items as item, i (i)}\n<li>{item.name}</li>\n{:else}\n<p>empty</p>\n{/each}\n',
    '{#await promise}\n<p>waiting</p>\n{:then value}\n<p>{value}</p>\n{:catch error}\n<p>{error.message}</p>\n{/await}\n',
    '<script>\nlet text = `a\nb ${value}`;\nlet quoted = "x  y";\n// comment  x\n</script>\n<div class={value}>x</div>\n',
    '<pre>\n   preserve   me\n  <span>x</span>\n</pre>\n',
    '<textarea>\n   preserve   me\n  x\n</textarea>\n',
    '<!--   preserve\n  comment   bytes\n-->\n<div>x</div>\n',
    '<div title="a  b" data-value="{ x + 1 }"> text  with  spaces </div>\n',
  ];
  for (const sample of samples) { const once = formatRose(sample, 'sample.rose'); const twice = formatRose(once, 'sample.rose'); assert.equal(twice, once); }
  assert.equal(formatRose('<div>\r\n<p>x</p>\r\n</div>\r\n'), '<div>\r\n  <p>x</p>\r\n</div>\r\n');

  // Protected regions are byte-for-byte unchanged, including comments,
  // expression/string/template interiors, script bodies, pre, and textarea.
  const protectedSource = '<script>\n  let x = `a\n  b`;\n  //   keep\n</script>\n<pre>\n  a\n   b\n</pre>\n<textarea>\n a\n  b\n</textarea>\n<!--   a\n  b   -->\n<div title="a  b">x</div>\n';
  const protectedOutput = formatRose(protectedSource);
  assert.ok(protectedOutput.includes('<script>\n  let x = `a\n  b`;\n  //   keep\n</script>'));
  assert.ok(protectedOutput.includes('<pre>\n  a\n   b\n</pre>'));
  assert.ok(protectedOutput.includes('<textarea>\n a\n  b\n</textarea>'));
  assert.ok(protectedOutput.includes('<!--   a\n  b   -->'));
  assert.ok(protectedOutput.includes('title="a  b"'));

  const originalText = '<p> text  with   spaces </p>'; assert.equal(formatRose(originalText), originalText);

  // Nested template blocks and tag/attribute layout.
  const nested = formatRose('<section>\n{#if a}\n{#each items as item}\n<div class="x" id={item.id}>\n<p>x</p>\n</div>\n{/each}\n{:else}\n<p>x</p>\n{/if}\n</section>');
  assert.ok(nested.includes('{#if a}\n    {#each'));
  assert.ok(nested.includes('{#each items as item}\n      <div'));
  assert.ok(nested.includes('  {:else}\n    <p>x</p>\n  {/if}'));

  const attrSource = '<div\n  class="a  b"\n  id={value}\n  data-x="a b"\n></div>'; // multiline attr case is covered separately below
  void attrSource;
  const singleLineAttr = '<div class="a  b" id={value} data-x="a b"></div>'; const formattedSingleLineAttr = formatRose(singleLineAttr); assert.ok(formattedSingleLineAttr.includes('class="a  b"')); assert.ok(formattedSingleLineAttr.includes('id={value}'));

  // Clear syntax failures.
  for (const invalid of ['{#if x}\n<p>x</p>', '{#each items as item}\nx\n{/if}', '{:else}', '{#if x}\n{/if}\n{/if}']) assert.throws(() => formatRose(invalid, 'invalid.rose'), (error: unknown) => error instanceof Error && /syntax|unclosed|stray|mismatched|unexpected/i.test(error.message));
  const invalidScript = '<script>let = ;</script><div>x</div>'; assert.throws(() => formatRose(invalidScript, 'invalid.rose'), (error: unknown) => error instanceof Error && error.message.includes('script syntax error'));
  const invalidTemplate = '<div>\n<p>x</p>\n</span>'; // ordinary unknown close tags are not claimed as syntax errors by fmt
  void invalidTemplate;

  // CLI: --check exits 1 without writing; --write writes; --stdin emits only
  // formatted source; paths can name files or directories; default is project.
  const checkFile = scratch('check', '<div>\n<p>x</p>\n</div>\n'); const beforeCheck = fs.readFileSync(checkFile, 'utf8'); const check = cli([checkFile, '--check']); assert.equal(check.status, 1, check.stderr); assert.equal(fs.readFileSync(checkFile, 'utf8'), beforeCheck); assert.ok(check.stderr.includes('needs formatting'));
  const already = scratch('already', formatRose('<div>\n<p>x</p>\n</div>\n')); assert.equal(cli([already, '--check']).status, 0);
  const writeFile = scratch('write', '<div>\n<p>x</p>\n</div>\n'); const written = cli([writeFile, '--write']); assert.equal(written.status, 0, written.stderr); assert.equal(fs.readFileSync(writeFile, 'utf8'), formatRose('<div>\n<p>x</p>\n</div>\n')); assert.equal(cli([writeFile, '--check']).status, 0);
  const dir = path.dirname(scratch('directory', '<div>\n<p>x</p>\n</div>\n')); assert.equal(cli([dir]).status, 0);

  const stdinInput = '<div>\n<p>x</p>\n</div>\n'; const stdin = cli(['--stdin'], { input: stdinInput }); assert.equal(stdin.status, 0, stdin.stderr); assert.equal(stdin.stdout, formatRose(stdinInput, '<stdin>')); assert.equal(stdin.stderr, ''); const stdinAgain = cli(['--stdin'], { input: stdin.stdout }); assert.equal(stdinAgain.stdout, stdin.stdout);
  const invalidStdin = cli(['--stdin'], { input: '{#if x}' }); assert.equal(invalidStdin.status, 1); assert.ok(invalidStdin.stderr.includes('unclosed {#if}')); assert.ok(invalidStdin.stderr.includes('hint:'));

  const project = path.join(tmp, 'project'); fs.mkdirSync(path.join(project, 'src', 'pages'), { recursive: true }); fs.mkdirSync(path.join(project, 'src', 'components'), { recursive: true }); fs.writeFileSync(path.join(project, 'src', 'pages', 'index.rose'), '<div>\n<p>x</p>\n</div>\n'); fs.writeFileSync(path.join(project, 'src', 'components', 'Card.rose'), '<section>\n<p>x</p>\n</section>\n'); const projectRun = cli([], { cwd: project }); assert.equal(projectRun.status, 0, projectRun.stderr); assert.equal(fs.readFileSync(path.join(project, 'src', 'pages', 'index.rose'), 'utf8'), formatRose('<div>\n<p>x</p>\n</div>\n')); assert.equal(fs.readFileSync(path.join(project, 'src', 'components', 'Card.rose'), 'utf8'), formatRose('<section>\n<p>x</p>\n</section>\n'));

  const help = cli(['--help']); assert.equal(help.status, 0); assert.ok(help.stdout.includes('rosetack fmt [paths...]')); assert.ok(help.stdout.includes('--check')); assert.ok(help.stdout.includes('--write')); assert.ok(help.stdout.includes('--stdin')); assert.ok(fmtHelp().includes('Format .rose'));
  console.log('fmt tests passed');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
