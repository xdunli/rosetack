// The conditional-request validator a dynamic response answers with. A server-side cache
// key can name a representation perfectly and still hand the client the wrong answer …
import { createHash } from 'node:crypto';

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
