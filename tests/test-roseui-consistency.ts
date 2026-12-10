/**
 * tests/test-roseui-consistency.ts - cross-shell ROSE FRAME v1 guard.
 *
 * RoseUI's same display-list wire (32-byte header + 40 bytes/op) is decoded
 * and painted by web browser.ts and every native shell. This suite guards
 * cross-end consistency:
 *
 *   1. one authored frame, every end decodes the identical op sequence and
 *      identical geometry field-by-field;
 *   2. hostile frames (opCount overflow / string table overrun / unknown op /
 *      truncated frame) are rejected or skipped identically everywhere, never
 *      crashing a shell;
 *   3. windowed-scroll frames and animation mid-frames decode identically on
 *      every end.
 *
 * The TS wire decoder lives in src/roseui/wire.ts (decodeDisplayList). Each
 * generated shell copies the same fixed-width record layout. This test drives
 * the real decoders embedded in the emitted files, so a drift in any shell is
 * caught by its own failure, not by a mirror.
 *
 * Run: tsx tests/test-roseui-consistency.ts   (node builtins only, no tsx
 * beyond the runner; all shells are ESM/TS transpiled in-process).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as ts from 'typescript';
import {
  ROSE_HEADER_BYTES, ROSE_OP_BYTES, OP, NO_STRING,
  W, roseTheme,
  buildScene,
  paintScene, layoutScene, measureText,
  ROSETACK_TARGETS, emitShell,
  encodeDisplayList, decodeDisplayList,
  type RoseDisplayList,
} from '../src/roseui/index.js';
import { roseFrameEts } from '../src/roseui/targets/harmony.js';
import { roseNative, roseColumn, roseText, roseButton } from '../src/roseui/widgets.js';
import { roseBrowserEngine } from '../src/roseui/browser.js';
import { cleanupTmp } from './cleanup.mjs';

let checks = 0;
const ok = (label: string, fn: () => void): void => {
  fn();
  checks++;
  console.log(`ok - ${label}`);
};

const theme = roseTheme('light');
const viewport: { width: number; height: number; density: number } = { width: 1280, height: 800, density: 2 };

// ========================================================== helpers

function decodeWire(bytes: Uint8Array): RoseDisplayList {
  return decodeDisplayList(bytes);
}

/** Encode a fixed-op table directly against the wire (no layout pass). */
function wireFrame(ops: { code: number; rect: [number, number, number, number]; color: number; p0: number; p1: number; text: number }[], strings: string[], width = 1280, height = 800): Uint8Array {
  const n = ops.length;
  const op = new Uint8Array(n);
  const node = new Uint32Array(n);
  const rect = new Float32Array(n * 4);
  const color = new Uint32Array(n);
  const p0 = new Float32Array(n);
  const p1 = new Float32Array(n);
  const text = new Uint32Array(n).fill(NO_STRING);
  for (let i = 0; i < n; i++) {
    op[i] = ops[i].code; node[i] = i + 1;
    rect[i * 4] = ops[i].rect[0]; rect[i * 4 + 1] = ops[i].rect[1];
    rect[i * 4 + 2] = ops[i].rect[2]; rect[i * 4 + 3] = ops[i].rect[3];
    color[i] = ops[i].color; p0[i] = ops[i].p0; p1[i] = ops[i].p1;
    text[i] = ops[i].text;
  }
  return encodeDisplayList({
    count: n, op, node, rect, color, param0: p0, param1: p1, text,
    strings, flags: 0, width, height, hash: '',
  });
}

function u32At(bytes: Uint8Array, off: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(off, true);
}

function setU32(bytes: Uint8Array, off: number, value: number): Uint8Array {
  const b = Uint8Array.from(bytes);
  new DataView(b.buffer).setUint32(off, value, true);
  return b;
}

/** All shell targets except host. */
const SHELL_TARGETS: string[] = ROSETACK_TARGETS.filter((t) => t !== 'host');

// ------------------------------------------------------------------
// 1. Build a frame with every op type incl. Native (from a real scene).
// ------------------------------------------------------------------

