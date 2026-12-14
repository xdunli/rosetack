/**
 * test-release.mjs - the release tooling, exercised on throwaway clones.
 *
 * Each scenario builds a scratch repository in the system temp directory with
 * the real scripts copied in, then drives them as a maintainer would:
 *
 *   1. below the commit target nothing happens (no version, no tag);
 *   2. at the target the patch version rises, the bump is amended into the last
 *      commit (same subject, no extra commit), and an annotated tag is made;
 *   3. the target is stable for a tag, so repeated checks agree;
 *   4. release-zip writes a zip with exactly one entry, rosetack.bundle, that
 *      `git clone` restores to the same main history, and refuses to overwrite;
 *   5. 0.2.99 releases as 0.2.100, never 0.3.0.
 *
 * Run: npm run test:release
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { cleanupTmp } from './cleanup.mjs';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const VERSION_TICK = path.join(REPO, 'scripts', 'version-tick.mjs');
const RELEASE_ZIP = path.join(REPO, 'scripts', 'release-zip.mjs');
const { targetForTag, nextPatch } = await import(pathToFileURL(VERSION_TICK).href);

let assertions = 0;
const assert = (cond, msg) => {
  assertions++;
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  console.log(`ok - ${msg}`);
};

const run = (cmd, cmdArgs, cwd, opts = {}) =>
  execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts }).replace(/\r\n/g, '\n');
const git = (cwd, ...gitArgs) => run('git', gitArgs, cwd).trim();
const node = (cwd, script, ...scriptArgs) => run(process.execPath, [script, ...scriptArgs], cwd);

// A nonzero exit, returned rather than thrown.
const failing = (cmd, cmdArgs, cwd) => {
  try {
    execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: 'pipe' });
    return false;
  } catch {
    return true;
  }
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-release-test-'));
const made = [scratch];
process.on('exit', () => {
  for (const dir of made) cleanupTmp(dir, 'rosetack-release-test');
});

function makeRepo({ version, tag, commits }) {
  const dir = fs.mkdtempSync(path.join(scratch, 'repo-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(VERSION_TICK, path.join(dir, 'scripts', 'version-tick.mjs'));
  fs.copyFileSync(RELEASE_ZIP, path.join(dir, 'scripts', 'release-zip.mjs'));

  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'scratch', version }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), `${JSON.stringify({
    name: 'scratch',
    version,
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'scratch', version } },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'src', 'FRAMEWORK_VERSION'), `${version}\n`);

  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Release Test');
  git(dir, 'config', 'user.email', 'release@test.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'chore: initial');
  git(dir, 'tag', '-a', tag, '-m', tag.slice(1));

  for (let i = 1; i <= commits; i++) {
    fs.writeFileSync(path.join(dir, `change-${i}.txt`), `${i}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `feat: change ${i}`);
  }
  return dir;
}

const readVersion = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
const readStamp = (dir) => fs.readFileSync(path.join(dir, 'src', 'FRAMEWORK_VERSION'), 'utf8').trim();
const tagNames = (dir) => git(dir, 'tag').split('\n').filter(Boolean);
const commitCount = (dir) => Number(git(dir, 'rev-list', '--count', 'HEAD'));

// Minimal single-entry zip reader, the counterpart of the writer in release-zip.
function unzipSingle(file) {
  const buf = fs.readFileSync(file);
  const end = buf.length - 22;
  assert(buf.readUInt32LE(end) === 0x06054b50, `${path.basename(file)} ends with a zip central directory`);
  const entries = buf.readUInt16LE(end + 10);
  assert(entries === 1, `${path.basename(file)} holds exactly one entry`);
  const centralAt = buf.readUInt32LE(end + 16);
  assert(buf.readUInt32LE(centralAt) === 0x02014b50, 'the central directory entry is intact');
  const method = buf.readUInt16LE(centralAt + 10);
  const size = buf.readUInt32LE(centralAt + 20);
  const nameLen = buf.readUInt16LE(centralAt + 28);
  const name = buf.subarray(centralAt + 46, centralAt + 46 + nameLen).toString('utf8');
  const localAt = buf.readUInt32LE(centralAt + 42);
  const localNameLen = buf.readUInt16LE(localAt + 26);
  const localExtraLen = buf.readUInt16LE(localAt + 28);
  const dataAt = localAt + 30 + localNameLen + localExtraLen;
  const data = buf.subarray(dataAt, dataAt + size);
  return { name, data: method === 8 ? inflateRawSync(data) : data };
}

// Extract every entry of a multi-file zip to `target`, mirroring paths. Returns
// the entry names; enough to prove the tree archive carries .git and sources.
function unzipAll(file, target) {
  const buf = fs.readFileSync(file);
  const end = buf.length - 22;
  assert(buf.readUInt32LE(end) === 0x06054b50, `${path.basename(file)} ends with a zip central directory`);
  const count = buf.readUInt16LE(end + 10);
  let centralAt = buf.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    assert(buf.readUInt32LE(centralAt) === 0x02014b50, 'a central directory entry is intact');
    const method = buf.readUInt16LE(centralAt + 10);
    const size = buf.readUInt32LE(centralAt + 20);
    const nameLen = buf.readUInt16LE(centralAt + 28);
    const extraLen = buf.readUInt16LE(centralAt + 30);
    const commentLen = buf.readUInt16LE(centralAt + 32);
    const name = buf.subarray(centralAt + 46, centralAt + 46 + nameLen).toString('utf8');
    const localAt = buf.readUInt32LE(centralAt + 42);
    const localNameLen = buf.readUInt16LE(localAt + 26);
    const localExtraLen = buf.readUInt16LE(localAt + 28);
    const dataAt = localAt + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataAt, dataAt + size);
    const full = path.join(target, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, method === 8 ? inflateRawSync(data) : data);
    names.push(name);
    centralAt += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

// 1 + 2 + 3: the commit target decides the release, stably.
{
  const version = '0.2.6';
  const tag = `v${version}`;
  const target = targetForTag(tag);
  const cycle = Math.max(1, Number(process.env.ROSETACK_RELEASE_EVERY) || 35);
  assert(target === cycle, `the target for ${tag} is the 35-commit cycle (${target})`);
  assert(targetForTag(tag) === target, 'the target is stable across calls');

  const dir = makeRepo({ version, tag, commits: target - 1 });
  made.push(dir);
  const before = git(dir, 'rev-parse', 'HEAD');
  const below = node(dir, 'scripts/version-tick.mjs', '--check');
  assert(below.includes(`${target - 1}/${target}`) && below.includes('not due yet'), `below the target reports ${target - 1}/${target}`);
  assert(readVersion(dir) === version, 'below the target the version is unchanged');
  assert(readStamp(dir) === version, 'below the target the framework stamp is unchanged');
  assert(tagNames(dir).join(',') === tag, 'below the target no tag is added');
  assert(git(dir, 'rev-parse', 'HEAD') === before, 'below the target HEAD is unchanged');

  fs.writeFileSync(path.join(dir, `change-${target}.txt`), `${target}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `feat: change ${target}`);
  const lastSubject = git(dir, 'log', '-1', '--format=%s');
  const commitsBefore = commitCount(dir);

  const checkAtTarget = node(dir, 'scripts/version-tick.mjs', '--check');
  assert(checkAtTarget.includes(`${target}/${target}`) && checkAtTarget.includes('0.2.7'), `at the target the plan is ${version} -> 0.2.7`);
  assert(readVersion(dir) === version, '--check writes nothing');

  const out = node(dir, 'scripts/version-tick.mjs');
  assert(out.includes(`${version} -> 0.2.7`) && out.includes('v0.2.7'), 'the run prints the old and new version with the tag');
  assert(readVersion(dir) === '0.2.7', 'package.json is 0.2.7');
  assert(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).version === '0.2.7', 'the lock root version is 0.2.7');
  assert(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages[''].version === '0.2.7', 'the lock packages[""] version is 0.2.7');
  assert(readStamp(dir) === '0.2.7', 'src/FRAMEWORK_VERSION is 0.2.7');
  assert(commitCount(dir) === commitsBefore, 'the bump adds no commit (it is amended into the last one)');
  assert(git(dir, 'log', '-1', '--format=%s') === lastSubject, 'the last commit keeps its subject');
  assert(git(dir, 'show', '--stat', '--format=', 'HEAD').includes('src/FRAMEWORK_VERSION'), 'the version bump is inside the last commit');
  assert(git(dir, 'status', '--porcelain') === '', 'the worktree is clean after the amend');
  assert(tagNames(dir).includes('v0.2.7'), 'the tag v0.2.7 exists');
  assert(git(dir, 'cat-file', '-t', 'v0.2.7') === 'tag', 'v0.2.7 is an annotated tag');
  assert(git(dir, 'tag', '-l', '--format=%(contents:subject)', 'v0.2.7') === '0.2.7', 'the tag message is the version');
  assert(git(dir, 'rev-parse', 'v0.2.7^{commit}') === git(dir, 'rev-parse', 'HEAD'), 'the tag points at HEAD');
  assert(tagNames(dir).includes(tag), 'the existing tag is untouched');

  const after = node(dir, 'scripts/version-tick.mjs', '--check');
  assert(after.includes('not due yet'), 'after the release the count starts over');

  // 4: the bundle zip and its restore.
  const outDir = fs.mkdtempSync(path.join(scratch, 'out-'));
  const zip = path.join(outDir, 'rosetack-0.2.7.zip');
  const mainSha = git(dir, 'rev-parse', 'main');
  const history = git(dir, 'rev-list', '--count', 'main');
  node(dir, 'scripts/release-zip.mjs', '--out', outDir);
  assert(fs.existsSync(zip), `release-zip wrote ${path.basename(zip)}`);
  const entry = unzipSingle(zip);
  assert(entry.name === 'rosetack.bundle', 'the zip holds only rosetack.bundle');
  assert(fs.readdirSync(outDir).length === 1, 'the output directory has no extra files');
  assert(failing(process.execPath, ['scripts/release-zip.mjs', '--out', outDir], dir), 'an existing zip is refused without --force');
  node(dir, 'scripts/release-zip.mjs', '--out', outDir, '--force');
  assert(fs.existsSync(zip), '--force overwrites the existing zip');

  const bundlePath = path.join(outDir, 'rosetack.bundle');
  fs.writeFileSync(bundlePath, entry.data);
  const cloneDir = path.join(scratch, 'clone');
  git(scratch, 'clone', '-q', bundlePath, cloneDir);
  // A bundle of main alone has no HEAD, so the clone starts with only
  // origin/main: materialize the branch, then compare it with the original.
  git(cloneDir, 'checkout', '-q', '-B', 'main', 'origin/main');
  assert(git(cloneDir, 'rev-parse', 'main') === mainSha, 'the clone restores main at the same commit');
  assert(git(cloneDir, 'rev-list', '--count', 'main') === history, 'the clone restores the same history length');
  assert(git(cloneDir, 'log', '--format=%H', 'main') === git(dir, 'log', '--format=%H', 'main'), 'the clone restores the same commit ids in order');

  // 4b: the full tree archive: unzip and the checkout is already usable.
  const treeZip = path.join(outDir, 'rosetack-0.2.7-tree.zip');
  node(dir, 'scripts/release-zip.mjs', '--out', outDir, '--tree');
  assert(fs.existsSync(treeZip), `release-zip --tree wrote ${path.basename(treeZip)}`);
  const treeDir = path.join(scratch, 'tree-extract');
  const names = unzipAll(treeZip, treeDir);
  assert(names.includes('rosetack/.git/HEAD'), 'the tree archive carries .git');
  assert(names.includes('rosetack/package.json'), 'the tree archive carries the working files');
  const checkout = path.join(treeDir, 'rosetack');
  assert(git(checkout, 'describe', '--tags', '--abbrev=0') === 'v0.2.7', 'the extracted tree describes as v0.2.7');
  assert(git(checkout, 'status', '--porcelain') === '', 'the extracted tree starts clean');
  assert(git(checkout, 'rev-parse', 'HEAD') === git(dir, 'rev-parse', 'HEAD'), 'the extracted tree is the release commit');
}

// 5: the patch number rolls over, the minor never does.
{
  assert(nextPatch('0.2.99') === '0.2.100', 'nextPatch(0.2.99) is 0.2.100');
  const version = '0.2.99';
  const tag = `v${version}`;
  const target = targetForTag(tag);
  const dir = makeRepo({ version, tag, commits: target });
  made.push(dir);
  node(dir, 'scripts/version-tick.mjs');
  assert(readVersion(dir) === '0.2.100', '0.2.99 releases as 0.2.100');
  assert(readVersion(dir).startsWith('0.2.'), 'the minor version stays 2');
  assert(tagNames(dir).includes('v0.2.100'), 'the tag is v0.2.100');
  assert(!tagNames(dir).includes('v0.3.0'), 'no 0.3.0 tag is made');
}

// 6: a version stamped ahead of its tag is released, not skipped.
{
  const tagVersion = '0.2.7';
  const stamped = '0.2.8';
  const target = targetForTag(`v${tagVersion}`);
  const dir = makeRepo({ version: stamped, tag: `v${tagVersion}`, commits: target });
  made.push(dir);
  const before = git(dir, 'rev-parse', 'HEAD');
  const commits = commitCount(dir);
  const check = node(dir, 'scripts/version-tick.mjs', '--check');
  assert(check.includes(`tag v${stamped}`), 'the plan tags the stamped version instead of bumping it again');
  node(dir, 'scripts/version-tick.mjs');
  assert(readVersion(dir) === stamped, 'the stamped version is not bumped past');
  assert(readStamp(dir) === stamped, 'the stamp is still the released version');
  assert(tagNames(dir).includes(`v${stamped}`), 'the tag names the stamped version');
  assert(!tagNames(dir).includes('v0.2.9'), 'the next patch is not skipped into');
  assert(git(dir, 'rev-parse', 'HEAD') === before, 'an already-stamped release leaves HEAD alone');
  assert(commitCount(dir) === commits, 'an already-stamped release adds no commit');
  assert(git(dir, 'status', '--porcelain') === '', 'the worktree stays clean');
}

console.log(`\n${assertions} assertions passed.`);
