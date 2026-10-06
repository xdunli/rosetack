// rosetack plugins: the default export is an array of { name, transform }, and every
// transform sees a component's RAW source …
export default [
  {
    name: 'thorn',
    transform(code) {
      return code.replaceAll('@thorn', '\u{1F339}');
    },
  },
  {
    name: 'document-marker',
    async onResponse(ctx, res) {
      // P0-3: the document's content-type travels WITH the Response, so a
      // hook never has to guess what it is looking at.
      const type = res.headers.get('content-type') || '';
      if (!type.includes('text/html')) return;
      // P0-2: a STREAMED response hands the hook a bodyless Response - the body is produced
      // after this point and cannot be replaced …
      if (!res.body) return;
      const html = await res.text();
      return new Response(html.replace('<html', '<html data-hooked="1"'), {
        status: res.status,
        headers: res.headers,
      });
    },
  },
];

// i18n (+ ): which dictionaries bake into the CLIENT bundle. The default is "all of them";
// this demo leaves ar out on purpose.
export const i18n = { preload: ['en', 'zh'] };