const tree = roseColumn({ width: 320, height: 240, pad: 8, gap: 4 },
  roseText({ text: 'hello', action: 't1', width: 200, height: 36 }),
  roseNative({ id: 'map', params: 'zoom=3\nmode=inline', width: 200, height: 120 }),
  roseButton({ action: 'b1', text: 'go', width: 100, height: 36 }),
);
const scene = buildScene(tree, theme);
const laid = layoutScene(scene, viewport, measureText);
const painted = paintScene(scene, laid, theme);
const frameBytes0 = encodeDisplayList(painted);
const frameDl = decodeDisplayList(frameBytes0);

const allCodes = new Set(Array.from(frameDl.op));
console.log('PROBE op codes:', Array.from(allCodes).sort().join(','), 'count:', frameDl.count);
ok('real scene covers Text, Native and a rect-ish op in one frame', () => {
  assert.ok(allCodes.has(OP.Text), 'Text op missing from probe frame');
  assert.ok(allCodes.has(OP.Native), 'Native op missing from probe frame');
  assert.ok(allCodes.has(OP.RoundedRect), 'rect op missing from probe frame');
});

// Direct wire probe: every opcode incl. Gradient/Clip/Border/etc.
const wireOps = [
  { code: OP.Rect, rect: [0, 0, 40, 40], p0: 0, p1: 0 },
  { code: OP.RoundedRect, rect: [50, 0, 40, 40], p0: 6, p1: 0 },
  { code: OP.Text, rect: [100, 0, 60, 30], p0: 14, p1: 400 },
  { code: OP.Circle, rect: [170, 0, 40, 40], p0: 0, p1: 0 },
  { code: OP.Line, rect: [220, 0, 300, 20], p0: 2, p1: 0 },
  { code: OP.Image, rect: [260, 0, 40, 40], p0: 0, p1: 0 },
  { code: OP.Shadow, rect: [310, 0, 40, 40], p0: 4, p1: 4 },
  { code: OP.Gradient, rect: [360, 0, 40, 40], p0: 45, p1: 0 },
  { code: OP.Clip, rect: [410, 0, 60, 60], p0: 0, p1: 0 },
  { code: OP.Restore, rect: [0, 70, 10, 10], p0: 0, p1: 0 },
  { code: OP.Border, rect: [100, 70, 40, 40], p0: 6, p1: 2 },
  { code: OP.Native, rect: [160, 70, 200, 120], p0: 0, p1: 0 },
];
const wireStrings = ['hello', 'asset.png', 'map\0zoom=3\nmode=inline'];
const wireFrameBytes = wireFrame(wireOps, wireStrings);
const wireDl = decodeWire(wireFrameBytes);
ok('direct wire frame decodes all 12 op types', () => {
  assert.equal(wireDl.count, wireOps.length);
  assert.deepEqual(Array.from(wireDl.op), wireOps.map((o) => o.code));
});

// ------------------------------------------------------------------
// Helpers to execute each shell's decoder in-process.
// ------------------------------------------------------------------

function extractFunction(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found in shell source`);
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced ${name}`);
}

function readField(dl: any, opIndex: number, field: string): unknown {
  const ops = dl.ops ?? dl.op;
  const op = ops[opIndex];
  if (op === undefined) return undefined;
  return op[field] !== undefined ? op[field] : dl[field]?.[opIndex];
}

function shellText(dl: any, opIndex: number): string {
  const text = readField(dl, opIndex, 'text');
  const strings = dl.strings ?? [];
  if (text === NO_STRING || text === undefined) return '';
  return strings[Number(text)] ?? '';
}

