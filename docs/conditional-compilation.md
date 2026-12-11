# Conditional compilation

One `.rose` source tree can export to many runtimes. Conditional compilation
lets a page keep the code for the runtime it is being built for and delete the
rest:

```rose
<script>
  // #if web
  const dpr = window.devicePixelRatio;
  // #else
  const dpr = 2;
  // #endif
</script>

<!-- #if weapp -->
<button open-type="share">share</button>
<!-- #endif -->
```

The losing branch is removed as **text** before the template or script is
parsed. Nothing reaches the generated code, so the web build carries no marker
and no runtime branch - the cost is zero at run time.

## Targets

The names are the export targets from `rosetack export` plus `web`, the browser
build:

| Family | Targets |
|--------|---------|
| web | `web` |
| mini-program | `weapp`, `qq`, `alipay`, `baidu`, `toutiao` |
| native | `flutter`, `android`, `arkts`, `xcode`, `capacitor`, `cordova`, `ionic`, `rust-mobile`, `rust-core`, `rust-native` |
| desktop | `electron`, `wails`, `tauri`, `python`, `dotnet`, `java`, `cpp`, `rust-desktop` |
| server | `zig`, `vue`, `rust`, `rust-web` |

A family name selects the whole row: `mini-program` (or `miniprogram`),
`native`, `desktop`, `server`. The uni-app spellings `mp-weixin`, `mp-qq`,
`mp-alipay`, `mp-baidu` and `mp-toutiao` are aliases for the mini-program
targets, so code migrating from uni-app keeps working.

`web` is the browser build: `rosetack build`, and the site a desktop shell bakes
with it. A native emitter resolves the condition against its own target name.

## Directives

A directive must be alone on its line, inside a comment:

| Marker | Meaning |
|--------|---------|
| `#if <condition>` | opens a branch |
| `#ifdef <condition>` | legacy alias of `#if` |
| `#ifndef <condition>` | opens a branch when the condition is false |
| `#elif <condition>` | another branch, tested only if no earlier one matched |
| `#else` | the branch when nothing matched |
| `#endif` | closes the block |

`//`, `/* ... */` and `<!-- ... -->` all work, anywhere in the file - script,
style, head or template text:

```rose
<script lang="ts">
  // #if weapp
  const platform: string = 'wechat';
  // #endif
</script>

<style>
  /* #if weapp */
  .card { padding: 8rpx; }
  /* #endif */
</style>

<!-- #if desktop -->
<p>desktop</p>
<!-- #endif -->
```

Blocks nest, and every `#endif` closes one block.

## Template form

Template text can use the brace form instead of HTML comments:

```rose
{#ifdef web}
  <p>browser</p>
{:elif desktop}
  <p>desktop shell</p>
{:else}
  <p>everything else</p>
{/ifdef}

{#ifndef mini-program}
  <p>not a mini program</p>
{/ifndef}
```

`{#ifdef ...}` and `{/ifdef}` are the legacy spelling and still work. In one
region, use one marker style; comment blocks and brace blocks are resolved
independently.

## Conditions

A condition is a small expression over target and family names:

| Syntax | Meaning |
|--------|---------|
| `web` | this target |
| `desktop` | any target in the family |
| `target:web` | the `target:` prefix is optional |
| `web,desktop` | OR |
| `web && !electron` | AND, NOT |
| `!(java,dotnet)` | parentheses group |

`#ifndef X` is `#if !(X)` over the whole expression. An unknown name is a
warning and evaluates to false; naming another real target is not a warning, it
is simply false for this build.

```rose
// #if target:web,desktop && !electron
// #if mini-program && !weapp
```

## Errors

Structural mistakes are compile errors (`E-CONDITIONAL`) carrying the file and
line:

- an `#if` with no `#endif` (the error points at the opener);
- an `#endif`, `#else` or `#elif` with no matching `#if`;
- a second `#else`, or `#elif` after `#else`;
- an empty or malformed condition, or an unknown directive such as `#iff`.

An unknown *target name* is a warning, not an error: the branch is false, and
`#ifndef` of it is true.

## Guarantees

- Applied in the web compiler and in `parseRose`, which every export emitter
  uses, so one source means the same thing in every target.
- Applied before TypeScript/JavaScript translation, template parsing and style
  sanitizing.
- No directive text survives into generated output.
- The legacy `{#ifdef}` / `{#ifndef}` / `// #ifdef` forms keep their meaning.
