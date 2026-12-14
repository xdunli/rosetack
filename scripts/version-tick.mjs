#!/usr/bin/env node
// Patch release tick: count the commits since the last tag and, once the count
// reaches this cycle's target, bump the patch version, fold the bump into the
// last commit and tag it. The cycle is 35 commits (ROSETACK_RELEASE_EVERY
// overrides it); the target stays a function of the tag name so repeated runs
// on the same range always agree.
//
//   node scripts/version-tick.mjs           check, and release when due
//   node scripts/version-tick.mjs --check   only report; never write or tag
//   node scripts/version-tick.mjs --dry-run same as --check, printing the plan
//
// Only 0.2.x is ever produced: the minor version never changes here.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// One release every CYCLE commits. Kept as a range-shaped pair so targetForTag
// stays a pure function of the tag name.
const CYCLE = Math.max(1, Number(process.env.ROSETACK_RELEASE_EVERY) || 35);
const MIN_TARGET = CYCLE;
const MAX_TARGET = CYCLE;

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), '..');
const args = process.argv.slice(2);
const check = args.includes('--check') || args.includes('--dry-run');

const git = (gitArgs, opts = {}) =>
  execFileSync('git', gitArgs, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts }).replace(/\r\n/g, '\n').trim();

// FNV-1a: a stable 32-bit hash, so the same tag name always picks the same target.
function hashSeed(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function targetForTag(tag) {
  const span = MAX_TARGET - MIN_TARGET + 1;
  return MIN_TARGET + (hashSeed(String(tag)) % span);
}

// 0.2.6 -> 0.2.7; 0.2.99 -> 0.2.100. The minor version is never touched.
export function nextPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version).trim());
  if (!m) throw new Error(`not a version: ${version}`);
  if (m[1] !== '0' || m[2] !== '2') throw new Error(`refusing to release outside 0.2.x: ${version}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

function lastTag() {
  try {
    return git(['describe', '--tags', '--abbrev=0']);
  } catch {
    return '';
  }
}

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  return pkg.version;
}

function setVersion(version) {
  const pkgPath = path.join(REPO, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  // package-lock.json: only the two root entries carry the project version.
  const lockPath = path.join(REPO, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  fs.writeFileSync(path.join(REPO, 'src', 'FRAMEWORK_VERSION'), `${version}\n`);
}

function main() {
  const status = git(['status', '--porcelain']);
  if (status && !check) {
    console.error('version-tick: the worktree has changes; commit or stash them first.');
    console.error(status);
    process.exit(1);
  }

  const tag = lastTag();
  const range = tag ? `${tag}..HEAD` : 'HEAD';
  const count = Number(git(['rev-list', '--count', range]));
  const target = targetForTag(tag || 'root');
  const current = readVersion();
  // A version stamped before the tag was made (the files updated while the
  // commits piled up) is the release this range is due. Bumping again would
  // skip it and tag a version whose source never existed.
  const tagVersion = tag ? tag.replace(/^v/, '').trim() : '';
  const expected = tagVersion ? nextPatch(tagVersion) : nextPatch(current);
  const next = tagVersion && current === expected ? current : nextPatch(current);
  const alreadyStamped = next === current;

  if (count < target) {
    console.log(`version-tick: ${count}/${target} commits since ${tag || 'the root commit'} - not due yet (${current}).`);
    return;
  }

  const nextTag = `v${next}`;
  console.log(alreadyStamped
    ? `version-tick: ${count}/${target} commits since ${tag || 'the root commit'} - release due: ${current} is already stamped, tag ${nextTag}`
    : `version-tick: ${count}/${target} commits since ${tag || 'the root commit'} - release due: ${current} -> ${next} (${nextTag})`);

  if (check) {
    console.log('version-tick: --check, nothing written.');
    return;
  }

  // The bump rides in the last commit, so the history stays one commit per change.
  if (!alreadyStamped) {
    setVersion(next);
    git(['add', 'package.json', 'package-lock.json', 'src/FRAMEWORK_VERSION']);
    git(['commit', '--amend', '--no-edit', '--no-verify']);
  }
  git(['tag', '-a', nextTag, '-m', next]);

  const head = git(['rev-parse', '--short', 'HEAD']);
  console.log(alreadyStamped
    ? `version-tick: tagged ${nextTag} at ${head} (${count}/${target} commits). Not pushed.`
    : `version-tick: ${current} -> ${next}, tagged ${nextTag} at ${head} (${count}/${target} commits). Not pushed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  main();
}
