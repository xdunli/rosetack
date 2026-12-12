# Observability: metrics, probes and access logs

The Node server (`rosetack serve`) exposes the same operational surface the Go
binary always has: a Prometheus endpoint, liveness/readiness probes, and an
access log - now with a JSON form that carries the request id.

## Metrics

```
GET /metrics
```

Prometheus text format (v0.0.4), matching the Go server's series names:

| series | type | meaning |
|---|---|---|
| `rosetack_http_requests_total{code="200"}` | counter | requests by status code |
| `rosetack_http_request_duration_seconds_sum` / `_count` | summary | total duration and request count |
| `rosetack_http_requests_in_flight` | gauge | requests being served right now |
| `rosetack_uptime_seconds` | gauge | process uptime |

Counters are process-local: a cluster reports per worker, so sum across
instances in Prometheus. `ROSETACK_METRICS=0` turns the endpoint off.

## Probes

```
GET /healthz   -> 200 ok            (liveness: the process answers)
GET /readyz    -> 200 ready | 503    (readiness: the app bundle loaded)
```

Both answer from memory before routing, so a probe never pays for a page and a
failed bundle surfaces as `503` rather than a slow `200`. Responses carry
`Cache-Control: no-store`.

## Access log

`rosetack serve` writes one line per request. The default is human-readable;
`ROSETACK_LOG_FORMAT=json` emits one object per line for a log pipeline:

```json
{"ts":"2026-12-12T05:00:00.000Z","tag":"w1234","method":"GET","url":"/buffered","status":200,"bytes":4210,"ms":7.21,"requestId":"mxjsh8s0-1eb9s33g"}
```

`requestId` is the same id the render context and the `X-Request-Id` response
header carry (see [request-id.md](request-id.md)), so a log line, a client
error report and a trace join on one string.

## Tests

`tests/test-metrics.ts` serves the example and checks the `/metrics` series,
traffic increments the counters, `/healthz` and `/readyz` answer, the JSON
access line carries the request id, and `ROSETACK_METRICS=0` disables the
endpoint.
