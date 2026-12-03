# Log ingestion service

A small HTTP service that accepts batches of structured log entries, puts them on an in-memory queue and processes them in the background. It is instrumented with OpenTelemetry and sends its traces and metrics to Dash0.

This is my solution to the take-home in [ASSIGNMENT.md](./ASSIGNMENT.md).

- [Run it](#run-it)
- [API](#api)
- [How it works](#how-it-works)
- [Tracing](#tracing)
- [Metrics](#metrics)
- [Design decisions](#design-decisions)
- [Scale](#scale)
- [Guarantees and limits](#guarantees-and-limits)
- [Configuration](#configuration)
- [Tests](#tests)
- [Future improvements](#future-improvements)

## Run it

Requires Node.js 22.15 or newer (the current OpenTelemetry JS SDK line, 3.x, needs it) and pnpm.

```bash
pnpm install
pnpm start
```

`pnpm start` compiles to `dist/` with `tsc` and runs the result with `node`. `pnpm dev` runs the source directly and reloads on change.

```bash
curl -i -X POST http://localhost:3003/logs/json \
  -H 'Authorization: Bearer dev-secret-key' \
  -H 'Content-Type: application/json' \
  -d '[{"timestamp":"2024-11-01T12:00:00Z","level":"error","message":"Disk usage above 90%","meta":{"host":"prod-server-1","service":"disk-monitor"}}]'
```

Without configuration the service runs with a built-in development key and exports no telemetry, and says so on start-up.

### Send traces and metrics to Dash0

```bash
cp .env.example .env
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and the auth token in `OTEL_EXPORTER_OTLP_HEADERS` (both are under *Settings* in Dash0), then `pnpm start`. Traces and metrics go to the same endpoint. The service has no Dash0-specific code. It uses `@opentelemetry/sdk-node` and the standard `OTEL_*` variables.

### See traces without an account

```bash
pnpm start:console
```

prints every span to STDOUT. Add `OTEL_METRICS_EXPORTER=console` to print the metrics too.

### Other commands

| Command | What it does |
|---|---|
| `pnpm dev` | Start from source with reload on change |
| `pnpm build` | Compile to `dist/` |
| `pnpm test` | Run the test suite |
| `pnpm typecheck` | Type-check with `tsc` |
| `pnpm lint` | Lint with ESLint, including the type-aware rules |
| `pnpm format` | Format with Prettier (`pnpm format:check` only checks) |
| `pnpm load` | Run the load generator (see [Measured](#measured)) |

To watch retries happen, start with `PROCESS_FAILURE_RATE=0.3`.

### Run in Docker

```bash
docker build -t log-ingestion-service .
```

```bash
docker run --rm -p 3003:3003 -e API_KEYS='my-agent:<a-long-random-secret>' log-ingestion-service
```

The image sets `NODE_ENV=production`, so it refuses to start without `API_KEYS`. It holds only the compiled output and the production dependencies, and runs as a non-root user with `node` as the main process, so `docker stop` triggers the graceful shutdown. Pass the `OTEL_*` variables with `-e` or `--env-file` to export traces.

## API

### `POST /logs/json`

Body: a JSON array of 1 to 500 log records.

| Field | Rules |
|---|---|
| `timestamp` | RFC 3339 date-time: seconds required, offset as `Z` or `±hh:mm` |
| `level` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`, case-insensitive |
| `message` | Non-empty string, at most 16,384 characters |
| `meta` | Optional object, at most 32 keys. `host` and `service` are strings; other keys must be strings, numbers, booleans or null. The key `__proto__` is rejected |

Unknown top-level fields are rejected instead of being dropped. Extra data belongs in `meta`.

| Status | Meaning |
|---|---|
| `202` | Every entry was queued. Body: `{ "accepted": <n>, "batchId": "<uuid>" }` |
| `400` | Malformed JSON or invalid entries. Nothing was queued; `errors` lists a JSON Pointer and message per problem (at most 20, each message at most 200 characters) |
| `401` | Missing or unknown API key |
| `405` | A method other than `POST`. `Allow` names the accepted method |
| `413` | Body over 1 MB, or more than 500 entries |
| `415` | `Content-Type` is not `application/json` |
| `429` | Rate limit exceeded: requests per second for this key, or, when those limits are set, entries per second for this key or requests per second from this client address. `Retry-After` says when to retry |
| `503` | Queue full, or the service is shutting down. Nothing was queued; retry the whole batch after `Retry-After` |

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem documents (`application/problem+json`).

### `GET /livez` and `GET /readyz`

Unauthenticated, and not traced.

- `/livez` (liveness) is `200` for as long as the process answers, including during shutdown, so an orchestrator does not restart it while the queue drains.
- `/readyz` (readiness) is `200` normally and `503` once shutdown has begun, so a load balancer stops routing new requests here.

## How it works

<img src="docs/request-flow.gif" width="100%" alt="Animation of one batch of three logs passing through the service: the client posts it, the HTTP layer runs seven checks and answers 202, three jobs wait in the queue, three worker loops take one each, one attempt fails and is retried, and all three logs are printed. The trace grows to six spans alongside.">

One batch of three logs, from the request to the last span: the seven checks in the HTTP layer, the queue, the worker loops, one failed attempt and its retry. The animation loops every 31 seconds.

```
                 ┌──────────────────────── HTTP tier (stateless) ────────────────────────┐
POST /logs/json ─► draining? ─► authenticate ─► rate limit ─► parse body ─► validate ─► publish ─► 202
                                    │               │                                      │
                               ApiKeyStore     RateLimiter                              LogQueue
                                                                                           │
                 ┌──────────────────────────── worker tier ───────────────────────────────┤
                 │  N loops:  receive(1) ─► process (timeout) ─► ack | retry(delay) | deadLetter
                 └─────────────────────────────────────────────────────────────────────────┘
```

```
src/
├── index.ts                 composition root: the only file that names concrete adapters
├── config.ts                environment → typed config
├── graceful-shutdown.ts     shutdown sequence
├── domain/                  types and ports; imports nothing else
│   ├── log-record.ts
│   ├── api-key.ts
│   └── ports/               ApiKeyStore, RateLimiter, LogQueue, LogProcessor
├── http/                    inbound adapter (Express)
│   ├── app.ts               route wiring
│   ├── middleware/          authenticate, rate-limit, require-json, refuse-while-draining, error-handler
│   ├── routes/              ingest-logs, health
│   └── schemas/             payload validation
├── ingestion/               use case: validated records → jobs on the queue
├── processing/              worker loops, one attempt, timeout, retry policy
├── infrastructure/          outbound adapters: in-memory queue, key store, token bucket, stdout processor
└── observability/           OpenTelemetry bootstrap, span names and attributes, metrics, logger
test/                        mirrors src/
```

Dependencies point inwards: `http`, `ingestion` and `processing` depend on `domain/ports`, never on `infrastructure`. Only `index.ts` knows which adapters are in use.

## Tracing

One request produces one trace:

```
POST /logs/json                    SERVER    created by the http/express instrumentation
└─ send logs.ingest                PRODUCER  one per accepted batch
   ├─ process logs.ingest          CONSUMER  entry 0, attempt 1
   ├─ process logs.ingest          CONSUMER  entry 1, attempt 1  (ERROR, exception recorded)
   └─ process logs.ingest          CONSUMER  entry 1, attempt 2
```

- Context crosses the queue as data. The handler injects the W3C `traceparent` into `job.headers` once per batch. The worker extracts it and starts its span from that context, never from its own active context. The same thing would work across a process boundary.
- Inbound trace context is trusted. A client that sends `traceparent` chooses the trace ID of the spans its request produces, so an agent's own trace continues into this service. With the default parent-based sampler its sampled flag also decides whether the request is traced; `OTEL_TRACES_SAMPLER=always_on` in `.env.example` overrides that. A deployment that must not let tenants choose trace IDs would start a new root span at the edge and attach the inbound context as a link.
- Every attempt gets its own span, so a retry is a new sibling. Each span has one outcome and one duration, and backoff time is not inside any span.
- Failures go through one helper, `failSpan`, which calls `recordException`, sets `error.type` and sets ERROR status with a message. Successful spans keep status UNSET.

### Attribute definitions

| Attribute | Definition |
|---|---|
| `log.level` | Level of the entry, lowercase |
| `log.service` | `meta.service` of the entry. Omitted when the entry has none |
| `queue.depth` | Entries still waiting (ready or delayed for retry) when this entry was handed to a worker, not counting it or other in-flight entries |
| `worker.retry_count` | `0` on the first attempt, `1` to `3` on retries |
| `worker.outcome` | `processed`, `retry` or `dead_lettered` (addition) |
| `queue.wait_ms` | Time from enqueue to this pick-up (addition) |

The spans also carry `messaging.*` attributes from the OpenTelemetry messaging conventions. The log message and the API key are never put on a span; the SERVER span carries the key's id as `app.api_key.id`.

Each processed entry is written to STDOUT as one JSON line. When tracing is on, the line carries the `trace_id` and `span_id` of its span; with no exporter configured there is no span and the line has neither.

Only the trace context (`traceparent`, `tracestate`) crosses the queue. Baggage sent by a client is not copied into jobs, because it would be duplicated once per entry.

### Child spans, and ERROR on retried attempts

I made the worker span a child of the request's trace because the assignment asks for a child span per entry. The messaging conventions prefer a *link* from the processing span to the creating span, and allow parent/child for single messages. Parent/child has a cost at scale: with a deep backlog a trace stays open for minutes and can hold up to 2 + 500 × 4 spans. Switching is one change in `processing/run-attempt.ts` (start the span as a root with `links` to the extracted context).

A span for a failed attempt is marked ERROR even if a later attempt succeeds. That attempt did fail, and the assignment asks for failures to be marked. The cost is that transient failures count towards the error rate of `process logs.ingest`. `worker.outcome` tells the two cases apart: `retry` is transient, `dead_lettered` is final.

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `ingestion.queue.depth` | Gauge | Entries waiting: ready, or delayed for a retry. The same definition as the `queue.depth` span attribute |
| `ingestion.queue.in_flight` | Gauge | Entries a worker is processing |
| `ingestion.entries.accepted` | Counter | Entries put on the queue |
| `ingestion.processing.attempts` | Counter | Processing attempts, by `worker.outcome`: `processed`, `retry` or `dead_lettered` |
| `ingestion.entries.dead_lettered` | Counter | Entries given up on, by `dead_letter.reason`: `exhausted` or `shutdown` |
| `ingestion.requests.throttled` | Counter | Requests answered `429`, by `rate_limit.kind`: `requests`, `entries` or `address` |

The HTTP instrumentation adds the standard `http.server.request.duration` histogram.

The queue has a gauge because the `queue.depth` span attribute is only written when a worker picks an entry up, so it says nothing when the workers are stalled. The gauge is read at every export.

No metric carries the API key id, since a series per key would grow with the number of tenants. The key id is on the request span.

Metrics go over OTLP to the same endpoint as traces, every 60 s by default (`OTEL_METRIC_EXPORT_INTERVAL`) and once more on shutdown. `OTEL_METRICS_EXPORTER=none` turns them off. Like the rate limit, they are per process.

## Design decisions

These follow a request through the service: the HTTP layer first, then the queue and the workers, then shutdown.

### In front of the queue

Authentication looks keys up by hash. `ApiKeyStore.findByHash(sha256)` is async and takes the SHA-256 of the presented key, so a database adapter can replace the in-memory one and no adapter needs to store raw keys. The in-memory store keeps only hashes. If the store fails the request gets `503` (fail closed).

The rate limiter is a token bucket per key, refilled lazily from a clock, with no timers. It admits at most `burst + rate × t` in any interval, so with the default burst equal to the rate, a key that has been idle can send about 20 requests in its first second and 10 a second after that. A fixed window has a similar worst case. I chose the bucket because refill is continuous (admission is not clumped at window boundaries) and burst is a separate setting (`RATE_LIMIT_BURST=1` enforces a strict rate). Buckets that have refilled are dropped, so memory does not grow with every key ever seen. If the limiter fails the request is allowed (fail open), because the bounded queue still protects the process.

Entries can be limited as well. `ENTRY_RATE_LIMIT_PER_SEC` adds a second bucket per key that is charged one unit per entry. It is off by default, because the right value depends on what the workers can drain. It is checked after validation, since the request limiter runs before the body is read and cannot know the batch size. An invalid batch is not charged; a valid one is charged even if the queue then turns out to be full.

Unauthenticated traffic can be limited by address. The per-key limiter runs after authentication, so requests with a missing or wrong key are not bounded by it. `IP_RATE_LIMIT_PER_SEC` adds a bucket per client address that is checked before the key is looked up; IPv6 clients are grouped by /64. It is off by default because behind a reverse proxy every client appears to come from the proxy, and a limit keyed on the proxy's address would throttle all clients together. `TRUST_PROXY_HOPS` says how many proxies to trust for `X-Forwarded-For`. Left at 0 the header is ignored, so a client cannot choose its own bucket.

Authentication and rate limiting run before the body is parsed, so unauthenticated or throttled callers cannot make the process buffer and parse payloads. That is why `express.json` is mounted on the route and not globally.

The HTTP timeouts are set explicitly instead of being left at Node's defaults. Idle keep-alive connections stay open for 65 s, above the 60 s idle timeout common to load balancers, so the balancer is the side that closes them and never reuses a connection the service has just dropped. A client gets 10 s to send its headers and 30 s for the whole request, against Node's defaults of 60 s and 300 s. Node checks these on an interval, so a slow connection can live up to 30 s past its limit.

Validation is all-or-nothing and strict. One invalid entry rejects the batch, so a client never has to work out which part of a request was accepted. An unknown field is an error, because accepting a record while dropping part of it is silent data loss. The alternative, used by OTLP, is partial success with a rejected count.

### The queue and the workers

The queue interface is shaped like a broker's. `publish` is all-or-nothing; `receive(max, signal)` is a long poll; each delivery is settled with `ack()`, `retry(delayMs)` or `deadLetter(reason)`. The attempt number and the queue depth come from the delivery, not from state kept in the worker, so the retry budget would survive redelivery to another process. Jobs are plain JSON, and the in-memory queue round-trips them through JSON to keep that honest.

Concurrency is the number of loops. The worker runs `WORKER_CONCURRENCY` of them. Each takes one entry, processes it, settles it, and only then takes another. There is no slot counter to leak and no promise left unawaited.

Retries do not hold a slot. A failed attempt is settled with `retry(delay)`, which returns the entry to the queue and frees the loop. I read "retried up to 3 times" as one attempt plus three retries. Backoff is exponential with full jitter, from a 200 ms base.

Memory is bounded. The queue's invariant is `ready + delayed + in-flight ≤ capacity`, checked on publish. A retry keeps its slot, so `retry()` can never be refused, and a dequeued entry is released as soon as it is settled.

How much memory that is depends on the entries. Every field is capped (timestamp 40 characters, message 16 KB, 32 meta values of 1 KB), so the largest entry is about 53,000 characters and the worst case at the default capacity is about 0.5 GB, or about twice that for text outside Latin-1, which Node.js stores at two bytes per character. Only a client that sends nothing but maximum-size entries gets there. The capacity counts entries, not bytes; a byte budget would be the tighter bound.

Each attempt has a timeout. An attempt that runs longer than `PROCESS_TIMEOUT_MS` fails like any other failure, so a hung processor cannot hold a loop forever. The loop is freed at the timeout whether or not the processor stopped, so a `LogProcessor` must honour the abort signal. One that ignores it keeps running beyond the concurrency limit and can finish after its retry has started.

### Shutdown and output

On SIGTERM the service:

1. answers new requests and `/readyz` with `503` while the workers drain the queue for up to `SHUTDOWN_DRAIN_MS`;
2. closes the server, cutting connections that are still open after 2 s;
3. drains again within the same budget, because a request that was already in flight can publish while the server is closing;
4. stops the workers, waiting for in-flight attempts so their spans end;
5. writes whatever is left to the dead-letter log;
6. flushes telemetry, then STDOUT and STDERR, and exits.

A backstop timer forces exit if any step hangs.

An entry that exhausts its retries, or is still queued when the drain budget runs out, is dead-lettered: written to STDERR as one JSON line containing the whole record. Nothing is dropped silently. On shutdown the leftover entries are written one at a time, waiting whenever STDERR is backed up, so the process does not hold a second copy of a full queue.

Output applies backpressure. A write to STDOUT that finds the stream's buffer full is still accepted, but the attempts after it wait for the stream to drain before they write. A slow reader of STDOUT therefore slows the workers and fills the queue, which answers `503`, instead of growing the output buffer without bound. An attempt that times out while waiting has written nothing, so its retry cannot print the entry twice.

## Scale

The assignment asks for a design "with scale in mind". I took that to mean that scaling out should only touch the adapters and the composition root. The table shows how far that holds.

| Step | What changes | Code touched |
|---|---|---|
| Bigger process | Raise `WORKER_CONCURRENCY` and `QUEUE_CAPACITY` | Environment only |
| N API replicas | Key store in a database, shared rate limiter (e.g. Redis), external queue | New files in `infrastructure/`, the wiring in `index.ts`, and the `messaging.system.name` value in `observability/tracing.ts`. `http/`, `ingestion/`, `processing/` and `domain/` are untouched |
| Separate worker tier | A second entry point that only starts the worker; workers scale on queue lag, the API on request rate | One new file |
| 100x volume and beyond | A message, an ack and a span per entry become the dominant cost. Messages, acks and spans become batch-shaped | `domain/ports`, `processing/`, span code. This is a redesign of the consumer, not an adapter swap |

How the queue interface maps onto Amazon SQS, as an example of a real broker:

| Port | SQS |
|---|---|
| `publish(jobs)` | `SendMessageBatch` (10 per call, so the adapter chunks and retries partial failures) |
| `receive(max, signal)` | `ReceiveMessage` with long polling |
| `delivery.attempt` | `ApproximateReceiveCount` |
| `delivery.ack()` | `DeleteMessage` |
| `delivery.retry(delayMs)` | `ChangeMessageVisibility` (whole seconds, so the delay is a lower bound) |
| `delivery.deadLetter()` | Send to a dead-letter queue, then delete |
| `delivery.queueDepth` | `ApproximateNumberOfMessages`, cached |

The interface does not fit a log such as Kafka, which has offsets instead of per-message acknowledgement and no delayed redelivery. There the worker pool would become a partition consumer with retry topics; the HTTP tier, validation and processing logic would stay.

### Measured

`pnpm load` on my Apple-silicon laptop with default settings (5 workers, 100 ms simulated delay, so the ceiling is 5 / 0.1 s = 50 entries per second):

| Scenario | Result |
|---|---|
| 8 req/s × 5 entries for 10 s (under both limits) | 80 of 80 accepted; all 400 entries processed; p95 latency 9 ms |
| 20 req/s × 1 entry for 10 s (twice the rate limit) | 109 accepted, 91 rejected with `429`, which is the 10-request burst plus 10 per second |
| 10 req/s × 500 entries for 6 s (100x what the workers drain) | 20 batches accepted until the queue held 10,000 entries, then 40 rejected with `503`; process memory about 140 MB; p95 latency 15 ms |
| SIGTERM with 9,710 entries queued | Drained 500 more in the 10 s budget, wrote the remaining 9,210 to the dead-letter log, exited |
| 30% simulated failure rate, 200 entries | 110 failed attempts retried; 198 entries processed, 2 dead-lettered after 4 attempts |

The third row shows what protects the worker. The rate limiter counts requests, not entries, so one key can submit far more than the workers drain, and the bounded queue is the backstop. Setting `ENTRY_RATE_LIMIT_PER_SEC` bounds entries per key as well.

## Guarantees and limits

- A `202` means "held in this process's memory". A crash loses everything queued and in flight.
- Delivery is at-least-once within a process: a retried entry may be processed more than once if an attempt fails after doing its work. There is no ordering guarantee.
- The rate limit and `queue.depth` are per process. With N replicas a key gets N × 10 requests per second.
- By default the rate limit bounds requests, not entries; `ENTRY_RATE_LIMIT_PER_SEC` adds a per-key entry budget. Neither bounds bytes, and the queue capacity bounds entries, not bytes.
- The queue is shared: one key sending full batches can fill it and cause `503`s for others.
- Three retries with sub-second backoff cover transient failures. In a sustained outage of whatever the processor depends on, every entry is dead-lettered within a couple of seconds; there is no circuit breaker.
- A span per entry per attempt means telemetry volume grows with log volume. Sampling belongs in the SDK configuration (`OTEL_TRACES_SAMPLER`) or a collector.
- The queue interface has one implementation, so its fit for a real broker is argued above, not demonstrated.

## Configuration

All optional. See [`.env.example`](./.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3003` | |
| `API_KEYS` | a development key | Comma-separated `id:secret` pairs. Required when `NODE_ENV=production`: the service refuses to start if the development key is in use, whether by default or set explicitly |
| `RATE_LIMIT_PER_SEC` | `10` | Sustained requests per second per key |
| `RATE_LIMIT_BURST` | same as the rate | Bucket size |
| `ENTRY_RATE_LIMIT_PER_SEC` | unset | Sustained entries per second per key. Unset: entries are not limited |
| `ENTRY_RATE_LIMIT_BURST` | the larger of the rate and `MAX_BATCH_ENTRIES` | Bucket size. Must hold a full batch |
| `IP_RATE_LIMIT_PER_SEC` | unset | Sustained requests per second per client address, checked before authentication. Unset: no such limit |
| `IP_RATE_LIMIT_BURST` | same as the rate | Bucket size |
| `TRUST_PROXY_HOPS` | `0` | Reverse proxies in front of the service. Needed for the address limit to see real clients behind a proxy |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `65000` | How long an idle keep-alive connection stays open |
| `HTTP_HEADERS_TIMEOUT_MS` | `10000` | Time allowed to receive the request headers |
| `HTTP_REQUEST_TIMEOUT_MS` | `30000` | Time allowed to receive the whole request. Must not be below the headers timeout |
| `MAX_BODY_BYTES` | `1048576` | |
| `MAX_BATCH_ENTRIES` | `500` | |
| `QUEUE_CAPACITY` | `10000` | Ready + delayed + in-flight entries |
| `QUEUE_FULL_RETRY_AFTER_MS` | `1000` | `Retry-After` sent with a `503` when the queue is full |
| `WORKER_CONCURRENCY` | `5` | Entries processed at once, at most 1,000 |
| `MAX_RETRIES` | `3` | Retries after the first attempt |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `200` / `5000` | Backoff base and cap. The base must not exceed the cap |
| `PROCESS_DELAY_MS` | `100` | Simulated processing time |
| `PROCESS_TIMEOUT_MS` | `2000` | Per-attempt timeout. Must be greater than `PROCESS_DELAY_MS` |
| `PROCESS_FAILURE_RATE` | `0` | Share of attempts that fail, for demonstrating retries |
| `SHUTDOWN_DRAIN_MS` | `10000` | How long shutdown lets the queue drain |
| `OTEL_*` | | Standard OpenTelemetry configuration |

An invalid value stops start-up with one line on STDERR naming each variable.

## Tests

```bash
pnpm test
```

158 tests, under two seconds. They cover:

- configuration parsing: defaults, blank values, rejected values and combinations, API key rules;
- the rate limiter against an injected clock, including charging more than one unit;
- the queue: ordering, capacity, parked receivers, abort, delayed retries, settle-once;
- the simulated processor: the delay, the STDOUT line, failures, cancellation, and waiting when STDOUT is backed up;
- the worker: the concurrency limit, retry then success, dead-lettering after four attempts, backoff not holding a slot, timeouts, stopping;
- the HTTP layer with supertest: every status code above, middleware order, and the three rate limits (per key, per entry, per client address);
- the metrics, with an in-memory metric exporter: every counter and gauge above;
- the trace shape, with an in-memory span exporter: parent/child across the queue, the four required attributes, ERROR status and recorded exceptions on failed attempts;
- the shutdown order and the shared drain budget, against an injected clock;
- the service as a child process, started from source the way `pnpm dev` starts it: a batch ingested, traced, measured and drained on SIGTERM; a shutdown that has to dead-letter what it could not process; and the two start-up failures (invalid configuration, port already in use).

The HTTP SERVER span comes from auto-instrumentation, so it is checked in the child-process test with the console exporter, not with the in-memory exporter the other trace tests use.

## Future improvements

In the order I would do them. The first four I left out on purpose: the assignment allows in-memory stores, and each of them needs infrastructure the reviewer would have to run.

1. Put a durable queue behind the `LogQueue` port (SQS or Redis Streams). This is the biggest gap. A `202` would then mean "stored" instead of "held in memory", and a crash would no longer lose the queue. I did not build it because it is hours of work plus infrastructure for the reviewer to run, and a library such as BullMQ would take over the concurrency and retry logic the assignment asks to see. It would also be the first real test of the port, which so far has one implementation.
2. Move the API keys and the rate limiter out of the process. With N replicas a key gets N × 10 requests per second, and keys only change with a restart. A key store in a database would also allow rotation, expiry and limits per key. Today every key gets the same limits.
3. Stop one key from starving the others. The queue is shared, so a key that sends full batches can fill it and cause `503`s for everyone. This needs per-key queues or a share of the capacity per key. Every job already carries its `keyId`.
4. Deduplicate client retries. A client that times out and resends a batch gets it ingested twice, under a new `batchId`. Fixing that takes an `Idempotency-Key` header and a store. On the consumer side `job.id` (`batchId:index`) is already the dedupe key.
5. Bound the queue in bytes. The capacity counts entries, so the worst case at the defaults is somewhere between 0.5 and 1 GB. Counting bytes at publish would make the limit match what the process can hold.
6. Pause the workers when whatever the processor depends on is down. Today a sustained outage dead-letters every entry within a couple of seconds. A circuit breaker would leave entries on the queue until attempts succeed again.
7. Give dead letters somewhere to go. They are JSON lines on STDERR, which is enough to not lose them but not enough to replay them. A dead-letter queue and a small replay command would do it.
8. Add histograms for queue wait and processing time. `queue.wait_ms` exists only as a span attribute, so its percentiles depend on which traces were sampled.
9. Rework tracing for volume: span links instead of one long-lived trace per batch, and tail sampling in a collector so that traces with errors are kept while the rest are sampled down.
10. Offer partial success as an option. All-or-nothing validation is simple for the client, but an agent with one malformed record in 500 has to repair or drop the whole batch.

Smaller things: CI that runs lint, type-check, the tests and the Docker build (I skipped it for a take-home); a contract test suite for the `LogQueue` port, so that a second adapter has to pass what the in-memory one passes; sending the service's own logs over OTLP so they sit next to the traces in Dash0 (today `OTEL_LOGS_EXPORTER` defaults to `none` and logs go to STDOUT and STDERR); bounds on `timestamp`, which accepts any valid date, including one centuries away; and an OpenAPI description of the endpoint.
