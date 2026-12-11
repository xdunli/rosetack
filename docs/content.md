# Content collections

Markdown files under `src/content/<collection>/` are scanned at build time and
inlined into the server bundle. A page reads them through the global bridge
(`src/cli/content.ts`), with zero imports:

```rose
<script>
  const posts = globalThis.__rosetackContent.list('posts');
  const post = globalThis.__rosetackContent.get('posts', 'hello');
</script>

<ul>{#each posts as p}<li><a href="/blog/{p.slug}">{p.title}</a></li>{/each}</ul>
<div>{@html post.html}</div>
```

| Call | Returns |
|------|---------|
| `__rosetackContent.list(coll, { tag }?)` | Entries as `{ slug, ...frontmatter }`, date-descending; `tag` filters a frontmatter array field |
| `__rosetackContent.get(coll, slug, vars?)` | One entry with `html`, `toc`, `readingTime`, `wordCount`, `excerpt` - or `null`; `vars` fills `{{placeholders}}` in the markdown |
| `__rosetackContent.rss(coll, { title, origin, description? })` | An RSS 2.0 feed string |

Each entry also carries `body` (raw markdown), `html` (rendered with heading
ids), `toc`, `readingTime`, `wordCount` and `excerpt`. Markdown is
zero-dependency: headings, fenced code, lists, bold/italic/inline code, links
and paragraphs.

## File conventions

```text
src/content/
├── posts/
│   ├── _schema.ts          <- optional schema for this collection
│   ├── hello.md
│   └── draft-idea.md
└── docs.schema.ts          <- the sibling spelling also works
```

- **slug** is the filename without `.md` (`hello.md` -> `hello`); a schema may
  declare `slug: s.slug()` to validate it.
- **draft** is skipped at scan time: `draft: true` in the frontmatter keeps the
  file out of the collection (the existing convention).
- **date** sorts the collection, newest first.

Frontmatter is `---`-delimited `key: value` lines; `[a, b]` is an array.

## Schemas

A collection opts into validation with `_schema.ts` inside its directory (or
`<collection>.schema.ts` beside it). The default export is a chainable schema:

```ts
import { s } from 'rosetack/content';

export default s.object({
  title: s.string(),
  date: s.string().optional(),
  tags: s.array(s.string()).default([]),
  views: s.number().default(0),
  author: s.object({
    name: s.string(),
    email: s.string().optional(),
  }).optional(),
});
```

Available builders and chain methods:

| API | Meaning |
|-----|---------|
| `s.string()` / `s.number()` / `s.boolean()` | Scalar field |
| `s.array(item)` | Array validated item by item |
| `s.object(shape)` | Nested object validated field by field |
| `s.slug()` | The reserved filename-derived slug |
| `.optional()` | May be absent; the inferred property is optional |
| `.default(v)` | Absent means `v`; the inferred property stays required |
| `.min(n)` / `.max(n)` | Length for strings/arrays, value for numbers |
| `.regex(re)` / `.oneOf(values)` | Pattern / enum checks |

Values are coerced from frontmatter text where that is unambiguous: `"42"`
becomes `42` for `s.number()`, `"true"`/`"false"` become booleans, and an
object may be written as JSON (`author: {"name":"Ada"}`). Unknown frontmatter
keys are kept as-is; declared keys are replaced by their validated value.

## Validation

Every entry is validated at build time. A failure reports the file, the field
and the reason, and fails the build:

```text
rosetack content schema:
  src/content/posts/bad.md: title: required
  src/content/posts/bad.md: views: expected number, got "many"
```

Set `rosetack_CONTENT_SCHEMA=warn` (or pass `{ schemaErrors: 'warn' }` to
`scanContentDir`) to log the same lines as warnings and keep the entry as
parsed instead of failing the build.

## Type inference

After a successful build the compiler writes `src/.rosetack/content.ts` - a
`declare global` augmentation of `RosetackContentCollections` derived from each
schema. `__rosetackContent.list('posts')` and `.get('posts', slug)` then return
the collection's own fields (`slug` included) in page scripts, with no import
and no hand-written declaration. `.optional()` fields are optional properties;
`.default()` makes them required. The file is regenerated on every build and
removed when no collection has a schema.
