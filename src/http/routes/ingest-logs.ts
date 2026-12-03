import type { RequestHandler } from 'express';
import type { LogQueue, RateLimiter } from '../../domain/ports';
import { enqueueBatch, type EnqueueBatchResult } from '../../ingestion/enqueue-batch';
import { errorFields, logger } from '../../observability/logger';
import { authenticatedKey } from '../middleware/authenticate';
import { withinLimit } from '../middleware/rate-limit';
import { sendProblem, setRetryAfter } from '../problem';
import { validateLogBatch } from '../schemas/log-batch';

export interface IngestLogsDeps {
    queue: LogQueue;
    maxBatchEntries: number;
    now: () => number;
    /** Optional budget of entries per key. The request limiter cannot count entries: it runs before the body is read. */
    entryLimiter?: RateLimiter;
}

export function ingestLogs({ queue, maxBatchEntries, now, entryLimiter }: IngestLogsDeps): RequestHandler {
    return async (req, res) => {
        const batch = validateLogBatch(req.body, maxBatchEntries);
        if (!batch.ok) {
            return sendProblem(res, batch.status, batch.detail, { errors: batch.issues });
        }

        const keyId = authenticatedKey(res).id;
        // Charged only for a valid batch, so a rejected payload costs the key nothing here.
        if (entryLimiter) {
            const allowed = await withinLimit(res, {
                limiter: entryLimiter,
                limit: 'entries',
                key: keyId,
                cost: batch.records.length,
                detail: 'Entry rate limit exceeded for this API key. Retry the whole batch.',
            });
            if (!allowed) return;
        }

        let enqueued: EnqueueBatchResult;
        try {
            enqueued = await enqueueBatch({
                queue,
                keyId,
                records: batch.records,
                enqueuedAt: now(),
            });
        } catch (err) {
            logger.error('queue publish failed', errorFields(err));
            setRetryAfter(res, 1000);
            return sendProblem(res, 503, 'The queue is temporarily unavailable.');
        }

        if (!enqueued.published.ok) {
            setRetryAfter(res, enqueued.published.retryAfterMs);
            return sendProblem(res, 503, 'The ingestion queue is full. Retry the whole batch.');
        }

        res.status(202).json({ accepted: batch.records.length, batchId: enqueued.batchId });
    };
}
