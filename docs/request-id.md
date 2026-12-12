# Request ids

Every request carries one id, so a client error report, a proxy log line and
the server's own output can be joined by a single string.

## Behaviour

- An upstream `X-Request-Id` is reused **only when it is a sane token** -
  `[A-Za-z0-9._-]{1,200}`. Anything else (spaces, angle brackets, control
  characters) is replaced, so a client cannot inject log-breaking text.
- With no usable id, the server generates a short, collision-resistant one:
  `Date.now()` in base36 plus a random tail.
- The id is echoed on the response as `X-Request-Id` for every document
  response (buffered and streamed).

## Reading it in code

The id is on the request context:

```ts
// a middleware, a page, or an action
const { requestId } = getContext();
console.log(`[${requestId}] handling`, request.url);
```

Include it in an error payload or a support message and a server-side grep for
it finds the exact request.

## Scope

The id is per request, not per session. A background job has no request, so it
has no request id - give a job its own correlation id if you need one.

## Tests

`tests/test-request-id.ts` serves the example and checks a generated id is
echoed, a sane upstream id is reused verbatim, and an unsafe one is replaced.