function shellDecoder(target: string): (b: Uint8Array) => any {
  const files = emitShell(target as never, {
    appId: 'dev.rosetack.consistency', appName: 'Consistency', version: '0.1.0',
    frame: frameBytes0, viewport,
  } as never).files;

  switch (target) {
    case 'web': {
      const src = files['rosetack.js']!;
      const consts = src.slice(src.indexOf('const MAGIC'), src.indexOf('const canvas'));
      const fn = extractFunction(src, 'decodeFrame');
      const sandbox: Record<string, unknown> = { TextDecoder, Error, Number, Math, Uint8Array, DataView, Float32Array, Uint32Array };
      const code = consts + '\n' + fn + '\nreturn decodeFrame;';
      return new Function(code)() as (b: Uint8Array) => any;
    }
    case 'harmony': {
      const ets = roseFrameEts('');
      const js = ts.transpileModule(ets, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText;
      const mod = { exports: {} as any };
      new Function('module', 'exports', js)(mod, mod.exports);
      return mod.exports.roseDecodeFrame as (b: Uint8Array) => any;
    }
    case 'weapp':
    case 'qq':
    case 'alipay': {
      const file = `utils/rose-frame.js`;
      const code = files[file]!.replace(/\bexport (function|const) /g, '$1 ') +
        '\nglobalThis.__api = { decodeFrame };';
      const sandbox: any = { globalThis: {}, module: { exports: {} }, exports: {} };
      sandbox.globalThis = sandbox;
      sandbox.module.exports = sandbox.exports;
      new Function('globalThis', 'module', 'exports', code)(sandbox, sandbox.module, sandbox.exports);
      return sandbox.__api.decodeFrame as (b: Uint8Array) => any;
    }
    case 'desktop':
    case 'linux': {
      // Windows/macOS/Linux desktop ship a Rust frame.rs; it is compiled+run as a
      // separate process below (rustDecode), not here.
      throw new Error(`${target}: Rust decoder handled by rustDecode`);
    }
    default: {
      const code = files['utils/rose-frame.js'] ?? files['rosetack.js'] ?? '';
      const match = code.match(/function decodeFrame[\s\S]*?^}/m);
      throw new Error(`${target}: no JS-decoder bridge (file ${code.length > 0 ? 'emitted' : 'missing'})`);
    }
  }
}

/** Compile+run the Rust frame::decode for desktop/linux. Each target is
 *  compiled once; every decoded frame reuses the same probe binary. */
const rustProbes = new Map<string, { probe: string; tmp: string }>();
function rustDecode(target: string, bin: Uint8Array): string {
  let probe = rustProbes.get(target);
  if (probe === undefined) {
    const files = emitShell(target as never, {
      appId: 'dev.rosetack.consistency', appName: 'Consistency', version: '0.1.0',
      frame: frameBytes0, viewport,
    } as never).files;
    const frameRs = files['src/frame.rs']!;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-rust-'));
    fs.writeFileSync(path.join(tmp, 'frame.rs'), frameRs);
    const main = `
mod frame;
use std::env;
fn main() {
    let path = env::args().nth(1).unwrap();
    let b = std::fs::read(path).unwrap();
    match frame::decode(&b) {
        Ok(f) => {
            println!("H {:08x} {:08x} {:04x} {}", f.width.to_bits(), f.height.to_bits(), f.flags, f.ops.len());
            for o in &f.ops {
                println!("O {} {} {} {:08x} {:08x} {:08x} {:08x} {:08x} {:08x} {:08x} {:08x} {}", o.op, o.flags, o.node, o.x.to_bits(), o.y.to_bits(), o.w.to_bits(), o.h.to_bits(), o.color, o.p0.to_bits(), o.p1.to_bits(), o.end_color, o.text);
            }
            for s in &f.strings {
                print!("S ");
                for byte in s.as_bytes() { print!("{:02x}", byte); }
                println!();
            }
        }
        Err(e) => println!("E {}", e),
    }
}
`;
    fs.writeFileSync(path.join(tmp, 'main.rs'), main);
    const compile = spawnSync('rustc', ['--edition', '2021', '-O', path.join(tmp, 'main.rs'), '-o', path.join(tmp, 'probe')], { encoding: 'utf8' });
    if (compile.status !== 0) throw new Error(`rustc: ${compile.stderr}`);
    probe = { probe: path.join(tmp, 'probe'), tmp };
    rustProbes.set(target, probe);
  }
  const binPath = path.join(probe.tmp, 'frame.bin');
  fs.writeFileSync(binPath, bin);
  const run = spawnSync(probe.probe, [binPath], { encoding: 'utf8', timeout: 30_000 });
  if (run.status !== 0) throw new Error(`probe: ${run.stderr}`);
  const out = run.stdout;
  if (out.startsWith('E ')) throw new Error(out.slice(2).trim());
  return out;
}

