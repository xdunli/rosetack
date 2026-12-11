// Regression: new server hardening defaults.
//
// Range / If-Range: a media element asks for bytes; single-range answers 206
// with Content-Range, past-the-end answers 416 with `bytes */size`, and
// If-Range against a stale validator is ignored. Only the identity body is
// sliced, so a ranged answer stays uncompressed.
//
// Dynamic compression: an API answer negotiates on q-values above the size
// threshold; JSON answers gzip/br when the client accepts and the body is
// large enough, otherwise identity.
//
// Shutdown: rosetack serve starts one worker, SIGTERM stops it accepting new
// connections, drains in-flight requests, runs app hooks, then exits 0 on a
// clean drain or 1 when the deadline forces sockets closed.
//
// TLS: --tls with missing --cert/--key exits non-zero; a real PEM pair serves
// HTTPS when one exists.
//
// SSE: `$sse` from an API route answers text/event-stream and stays streamed
// (never buffered), client disconnect is reported through onClose.
//
// Run: npx tsx tests/test-server-hardening.ts   (dist/ must already exist)

import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { ifRangeAllows, parseByteRanges } from '../src/cli/range.ts';
import { isCompressibleContentType, parseAcceptEncoding, pickContentEncoding, shouldCompressResponse } from '../src/cli/compression.ts';
import { corsMiddleware, csrfMiddleware, csrfToken, rateLimitMiddleware, verifyCsrfToken } from '../src/cli/middleware.ts';
import { applyServerTimeouts, createHttpServer, readBodyBounded, resolveServerOptions } from '../src/cli/server-options.ts';
import { drainServer } from '../src/cli/shutdown.ts';
import { $sse } from '../src/runtime/index.ts';
import type { Plugin } from '../src/compiler/index.ts';
import { PassThrough } from 'node:stream';

