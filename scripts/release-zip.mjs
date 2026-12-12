#!/usr/bin/env node
// Release bundle: a zip holding ONE file, rosetack.bundle - the complete git
// history of main, made by `git bundle create`. Restore it anywhere with:
//
//   git clone rosetack.bundle rosetack
//
// The version comes from the latest tag; an existing zip is never overwritten
// unless --force is passed.
//
//   node scripts/release-zip.mjs [--out <dir>] [--force]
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

function zipSingle(name, data, date = new Date()) {
  const nameBuf = Buffer.from(name, 'utf8');
  const crc = crc32(data);
  const deflated = deflateRawSync(data);
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const method = useDeflate ? 8 : 0;
  const { time, day } = dosTime(date);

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
  central.writeUInt32LE(0, 42); // local header offset

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBuf.length, 12);
  end.writeUInt32LE(local.length + nameBuf.length + body.length, 16);

  return Buffer.concat([local, nameBuf, body, central, nameBuf, end]);
}

function main() {
  const tag = latestTag();
  const version = tag.replace(/^v/, '');
  const zipPath = path.join(outDir, `rosetack-${version}.zip`);

  if (fs.existsSync(zipPath) && !force) {
    console.error(`release-zip: ${zipPath} already exists; pass --force to overwrite.`);
    process.exit(1);
  }

  fs.mkdirSync(outDir, { recursive: true });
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
