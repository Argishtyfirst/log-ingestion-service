import type { RequestHandler } from 'express';
import type { LogQueue } from '../../domain/ports';
import { enqueueBatch, type EnqueueBatchResult } from '../../ingestion/enqueue-batch';
import { errorFields, logger } from '../../observability/logger';
import { authenticatedKey } from '../middleware/authenticate';
import { sendProblem, setRetryAfter } from '../problem';
import { validateLogBatch } from '../schemas/log-batch';

export interface IngestLogsDeps {
    queue: LogQueue;
    maxBatchEntries: number;
    now: () => number;
}

export function ingestLogs({ queue, maxBatchEntries, now }: IngestLogsDeps): RequestHandler {
    return async (req, res) => {
        const batch = validateLogBatch(req.body, maxBatchEntries);
        if (!batch.ok) {
            return sendProblem(res, batch.status, batch.detail, { errors: batch.issues });
        }

        let enqueued: EnqueueBatchResult;
        try {
            enqueued = await enqueueBatch({
                queue,
                keyId: authenticatedKey(res).id,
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
