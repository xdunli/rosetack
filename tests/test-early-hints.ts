/**
 * 103 Early Hints: what the document's Link headers name.
 *
 * Run: npx tsx tests/test-early-hints.ts
 */
import { earlyHintLinks } from '../src/cli/early-hints.ts';

let checks = 0;
function assert(cond: boolean, what: string): void {
  checks++;
  if (!cond) { console.error(`FAIL: ${what}`); process.exit(1); }
  console.log(`ok - ${what}`);
}

const doc = `<!doctype html><html><head>
<link rel="stylesheet" href="/styles.css">
<script type="module" src="/client.js"></script>
</head><body>
<img src="/hero.png" alt="hero" fetchpriority="high" width="800" height="400">
<img src="/later.png" alt="later" loading="lazy">
<img src="https://cdn.example/x.png" fetchpriority="high" alt="remote">
</body></html>`;

const links = earlyHintLinks(doc);
assert(links.includes('</client.js>; rel=preload; as=script'), 'the module script is hinted');
assert(links.includes('</styles.css>; rel=preload; as=style'), 'the stylesheet is hinted');
assert(links.includes('</hero.png>; rel=preload; as=image'), 'the priority image is hinted');
assert(!links.some((l) => l.includes('/later.png')), 'a lazy image is not hinted');
assert(links.some((l) => l.includes('https://cdn.example/x.png') && l.includes('as=image')), 'a priority CDN image is hinted (as=image, no crossorigin)');
// A protocol-relative URL is not a fetch the browser can start from a hint.
{
  const protoRel = earlyHintLinks('<img src="//cdn.example/y.png" fetchpriority="high">');
  assert(protoRel.length === 0, 'a protocol-relative image is not hinted');
}
assert(new Set(links).size === links.length, 'no link is repeated');

// An image in single quotes and with the attribute order reversed.
const alt = `<img alt='hi' fetchpriority='high' src='/a.png'><img alt='x' data-fetchpriority='high' src='/b.png'>`;
const altLinks = earlyHintLinks(alt);
assert(altLinks.includes('</a.png>; rel=preload; as=image'), 'a single-quoted priority image is hinted');
assert(!altLinks.some((l) => l.includes('/b.png')), 'a lookalike attribute is not a priority image');

// Nothing to hint: an empty document, and a document with no assets.
assert(earlyHintLinks('').length === 0, 'an empty document hints nothing');
assert(earlyHintLinks('<p>text only</p>').length === 0, 'an asset-free document hints nothing');

// A protocol-relative URL is cross-origin by definition.
assert(!earlyHintLinks('<img src="//cdn.example/x.png" fetchpriority="high">').some((l) => l.includes('cdn')),
  'a protocol-relative image is not hinted either');

console.log(`\nAll early-hints checks passed - ${checks} assertions.`);