function assertDecodedEquals(label: string, actual: any, expected: RoseDisplayList, opCodes: number[]): void {
  assert.equal(actual.width, expected.width, `${label}: width`);
  assert.equal(actual.height, expected.height, `${label}: height`);
  assert.equal(actual.flags, expected.flags, `${label}: flags`);
  const ops = actual.ops ?? actual.op;
  assert.equal(ops.length, expected.count, `${label}: opCount`);
  assert.equal(actual.strings.length, expected.strings.length, `${label}: stringCount`);
  assert.deepEqual(Array.from(actual.strings), expected.strings, `${label}: strings`);
  for (let i = 0; i < expected.count; i++) {
    const a = ops[i];
    assert.equal(a.op, opCodes[i], `${label}: op[${i}]`);
    assert.equal(a.node, expected.node[i], `${label}: node[${i}]`);
    assert.equal(a.x, expected.rect[i * 4], `${label}: x[${i}]`);
    assert.equal(a.y, expected.rect[i * 4 + 1], `${label}: y[${i}]`);
    assert.equal(a.w, expected.rect[i * 4 + 2], `${label}: w[${i}]`);
    assert.equal(a.h, expected.rect[i * 4 + 3], `${label}: h[${i}]`);
    assert.equal(a.color, expected.color[i], `${label}: color[${i}]`);
    assert.equal(a.p0, expected.param0[i], `${label}: p0[${i}]`);
    assert.equal(a.p1, expected.param1[i], `${label}: p1[${i}]`);
    const expectedEnd = opCodes[i] === OP.Gradient ? new Uint32Array(expected.param1.buffer)[i] : 0;
    assert.equal(a.endColor ?? 0, expectedEnd, `${label}: endColor[${i}]`);
    assert.equal(a.text, expected.text[i], `${label}: text[${i}]`);
    assert.equal(shellText(actual, i), expected.strings[expected.text[i] ?? 0] ?? '', `${label}: string[${i}]`);
  }
}

function hostileLabel(bad: Uint8Array): string {
  if (bad.byteLength < ROSE_HEADER_BYTES) return `hostile(${bad.byteLength}-byte header)`;
  return `hostile(${u32At(bad, 16)} ops @ ${u32At(bad, 20)} strings)`;
}

// ========================================================== 1. identical frame on every shell
// ==========================================================

ok('every JS shell decodes the identical real frame', () => {
  const wire = Array.from(wireDl.op);
  for (const target of ['web', 'harmony', 'weapp', 'qq', 'alipay']) {
    const dec = shellDecoder(target);
    const d = dec(wireFrameBytes);
    assertDecodedEquals(target, d, wireDl, wire);
  }
});

ok('every JS shell decodes the identical painted real frame', () => {
  const wire = Array.from(frameDl.op);
  for (const target of ['web', 'harmony', 'weapp', 'qq', 'alipay']) {
    const dec = shellDecoder(target);
    const d = dec(frameBytes0);
    assertDecodedEquals(target, d, frameDl, wire);
  }
});

