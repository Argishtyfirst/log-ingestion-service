import { SpanKind, SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LogJob, LogQueue } from '../../src/domain/ports';
import { createApp } from '../../src/http/app';
import { InMemoryApiKeyStore } from '../../src/infrastructure/in-memory-api-key-store';
import { TokenBucketRateLimiter } from '../../src/infrastructure/token-bucket-rate-limiter';
import { enqueueBatch } from '../../src/ingestion/enqueue-batch';
import { startWorker } from '../../src/processing/worker';
import { ScriptedProcessor, queueWithDeadLetters, record } from '../support/fixtures';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(
        new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
    );
    trace.setGlobalTracerProvider(provider);
});

afterEach(() => {
    exporter.reset();
    vi.restoreAllMocks();
});

afterAll(async () => {
    await provider.shutdown();
    trace.disable();
    propagation.disable();
    context.disable();
});

function setup(failures: Record<string, number> = {}) {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { queue, deadLetters } = queueWithDeadLetters();
    const app = createApp({
        keys: new InMemoryApiKeyStore([{ id: 'tenant-a', secret: 'secret' }]),
        limiter: new TokenBucketRateLimiter({ ratePerSec: 100, burst: 100 }),
        queue,
        maxBodyBytes: 100_000,
        maxBatchEntries: 100,
    });
    const worker = startWorker({
        queue,
        processor: new ScriptedProcessor(failures),
        concurrency: 2,
        maxRetries: 3,
        backoffMs: () => 0,
        processTimeoutMs: 1000,
    });
    const send = (body: unknown) =>
        request(app)
            .post('/logs/json')
            .set('Authorization', 'Bearer secret')
            .send(body as object);
    const drained = () => vi.waitFor(() => expect(queue.outstanding).toBe(0));
    return { send, drained, worker, deadLetters };
}

const spans = () => exporter.getFinishedSpans();
const byKind = (kind: SpanKind) => spans().filter((span) => span.kind === kind);
const byMessage = (message: string) =>
    byKind(SpanKind.CONSUMER)
        .filter((span) => String(span.attributes['messaging.message.id']).endsWith(message))
        .sort((a, b) => Number(a.attributes['worker.retry_count']) - Number(b.attributes['worker.retry_count']));

function exceptionEvents(span: ReadableSpan) {
    return span.events.filter((event) => event.name === 'exception');
}

