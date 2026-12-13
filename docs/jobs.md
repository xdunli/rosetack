# Background jobs and cron scheduling

Rosetack has two layers of background work:

- **the in-process scheduler** - intervals, cron and one-shot callbacks in every
  server bundle, no queue and no persistence;
- **the durable job queue** - `$job` / `$dispatch` / `$cron`, backed by SQLite
  (or memory), with retries, exponential backoff, dead letters, timeouts,
  multi-worker claims and graceful drain.

Both are dependency-free: there is no external queue, worker process or cron
daemon to deploy alongside the app.

## The in-process scheduler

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

### Triggers

| API | Meaning |
|---|---|
| `every(name, seconds, fn)` | Repeat every N seconds; N may be fractional (`0.5` = twice a second). |
| `cron(name, expression, fn)` | Five fields: minute, hour, day-of-month, month, weekday. Supports `*`, lists (`1,3,5`), ranges (`5-10`) and steps (`*/15`). |
| `once(name, delaySeconds, fn)` | Run once after a delay and remove itself. `0` means the next tick. |

### Failure and overlap behaviour

- A callback that is still running when its next tick arrives is skipped. A
  slow poll cannot stack another poll on top of itself.
- A throw is counted and reported once by name, then the schedule continues.
  `onError` can replace the default `console.error` for a job:
  `jobs.every('name', 60, fn, (err) => metrics.count(err))`.
- Returning `false` from a callback stops that job after the current run.
- `cancel(name)` and `cancelAll()` remove jobs and clear their timers.

### Observability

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

The scheduler is process-local: one registry per server process, named jobs,
no shared state. Within one process, the name-based idempotence and overlap
guard are the guarantees.

## Durable jobs

```rose
// src/pages/api/ops.rose - a server-only module loaded at boot
<script>
  $job('send-email', {
    run: async (payload, ctx) => {
      await sendEmail(payload.to, payload.subject, { signal: ctx.signal });
    },
    retries: 3,        // four attempts in total
    backoff: 2_000,    // 2s, 4s, 8s (exponential); a function gets the attempt
    timeout: 30_000,   // abort + count as a failed attempt
  });

  $cron('*/5 * * * *', async () => {
    await sweepExpiredSessions();
  });

  export function POST(request: Request) { /* ... */ }
</script>
```

Register `$job`/`$cron` in server-only code that loads when the server boots:
`pages/api/*.rose`, `_middleware.rose` or a plugin's `onServe` module. A page
`<script>` runs inside `render()`, once per render: a statically served page is
never rendered in `serve`, so its registrations would not reach that process.
(`$cron` still replaces a re-render's previous callback by a stable key rather
than appending a second copy.)

Enqueue from an action or API route:

```ts
export async function POST() {
  const id = $dispatch('send-email', { to: 'a@example.com', subject: 'Hi' });
  return Response.json({ id });
}
```

`$dispatch` persists the job **before** it returns the id, so a crash right
after the response cannot lose the work. The id is also the queue row id.

### What the worker guarantees

The worker starts with `rosetack serve`, `rosetack preview` and `rosetack dev`
(and the standalone `dist/prod.mjs` server):

| Concern | Behaviour |
|---|---|
| Concurrency | `jobs.concurrency` slots (default 4); a slot is freed only when the run settles. |
| Claim | One conditional `UPDATE` per claim: two workers, or two processes on the same SQLite file, can never run the same row. |
| Retry | A throw (or a timeout) is rescheduled with exponential backoff, capped at 5 minutes. |
| Dead | After the last attempt the row is `dead` with its last error - never silently dropped. |
| Timeout | The run's `AbortSignal` is aborted and the attempt counts as failed; a hung promise cannot hold a slot forever. |
| Crash recovery | Rows still `running` after five minutes go back to `queued` on the next boot (at-least-once delivery - make handlers idempotent). A late result from the old worker is fenced out by `claimed_by`, so it cannot overwrite the new claim. |
| Drain | Shutdown stops claiming first, then waits for in-flight runs up to the drain deadline; at the deadline it aborts their signals and gives handlers a short settle window. |

Job handlers can receive anything JSON-serialisable as payload. A payload that
cannot be serialised makes `$dispatch` throw instead of enqueueing a broken row.

### Cron

