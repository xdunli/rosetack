/**
 * Accept-Encoding negotiation shared by the Node servers. q-values are parsed
 * once, so `br;q=0`, `xbr`, and `gzip;q=0.1` cannot pick the wrong encoding.
 * The size threshold lives with the negotiation so a tiny response is never
 * compressed anywhere.
 */

export type ContentEncoding = 'br' | 'gzip' | 'deflate';

export const COMPRESSION_MIN_BYTES = 1024;

const PREFERENCE: ContentEncoding[] = ['br', 'gzip', 'deflate'];

/** Parse an Accept-Encoding field into encoding -> q (0 means unacceptable). */
export function parseAcceptEncoding(header: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of String(header || '').split(',')) {
    const token = part.trim();
    if (!token) continue;
    const semi = token.indexOf(';');
    const name = (semi < 0 ? token : token.slice(0, semi)).trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    if (semi >= 0) {
      const m = /(?:^|;)\s*q\s*=\s*([0-9.]+)\s*(?:;|$)/i.exec(token.slice(semi));
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) q = Math.max(0, Math.min(1, n));
      }
    }
    out.set(name, Math.min(out.get(name) ?? 1, q));
  }
  return out;
}

/**
 * Choose the best encoding this server can produce, honouring q-values and
 * the wildcard. `size` participates in the threshold: pass Infinity to
 * negotiate without one. `supported` is what the caller can actually encode;
 * an encoding outside it never wins just because the client ranked it first.
 */
export function pickContentEncoding(
  acceptEncoding: string,
  size = Number.POSITIVE_INFINITY,
  supported: readonly ContentEncoding[] = PREFERENCE,
): ContentEncoding | null {
  if (size < COMPRESSION_MIN_BYTES) return null;
  const parsed = parseAcceptEncoding(acceptEncoding);
  if (parsed.size === 0) return null;
  const quality = (enc: string): number => {
    if (parsed.has(enc)) return parsed.get(enc)!;
    if (parsed.has('*')) return parsed.get('*')!;
    return 0;
  };
  let best: ContentEncoding | null = null;
  let bestQ = 0;
  for (const enc of supported) {
    const q = quality(enc);
    if (q > bestQ) { best = enc; bestQ = q; }
  }
  if (best && bestQ > 0) return best;
  return null;
}

/** True when the client explicitly refused identity and nothing else fits. */
export function wantsNotAcceptable(acceptEncoding: string): boolean {
  const parsed = parseAcceptEncoding(acceptEncoding);
  const identity = parsed.has('identity') ? parsed.get('identity')! : parsed.has('*') ? parsed.get('*')! : 1;
  return identity === 0 && PREFERENCE.every((enc) => (parsed.get(enc) ?? parsed.get('*') ?? 0) === 0);
}

/** Content types worth compressing (text and structured data only). */
export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  const type = String(contentType || '').split(';')[0]!.trim().toLowerCase();
  if (!type) return false;
  if (type.startsWith('text/')) return true;
  return (
    type === 'application/json' ||
    type === 'application/javascript' ||
    type === 'application/xml' ||
    type === 'application/xhtml+xml' ||
    type === 'application/manifest+json' ||
    type === 'application/wasm' ||
    type === 'image/svg+xml'
  );
}

export interface CompressDecisionInput {
  method?: string;
  status: number;
  headers: { get(name: string): string | null };
  acceptEncoding: string;
  bodyLength: number;
}

/**
 * One predicate for every dynamic exit: method, status, an existing encoding,
 * an explicit no-transform, ranges, event streams, type, and size.
 */
export function shouldCompressResponse(input: CompressDecisionInput): boolean {
  if ((input.method ?? 'GET').toUpperCase() === 'HEAD') return false;
  if (input.status < 200 || input.status === 204 || input.status === 206 || input.status === 304 || input.status === 416) return false;
  const h = input.headers;
  if (h.get('content-encoding')) return false;
  if (h.get('content-range')) return false;
  const cacheControl = (h.get('cache-control') || '').toLowerCase();
  if (/(?:^|,)\s*no-transform\s*(?:,|$)/.test(cacheControl)) return false;
  const type = h.get('content-type');
  if (!isCompressibleContentType(type)) return false;
  const declared = Number(h.get('content-length') || NaN);
  const length = Number.isFinite(declared) && declared >= 0 ? Math.min(declared, input.bodyLength) : input.bodyLength;
  if (length < COMPRESSION_MIN_BYTES) return false;
  return pickContentEncoding(input.acceptEncoding, length) !== null;
}
