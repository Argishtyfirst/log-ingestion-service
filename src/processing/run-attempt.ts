import { ROOT_CONTEXT, SpanKind, propagation } from '@opentelemetry/api';
import type { Delivery, LogProcessor } from '../domain/ports';
import { errorFields, logger, toError } from '../observability/logger';
import { recordAttempt } from '../observability/metrics';
import { ATTR, SPAN, failSpan, getTracer, messagingAttributes } from '../observability/tracing';
import { withTimeout } from './with-timeout';

export interface AttemptOptions {
    processor: LogProcessor;
    timeoutMs: number;
    willRetryOnFailure: boolean;
}

export type AttemptResult = { ok: true } | { ok: false; error: Error };

/** One processing attempt inside its own CONSUMER span. Never throws. */
export function runAttempt(delivery: Delivery, options: AttemptOptions): Promise<AttemptResult> {
    const { job, attempt, queueDepth } = delivery;
    const { processor, timeoutMs, willRetryOnFailure } = options;
    const service = job.record.meta?.service;

    // Parent is the context that travelled with the job, not whatever is active in this worker loop.
    const parentContext = propagation.extract(ROOT_CONTEXT, job.headers);

    return getTracer().startActiveSpan(
        SPAN.PROCESS,
        {
            kind: SpanKind.CONSUMER,
            attributes: {
                ...messagingAttributes('process'),
                [ATTR.MESSAGING_MESSAGE_ID]: job.id,
                [ATTR.LOG_LEVEL]: job.record.level,
                ...(service ? { [ATTR.LOG_SERVICE]: service } : {}),
                [ATTR.QUEUE_DEPTH]: queueDepth,
                [ATTR.WORKER_RETRY_COUNT]: attempt - 1,
                [ATTR.QUEUE_WAIT_MS]: Math.max(0, Date.now() - job.enqueuedAt),
            },
        },
        parentContext,
        async (span): Promise<AttemptResult> => {
            try {
                await withTimeout(timeoutMs, (signal) => processor.process(job.record, signal));
                span.setAttribute(ATTR.WORKER_OUTCOME, 'processed');
                recordAttempt('processed');
                return { ok: true };
            } catch (err) {
                const outcome = willRetryOnFailure ? 'retry' : 'dead_lettered';
                failSpan(span, err);
                span.setAttribute(ATTR.WORKER_OUTCOME, outcome);
                recordAttempt(outcome);
                logger.warn('log entry processing failed', {
                    job_id: job.id,
                    attempt,
                    will_retry: willRetryOnFailure,
                    ...errorFields(err),
                });
                return { ok: false, error: toError(err) };
            } finally {
                span.end();
            }
        },
    );
}
