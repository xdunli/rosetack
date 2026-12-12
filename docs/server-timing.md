# `Server-Timing`

A rendered page is opaque work: the response says nothing about how long the
server spent on it. `Server-Timing` is the standard header for that, and the
browser's DevTools Timing panel (and any tracing proxy) reads it for free.

```sh
ROSETACK_SERVER_TIMING=1 rosetack serve
```

## What it emits

For every document response (buffered and streamed), one metric:

```
Server-Timing: total;dur=7
```

`total` is milliseconds from the request arriving to the response being
written. A metric a route or middleware already set is kept and the render
metric is appended, never overwritten:

```
Server-Timing: db;dur=3, total;dur=7
```

## When it is off

The default. With `ROSETACK_SERVER_TIMING` unset the header is absent, so
responses are byte-identical to before and a proxy's own timing is not
confused by a second source. The flag is read once per process.

## What it does not cover

- Static assets: only documents rendered by the server are timed. A file served
  from disk has its own timing in the browser.
- A `304` revalidation has no body to time; the header still describes the work
  the request did, so it is emitted like any other document response.
- Per-stage breakdowns (data fetch, layout, compress) are not separated yet:
  `total` is the honest end-to-end number rather than a guess at its parts.

## Tests

`tests/test-server-timing.ts` builds the example, serves it with and without
the flag, and checks the header is absent by default, present with a
non-negative `total;dur` on a rendered document, and consistent with a `304`
revalidation.