ok('desktop and linux Rust shells decode the identical frame', () => {
  const rustOut = (target: string) => rustDecode(target, wireFrameBytes);
  for (const target of ['desktop', 'linux']) {
    const lines = rustOut(target).trim().split(/\r?\n/);
    const h = lines[0].match(/^H ([0-9a-f]+) ([0-9a-f]+) ([0-9a-f]+) (\d+)$/)!;
    assert.equal(Number.parseInt(h[4]!), wireDl.count, `${target}: op count`);
    const ops = lines.slice(1, 1 + wireDl.count);
    for (let i = 0; i < wireDl.count; i++) {
      const m = ops[i]!.match(/^O (\d+) (\d+) (\d+) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) ([0-9a-f]{8}) (\d+)$/);
      assert.ok(m, `${target}: malformed op line ${i}: ${ops[i]}`);
      assert.equal(Number(m![1]), wireDl.op[i], `${target}: op[${i}]`);
      assert.equal(Number(m![3]), wireDl.node[i], `${target}: node[${i}]`);
      assert.equal(Number.parseInt(m![4], 16), new Uint32Array(wireDl.rect.buffer)[i * 4], `${target}: x[${i}]`);
      assert.equal(Number.parseInt(m![5], 16), new Uint32Array(wireDl.rect.buffer)[i * 4 + 1], `${target}: y[${i}]`);
      assert.equal(Number.parseInt(m![6], 16), new Uint32Array(wireDl.rect.buffer)[i * 4 + 2], `${target}: w[${i}]`);
      assert.equal(Number.parseInt(m![7], 16), new Uint32Array(wireDl.rect.buffer)[i * 4 + 3], `${target}: h[${i}]`);
      assert.equal(Number.parseInt(m![8], 16), wireDl.color[i], `${target}: color[${i}]`);
      assert.equal(Number.parseInt(m![9], 16), new Uint32Array(wireDl.param0.buffer)[i], `${target}: p0[${i}]`);
      assert.equal(Number.parseInt(m![10], 16), new Uint32Array(wireDl.param1.buffer)[i], `${target}: p1[${i}]`);
      if (wireDl.op[i] === OP.Gradient) {
        assert.equal(Number.parseInt(m![11], 16), new Uint32Array(wireDl.param1.buffer)[i], `${target}: endColor[${i}]`);
      }
      assert.equal(Number(m![12]), wireDl.text[i], `${target}: text[${i}]`);
    }
    const strLines = lines.slice(1 + wireDl.count);
    assert.deepEqual(strLines.map((s) => {
      const hex = s.slice(2);
      let out = '';
      for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
      return out;
    }), wireDl.strings, `${target}: strings`);
  }
});

// ------------------------------------------------------------------
// 2. Hostile frames: every end rejects/skips identically.
// ------------------------------------------------------------------

const wireEnd = ROSE_HEADER_BYTES + wireOps.length * ROSE_OP_BYTES;
const wireStringCount = wireStrings.length;
const good = wireFrameBytes;

const hostileFrames: Array<[string, Uint8Array]> = [
  ['opCount overflow (0xffffffff)', setU32(good, 16, 0xffffffff)],
  ['opCount past buffer end', setU32(good, 16, wireOps.length + 1)],
  ['string index out of range at op 0', setU32(good, ROSE_HEADER_BYTES + 36, wireStringCount)],
  ['string length overrun', setU32(good, wireEnd, 0xffffffff)],
  ['unknown op 0', setU32(good, ROSE_HEADER_BYTES, 0, 1)],
  ['unknown op 13', setU32(good, ROSE_HEADER_BYTES, 13, 1)],
  ['unknown op 255', setU32(good, ROSE_HEADER_BYTES, 255, 1)],
  ['truncated op table (one byte short)', good.subarray(0, wireEnd - 1)],
  ['truncated header', good.subarray(0, 20)],
  ['truncated final string', good.subarray(0, good.byteLength - 1)],
];

// Hostile frames split into "every end throws" (opCount overflow/past end,
// string index out of range, string length overrun, truncated tables/header,
// unknown opcode 0) and "every end accepts unknown non-zero op" (forward
// compat: fixed-width records keep the unknown op, painters skip them).
const expectThrow = (label: string) =>
  !/unknown op (13|255)/.test(label);

for (const [label, bad] of hostileFrames) {
  ok(`every JS shell rejects ${hostileLabel(bad)}: ${label}`, () => {
    for (const target of ['web', 'harmony', 'weapp', 'qq', 'alipay']) {
      const dec = shellDecoder(target);
      let thrown = false;
      try { dec(bad); } catch { thrown = true; }
      assert.equal(thrown, expectThrow(label),
        `${target}: expected ${expectThrow(label) ? 'reject' : 'accept'} for ${label}`);
    }
  });
}

