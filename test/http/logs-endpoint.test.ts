import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogJob, LogQueue, PublishResult } from '../../src/domain/ports';
import { createApp, type AppDeps } from '../../src/http/app';
import { InMemoryApiKeyStore } from '../../src/infrastructure/in-memory-api-key-store';
import { TokenBucketRateLimiter } from '../../src/infrastructure/token-bucket-rate-limiter';
import { record } from '../support/fixtures';

const KEY = 'test-secret';
const OTHER_KEY = 'other-secret';
const auth = { Authorization: `Bearer ${KEY}` };

class RecordingQueue implements LogQueue {
    readonly published: LogJob[] = [];
    result: PublishResult = { ok: true };

    async publish(jobs: readonly LogJob[]): Promise<PublishResult> {
        if (this.result.ok) this.published.push(...jobs);
        return this.result;
    }

    async receive() {
        return [];
    }
}

function build(overrides: Partial<AppDeps> = {}) {
    const queue = new RecordingQueue();
    const clock = { now: 1_700_000_000_000 };
    const app = createApp({
        keys: new InMemoryApiKeyStore([
            { id: 'tenant-a', secret: KEY },
            { id: 'tenant-b', secret: OTHER_KEY },
        ]),
        limiter: new TokenBucketRateLimiter({ ratePerSec: 10, burst: 10, now: () => clock.now }),
        queue,
        maxBodyBytes: 100_000,
        maxBatchEntries: 5,
        now: () => clock.now,
        ...overrides,
    });
    return { app, queue, clock };
}

const post = (app: ReturnType<typeof createApp>, body: unknown, headers: Record<string, string> = auth) =>
    request(app)
        .post('/logs/json')
        .set(headers)
        .send(body as object);

afterEach(() => {
    vi.restoreAllMocks();
});

