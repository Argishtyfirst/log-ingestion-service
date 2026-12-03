import { describe, expect, it } from 'vitest';
import { TokenBucketRateLimiter } from '../../src/infrastructure/token-bucket-rate-limiter';

function limiterAt(startMs = 0, options: { ratePerSec?: number; burst?: number } = {}) {
    const clock = { now: startMs };
    const limiter = new TokenBucketRateLimiter({
        ratePerSec: options.ratePerSec ?? 10,
        burst: options.burst ?? 10,
        now: () => clock.now,
    });
    return { limiter, clock };
}

async function consumeMany(limiter: TokenBucketRateLimiter, keyId: string, count: number) {
    const decisions = [];
    for (let i = 0; i < count; i += 1) decisions.push(await limiter.consume(keyId));
    return decisions;
}

describe('TokenBucketRateLimiter', () => {
    it('allows a burst up to the bucket size, then rejects', async () => {
        const { limiter } = limiterAt();
        const decisions = await consumeMany(limiter, 'a', 11);

        expect(decisions.slice(0, 10).every((d) => d.allowed)).toBe(true);
        expect(decisions[10]).toEqual({ allowed: false, retryAfterMs: 100 });
    });

    it('refills at the configured rate', async () => {
        const { limiter, clock } = limiterAt();
        await consumeMany(limiter, 'a', 10);

        clock.now += 99;
        expect((await limiter.consume('a')).allowed).toBe(false);

        clock.now += 1;
        expect((await limiter.consume('a')).allowed).toBe(true);
        expect((await limiter.consume('a')).allowed).toBe(false);
    });

    it('admits at most burst + rate * t requests in any interval', async () => {
        const { limiter, clock } = limiterAt();
        let allowed = 0;
        for (let t = 0; t < 2000; t += 10) {
            clock.now = t;
            if ((await limiter.consume('a')).allowed) allowed += 1;
        }
        expect(allowed).toBeLessThanOrEqual(10 + 10 * 2);
        expect(allowed).toBeGreaterThanOrEqual(29);
    });

    it('never accumulates more than the bucket size while idle', async () => {
        const { limiter, clock } = limiterAt();
        await limiter.consume('a');
        clock.now += 60_000;

        const decisions = await consumeMany(limiter, 'a', 11);
        expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
    });

    it('takes the given cost in one go, or nothing at all', async () => {
        const { limiter, clock } = limiterAt();

        expect(await limiter.consume('a', 4)).toEqual({ allowed: true, retryAfterMs: 0 });
        expect(await limiter.consume('a', 4)).toEqual({ allowed: true, retryAfterMs: 0 });
        // 2 tokens left: a cost of 4 is refused whole, and waits for the 2 that are missing.
        expect(await limiter.consume('a', 4)).toEqual({ allowed: false, retryAfterMs: 200 });
        expect((await limiter.consume('a', 2)).allowed).toBe(true);

        clock.now += 400;
        expect((await limiter.consume('a', 4)).allowed).toBe(true);
    });

    it('tracks each key separately', async () => {
        const { limiter } = limiterAt();
        await consumeMany(limiter, 'a', 10);

        expect((await limiter.consume('a')).allowed).toBe(false);
        expect((await limiter.consume('b')).allowed).toBe(true);
    });

    it('forgets keys whose bucket has refilled, so memory does not grow with every key ever seen', async () => {
        const { limiter, clock } = limiterAt();
        for (let i = 0; i < 500; i += 1) await limiter.consume(`key-${i}`);
        expect(limiter.size).toBe(500);

        clock.now += 10_000;
        for (let i = 0; i < 500; i += 1) await limiter.consume('busy');

        expect(limiter.size).toBe(1);
    });

    it('keeps a throttled key throttled across a sweep', async () => {
        const { limiter } = limiterAt();
        await consumeMany(limiter, 'a', 10);
        for (let i = 0; i < 1000; i += 1) await limiter.consume(`other-${i}`);

        expect((await limiter.consume('a')).allowed).toBe(false);
    });
});
