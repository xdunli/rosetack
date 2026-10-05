// rosetack plugins: the default export is an array of { name, transform }, and every
// transform sees a component's RAW source …
export default [
  {
    name: 'thorn',
    transform(code) {
      return code.replaceAll('@thorn', '\u{1F339}');
    },
  },
];

// i18n (+ ): which dictionaries bake into the CLIENT bundle. The default is "all of them";
// this demo leaves ar out on purpose.
export const i18n = { preload: ['en', 'zh'] };