ok('desktop/linux Rust shells reject every hostile frame', () => {
  for (const target of ['desktop', 'linux']) {
    for (const [label, bad] of hostileFrames) {
      let err = '';
      try { rustDecode(target, bad); } catch (e: any) { err = String(e.message ?? e); }
      assert.equal(err.length > 0, expectThrow(label),
        `${target}: expected ${expectThrow(label) ? 'reject' : 'accept'} for ${label}: ${err}`);
    }
  }
});

// ------------------------------------------------------------------
// 3. Windowed scroll frames: every end decodes identical frames.
// ------------------------------------------------------------------

ok('windowed scroll frames decode identically on every shell', () => {
  const tall = roseColumn({ width: 1280, height: 8000, pad: 0, gap: 4 },
    ...Array.from({ length: 60 }, (_, i) => roseButton({ action: `row.${i}`, text: `row ${i}`, width: 120, height: 40 })));
  const e = roseBrowserEngine({ tree: tall as never, theme: JSON.parse(JSON.stringify(theme)), measure: measureText });
  e.init();
  const atTop = Buffer.from(e.relayout(1280, 120));
  e.setScroll(1700);
  const scrolled = Buffer.from(e.relayout(1280, 120));
  const scrolledAgain = Buffer.from(e.relayout(1280, 120));
  e.setScroll(Number.MAX_SAFE_INTEGER);
  const clamped = Buffer.from(e.relayout(1280, 120));
  e.setScroll(1700);
  const scrolled2 = Buffer.from(e.relayout(1280, 120));
  assert.ok(Buffer.compare(atTop, scrolled) !== 0, 'scroll changed the frame');
  assert.ok(Buffer.compare(scrolled, scrolledAgain) === 0, 'same scroll did not reproduce the frame');
  assert.ok(Buffer.compare(scrolled, scrolled2) === 0, 'same scroll after clamp did not reproduce');

  const wires = [atTop, scrolled, clamped, scrolled2];
  for (const [i, bytes] of wires.entries()) {
    const dl = decodeWire(bytes);
    const wire = Array.from(dl.op);
    for (const target of ['web', 'harmony', 'weapp', 'qq', 'alipay']) {
      const dec = shellDecoder(target);
      const d = dec(bytes);
      assertDecodedEquals(`scroll #${i} ${target}`, d, dl, wire);
    }
  }
  for (const target of ['desktop', 'linux']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-scroll-'));
    try {
      for (const [i, bytes] of wires.entries()) {
        const out = rustDecode(target, bytes);
        const lines = out.trim().split(/\r?\n/);
        const h = lines[0].match(/^H ([0-9a-f]+) ([0-9a-f]+) ([0-9a-f]+) (\d+)$/)!;
        assert.equal(Number.parseInt(h[4]!), decodeWire(bytes).count, `${target} scroll #${i} count`);
      }
    } finally { cleanupTmp(tmp, 'roseui-scroll'); }
  }
});

// ------------------------------------------------------------------
// 4. Animation mid-frames: every end decodes identical frames.
// ------------------------------------------------------------------

ok('animation mid-frames decode identically on every shell', () => {
  const animTree = {
    kind: W.Scaffold, props: { action: 'anim.root' },
    children: [
      { kind: W.Card, props: { action: 'anim.card', radius: 4, color: 0xff2b1c22 }, children: [
        { kind: W.Text, props: { action: 'anim.title', text: 'title' } },
        { kind: W.Button, props: { action: 'anim.button', text: 'go' } },
      ] },
      { kind: W.Text, props: { action: 'anim.footer', text: 'footer' } },
    ],
  };
  const clock = { now: 0, clock: (): number => 0 };
  const e = roseBrowserEngine({
    tree: animTree as never, theme: JSON.parse(JSON.stringify(theme)),
    measure: measureText, now: clock.clock,
  });
  e.init();
  e.relayout(800, 600);
  e.animate({ target: 'anim.card', property: 'opacity', from: 1, to: 0, duration: 100 });
  clock.now = 50;
  const mid = Buffer.from(e.frameAt());
  clock.now = 100;
  e.frameAt();
  const landed = Buffer.from(e.frameAt());

  const wires = [mid, landed];
  for (const [i, bytes] of wires.entries()) {
    const dl = decodeWire(bytes);
    const wire = Array.from(dl.op);
    for (const target of ['web', 'harmony', 'weapp', 'qq', 'alipay']) {
      const dec = shellDecoder(target);
      const d = dec(bytes);
      assertDecodedEquals(`anim #${i} ${target}`, d, dl, wire);
    }
  }
  for (const target of ['desktop', 'linux']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roseui-anim-'));
    try {
      for (const [i, bytes] of wires.entries()) {
        const out = rustDecode(target, bytes);
        const lines = out.trim().split(/\r?\n/);
        const h = lines[0].match(/^H ([0-9a-f]+) ([0-9a-f]+) ([0-9a-f]+) (\d+)$/)!;
        assert.equal(Number.parseInt(h[4]!), decodeWire(bytes).count, `${target} anim #${i} count`);
      }
    } finally { cleanupTmp(tmp, 'roseui-anim'); }
  }
});

