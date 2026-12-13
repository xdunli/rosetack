/**
 * 103 Early Hints from a baked document.
 *
 * The browser can only start fetching what it has already parsed. Sending the
 * document's render-blocking assets (and the LCP image) as `Link: rel=preload`
 * headers with the 103 lets it fetch them while the HTML is still arriving.
 *
 * Pure: it reads a document and returns the header values, so the same list
 * feeds the preview server, `rosetack serve`, and the production server, and a
 * test can assert it without starting a server.
 */
export function earlyHintLinks(html: string): string[] {
  const links: string[] = [];
  const add = (value: string): void => {
    if (!links.includes(value)) links.push(value);
  };
  // Scripts and stylesheets: the render-blocking pair.
  for (const m of html.matchAll(/<script[^>]+src="([^"]+)"/g)) add(`<${m[1]}>; rel=preload; as=script`);
  for (const m of html.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)) {
    const href = /href="([^"]+)"/.exec(m[0])?.[1];
    if (href) add(`<${href}>; rel=preload; as=style`);
  }
  for (const m of html.matchAll(/<link[^>]+href="([^"]+)"[^>]+rel="stylesheet"[^>]*>/g)) {
    add(`<${m[1]}>; rel=preload; as=style`);
  }
  // The LCP image: an <img> the page marked as the priority image is the one
  // the browser should fetch alongside the HTML, not after it parses the tag.
  // A same-origin path or an absolute http(s) URL (a CDN). An image preload
  // without `crossorigin` is reused by a plain <img> whatever its origin, so a
  // CDN-hosted LCP image is worth hinting; a protocol-relative or data: URL is
  // not.
  for (const m of html.matchAll(/<img[^>]*>/g)) {
    const tag = m[0];
    // A real attribute, not `data-fetchpriority` or `x-fetchpriority`: the name
    // must start at whitespace and be followed by `=`.
    if (!/(?:^|\s)fetchpriority=["']high["']/i.test(tag)) continue;
    const src = /\ssrc=["']([^"']+)["']/.exec(tag)?.[1];
    if (!src) continue;
    const usable = (src.startsWith('/') && !src.startsWith('//')) || /^https?:\/\//.test(src);
    if (!usable) continue;
    add(`<${src}>; rel=preload; as=image`);
  }
  return links;
}