describe('trace shape', () => {
    it('carries the trace context across the queue, but not baggage the client sent', async () => {
        const published: LogJob[] = [];
        const queue: LogQueue = {
            publish: async (jobs) => {
                published.push(...jobs);
                return { ok: true };
            },
            receive: async () => [],
        };
        const baggage = propagation.createBaggage({ tenant: { value: 'x'.repeat(2000) } });

        await context.with(propagation.setBaggage(context.active(), baggage), () =>
            enqueueBatch({ queue, keyId: 'tenant-a', records: [record()], enqueuedAt: 0 }),
        );

        expect(Object.keys(published[0].headers)).toEqual(['traceparent']);
    });

    it('creates one CONSUMER span per entry as a child of the PRODUCER span that enqueued it', async () => {
        const { send, drained, worker } = setup();

        await send([record({ message: 'a' }), record({ message: 'b', level: 'info', meta: { host: 'h' } })]);
        await drained();
        await worker.stop();

        const [producer] = byKind(SpanKind.PRODUCER);
        const consumers = byKind(SpanKind.CONSUMER);
        expect(byKind(SpanKind.PRODUCER)).toHaveLength(1);
        expect(consumers).toHaveLength(2);

        expect(producer.name).toBe('send logs.ingest');
        expect(producer.attributes['messaging.batch.message_count']).toBe(2);

        for (const consumer of consumers) {
            expect(consumer.name).toBe('process logs.ingest');
            expect(consumer.spanContext().traceId).toBe(producer.spanContext().traceId);
            expect(consumer.parentSpanContext?.spanId).toBe(producer.spanContext().spanId);
            expect(consumer.status.code).toBe(SpanStatusCode.UNSET);
            expect(consumer.attributes['worker.outcome']).toBe('processed');
        }
    });

    it('sets the attributes the assignment asks for', async () => {
        const { send, drained, worker } = setup();

        await send([record({ message: 'a' })]);
        await drained();
        await worker.stop();

        const [consumer] = byKind(SpanKind.CONSUMER);
        expect(consumer.attributes).toMatchObject({
            'log.level': 'error',
            'log.service': 'disk-monitor',
            'queue.depth': 0,
            'worker.retry_count': 0,
        });
        expect(consumer.attributes['messaging.message.id']).toMatch(/:0$/);
    });

    it('omits log.service when the entry has no meta.service', async () => {
        const { send, drained, worker } = setup();

        await send([record({ message: 'a', meta: { host: 'only-host' } }), record({ message: 'b', meta: undefined })]);
        await drained();
        await worker.stop();

        for (const consumer of byKind(SpanKind.CONSUMER)) {
            expect(consumer.attributes).not.toHaveProperty('log.service');
        }
    });

    it('reports queue.depth as the number of entries still waiting at pick-up', async () => {
        const { send, drained, worker } = setup();

        await send(Array.from({ length: 5 }, (_, index) => record({ message: String(index) })));
        await drained();
        await worker.stop();

        const depths = byKind(SpanKind.CONSUMER).map((span) => span.attributes['queue.depth']);
        expect([...depths].sort()).toEqual([0, 1, 2, 3, 4]);
    });

    it('creates one span per attempt: failed attempts are ERROR with a recorded exception', async () => {
        const { send, drained, worker } = setup({ flaky: 2 });

        await send([record({ message: 'flaky' })]);
        await drained();
        await worker.stop();

        const attempts = byMessage(':0');
        expect(attempts.map((span) => span.attributes['worker.retry_count'])).toEqual([0, 1, 2]);
        expect(attempts.map((span) => span.attributes['worker.outcome'])).toEqual(['retry', 'retry', 'processed']);
        expect(attempts.map((span) => span.status.code)).toEqual([
            SpanStatusCode.ERROR,
            SpanStatusCode.ERROR,
            SpanStatusCode.UNSET,
        ]);

        const [producer] = byKind(SpanKind.PRODUCER);
        for (const failed of attempts.slice(0, 2)) {
            expect(failed.status.message).toBe('Error: boom: flaky');
            expect(failed.attributes['error.type']).toBe('Error');
            expect(exceptionEvents(failed)).toHaveLength(1);
            expect(exceptionEvents(failed)[0].attributes).toMatchObject({
                'exception.type': 'Error',
                'exception.message': 'boom: flaky',
            });
            expect(failed.parentSpanContext?.spanId).toBe(producer.spanContext().spanId);
        }
        expect(exceptionEvents(attempts[2])).toHaveLength(0);
    });

    it('marks the final attempt as dead-lettered after 1 + 3 attempts', async () => {
        const { send, drained, worker, deadLetters } = setup({ poison: Infinity });

        await send([record({ message: 'poison' })]);
        await drained();
        await worker.stop();

        const attempts = byMessage(':0');
        expect(attempts.map((span) => span.attributes['worker.retry_count'])).toEqual([0, 1, 2, 3]);
        expect(attempts.map((span) => span.attributes['worker.outcome'])).toEqual([
            'retry',
            'retry',
            'retry',
            'dead_lettered',
        ]);
        expect(attempts.every((span) => span.status.code === SpanStatusCode.ERROR)).toBe(true);
        expect(deadLetters).toHaveLength(1);
    });

    it('marks the PRODUCER span as an error when the queue is full', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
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
        const [producer] = byKind(SpanKind.PRODUCER);
        expect(producer.status).toEqual({ code: SpanStatusCode.ERROR, message: 'queue full' });
        expect(producer.attributes['error.type']).toBe('queue_full');
        expect(byKind(SpanKind.CONSUMER)).toHaveLength(0);
    });

    it('puts the key id on the request span, and never the key or the log message on any span', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const { queue } = queueWithDeadLetters();
        const app = createApp({
            keys: new InMemoryApiKeyStore([{ id: 'tenant-a', secret: 'k3y-s3cr3t-value' }]),
            limiter: new TokenBucketRateLimiter({ ratePerSec: 100, burst: 100 }),
            queue,
            maxBodyBytes: 100_000,
            maxBatchEntries: 100,
        });
        // Stands in for the SERVER span the http instrumentation creates in production.
        const server = express();
        server.use((_req, res, next) =>
            trace.getTracer('test').startActiveSpan('SERVER', { kind: SpanKind.SERVER }, (span) => {
                res.on('finish', () => span.end());
                next();
            }),
        );
        server.use(app);
        const worker = startWorker({
            queue,
            processor: new ScriptedProcessor(),
            concurrency: 1,
            maxRetries: 3,
            backoffMs: () => 0,
            processTimeoutMs: 1000,
        });

        await request(server)
            .post('/logs/json')
            .set('Authorization', 'Bearer k3y-s3cr3t-value')
            .send([record({ message: 'a-very-private-message' })]);
        await vi.waitFor(() => expect(queue.outstanding).toBe(0));
        await worker.stop();

        const [serverSpan] = byKind(SpanKind.SERVER);
        expect(serverSpan.attributes['app.api_key.id']).toBe('tenant-a');

        const serialised = JSON.stringify(spans().map((span) => [span.attributes, span.status, span.events]));
        expect(serialised).not.toContain('k3y-s3cr3t-value');
        expect(serialised).not.toContain('a-very-private-message');
    });
});
