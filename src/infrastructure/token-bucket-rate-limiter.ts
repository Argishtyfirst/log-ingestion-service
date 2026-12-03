import type { RateLimitDecision, RateLimiter } from '../domain/ports';

interface Bucket {
    tokens: number;
    updatedAt: number;
}

export interface TokenBucketOptions {
    ratePerSec: number;
    burst: number;
    now?: () => number;
}

const SWEEP_EVERY_N_CALLS = 1000;

export class TokenBucketRateLimiter implements RateLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private readonly ratePerMs: number;
    private readonly burst: number;
    private readonly now: () => number;
    private callsSinceSweep = 0;

    constructor(options: TokenBucketOptions) {
        this.ratePerMs = options.ratePerSec / 1000;
        this.burst = options.burst;
        this.now = options.now ?? Date.now;
    }

    get size(): number {
        return this.buckets.size;
    }

    async consume(keyId: string): Promise<RateLimitDecision> {
        const now = this.now();
        this.sweepIfDue(now);

        const bucket = this.buckets.get(keyId) ?? { tokens: this.burst, updatedAt: now };
        bucket.tokens = this.refilled(bucket, now);
        bucket.updatedAt = now;
        this.buckets.set(keyId, bucket);

        if (bucket.tokens < 1) {
            return { allowed: false, retryAfterMs: Math.ceil((1 - bucket.tokens) / this.ratePerMs) };
        }
        bucket.tokens -= 1;
        return { allowed: true, retryAfterMs: 0 };
    }

    private refilled(bucket: Bucket, now: number): number {
        const elapsedMs = Math.max(0, now - bucket.updatedAt);
        return Math.min(this.burst, bucket.tokens + elapsedMs * this.ratePerMs);
    }

    // A full bucket is indistinguishable from an unseen key, so idle keys can be forgotten.
    private sweepIfDue(now: number): void {
        this.callsSinceSweep += 1;
        if (this.callsSinceSweep < SWEEP_EVERY_N_CALLS) return;
        this.callsSinceSweep = 0;
        for (const [keyId, bucket] of this.buckets) {
            if (this.refilled(bucket, now) >= this.burst) this.buckets.delete(keyId);
        }
    }
}
