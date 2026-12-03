import { SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { toError } from './logger';

export function getTracer(): Tracer {
    return trace.getTracer('log-ingestion-service');
}

export const QUEUE_NAME = 'logs.ingest';

export const SPAN = {
    SEND: `send ${QUEUE_NAME}`,
    PROCESS: `process ${QUEUE_NAME}`,
} as const;

export const ATTR = {
    LOG_LEVEL: 'log.level',
    LOG_SERVICE: 'log.service',
    QUEUE_DEPTH: 'queue.depth',
    WORKER_RETRY_COUNT: 'worker.retry_count',

    QUEUE_WAIT_MS: 'queue.wait_ms',
    WORKER_OUTCOME: 'worker.outcome',
    API_KEY_ID: 'app.api_key.id',

    ERROR_TYPE: 'error.type',
    MESSAGING_SYSTEM: 'messaging.system.name',
    MESSAGING_DESTINATION: 'messaging.destination.name',
    MESSAGING_OPERATION_NAME: 'messaging.operation.name',
    MESSAGING_OPERATION_TYPE: 'messaging.operation.type',
    MESSAGING_MESSAGE_ID: 'messaging.message.id',
    MESSAGING_BATCH_COUNT: 'messaging.batch.message_count',
} as const;

export function messagingAttributes(operation: 'send' | 'process') {
    return {
        [ATTR.MESSAGING_SYSTEM]: 'in_memory',
        [ATTR.MESSAGING_DESTINATION]: QUEUE_NAME,
        [ATTR.MESSAGING_OPERATION_NAME]: operation,
        [ATTR.MESSAGING_OPERATION_TYPE]: operation,
    };
}

export function failSpan(span: Span, cause: unknown): void {
    const error = toError(cause);
    span.recordException(error);
    span.setAttribute(ATTR.ERROR_TYPE, error.name);
    span.setStatus({ code: SpanStatusCode.ERROR, message: `${error.name}: ${error.message}` });
}
