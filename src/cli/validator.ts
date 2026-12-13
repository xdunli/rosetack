// The conditional-request validator a dynamic response answers with. A server-side cache
// key can name a representation perfectly and still hand the client the wrong answer …
import { createHash, timingSafeEqual } from 'node:crypto';

/** Compare a caller-supplied token header against the expected secret without
 *  leaking its length or content through timing. An empty expected token never
 *  matches (the caller treats that as "the endpoint is off"). */
export function tokenEqual(given: string | string[] | undefined, expected: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(Array.isArray(given) ? given.join(',') : (given ?? ''), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** A weak, content-derived validator for the exact bytes going on the wire. */
export function contentEtag(raw: Buffer): string {
  // The `-` prefix marks a CONTENT-derived tag (the handler's own bytes), next to the file
  // lane's `W/"size-mtime"` - the two shapes say on the wire which exit answered.
  return 'W/"-' + createHash('sha1').update(raw).digest('base64url').slice(0, 24) + '"';
}

/** The validator this response carries: the app's own if it published one,
 *  otherwise the hash of its body. Both the exit that answers the request and
 *  the cache entry that replays it must agree, or a hot replay would mint a
 *  validator the cold render never showed. */
export function responseEtag(response: { headers: Headers }, raw: Buffer): string {
  return response.headers.get('etag') ?? contentEtag(raw);
}

/** An HTTP-date for a file mtime (the Last-Modified header). */
export function lastModified(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
}

/** RFC 9110 §13.1.3: only consulted when If-None-Match is absent. */
export function ifModifiedSince(header: string | string[] | undefined | null, mtimeMs: number): boolean {
  if (!header) return false;
  const at = Date.parse(Array.isArray(header) ? header.join(',') : header);
  if (!Number.isFinite(at)) return false;
  return Math.floor(mtimeMs / 1000) <= Math.floor(at / 1000);
}

/** RFC 9110 §13.1.2: `If-None-Match` is a list, `*` matches any current
 *  representation, and the comparison is weak - the `W/` prefix is not part of
 *  the identity, so a client that echoed a strong tag still revalidates. */
export function ifNoneMatch(header: string | string[] | undefined | null, etag: string): boolean {
  if (!header) return false;
  const bare = etag.startsWith('W/') ? etag.slice(2) : etag;
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === '*') return true;
    if ((token.startsWith('W/') ? token.slice(2) : token) === bare) return true;
  }
  return false;
}
