import type { RequestHandler } from 'express';
import type { RateLimitDecision, RateLimiter } from '../../domain/ports';
import { errorFields, logger } from '../../observability/logger';
import { sendProblem, setRetryAfter } from '../problem';
import { authenticatedKey } from './authenticate';

export function rateLimit(limiter: RateLimiter): RequestHandler {
    return async (_req, res, next) => {
        let decision: RateLimitDecision;
        try {
            decision = await limiter.consume(authenticatedKey(res).id);
        } catch (err) {
            // Fail open: the bounded queue still protects the process when the limiter is down.
            logger.warn('rate limiter unavailable, allowing request', errorFields(err));
            return next();
        }

        if (!decision.allowed) {
            setRetryAfter(res, decision.retryAfterMs);
            return sendProblem(res, 429, 'Rate limit exceeded for this API key.');
        }
        next();
    };
}
