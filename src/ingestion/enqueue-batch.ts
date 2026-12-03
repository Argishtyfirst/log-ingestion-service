import { randomUUID } from 'node:crypto';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, propagation, trace } from '@opentelemetry/api';
import type { LogRecord } from '../domain/log-record';
import type { LogJob, LogQueue, PublishResult } from '../domain/ports';
import { recordAccepted } from '../observability/metrics';
import { ATTR, SPAN, failSpan, getTracer, messagingAttributes } from '../observability/tracing';

export interface EnqueueBatchInput {
    queue: LogQueue;
    keyId: string;
    records: readonly LogRecord[];
    enqueuedAt: number;
}

export interface EnqueueBatchResult {
    batchId: string;
    published: PublishResult;
}

export async function enqueueBatch(input: EnqueueBatchInput): Promise<EnqueueBatchResult> {
    const { queue, keyId, records, enqueuedAt } = input;
    const batchId = randomUUID();

    const published = await getTracer().startActiveSpan(
        SPAN.SEND,
        {
            kind: SpanKind.PRODUCER,
            attributes: { ...messagingAttributes('send'), [ATTR.MESSAGING_BATCH_COUNT]: records.length },
        },
        async (span) => {
            try {
                // Injected once and carried by every job: the worker's spans become children of this one.
                // Only the span crosses the queue. Client-supplied baggage would be copied into every job.
                const headers: Record<string, string> = {};
                propagation.inject(trace.setSpan(ROOT_CONTEXT, span), headers);

                const jobs: LogJob[] = records.map((record, index) => ({
                    id: `${batchId}:${index}`,
                    keyId,
                    record,
                    headers,
                    enqueuedAt,
                }));

                const result = await queue.publish(jobs);
                if (result.ok) {
                    recordAccepted(jobs.length);
                } else {
                    span.setAttribute(ATTR.ERROR_TYPE, 'queue_full');
                    span.setStatus({ code: SpanStatusCode.ERROR, message: 'queue full' });
                }
                return result;
            } catch (err) {
                failSpan(span, err);
                throw err;
            } finally {
                span.end();
            }
        },
    );

    return { batchId, published };
}
