# Images

RoseTack optimizes images in the **web build**: responsive variants, content-hashed
file names, a manifest, and compile-time `<img>` rewriting. It stays
zero-dependency - Node's `zlib` is enough to resize PNG losslessly, and WebP/AVIF
are emitted only when a real encoder is available. Other targets (the native,
mini-program and store exporters) keep the original images untouched.

## Configuration

In `rosetack.config.js`:

```js
export const images = {
  widths: [320, 640, 960, 1280, 1920], // only widths <= the source are generated
  formats: ['avif', 'webp'],           // tried in order; falls back to the source format
  quality: 82,                         // encoder quality (1..100)
  inlineMax: 8192,                     // bytes below which an image is inlined as data:
  enabled: true,                       // false: no variants, no rewriting
  cdn: '',                             // origin prefix for src/srcset, e.g. 'https://cdn.example.com'
};

export default [];
```

`images: false` (or `{ enabled: false }`) turns the whole pipeline off. Without a
`formats` entry the variants stay in the source format.

With `cdn` set, every `src` and `srcset` entry points at that origin
(`https://cdn.example.com/hero.w640.<hash>.webp`) while the variants still land
under `dist/` - the CDN pulls them from the deploy. A trailing slash on the
origin is ignored.

## Build output

Every bitmap in `public/` (`png`, `jpg`/`jpeg`, `webp`, `avif`, `gif`) is hashed
and, for each configured width not larger than the source, a variant is written
next to it:

```text
dist/public/hero.w320.5480ef4b1ca3.png
dist/public/hero.w640.e7d6776efff8.png
dist/public/hero.w960.9c4365dbd471.png
dist/public/hero.png                  # the original is always kept
dist/images.json                      # the manifest
```

The manifest records what was emitted:

```json
[
  {
    "src": "/hero.png",
    "url": "/hero.w640.e7d6776efff8.png",
    "width": 640,
    "height": 320,
    "ext": ".png",
    "size": 346381,
    "hash": "e7d6776efff8"
  }
]
```

The hash is a content hash of the variant bytes (12 hex characters), so a
variant URL can be cached immutably. Rebuilds reuse the cache in
`.rosetack-build/images-cache.json`; stale variants are pruned.

## Formats and degradation

- **PNG** is decoded and re-encoded losslessly with `zlib`, so PNG variants are
  produced with no external codec.
- **WebP / AVIF** need a real encoder. If the project has
  [`sharp`](https://sharp.pixelplumbing.com/) installed, it is detected
  automatically (it is never a dependency of RoseTack); otherwise the source
  format is kept and a one-time warning says why.
- **JPEG / GIF / WebP / AVIF sources** without an encoder cannot be resized
  without native code. The original file is kept and the build explains it. Put
  a PNG source in `public/` if you need resized variants without an encoder.
- An animated GIF is never re-encoded.

There are no native dependencies and no new required packages.

## Compile-time `<img>` rewriting

When `src` points at a bitmap in `public/`, the compiler adds:

- `srcset` from the manifest, ascending by width, ending at the intrinsic width
  (the original URL);
- `sizes` (unless the author set one): `(max-width: <width>px) 100vw, <width>px`,
  where `<width>` is the authored `width` or the intrinsic width;
- `width` and `height` when missing (aspect ratio preserved), so the image cannot
  shift the layout;
- `loading="lazy"` and `decoding="async"` - except for the first image of a page
  (the above-the-fold heuristic) and for `priority` images;
- `fetchpriority="high"` on above-the-fold/`priority` images. An authored
  `fetchpriority` is always respected.

An author-set `srcset` or `sizes` always wins. Remote URLs, data URIs and images
that are not in `public/` are left alone (they still get the lazy defaults).
Images small enough to inline (`inlineMax`) are emitted as data URIs, so they do
not need a `srcset`.

### Explicit API: `<Img>`

`<Img>` is the explicit element. It lowers to `<img>` and uses the same pipeline:

```rose
<Img src="/hero.png" width="300" height="150" alt="Hero" priority />
```

`priority` is consumed at compile time (it becomes `loading="eager"` +
`fetchpriority="high"`). Without an imported component named `Img`, the tag is
reserved for this built-in. With the pipeline disabled it still renders a plain
`<img>`.

## Web target only

The pipeline runs in the web build (`buildProject` / `rosetack build`). Native
and mini-program exporters parse the same `.rose` templates through their own IR
and keep the original `<img>` attributes and image bytes. WebView shells that
stage a web build get the optimized site like any other web build.

## Testing

`npm run test:images` covers variant generation (only widths <= the source),
manifest shape, hash stability, stale cleanup, WebP fallback and an injected
encoder, `srcset` ordering, `sizes`, lazy/priority/fetchpriority, `<Img>`,
non-web targets staying unchanged, and the kill switch.

## How large the page shows the image: `layout`

`srcset` lists the variants; `sizes` tells the browser which one to fetch for
the current viewport. The default assumes the image spans the content column.
A card grid shows a 1200px source at a third of the row, and the default made
the browser fetch the biggest variant for every card. The `layout` attribute
declares how the image is displayed:

```html
<img src="/hero.png" layout="half">      <!-- two per row -->
<img src="/hero.png" layout="third">     <!-- three per row -->
<img src="/hero.png" layout="fixed:240"> <!-- exactly 240 CSS px -->
<img src="/hero.png" layout="full">      <!-- the content column (default) -->
```

`layout` is a build-time hint: it is consumed and never reaches the HTML, and an
author-set `sizes` always wins over it.