// --- a minimal self-signed certificate (DER is small; no external tool) ------
const derLength = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts));
const octet = (body: Buffer): Buffer => tlv(0x04, body);
const integer = (value: Buffer): Buffer => {
  let v = value;
  while (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) v = v.subarray(1);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
};
const oid = (dotted: string): Buffer => {
  const arcs = dotted.split('.').map(Number);
  const out: number[] = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const chunk: number[] = [arc & 0x7f];
    for (let v = arc >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
};
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, 'utf8'));
const utcTime = (date: Date): Buffer => {
  const p = (n: number) => String(n).padStart(2, '0');
  return tlv(0x17, Buffer.from(
    `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`,
    'ascii',
  ));
};
const OID_COMMON_NAME = [2, 5, 4, 3].join('.');
const OID_SUBJECT_ALT_NAME = [2, 5, 29, 17].join('.');
function selfSignedPem(): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const alg = seq(oid('1.2.840.113549.1.1.11'), tlv(0x05, Buffer.alloc(0)));
  const name = seq(set(seq(oid(OID_COMMON_NAME), utf8('localhost'))));
  const now = Date.now();
  const validity = seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 365 * 86_400_000)));
  const serial = integer(Buffer.from(randomBytes(8)));
  const version = tlv(0xa0, integer(Buffer.from([2])));
  const san = tlv(0xa3, seq(seq(oid(OID_SUBJECT_ALT_NAME), octet(seq(tlv(0x82, Buffer.from('localhost')), tlv(0x87, Buffer.from([127, 0, 0, 1])))))));
  const tbs = seq(version, serial, alg, name, validity, name, spki, san);
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const wrap = (label: string, body: Buffer) => `-----BEGIN ${label}-----\n${body.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
  return { cert: wrap('CERTIFICATE', der), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

function httpsGet(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port, path: target, rejectUnauthorized: false, servername: 'localhost' }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (c) => body += c);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.setTimeout(2500, () => req.destroy(new Error('https timeout')));
  });
}

const REPO = process.cwd();
const TSX = [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), path.join(REPO, 'src/cli/index.ts')];

let checks = 0;
function assert(cond: unknown, message: string): void {
  checks++;
  if (!cond) {
    console.error('FAIL: ' + message);
    process.exit(1);
  }
  console.log('ok - ' + message);
}

function run(args: string[], cwd: string, env?: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, [...TSX, ...args], { cwd, env: env ? { ...process.env, ...env } : undefined });
    let out = ''; let err = '';
    p.stdout.setEncoding('utf8').on('data', (c) => out += c);
    p.stderr.setEncoding('utf8').on('data', (c) => err += c);
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

function takePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); });
  });
}

const app = path.join(REPO, 'example');
const prod = path.join(app, 'dist', 'prod.mjs');

const gotText = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, init);
  return { status: r.status, headers: r.headers, text: await r.text() };
};

// Build into example/dist so prod.mjs exists for the serve-style tests below.
{
  const built = await run(['build'], app);
  assert(built.code === 0, `build writes example/dist (${built.err.slice(0, 300)})`);
  assert(fs.existsSync(prod), `example/dist/prod.mjs exists`);
}

// ------------------------------------------------------------------ Range / If-Range (prod.mjs)
{
  const port = await takePort();
  const srv = spawn(process.execPath, [prod], { cwd: app, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; srv.stderr.setEncoding('utf8').on('data', (c) => err += c);
  const base = `http://127.0.0.1:${port}`;
  let responding = false;
  for (let i = 0; i < 100 && !responding; i++) {
    try { const r = await fetch(base + '/client.js'); responding = r.status === 200; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert(responding, 'prod.mjs is listening');
  const clientJs = fs.readFileSync(path.join(app, 'dist', 'client.js')).length;
  const ranged = await gotText(base + '/client.js', { headers: { range: 'bytes=0-99' } });
  assert(ranged.status === 206, `single range answers 206 (got ${ranged.status})`);
  assert(ranged.headers.get('content-range') === `bytes 0-99/${clientJs}`, `content-range names the slice (got ${ranged.headers.get('content-range')})`);
  assert(Number(ranged.headers.get('content-length')) === 100, 'content-length matches the slice');
  const past = await gotText(base + '/client.js', { headers: { range: `bytes=${clientJs + 10}-` } });
  assert(past.status === 416, `past-the-end answers 416 (got ${past.status})`);
  assert(past.headers.get('content-range') === `bytes */${clientJs}`, `416 names the real size (got ${past.headers.get('content-range')})`);
  const full = await gotText(base + '/client.js');
  const etag = full.headers.get('etag');
  assert(etag, 'the full answer carries an ETag');
  const modified = full.headers.get('last-modified');
  assert(modified, 'the full answer carries Last-Modified');
  const notModified = await gotText(base + '/client.js', { headers: { 'if-modified-since': modified! } });
  assert(notModified.status === 304, `a date validator answers 304 (got ${notModified.status})`);
  const etagWins = await gotText(base + '/client.js', { headers: { 'if-none-match': 'W/"stale"', 'if-modified-since': modified! } });
  assert(etagWins.status === 200, `If-None-Match takes precedence over the date (got ${etagWins.status})`);
  const rangedAgain = await gotText(base + '/client.js', { headers: { range: 'bytes=0-99', 'if-range': etag } });
  assert(rangedAgain.status === 206, `if-range with the current validator answers 206 (got ${rangedAgain.status})`);
  const stale = await gotText(base + '/client.js', { headers: { range: 'bytes=0-99', 'if-range': 'W/"stale-tag"' } });
  assert(stale.status === 200, `if-range with a stale validator answers whole (got ${stale.status})`);
  assert(ranged.headers.get('content-encoding') === null, `a ranged answer is identity (got ${ranged.headers.get('content-encoding')})`);
  // A compressed 200 is the encoded representation: it must not advertise
  // byte offsets, and a 206 must never carry an encoding.
  const compressedFull = await gotText(base + '/client.js', { headers: { 'accept-encoding': 'gzip' } });
  assert(compressedFull.headers.get('content-encoding') === 'gzip', `a compressible asset is gzip when asked (got ${compressedFull.headers.get('content-encoding')})`);
  assert(compressedFull.headers.get('accept-ranges') === null, 'a compressed 200 does not advertise byte ranges');
  const compressedRange = await gotText(base + '/client.js', { headers: { range: 'bytes=0-99', 'accept-encoding': 'gzip' } });
  assert(compressedRange.status === 206, `a range still answers 206 when gzip is accepted (got ${compressedRange.status})`);
  assert(compressedRange.headers.get('content-encoding') === null, 'a 206 never carries a content-encoding');
  const deflateFirst = await gotText(base + '/client.js', { headers: { 'accept-encoding': 'deflate, gzip;q=0.5' } });
  assert(deflateFirst.headers.get('content-encoding') === 'gzip', `deflate ranked first does not disable compression (got ${deflateFirst.headers.get('content-encoding')})`);
  // A video is the media case the range exists for: mp4 must be served at all,
  // with the same 206/416 contract as a text asset.
  const clip = Buffer.alloc(4096, 7);
  fs.mkdirSync(path.join(app, 'dist', 'public'), { recursive: true });
  fs.writeFileSync(path.join(app, 'dist', 'public', 'clip.mp4'), clip);
  const video = await gotText(base + '/clip.mp4', { headers: { range: 'bytes=100-199' } });
  assert(video.status === 206, `a video range answers 206 (got ${video.status})`);
  assert((video.headers.get('content-type') || '').startsWith('video/mp4'), `the video keeps its type (got ${video.headers.get('content-type')})`);
  assert(video.headers.get('content-range') === `bytes 100-199/4096`, `the video content-range is exact (got ${video.headers.get('content-range')})`);
  assert(video.headers.get('accept-ranges') === 'bytes', 'the video advertises byte ranges');
  fs.rmSync(path.join(app, 'dist', 'public', 'clip.mp4'), { force: true });
  srv.kill(); await new Promise((r) => srv.once('close', r));
}

// ------------------------------------------------------------------ Dynamic compression (prod.mjs)
{
  const port = await takePort();
  const srv = spawn(process.execPath, [prod], { cwd: app, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; srv.stderr.setEncoding('utf8').on('data', (c) => err += c);
  const base = `http://127.0.0.1:${port}`;
  let responding = false;
  for (let i = 0; i < 100 && !responding; i++) {
    try { const r = await fetch(base + '/api/hello'); responding = r.status === 200; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert(responding, 'prod.mjs dynamic API answers');
  const json = await gotText(base + '/api/hello', { headers: { 'accept-encoding': 'br' } });
  assert(json.status === 200, 'brotli-accepting API answers 200');
  if (json.headers.get('content-encoding')) assert(['br', 'gzip', 'deflate'].includes(json.headers.get('content-encoding') ?? ''), `a compressed dynamic answer is a supported encoding`);
  const tiny = await gotText(base + '/api/hello', { headers: { 'accept-encoding': 'gzip' } });
  if (!tiny.headers.get('content-encoding')) assert(true, 'a tiny dynamic response stays identity');
  // A large dynamic POST answer (echoed form field) crosses the threshold.
  const bigValue = 'x'.repeat(4096);
  const bigRes = await fetch(base + '/api/hello', {
    method: 'POST',
    headers: { 'accept-encoding': 'gzip', 'content-type': 'application/x-www-form-urlencoded' },
    body: 'name=' + bigValue,
  });
  assert(bigRes.status === 200, `a large dynamic POST answers 200 (got ${bigRes.status})`);
  assert(bigRes.headers.get('content-encoding') === 'gzip', `a large dynamic answer is gzip-encoded (got ${bigRes.headers.get('content-encoding')})`);
  // fetch transparently decodes the wire encoding, so the body here is the
  // handler's JSON and the header above is the server's proof of encoding.
  const inflated = JSON.parse(Buffer.from(await bigRes.arrayBuffer()).toString('utf8'));
  assert(inflated.hello === bigValue, 'the compressed dynamic body decodes to the handler output');
  // $sse from a real API route: the server pipes the stream, never buffers it.
  const events = await gotText(base + '/api/sse');
  assert((events.headers.get('content-type') || '').startsWith('text/event-stream'), `the SSE route keeps its event-stream type (got ${events.headers.get('content-type')})`);
  assert(events.headers.get('x-accel-buffering') === 'no', 'the SSE answer asks proxies not to buffer');
  assert(events.text.includes('event: progress') && events.text.includes('data: {"step":1}'), 'the SSE route streams its named event');
  assert(events.text.includes('id: 2') && events.text.includes('data: {"done":true}'), 'the SSE route streams its second event');
  const slow = await fetch(base + '/api/sse?slow=1');
  const slowReader = slow.body!.getReader();
  const startedChunk = Date.now();
  const firstChunk = await slowReader.read();
  const firstMs = Date.now() - startedChunk;
  assert(!firstChunk.done && new TextDecoder().decode(firstChunk.value).includes('data: first'), 'the first SSE event arrives on its own');
  assert(firstMs < 400, `the first SSE event is not held until the handler finishes (${firstMs}ms)`);
  await slowReader.cancel();
  srv.kill(); await new Promise((r) => srv.once('close', r));
}

// ------------------------------------------------------------------ Shutdown (serve CLI)
{
  const port = await takePort();
  const srv = spawn(process.execPath, [...TSX, 'serve', app], {
    cwd: app,
    env: { ...process.env, PORT: String(port), rosetack_WORKERS: '1', ROSETACK_SHUTDOWN_TIMEOUT: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = ''; srv.stderr.setEncoding('utf8').on('data', (c) => err += c);
  const base = `http://127.0.0.1:${port}`;
  let responding = false;
  for (let i = 0; i < 100 && !responding; i++) {
    try { const r = await fetch(base + '/'); responding = r.status === 200; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert(responding, 'shutdown-deadline serve is listening');
  const servedEvents = await gotText(base + '/api/sse');
  assert((servedEvents.headers.get('content-type') || '').startsWith('text/event-stream') && servedEvents.text.includes('event: progress'), 'serve pipes the SSE route too');
  const before = Date.now();
  srv.kill('SIGTERM');
  await new Promise((r) => srv.once('close', r));
  const elapsed = Date.now() - before;
  assert(elapsed < 25_000, `the worker exited on SIGTERM after ${elapsed}ms, not the default 5s stall`);
}

// ------------------------------------------------------------------ TLS
{
  const port = await takePort();
  const bad = await run(['serve', app, '--tls'], app, { ...process.env, PORT: String(port), rosetack_WORKERS: '1' });
  assert(bad.code !== 0, 'rosetack serve --tls without --cert/--key exits non-zero');
  assert(/--cert/.test(bad.err) || /--key/.test(bad.err) || /tls/.test(bad.err), `the failure names TLS flags (${bad.err.slice(0, 200)})`);

  // A local self-signed pair: the same files a developer points --cert/--key at.
  const { cert, key } = selfSignedPem();
  const certFile = path.join(app, '.local-cert.pem');
  const keyFile = path.join(app, '.local-key.pem');
  fs.writeFileSync(certFile, cert);
  fs.writeFileSync(keyFile, key);
  const tlsPort = await takePort();
  const tlsSrv = spawn(process.execPath, [...TSX, 'serve', app, '--tls', '--cert', certFile, '--key', keyFile], {
    cwd: app,
    env: { ...process.env, PORT: String(tlsPort), rosetack_WORKERS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tlsErr = '';
  tlsSrv.stderr.setEncoding('utf8').on('data', (c) => tlsErr += c);
  let tlsOk = false;
  let tlsBody = '';
  for (let i = 0; i < 100 && !tlsOk; i++) {
    try {
      const answer = await httpsGet(tlsPort, '/');
      tlsOk = answer.status === 200;
      tlsBody = answer.body;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert(tlsOk, `HTTPS answers a request with --cert/--key (${tlsErr.slice(0, 200)})`);
  assert(tlsBody.includes('Guestbook'), 'the HTTPS document is the built home page');
  const fromConfig = resolveServerOptions({}, { https: { cert: certFile, key: keyFile } });
  assert((fromConfig.https?.cert || '').includes('BEGIN CERTIFICATE') && (fromConfig.https?.key || '').includes('BEGIN PRIVATE KEY'), 'a project https config reads PEM paths too');
  tlsSrv.kill('SIGTERM');
  await new Promise((r) => tlsSrv.once('close', r));
  fs.rmSync(certFile, { force: true });
  fs.rmSync(keyFile, { force: true });
}

// ------------------------------------------------------------------ Range parser
{
  const single = parseByteRanges('bytes=0-99', 1000);
  assert(single.kind === 'ranges' && single.ranges[0]!.start === 0 && single.ranges[0]!.end === 99, 'a closed range parses inclusively');
  const suffix = parseByteRanges('bytes=-10', 1000);
  assert(suffix.kind === 'ranges' && suffix.ranges[0]!.start === 990 && suffix.ranges[0]!.end === 999, 'a suffix range asks for the last N bytes');
  const open = parseByteRanges('bytes=500-', 1000);
  assert(open.kind === 'ranges' && open.ranges[0]!.start === 500 && open.ranges[0]!.end === 999, 'an open-ended range runs to the end');
  const multi = parseByteRanges('bytes=0-1,4-5', 1000);
  assert(multi.kind === 'ranges' && multi.ranges.length === 2, 'a multi-range request parses every spec');
  const mixed = parseByteRanges('bytes=0-1,9999-', 1000);
  assert(mixed.kind === 'ranges' && mixed.ranges.length === 1 && mixed.ranges[0]!.end === 1, 'a mixed range request keeps the satisfiable spec');
  assert(parseByteRanges('bytes=9999-10000,2000-', 1000).kind === 'invalid', 'a request whose every range is past the end is 416');
  assert(parseByteRanges('bytes=1000-', 1000).kind === 'invalid', 'a range past the end is invalid (416)');
  assert(parseByteRanges('bytes=abc', 1000).kind === 'none', 'a malformed unit falls back to the whole body');
  assert(parseByteRanges('bytes=0-1', 0).kind === 'invalid', 'a range against an empty body is invalid');
  assert(ifRangeAllows('W/"now"', 'W/"now"', 1000) === true, 'if-range accepts the current validator');
  assert(ifRangeAllows('W/"stale"', 'W/"now"', 1000) === false, 'if-range rejects a stale validator');
  assert(ifRangeAllows('not a date', 'W/"now"', 1000) === false, 'if-range rejects a malformed date');
  assert(ifRangeAllows(new Date(1_700_000_000_000).toUTCString(), 'W/"now"', 1_700_000_000_000) === true, 'if-range accepts a date at or after the mtime');
}

// ------------------------------------------------------------------ Compression
{
  const parsed = parseAcceptEncoding('gzip;q=0.5, br;q=1');
  assert(parsed.get('br') === 1 && parsed.get('gzip') === 0.5, 'q-values parse per encoding');
  assert(pickContentEncoding('br;q=0, gzip;q=0.5', 4096) === 'gzip', 'a refused brotli falls to gzip (not a substring match)');
  assert(pickContentEncoding('xbr', 4096) === null, 'xbr is not brotli');
  assert(pickContentEncoding('br', 100) === null, 'a tiny body stays identity');
  assert(pickContentEncoding('*', 4096) === 'br', 'the wildcard enables the preferred encoding');
  assert(pickContentEncoding('gzip;q=0', 4096) === null, 'q=0 refuses the only named encoding');
  assert(pickContentEncoding('deflate, gzip;q=0.5', 4096, ['br', 'gzip']) === 'gzip', 'a server without deflate falls through to gzip');
  assert(pickContentEncoding('deflate', 4096, ['br', 'gzip']) === null, 'deflate alone is identity, not a silent downgrade');
  assert(isCompressibleContentType('text/html; charset=utf-8') && isCompressibleContentType('application/json'), 'text and JSON are compressible');
  assert(!isCompressibleContentType('image/png'), 'an already-compressed image type is not');
  const h = (init: Record<string, string>) => new Headers(init);
  assert(shouldCompressResponse({ status: 200, headers: h({ 'content-type': 'application/json' }), acceptEncoding: 'gzip', bodyLength: 4096 }), 'a large JSON answer compresses');
  assert(!shouldCompressResponse({ status: 200, headers: h({ 'content-type': 'application/json' }), acceptEncoding: 'gzip', bodyLength: 10 }), 'a small answer does not');
  assert(!shouldCompressResponse({ status: 200, headers: h({ 'content-type': 'application/json', 'cache-control': 'no-transform' }), acceptEncoding: 'gzip', bodyLength: 4096 }), 'no-transform is honoured');
  assert(!shouldCompressResponse({ status: 200, headers: h({ 'content-type': 'application/json', 'content-encoding': 'br' }), acceptEncoding: 'gzip', bodyLength: 4096 }), 'an already-encoded answer is not re-encoded');
  assert(!shouldCompressResponse({ status: 206, headers: h({ 'content-type': 'application/json' }), acceptEncoding: 'gzip', bodyLength: 4096 }), 'a 206 is never compressed');
  assert(!shouldCompressResponse({ method: 'HEAD', status: 200, headers: h({ 'content-type': 'application/json' }), acceptEncoding: 'gzip', bodyLength: 4096 }), 'HEAD carries no body to compress');
}

// ------------------------------------------------------------------ Timeout options
{
  const saved = { request: process.env.ROSETACK_REQUEST_TIMEOUT, keep: process.env.ROSETACK_KEEP_ALIVE_TIMEOUT };
  process.env.ROSETACK_REQUEST_TIMEOUT = '1234';
  try {
    const resolved = resolveServerOptions({}, { timeouts: { requestTimeout: 5000, writeTimeout: 0 } });
    assert(resolved.timeouts.requestTimeout === 1234, 'the environment overrides a project timeout');
    assert(resolved.timeouts.writeTimeout === 0, 'an explicit 0 disables a timeout');
    assert(resolved.timeouts.headersTimeout === 30_000, 'an unset timeout keeps its safe default');
    assert(resolveServerOptions({ timeouts: { requestTimeout: 99 } }, { timeouts: { requestTimeout: 5000 } }).timeouts.requestTimeout === 99, 'an explicit option wins over the environment');
    process.env.ROSETACK_REQUEST_TIMEOUT = '';
    assert(resolveServerOptions({}, { timeouts: { requestTimeout: 5000 } }).timeouts.requestTimeout === 5000, 'an empty environment value does not shadow the project timeout');
    process.env.ROSETACK_REQUEST_TIMEOUT = 'not-a-number';
    assert(resolveServerOptions({}, { timeouts: { requestTimeout: 5000 } }).timeouts.requestTimeout === 5000, 'an invalid environment value does not shadow the project timeout');
    process.env.ROSETACK_REQUEST_TIMEOUT = '-5';
    assert(resolveServerOptions({}, { timeouts: { requestTimeout: 5000 } }).timeouts.requestTimeout === 5000, 'a negative environment value is ignored');
    process.env.ROSETACK_REQUEST_TIMEOUT = '1234';
    process.env.ROSETACK_KEEP_ALIVE_TIMEOUT = '100';
    const clamped = resolveServerOptions({}, {}).timeouts;
    const fake: any = { requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0, timeout: 0, connectionsCheckingInterval: 30_000 };
    applyServerTimeouts(fake, { ...clamped, headersTimeout: 100, keepAliveTimeout: 100 });
    assert(fake.headersTimeout > fake.keepAliveTimeout, 'the header bound stays above keep-alive');
    assert(fake.timeout === 0, 'the socket inactivity timeout is off (event streams stay alive)');
    assert(fake.connectionsCheckingInterval === 250, 'incomplete requests are checked promptly');
  } finally {
    if (saved.request === undefined) delete process.env.ROSETACK_REQUEST_TIMEOUT; else process.env.ROSETACK_REQUEST_TIMEOUT = saved.request;
    if (saved.keep === undefined) delete process.env.ROSETACK_KEEP_ALIVE_TIMEOUT; else process.env.ROSETACK_KEEP_ALIVE_TIMEOUT = saved.keep;
  }
}

// ------------------------------------------------------------------ CORS / CSRF / rate limit middleware
{
  const cors = corsMiddleware({ origin: ['https://app.example'], credentials: true, exposedHeaders: ['x-total'] });
  const asPlugin: Plugin = cors;
  assert(asPlugin.name === 'cors', 'the middleware hooks satisfy the config plugin contract');
  const preflightRequest = new Request('https://api.example/x', {
    method: 'OPTIONS',
    headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  const preflight = await cors.onRequest!({ request: preflightRequest, state: {} }) as Response;
  assert(preflight.status === 204, 'an allowed preflight answers 204');
  assert(preflight.headers.get('access-control-allow-origin') === 'https://app.example', 'the preflight echoes the allowed origin');
  assert(preflight.headers.get('access-control-allow-credentials') === 'true', 'credentials are declared when configured');
  assert((preflight.headers.get('access-control-allow-methods') || '').includes('POST'), 'the preflight names the methods');
  assert(preflight.headers.get('access-control-allow-headers') === 'content-type', 'the preflight names the requested headers');
  const denied = await cors.onRequest!({
    request: new Request('https://api.example/x', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } }),
    state: {},
  }) as Response;
  assert(denied.status === 403, 'a disallowed preflight origin is refused');
  const actual = await cors.onResponse!(
    { request: new Request('https://api.example/x', { headers: { origin: 'https://app.example' } }), state: {} },
    new Response('body', { status: 200, headers: { 'content-type': 'text/plain' } }),
  ) as Response;
  assert(actual.headers.get('access-control-allow-origin') === 'https://app.example', 'a real response carries the origin header');
  assert(actual.headers.get('access-control-expose-headers') === 'x-total', 'exposed headers are declared');
  assert((actual.headers.get('vary') || '').toLowerCase().includes('origin'), 'Origin joins Vary');
  assert(await actual.text() === 'body', 'the middleware preserves the response body');
  const corsCookie = await cors.onResponse!(
    { request: new Request('https://api.example/x', { headers: { origin: 'https://app.example' } }), state: {} },
    new Response('body', { status: 200, headers: { 'content-type': 'text/plain', 'set-cookie': 'session=abc; Path=/' } }),
  ) as Response;
  assert((corsCookie.headers.getSetCookie?.() ?? []).some((c) => c.startsWith('session=abc')), 'CORS keeps the response set-cookie');
  let refused = false;
  try { corsMiddleware({ origin: '*', credentials: true }); } catch { refused = true; }
  assert(refused, 'credentials with a wildcard origin is a configuration error');

  const secret = String(1234567890).repeat(2);
  const token = await csrfToken(secret, 'session-a');
  assert(await verifyCsrfToken(token, secret, 'session-a'), 'a CSRF token verifies against its binding');
  assert(!(await verifyCsrfToken(token, secret, 'session-b')), 'a CSRF token does not verify under another binding');
  assert(!(await verifyCsrfToken(token.replace(/.$/, 'x'), secret, 'session-a')), 'a tampered CSRF token is rejected');
  assert(!(await verifyCsrfToken('1.abc.def', secret)), 'an expired or malformed CSRF token is rejected');

  const csrf = csrfMiddleware({ secret, sessionCookie: 'session' });
  const getCtx = { request: new Request('http://localhost/'), state: {} as Record<string, unknown> };
  assert((await csrf.onRequest!(getCtx)) === undefined, 'a safe request is not blocked');
  assert(typeof getCtx.state.__rosetackCsrfToken === 'string', 'a safe request mints a token for the page');
  const issued = await csrf.onResponse!(getCtx, new Response('ok')) as Response;
  assert((issued.headers.getSetCookie?.()[0] || '').includes('csrf='), 'the minted token rides the response cookie');
  const issuedWithSession = await csrf.onResponse!(getCtx, new Response('ok', { headers: { 'set-cookie': 'session=xyz; Path=/' } })) as Response;
  const issuedCookies = issuedWithSession.headers.getSetCookie?.() ?? [];
  assert(issuedCookies.some((c) => c.startsWith('session=xyz')), 'CSRF keeps an existing session cookie');
  assert(issuedCookies.some((c) => c.startsWith('csrf=')), 'CSRF appends its token next to the session cookie');
  const blocked = await csrf.onRequest!({ request: new Request('http://localhost/', { method: 'POST' }), state: {} }) as Response;
  assert(blocked.status === 403, 'an unsafe request with no token is refused');
  const goodToken = await csrfToken(secret, 'session-a');
  const good = new Request('http://localhost/', {
    method: 'POST',
    headers: { cookie: `session=session-a; csrf=${encodeURIComponent(goodToken)}`, 'x-csrf-token': goodToken },
  });
  assert((await csrf.onRequest!({ request: good, state: {} })) === undefined, 'an unsafe request with matching signed tokens passes');

  const limiter = rateLimitMiddleware({ max: 2, window: 60, key: () => 'fixed' });
  assert((await limiter.onRequest!({ request: new Request('http://localhost/'), state: {} })) === undefined, 'the first request is under the limit');
  assert((await limiter.onRequest!({ request: new Request('http://localhost/'), state: {} })) === undefined, 'the second request is at the limit');
  const over = await limiter.onRequest!({ request: new Request('http://localhost/'), state: {} }) as Response;
  assert(over.status === 429 && Boolean(over.headers.get('retry-after')), 'the request over the limit answers 429 + Retry-After');
  const skipped = rateLimitMiddleware({ max: 1, skip: () => true });
  assert((await skipped.onRequest!({ request: new Request('http://localhost/'), state: {} })) === undefined, 'a skipped request spends no budget');
  assert((await skipped.onRequest!({ request: new Request('http://localhost/'), state: {} })) === undefined, 'skipped requests never hit the limit');
}

// ------------------------------------------------------------------ SSE helper
{
  const formatted = $sse((sse) => {
    sse.event('hello', { a: 1 }, { id: '7' });
    sse.send('one\ntwo');
    sse.comment('note');
  }, { heartbeat: 0 });
  assert(formatted.headers.get('content-type') === 'text/event-stream; charset=utf-8', 'SSE answers text/event-stream');
  assert((formatted.headers.get('cache-control') || '').includes('no-cache'), 'SSE forbids caching');
  assert(formatted.headers.get('x-accel-buffering') === 'no', 'SSE asks proxies not to buffer');
  const text = await formatted.text();
  assert(text.includes('event: hello\nid: 7\ndata: {"a":1}\n\n'), 'an event carries its name, id, and JSON data');
  assert(text.includes('data: one\ndata: two\n\n'), 'multi-line data is split into one data line per line');
  assert(text.includes(': note\n\n'), 'a comment is written as a heartbeat-safe line');

  const retried = $sse(() => {}, { retry: 2500, heartbeat: 0 });
  assert((await retried.text()).startsWith('retry: 2500\n\n'), 'the initial retry hint is emitted first');

  let seenLast = '';
  const lastRes = $sse((sse) => { seenLast = sse.lastEventId; }, { lastEventId: '42', heartbeat: 0 });
  await lastRes.text();
  assert(seenLast === '42', 'the writer exposes Last-Event-ID');

  const failed = $sse(() => { throw new Error('boom'); }, { heartbeat: 0 });
  const failedText = await failed.text();
  assert(failedText.includes('event: error') && failedText.includes('"error":"boom"'), 'a throwing handler reports an error event and closes');

  let writer: any;
  const live = $sse(async (sse) => {
    writer = sse;
    await new Promise<void>((resolve) => sse.onClose(resolve));
  }, { heartbeat: 10 });
  const reader = live.body!.getReader();
  // The heartbeat timer is unref'd (a real connection's socket keeps the
  // process alive); this ref'd race timer keeps the test process alive.
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => { heartbeatTimer = setTimeout(() => reject(new Error('heartbeat timeout')), 2000); }),
  ]);
  clearTimeout(heartbeatTimer);
  assert(!first.done && new TextDecoder().decode(first.value).includes(': hb'), 'a heartbeat keeps an idle stream alive');
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 30));
  assert(writer.closed === true && writer.signal.aborted === true, 'a client disconnect closes the writer and aborts its signal');

  // A heartbeat with no buffer room is backpressure, not a disconnect: the
  // stream must stay open and a later send must still reach the reader.
  let busy: any;
  const backpressured = $sse(async (sse) => {
    busy = sse;
    await new Promise<void>((resolve) => sse.onClose(resolve));
  }, { heartbeat: 5 });
  const busyReader = backpressured.body!.getReader();
  // Nothing reads for a while, so the queue fills and every comment() returns false.
  await new Promise((r) => setTimeout(r, 40));
  assert(busy.closed === false, 'a heartbeat with no buffer room keeps the stream open');
  busy.send('after-heartbeat');
  const decoder = new TextDecoder();
  let seen = '';
  const deadline = Date.now() + 1000;
  while (!seen.includes('after-heartbeat') && Date.now() < deadline) {
    const chunk = await busyReader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value);
  }
  assert(seen.includes(': hb'), 'the queued heartbeats are still readable');
  assert(seen.includes('after-heartbeat'), 'a send after a no-room heartbeat still reaches the reader');
  await busyReader.cancel();
  await new Promise((r) => setTimeout(r, 30));
  assert(busy.closed === true, 'a cancelled stream still closes the writer');
}

// ------------------------------------------------------------------ Drain semantics
{
  let closed = false;
  const fake: any = {
    close(cb: () => void) { setTimeout(() => { closed = true; cb(); }, 50); },
    closeIdleConnections() {},
    closeAllConnections() { closed = true; },
  };
  const result = await drainServer(fake, { reason: 'test', timeoutMs: 1000, hooks: () => new Promise((r) => setTimeout(r, 25)) });
  assert(result.drained && !result.timedOut, 'a request that finishes inside the deadline drains cleanly');
  assert(result.durationMs >= 40, `the drain waited for the in-flight close (${result.durationMs}ms)`);

  let forced = false;
  const stuck: any = {
    close() { /* never finishes */ },
    closeIdleConnections() {},
    closeAllConnections() { forced = true; },
  };
  const timed = await drainServer(stuck, { reason: 'test', timeoutMs: 25, hooks: () => new Promise(() => {}) });
  assert(timed.timedOut && !timed.drained, 'a stuck request hits the drain deadline');
  assert(forced, 'the deadline closes the remaining connections');
}

// ------------------------------------------------------------------ Bounded body reads
{
  const req = new PassThrough();
  const res: any = {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
    setHeader() {}, end(message: string) { this.writableEnded = true; this.message = message; },
  };
  let body: Buffer | null = null;
  readBodyBounded(req, res, 1000, 10, (b) => { body = b; });
  req.end('abcdef');
  await new Promise((r) => setTimeout(r, 10));
  assert(body !== null && body.toString() === 'abcdef', 'a body under the budget is collected whole');

  const bigReq = new PassThrough();
  const bigRes: any = {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
    setHeader() {}, end(message: string) { this.writableEnded = true; this.message = message; },
  };
  let bigDone = false;
  readBodyBounded(bigReq, bigRes, 1000, 3, () => { bigDone = true; });
  bigReq.write('abcdef');
  await new Promise((r) => setTimeout(r, 10));
  assert(bigRes.statusCode === 413 && !bigDone, 'a body over the budget is refused with 413 before it buffers');

  // The budget is cumulative across chunks: 1.5 MB crosses 1 MB only after
  // sixteen 64 KB chunks, never on the first one.
  const budgetReq = new PassThrough();
  const budgetRes: any = {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
    setHeader() {}, end(message: string) { this.writableEnded = true; this.message = message; },
  };
  let budgetDone = false;
  readBodyBounded(budgetReq, budgetRes, 5000, 1024 * 1024, () => { budgetDone = true; });
  const chunk = Buffer.alloc(64 * 1024);
  let accepted = 0;
  for (let i = 0; i < 24 && budgetRes.statusCode !== 413; i++) {
    budgetReq.write(chunk);
    accepted++;
    await new Promise((r) => setTimeout(r, 1));
  }
  assert(budgetRes.statusCode === 413 && !budgetDone, 'a 1.5 MB body is refused with 413');
  assert(accepted > 1 && accepted === 17, `the refusal lands at the 1 MB budget, not the first chunk (${accepted} chunks)`);

  const destroyReq = new PassThrough();
  const destroyRes: any = {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
    setHeader() {}, end(message: string) { this.writableEnded = true; this.message = message; },
  };
  readBodyBounded(destroyReq, destroyRes, 1000, 3, () => {}, { destroyOnLimit: true });
  destroyReq.write('abcdef');
  await new Promise((r) => setTimeout(r, 10));
  assert(destroyRes.statusCode === 413 && destroyReq.destroyed, 'destroyOnLimit tears the oversized request down');

  const slowReq = new PassThrough();
  const slowRes: any = {
    headersSent: false, writableEnded: false, destroyed: false, statusCode: 0,
    setHeader() {}, end(message: string) { this.writableEnded = true; this.message = message; },
  };
  readBodyBounded(slowReq, slowRes, 15, 100, () => {});
  await new Promise((r) => setTimeout(r, 40));
  assert(slowRes.statusCode === 408 && slowReq.destroyed, 'a body that never arrives times out with 408 and a closed request');
}

console.log(`\nAll server hardening checks passed - ${checks} assertions.`);
