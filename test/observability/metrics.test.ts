import { metrics, type Attributes } from '@opentelemetry/api';
import {
    AggregationTemporality,
    InMemoryMetricExporter,
    MeterProvider,
    PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/http/app';
import { InMemoryApiKeyStore } from '../../src/infrastructure/in-memory-api-key-store';
import { TokenBucketRateLimiter } from '../../src/infrastructure/token-bucket-rate-limiter';
import { observeQueue, recordDeadLetter } from '../../src/observability/metrics';
import { startWorker } from '../../src/processing/worker';
import { ScriptedProcessor, queueWithDeadLetters, record } from '../support/fixtures';

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
// Never exports on its own within a test run: every collection below is an explicit flush.
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
const provider = new MeterProvider({ readers: [reader] });

beforeAll(() => {
    metrics.setGlobalMeterProvider(provider);
});

afterEach(() => {
    vi.restoreAllMocks();
});

afterAll(async () => {
    await provider.shutdown();
    metrics.disable();
});

interface Point {
    value: number;
    attributes: Attributes;
}

/** The latest value of every data point, by metric name. Counters are cumulative over the whole file. */
async function collect(): Promise<Record<string, Point[]>> {
    exporter.reset();
    await reader.forceFlush();
    const byName: Record<string, Point[]> = {};
    for (const resourceMetrics of exporter.getMetrics()) {
        for (const scope of resourceMetrics.scopeMetrics) {
            for (const metric of scope.metrics) {
                byName[metric.descriptor.name] = metric.dataPoints.map((point) => ({
                    value: point.value as number,
                    attributes: point.attributes,
                }));
            }
        }
    }
    return byName;
}

const valueOf = (points: Point[] | undefined, attributes: Attributes = {}) =>
    points?.find((point) => Object.entries(attributes).every(([key, value]) => point.attributes[key] === value))?.value;

describe('metrics', () => {
    it('counts accepted entries and processing attempts by outcome', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const { queue } = queueWithDeadLetters();
        const app = createApp({
            keys: new InMemoryApiKeyStore([{ id: 'tenant-a', secret: 'secret' }]),
            limiter: new TokenBucketRateLimiter({ ratePerSec: 100, burst: 100 }),
            queue,
            maxBodyBytes: 100_000,
            maxBatchEntries: 100,
        });
        // "flaky" fails once and then succeeds; "poison" fails its first attempt and its only retry.
        const worker = startWorker({
            queue,
            processor: new ScriptedProcessor({ flaky: 1, poison: Infinity }),
            concurrency: 2,
            maxRetries: 1,
            backoffMs: () => 0,
            processTimeoutMs: 1000,
        });

        const res = await request(app)
            .post('/logs/json')
            .set('Authorization', 'Bearer secret')
            .send([record({ message: 'fine' }), record({ message: 'flaky' }), record({ message: 'poison' })]);
        expect(res.status).toBe(202);
        await vi.waitFor(() => expect(queue.outstanding).toBe(0));
        await worker.stop();

        const collected = await collect();
        expect(valueOf(collected['ingestion.entries.accepted'])).toBe(3);
        const attempts = collected['ingestion.processing.attempts'];
        expect(valueOf(attempts, { 'worker.outcome': 'processed' })).toBe(2);
        expect(valueOf(attempts, { 'worker.outcome': 'retry' })).toBe(2);
        expect(valueOf(attempts, { 'worker.outcome': 'dead_lettered' })).toBe(1);
    });

    it('does not count entries the queue refused', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const before = valueOf((await collect())['ingestion.entries.accepted']) ?? 0;
        const { queue } = queueWithDeadLetters(1);
        const app = createApp({
            keys: new InMemoryApiKeyStore([{ id: 'tenant-a', secret: 'secret' }]),
            limiter: new TokenBucketRateLimiter({ ratePerSec: 100, burst: 100 }),
            queue,
            maxBodyBytes: 100_000,
            maxBatchEntries: 100,
        });

        const res = await request(app)
            .post('/logs/json')
            .set('Authorization', 'Bearer secret')
            .send([record(), record()]);

        expect(res.status).toBe(503);
        expect(valueOf((await collect())['ingestion.entries.accepted']) ?? 0).toBe(before);
    });

    it('counts throttled requests by the limit that refused them', async () => {
        const { queue } = queueWithDeadLetters();
        const fixed = { now: () => 0 };
        const app = createApp({
            keys: new InMemoryApiKeyStore([{ id: 'tenant-a', secret: 'secret' }]),
            addressLimiter: new TokenBucketRateLimiter({ ratePerSec: 4, burst: 4, ...fixed }),
            limiter: new TokenBucketRateLimiter({ ratePerSec: 2, burst: 2, ...fixed }),
            entryLimiter: new TokenBucketRateLimiter({ ratePerSec: 1, burst: 1, ...fixed }),
            queue,
            maxBodyBytes: 100_000,
            maxBatchEntries: 1,
        });
        const send = () => request(app).post('/logs/json').set('Authorization', 'Bearer secret').send([record()]);

        // 1: accepted. 2: out of entries. 3, 4: out of requests for the key. 5: out of requests for the address.
        const statuses = [];
        for (let i = 0; i < 5; i += 1) statuses.push((await send()).status);
        expect(statuses).toEqual([202, 429, 429, 429, 429]);

        const throttled = (await collect())['ingestion.requests.throttled'];
        expect(valueOf(throttled, { 'rate_limit.kind': 'entries' })).toBe(1);
        expect(valueOf(throttled, { 'rate_limit.kind': 'requests' })).toBe(2);
        expect(valueOf(throttled, { 'rate_limit.kind': 'address' })).toBe(1);
    });

    it('counts dead letters by reason', async () => {
        recordDeadLetter('shutdown');
        recordDeadLetter('shutdown');
        recordDeadLetter('exhausted');

        const deadLettered = (await collect())['ingestion.entries.dead_lettered'];
        expect(valueOf(deadLettered, { 'dead_letter.reason': 'shutdown' })).toBe(2);
        expect(valueOf(deadLettered, { 'dead_letter.reason': 'exhausted' })).toBe(1);
    });

    it('reads the queue gauges at collection time', async () => {
        const state = { depth: 7, inFlight: 2 };
        observeQueue(() => state);

        let collected = await collect();
        expect(valueOf(collected['ingestion.queue.depth'])).toBe(7);
        expect(valueOf(collected['ingestion.queue.in_flight'])).toBe(2);

        state.depth = 0;
        collected = await collect();
        expect(valueOf(collected['ingestion.queue.depth'])).toBe(0);
    });
});
