export interface RateLimitDecision {
    allowed: boolean;
    retryAfterMs: number;
}

export interface RateLimiter {
    consume(keyId: string): Promise<RateLimitDecision>;
}