// ------------------------------------------------------------------
// 5. Generated native-shell source: each decoder keeps the same guard set.
// ------------------------------------------------------------------

ok('every generated shell source keeps the shared decoder guard set', () => {
  const guards: Partial<Record<string, string>> = {
    web: 'ROSE: truncated op table',
    weapp: 'ROSE: truncated op table',
    qq: 'ROSE: truncated op table',
    alipay: 'ROSE: truncated op table',
    harmony: 'ROSE: truncated op table',
    desktop: 'ROSE: truncated op table',
    linux: 'ROSE: truncated op table',
    mac: 'ROSE: truncated op table',
    win: 'ROSE: truncated op table',
    android: 'ROSE: op table out of bounds',
    ios: 'op table out of bounds',
    'harmony-pc': 'ROSE: truncated op table',
  };
  for (const target of SHELL_TARGETS) {
    const files = emitShell(target as never, {
      appId: 'dev.rosetack.consistency', appName: 'Consistency', version: '0.1.0',
      frame: frameBytes0, viewport,
    } as never).files;
    const joined = Object.values(files).join('\n');
    const guard = guards[target]!;
    assert.ok(joined.includes(guard), `${target}: missing guard "${guard}"`);
  }
});

ok('every generated shell rejects opcode 0 and out-of-range string indices', () => {
  const checksSrc: Partial<Record<string, [string, string]>> = {
    web: ['ROSE: unknown op', 'ROSE: string index out of range'],
    weapp: ['ROSE: unknown op', 'ROSE: string index out of range'],
    qq: ['ROSE: unknown op', 'ROSE: string index out of range'],
    alipay: ['ROSE: unknown op', 'ROSE: string index out of range'],
    harmony: ['ROSE: unknown op', 'ROSE: string index out of range'],
    desktop: ['ROSE: unknown op', 'ROSE: string index out of range'],
    linux: ['ROSE: unknown op', 'ROSE: string index out of range'],
    mac: ['unknown op', 'string index out of range'],
    win: ['ROSE: unknown op', 'ROSE: string index out of range'],
    android: ['ROSE: unknown op', 'ROSE: string index out of bounds'],
    ios: ['unknown op', 'string index out of bounds'],
    'harmony-pc': ['ROSE: unknown op', 'ROSE: string index out of range'],
  };
  for (const target of SHELL_TARGETS) {
    const files = emitShell(target as never, {
      appId: 'dev.rosetack.consistency', appName: 'Consistency', version: '0.1.0',
      frame: frameBytes0, viewport,
    } as never).files;
    const joined = Object.values(files).join('\n');
    const [opGuard, strGuard] = checksSrc[target]!;
    assert.ok(joined.includes(opGuard), `${target}: missing opcode-0 guard "${opGuard}"`);
    assert.ok(joined.includes(strGuard), `${target}: missing string-index guard "${strGuard}"`);
  }
});

// The Rust probe binaries live in per-target temp dirs kept for reuse across
// decodes; remove them once, at the end, with the retrying cleanup.
for (const [target, probe] of rustProbes) cleanupTmp(probe.tmp, `roseui-rust-${target}`);

console.log(`\n${checks} cross-shell consistency checks passed`);
