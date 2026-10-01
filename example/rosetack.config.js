// rosetack plugins (innovation #30): the default export is an array of { name, transform },
// and every transform sees a component's RAW source …
export default [
  {
    name: 'thorn',
    transform(code) {
      return code.replaceAll('@thorn', '\u{1F339}');
    },
  },
];
