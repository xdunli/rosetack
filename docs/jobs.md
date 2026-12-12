# Background jobs and cron scheduling

Rosetack ships a dependency-free scheduler in every server bundle. A named job
is registered once, runs without overlapping itself, and keeps running after a
transient failure. There is no external queue, worker process or cron daemon to
deploy alongside the app.

```ts
// pages/api/ops.rose (server-only script)
const jobs = globalThis.__rosetackJobs;

jobs.every('refresh-feed', 300, async () => {
  await refreshFeed();
});

jobs.cron('daily-digest', '0 3 * * *', async () => {
  await sendDigest();
});

jobs.once('warm-cache', 0, () => warmCache());
```

Registration is idempotent by name: loading a module twice, or registering the
same job from two routes, never starts a second timer. Jobs start automatically
when the server bundle boots. `jobs.stop()` is available for a graceful
shutdown and waits for an in-flight callback before returning.

## Triggers

| API | Meaning |
|---|---|
| `every(name, seconds, fn)` | Repeat every N seconds; N may be fractional (`0.5` = twice a second). |
| `cron(name, expression, fn)` | Five fields: minute, hour, day-of-month, month, weekday. Supports `*`, lists (`1,3,5`), ranges (`5-10`) and steps (`*/15`). |
| `once(name, delaySeconds, fn)` | Run once after a delay and remove itself. `0` means the next tick. |

## Failure and overlap behaviour

- A callback that is still running when its next tick arrives is skipped. A
  slow poll cannot stack another poll on top of itself.
- A throw is counted and reported once by name, then the schedule continues.
  `onError` can replace the default `console.error` for a job:
  `jobs.every('name', 60, fn, (err) => metrics.count(err))`.
- Returning `false` from a callback stops that job after the current run.
- `cancel(name)` and `cancelAll()` remove jobs and clear their timers.

## Observability

`jobs.status()` returns a plain snapshot - name, kind, whether it is running,
run and error counts, and the last run time and error message. Callbacks are
never exposed. A health route can serve it as JSON:

```ts
export function GET() {
  return new Response(JSON.stringify(globalThis.__rosetackJobs.status()), {
    headers: { 'content-type': 'application/json' },
  });
}
```

`example/src/pages/api/demo-jobs.rose` is a working example.

## Storage and scope

The scheduler is process-local: one registry per server process, named jobs,
no shared state. It is intentionally not a distributed scheduler - a cron job
that must run once across N replicas belongs in an external coordinator. Within
one process, the name-based idempotence and overlap guard are the guarantees.

## Tests

`tests/test-jobs.ts` verifies registration idempotence, start/stop, overlap
protection, error isolation, one-shot cleanup, cron field parsing and matching,
and that a generated server bundle installs and starts the scheduler.