describe('POST /logs/json', () => {
    describe('happy path', () => {
        it('accepts a valid batch with 202 and enqueues one job per entry', async () => {
            const { app, queue, clock } = build();

            const res = await post(app, [record(), record({ level: 'info', message: 'second', meta: undefined })]);

            expect(res.status).toBe(202);
            expect(res.body).toEqual({ accepted: 2, batchId: expect.any(String) });
            expect(queue.published).toHaveLength(2);
            expect(queue.published[0]).toEqual({
                id: `${res.body.batchId}:0`,
                keyId: 'tenant-a',
                record: record(),
                headers: {},
                enqueuedAt: clock.now,
            });
            expect(queue.published[1].id).toBe(`${res.body.batchId}:1`);
        });

        it('normalises the level to lowercase and keeps extra meta fields', async () => {
            const { app, queue } = build();

            const res = await post(app, [
                { ...record(), level: 'ERROR', meta: { service: 'api', region: 'eu', retries: 2 } },
            ]);

            expect(res.status).toBe(202);
            expect(queue.published[0].record.level).toBe('error');
            expect(queue.published[0].record.meta).toEqual({ service: 'api', region: 'eu', retries: 2 });
        });
    });

    describe('authentication', () => {
        it.each([
            ['no Authorization header', {}],
            ['a non-Bearer scheme', { Authorization: `Basic ${KEY}` }],
            ['an empty Bearer token', { Authorization: 'Bearer ' }],
            ['an unknown key', { Authorization: 'Bearer nope' }],
        ])('rejects %s with 401 and a Bearer challenge', async (_name, headers) => {
            const { app, queue } = build();

            const res = await post(app, [record()], headers);

            expect(res.status).toBe(401);
            expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
            expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
            expect(queue.published).toHaveLength(0);
        });

        it('fails closed with 503 when the key store is unavailable', async () => {
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const { app, queue } = build({
                keys: { findByHash: async () => Promise.reject(new Error('db down')) },
            });

            const res = await post(app, [record()]);

            expect(res.status).toBe(503);
            expect(res.body.detail).toBe('Authentication is temporarily unavailable.');
            expect(res.headers['retry-after']).toBe('1');
            expect(queue.published).toHaveLength(0);
        });
    });

    describe('rate limiting', () => {
        it('returns 429 with Retry-After once a key exceeds its limit, without affecting other keys', async () => {
            const { app, queue } = build();
            for (let i = 0; i < 10; i += 1) expect((await post(app, [record()])).status).toBe(202);

            const limited = await post(app, [record()]);
            const other = await post(app, [record()], { Authorization: `Bearer ${OTHER_KEY}` });

            expect(limited.status).toBe(429);
            expect(limited.headers['retry-after']).toBe('1');
            expect(other.status).toBe(202);
            expect(queue.published).toHaveLength(11);
        });

        it('lets requests through again as the bucket refills', async () => {
            const { app, clock } = build();
            for (let i = 0; i < 10; i += 1) await post(app, [record()]);
            expect((await post(app, [record()])).status).toBe(429);

            clock.now += 100;

            expect((await post(app, [record()])).status).toBe(202);
        });

        it('fails open when the limiter itself is unavailable', async () => {
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const { app } = build({ limiter: { consume: async () => Promise.reject(new Error('redis down')) } });

            expect((await post(app, [record()])).status).toBe(202);
        });
    });

    describe('entry rate limiting', () => {
        function buildWithEntryLimit(perSec: number, burst: number) {
            const clock = { now: 0 };
            const entryLimiter = new TokenBucketRateLimiter({ ratePerSec: perSec, burst, now: () => clock.now });
            return { ...build({ entryLimiter }), clock };
        }
        const entries = (count: number) => Array.from({ length: count }, () => record());

        it('charges one unit per entry and answers 429 once the key has used its budget', async () => {
            const { app, queue, clock } = buildWithEntryLimit(5, 5);

            expect((await post(app, entries(3))).status).toBe(202);
            const limited = await post(app, entries(3));

            expect(limited.status).toBe(429);
            expect(limited.body.detail).toMatch(/^Entry rate limit exceeded/);
            expect(limited.headers['retry-after']).toBe('1');
            expect(queue.published).toHaveLength(3);

            clock.now += 200;
            expect((await post(app, entries(3))).status).toBe(202);
        });

        it('keeps a separate entry budget per key', async () => {
            const { app } = buildWithEntryLimit(5, 5);
            await post(app, entries(5));

            expect((await post(app, entries(1))).status).toBe(429);
            expect((await post(app, entries(5), { Authorization: `Bearer ${OTHER_KEY}` })).status).toBe(202);
        });

        it('does not charge for a batch that fails validation', async () => {
            const { app } = buildWithEntryLimit(5, 5);

            expect((await post(app, [record(), { level: 'info' }, record(), record(), record()])).status).toBe(400);
            expect((await post(app, entries(5))).status).toBe(202);
        });

        it('fails open when the entry limiter is unavailable', async () => {
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const { app } = build({ entryLimiter: { consume: async () => Promise.reject(new Error('redis down')) } });

            expect((await post(app, entries(2))).status).toBe(202);
        });

        it('does not limit entries when no entry limiter is configured', async () => {
            const { app, queue } = build();

            for (let i = 0; i < 3; i += 1) expect((await post(app, entries(5))).status).toBe(202);
            expect(queue.published).toHaveLength(15);
        });
    });

    describe('rate limiting by client address', () => {
        const addressLimiter = () => new TokenBucketRateLimiter({ ratePerSec: 2, burst: 2, now: () => 0 });
        const from = (app: ReturnType<typeof createApp>, forwardedFor: string) =>
            request(app).post('/logs/json').set(auth).set('X-Forwarded-For', forwardedFor).send([record()]);

        it('bounds requests that carry no valid key, before the key is looked up', async () => {
            const findByHash = vi.fn(async () => null);
            const { app } = build({ addressLimiter: addressLimiter(), keys: { findByHash } });
            const bad = { Authorization: 'Bearer wrong' };

            expect((await post(app, [record()], bad)).status).toBe(401);
            expect((await post(app, [record()], bad)).status).toBe(401);
            const limited = await post(app, [record()], bad);

            expect(limited.status).toBe(429);
            expect(limited.body.detail).toBe('Too many requests from this address.');
            expect(limited.headers['retry-after']).toBe('1');
            expect(findByHash).toHaveBeenCalledTimes(2);
        });

        it('ignores X-Forwarded-For unless a proxy is trusted, so a client cannot pick its own bucket', async () => {
            const { app } = build({ addressLimiter: addressLimiter() });

            expect((await from(app, '203.0.113.1')).status).toBe(202);
            expect((await from(app, '203.0.113.2')).status).toBe(202);
            expect((await from(app, '203.0.113.3')).status).toBe(429);
        });

        it('limits each forwarded client separately once the proxy is trusted', async () => {
            const { app } = build({ addressLimiter: addressLimiter(), trustProxyHops: 1 });

            expect((await from(app, '203.0.113.1')).status).toBe(202);
            expect((await from(app, '203.0.113.1')).status).toBe(202);
            expect((await from(app, '203.0.113.1')).status).toBe(429);
            expect((await from(app, '203.0.113.2')).status).toBe(202);
        });

        it('does not limit by address when no address limiter is configured', async () => {
            const { app } = build();

            for (let i = 0; i < 5; i += 1) {
                expect((await post(app, [record()], { Authorization: 'Bearer wrong' })).status).toBe(401);
            }
        });
    });

    describe('middleware order', () => {
        it('answers 401, not 400 or 413, to an unauthenticated request with a bad body', async () => {
            const { app } = build({ maxBodyBytes: 10 });

            const res = await request(app)
                .post('/logs/json')
                .set('Content-Type', 'application/json')
                .send('{"this is not": "an array and is over the limit"}');

            expect(res.status).toBe(401);
        });

        it('answers 429, not 400, to a throttled request whose body cannot be parsed', async () => {
            const { app } = build();
            for (let i = 0; i < 10; i += 1) await post(app, [record()]);

            const res = await request(app)
                .post('/logs/json')
                .set(auth)
                .set('Content-Type', 'application/json')
                .send('[{"timestamp": ');

            expect(res.status).toBe(429);
        });
    });

    describe('validation', () => {
        it.each([
            ['an object instead of an array', { not: 'an array' }],
            ['an empty array', []],
        ])('rejects %s with 400', async (_name, body) => {
            const { app, queue } = build();

            const res = await post(app, body);

            expect(res.status).toBe(400);
            expect(queue.published).toHaveLength(0);
        });

        it('rejects a timestamp padded with fraction digits before it can reach the queue', async () => {
            const { app, queue } = build();
            const padded = `2024-11-01T12:00:00.${'0'.repeat(5_000)}Z`;

            const res = await post(app, [{ timestamp: padded, level: 'info', message: 'm' }]);

            expect(res.status).toBe(400);
            expect(res.body.errors.map((issue: { pointer: string }) => issue.pointer)).toEqual(['/0/timestamp']);
            expect(queue.published).toHaveLength(0);
        });

        it('accepts a nanosecond timestamp with a numeric offset', async () => {
            const { app } = build();

            const res = await post(app, [
                { timestamp: '2024-11-01T12:00:00.123456789+05:30', level: 'info', message: 'm' },
            ]);

            expect(res.status).toBe(202);
        });

        it('rejects the whole batch when one entry is invalid, pointing at each problem', async () => {
            const { app, queue } = build();

            const res = await post(app, [
                record(),
                { timestamp: 'yesterday', level: 'loud', message: '' },
                { ...record(), meta: { service: 'api', nested: { not: 'allowed' } } },
            ]);

            expect(res.status).toBe(400);
            expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
            expect(res.body.errors.map((e: { pointer: string }) => e.pointer).sort()).toEqual([
                '/1/level',
                '/1/message',
                '/1/timestamp',
                '/2/meta/nested',
            ]);
            expect(queue.published).toHaveLength(0);
        });

        it('rejects entries missing required fields', async () => {
            const { app } = build();

            const res = await post(app, [{ level: 'info' }]);

            expect(res.status).toBe(400);
            expect(res.body.errors.map((e: { pointer: string }) => e.pointer).sort()).toEqual([
                '/0/message',
                '/0/timestamp',
            ]);
        });

        it('rejects an unknown top-level field instead of silently dropping it', async () => {
            const { app, queue } = build();

            const res = await post(app, [{ ...record(), trace_id: 'abc' }]);

            expect(res.status).toBe(400);
            expect(res.body.errors).toEqual([{ pointer: '/0', message: expect.stringContaining('trace_id') }]);
            expect(queue.published).toHaveLength(0);
        });

        it('rejects meta with too many keys or an over-long key, without echoing the keys back', async () => {
            const { app } = build();
            const manyKeys = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, { nested: true }]));

            const res = await post(app, [
                { ...record(), meta: manyKeys },
                { ...record(), meta: { ['x'.repeat(129)]: 'v' } },
            ]);

            expect(res.status).toBe(400);
            expect(res.body.errors.map((e: { pointer: string }) => e.pointer)).toEqual(['/0/meta', '/1/meta']);
        });

        it('rejects a "__proto__" key in meta instead of silently dropping it', async () => {
            const { app, queue } = build();

            // Sent as text: an object literal would set the prototype, not an own "__proto__" key.
            const res = await request(app)
                .post('/logs/json')
                .set(auth)
                .set('Content-Type', 'application/json')
                .send(
                    '[{"timestamp":"2024-11-01T12:00:00Z","level":"info","message":"m","meta":{"__proto__":"x","service":"s"}}]',
                );

            expect(res.status).toBe(400);
            expect(res.body.errors).toEqual([{ pointer: '/0/meta', message: expect.stringContaining('__proto__') }]);
            expect(queue.published).toHaveLength(0);
        });

        it('keeps the error response small when a record has thousands of unknown fields', async () => {
            const { app } = build();
            const unknown = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`unknown_field_${i}`, 1]));

            const res = await post(app, [{ ...record(), ...unknown }]);

            expect(res.status).toBe(400);
            expect(res.body.errors).toHaveLength(1);
            expect(res.body.errors[0].message.length).toBeLessThanOrEqual(200);
            expect(res.text.length).toBeLessThan(1_000);
        });

        it('accepts meta at the key limit', async () => {
            const { app } = build();
            const meta = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, i]));

            expect((await post(app, [{ ...record(), meta }])).status).toBe(202);
        });

        it('answers 400, not 415, to a JSON request with no body', async () => {
            const { app } = build();

            const res = await request(app).post('/logs/json').set(auth).set('Content-Type', 'application/json');

            expect(res.status).toBe(400);
        });

        it('rejects malformed JSON with 400', async () => {
            const { app } = build();

            const res = await request(app)
                .post('/logs/json')
                .set(auth)
                .set('Content-Type', 'application/json')
                .send('[{"timestamp": ');

            expect(res.status).toBe(400);
            expect(res.body.title).toBe('Bad Request');
        });

        it('rejects a non-JSON content type with 415', async () => {
            const { app } = build();

            const res = await request(app).post('/logs/json').set(auth).set('Content-Type', 'text/plain').send('hello');

            expect(res.status).toBe(415);
        });

        it('rejects a batch with too many entries with 413', async () => {
            const { app, queue } = build();

            const res = await post(
                app,
                Array.from({ length: 6 }, () => record()),
            );

            expect(res.status).toBe(413);
            expect(queue.published).toHaveLength(0);
        });

        it('rejects a body over the size limit with 413', async () => {
            const { app } = build({ maxBodyBytes: 200 });

            const res = await post(app, [record({ message: 'x'.repeat(500) })]);

            expect(res.status).toBe(413);
        });
    });

    describe('backpressure', () => {
        it('returns 503 with Retry-After when the queue is full', async () => {
            const { app, queue } = build();
            queue.result = { ok: false, reason: 'full', retryAfterMs: 2500 };

            const res = await post(app, [record()]);

            expect(res.status).toBe(503);
            expect(res.headers['retry-after']).toBe('3');
        });

        it('returns 503 when publishing throws', async () => {
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const { app } = build({
                queue: { publish: async () => Promise.reject(new Error('broker down')), receive: async () => [] },
            });

            expect((await post(app, [record()])).status).toBe(503);
        });
    });

    describe('draining', () => {
        it('refuses new batches and reports not ready once shutdown has begun', async () => {
            const { app, queue } = build({ isDraining: () => true });

            expect((await post(app, [record()])).status).toBe(503);
            expect((await request(app).get('/readyz')).status).toBe(503);
            expect(queue.published).toHaveLength(0);
        });

        it('stays live while draining, so nothing restarts the process mid-drain', async () => {
            const { app } = build({ isDraining: () => true });

            expect((await request(app).get('/livez')).status).toBe(200);
        });
    });
});

describe('other routes', () => {
    it.each(['/livez', '/readyz'])('GET %s is unauthenticated and returns 200', async (path) => {
        const { app } = build();

        const res = await request(app).get(path);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
    });

    it('answers 405 with an Allow header to another method on /logs/json', async () => {
        const { app } = build();

        const res = await request(app).get('/logs/json');

        expect(res.status).toBe(405);
        expect(res.headers.allow).toBe('POST');
        expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
        expect(res.body.title).toBe('Method Not Allowed');
    });

    it('unknown routes return a 404 problem document', async () => {
        const { app } = build();

        const res = await request(app).get('/nope');

        expect(res.status).toBe(404);
        expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    });
});
