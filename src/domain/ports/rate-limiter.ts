export interface RateLimitDecision {
    allowed: boolean;
    retryAfterMs: number;
}

export interface RateLimiter {
    /**
     * Takes `cost` units (default 1) from the budget of `key`. A cost above the limiter's burst can never be
     * allowed, so whoever configures a limiter must keep its burst at or above the largest cost charged.
     */
    consume(key: string, cost?: number): Promise<RateLimitDecision>;
}
