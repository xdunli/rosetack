#!/usr/bin/env node
// Release archive. By default a zip holding ONE file, rosetack.bundle - the
// complete git history of main, made by `git bundle create`; restore it with:
//
//   git clone rosetack.bundle rosetack
//
// --tree instead writes rosetack-<version>-tree.zip: every tracked file plus
// the complete .git directory under one rosetack/ folder, so unzipping IS the
// checkout (git describe already says vX.Y.Z, git status is clean).
//
// The version comes from the latest tag; an existing zip is never overwritten
// unless --force is passed.
//
//   node scripts/release-zip.mjs [--tree] [--out <dir>] [--force]
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), '..');
const DEFAULT_OUT = 'F:\\BaiduSyncdisk\\iots-work';

const args = process.argv.slice(2);
const force = args.includes('--force');
const tree = args.includes('--tree');
const outFlag = args.indexOf('--out');
const outDir = outFlag >= 0 && args[outFlag + 1] ? path.resolve(args[outFlag + 1]) : DEFAULT_OUT;

const git = (gitArgs, opts = {}) =>
  execFileSync('git', gitArgs, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts }).replace(/\r\n/g, '\n').trim();

function latestTag() {
  return git(['describe', '--tags', '--abbrev=0']);
}

// Minimal single-entry zip writer: one stored/deflated file, its CRC-32 and
// sizes in the central directory. Zero dependencies.
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function zipMany(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const deflated = deflateRawSync(data);
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const { time, day } = dosTime(entry.date ?? new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function zipSingle(name, data, date = new Date()) {
  return zipMany([{ name, data, date }]);
}

/**
 * A full, ready-to-run tree: every tracked file plus the complete .git
 * directory, under one `rosetack/` folder. Unzip and the checkout is already
 * there - no `git clone` step. Built from the release tag only, so a dirty
 * worktree or a HEAD ahead of the tag is refused instead of shipping a tree
 * whose version does not describe it.
 */
function treeEntries(version, tag) {
  const head = git(['rev-parse', 'HEAD']);
  const tagCommit = git(['rev-parse', `${tag}^{commit}`]);
  if (head !== tagCommit) {
    throw new Error(`HEAD ${head.slice(0, 9)} is not ${tag} (${tagCommit.slice(0, 9)}); check out the release tag first`);
  }
  if (git(['status', '--porcelain']) !== '') {
    throw new Error('the worktree is dirty; commit or stash before building a tree archive');
  }
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  const entries = [];
  for (const rel of tracked) {
    const full = path.join(REPO, rel);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    entries.push({ name: `rosetack/${rel.split(path.sep).join('/')}`, data: fs.readFileSync(full), date: st.mtime });
  }
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'index.lock') continue;
      const full = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) { walk(full, rel); continue; }
      if (!e.isFile()) continue;
      const st = fs.statSync(full);
      entries.push({ name: `rosetack/.git/${rel}`, data: fs.readFileSync(full), date: st.mtime });
    }
  };
  walk(path.join(REPO, '.git'), '');
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

function main() {
  const tag = latestTag();
  const version = tag.replace(/^v/, '');
  const zipPath = path.join(outDir, tree ? `rosetack-${version}-tree.zip` : `rosetack-${version}.zip`);

  if (fs.existsSync(zipPath) && !force) {
    console.error(`release-zip: ${zipPath} already exists; pass --force to overwrite.`);
    process.exit(1);
  }

  fs.mkdirSync(outDir, { recursive: true });
  if (tree) {
    const entries = treeEntries(version, tag);
    const zip = zipMany(entries);
    fs.writeFileSync(zipPath, zip);
    console.log(`release-zip: ${tag} (HEAD) -> ${zipPath} (${entries.length} file(s) including .git, ${(zip.length / 1024 / 1024).toFixed(1)} MiB)`);
    console.log('release-zip: unzip it anywhere; the rosetack/ folder is already a git checkout');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetack-bundle-'));
  try {
    const bundlePath = path.join(tmp, 'rosetack.bundle');
    // Pass HEAD as well: a bundle whose only ref is `main` clones with no
    // checkout ("remote HEAD refers to nonexistent ref"). HEAD here is the
    // commit the release is cut from, so the clone lands on it. `--tags`
    // carries the release tag (vX.Y.Z) into the bundle, so a restored clone
    // has the same tag the release is named for - not just the bare commits.
    git(['bundle', 'create', bundlePath, 'HEAD', 'main', '--tags']);
    const bundle = fs.readFileSync(bundlePath);
    fs.writeFileSync(zipPath, zipSingle('rosetack.bundle', bundle));
    const heads = git(['rev-parse', '--short', 'main']);
    console.log(`release-zip: ${tag} (main ${heads}) -> ${zipPath} (rosetack.bundle, ${(bundle.length / 1024).toFixed(0)} KiB)`);
    console.log(`release-zip: restore with: git clone rosetack.bundle rosetack`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  main();
}