`$cron(expression, fn, options?)` registers a five-field expression. There is
ONE registry (the runtime's shared table): registering the same callback again
replaces it, so a page re-render or a dev rebuild cannot stack duplicate runs.
Pass `{ name: 'nightly-digest' }` when the identity is clearer than the
callback's source text.

Every worker reads the same registry, but the store keeps one lease row per
expression: a due minute is claimed by exactly one worker (`UPDATE ... WHERE
next_run <= now AND locked_until expired`), so a multi-process deployment still
runs the task once per tick. The worker also ensures the lease row for a
registration that happened before it started (a build, a preload), so a fresh
database cannot leave a cron silently unscheduled. The lease length covers the
sum of the task's callback timeouts plus a margin, and a completion from a
worker whose lease was stolen is ignored. A crashed worker's lease expires and
the minute is retried. `next_run` is recomputed from the finish time; the
calculation is exact across hours, days and steps.

### Storage

The queue lives in `.rosetack/jobs.db` (SQLite, WAL) by default, or in memory
when configured. Both stores implement the same contract; the suite drives the
state transitions against memory and proves multi-worker claim/durability
against SQLite.

```js
// rosetack.config.js
export default {
  jobs: {
    enabled: true,
    driver: 'sqlite',       // or 'memory'
    file: '.rosetack/jobs.db',
    concurrency: 4,
    pollMs: 500,
    timeout: 30_000,        // default per-run deadline
    retries: 0,             // default when a job does not say
    backoff: 1_000,
    drainTimeout: 5_000,
  },
};
```

Environment overrides (winning over the config file): `ROSETACK_JOBS=0`
(disable the worker), `ROSETACK_JOBS_DRIVER`, `ROSETACK_JOBS_DB`,
`ROSETACK_JOBS_CONCURRENCY`, `ROSETACK_JOBS_POLL_MS`, `ROSETACK_JOBS_TIMEOUT`,
`ROSETACK_JOBS_RETRIES`, `ROSETACK_JOBS_BACKOFF`, `ROSETACK_JOBS_DRAIN_MS`.

If `node:sqlite` is unavailable, the worker falls back to the memory store with
one warning instead of failing the server boot. A memory store is per process:
run a single worker (`ROSETACK_WORKERS=1`) in that mode, or check that
`node:sqlite` exists, because every cluster worker would otherwise run its own
copy of each cron.

### Observability

`GET /__rosetack/jobs` returns the queue snapshot (worker id, stats, 20 recent
jobs, cron leases, config). It uses the same guard as the revalidate endpoint:

- no `rosetack_REVALIDATE_TOKEN` configured: the route is 404;
- wrong or missing `x-rosetack-token`: 403;
- a matching token: `200 application/json`.

The DevTools panel (`rosetack dev`, loopback only) has a Jobs section with the
same snapshot, pushed live over the dev SSE channel.

### Scope

A dispatch made in a request runs in the same process that served it; a
multi-process deployment shares the SQLite file, so any worker may pick it up.
Serverless/edge deploys have no background worker - `$dispatch` throws there
instead of pretending the job was queued. Run the Node server (or a separate
worker process pointed at the same database) when you need durable background
work.

## Inspecting the queue

`rosetack jobs [dir]` reads the on-disk queue without starting a worker - useful
from a terminal or a health script when the server is not running:

```
rosetack jobs                    # counts by status, the 20 most recent rows, cron leases
rosetack jobs --json             # the same as one machine-readable document
rosetack jobs retry <id> [dir]    # re-queue a dead job after fixing its cause
```

`jobs retry` only touches a row in the `dead` state - it resets the attempt
count and run time and clears the last error, so a fixed handler gets a clean
run. A row that is not dead is left alone.

It prints a plain message (not an error) when the queue is disabled, uses the
memory driver, or has not been created yet. A dead-letter row shows its last
error, so the CLI is the fastest way to see why a job stopped.

## Tests

`tests/test-jobs.ts` (`npm run test:jobs`) verifies the scheduler's
registration idempotence, start/stop, overlap protection, error isolation,
one-shot cleanup and cron field parsing; and the durable queue's dispatch and
execution, concurrency cap, retry/backoff/dead transitions, timeout abort, cron
next-time calculation, exactly-once claims across two workers on one SQLite
file, restart durability, endpoint authentication, drain-on-shutdown and the
`$job`/`$dispatch`/`$cron` runtime bridge.
