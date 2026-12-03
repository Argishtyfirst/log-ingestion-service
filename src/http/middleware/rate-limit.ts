import type { RequestHandler, Response } from 'express';
import type { RateLimitDecision, RateLimiter } from '../../domain/ports';
import { errorFields, logger } from '../../observability/logger';
import { recordThrottled, type RateLimitKind } from '../../observability/metrics';
import { clientAddressKey } from '../client-address';
import { sendProblem, setRetryAfter } from '../problem';
import { authenticatedKey } from './authenticate';

export interface Charge {
    limiter: RateLimiter;
    limit: RateLimitKind;
    key: string;
    cost?: number;
    /** Sent to the client with the 429. */
    detail: string;
}

/**
 * True when the request may proceed; otherwise the 429 has already been sent.
 * Fails open: the bounded queue still protects the process when a limiter is down.
 */
export async function withinLimit(res: Response, charge: Charge): Promise<boolean> {
    let decision: RateLimitDecision;
    try {
        decision = await charge.limiter.consume(charge.key, charge.cost ?? 1);
    } catch (err) {
        logger.warn('rate limiter unavailable, allowing request', { limit: charge.limit, ...errorFields(err) });
        return true;
    }

    if (decision.allowed) return true;
    recordThrottled(charge.limit);
    setRetryAfter(res, decision.retryAfterMs);
    sendProblem(res, 429, charge.detail);
    return false;
}

/**
 * One unit per request, charged to the client address. Runs before authentication, so it also bounds
 * requests that carry no key or a wrong one. `req.ip` is only the real client behind a proxy when
 * Express has been told how many proxies to trust.
 */
export function rateLimitByAddress(limiter: RateLimiter): RequestHandler {
    return async (req, res, next) => {
        const allowed = await withinLimit(res, {
            limiter,
            limit: 'address',
            key: clientAddressKey(req.ip),
            detail: 'Too many requests from this address.',
        });
        if (allowed) next();
    };
}

/** One unit per request, charged to the authenticated key. */
export function rateLimit(limiter: RateLimiter): RequestHandler {
    return async (_req, res, next) => {
        const allowed = await withinLimit(res, {
            limiter,
            limit: 'requests',
            key: authenticatedKey(res).id,
            detail: 'Rate limit exceeded for this API key.',
        });
        if (allowed) next();
    };
}
