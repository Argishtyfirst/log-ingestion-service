import { metrics, type Counter } from '@opentelemetry/api';
import type { DeadLetterReason } from '../domain/ports';
import { ATTR } from './tracing';

const METER_NAME = 'log-ingestion-service';

export const METRIC = {
    QUEUE_DEPTH: 'ingestion.queue.depth',
    QUEUE_IN_FLIGHT: 'ingestion.queue.in_flight',
    ENTRIES_ACCEPTED: 'ingestion.entries.accepted',
    PROCESSING_ATTEMPTS: 'ingestion.processing.attempts',
    ENTRIES_DEAD_LETTERED: 'ingestion.entries.dead_lettered',
    REQUESTS_THROTTLED: 'ingestion.requests.throttled',
} as const;

export const METRIC_ATTR = {
    DEAD_LETTER_REASON: 'dead_letter.reason',
    RATE_LIMIT_KIND: 'rate_limit.kind',
} as const;

export type AttemptOutcome = 'processed' | 'retry' | 'dead_lettered';
export type RateLimitKind = 'address' | 'requests' | 'entries';

interface Counters {
    accepted: Counter;
    attempts: Counter;
    deadLettered: Counter;
    throttled: Counter;
}

// Created on first use, not on import: a meter taken before the SDK registers its provider would stay a no-op.
// No counter carries the API key id: a series per key would grow with the number of tenants.
let counters: Counters | undefined;

function getCounters(): Counters {
    if (counters) return counters;
    const meter = metrics.getMeter(METER_NAME);
    counters = {
        accepted: meter.createCounter(METRIC.ENTRIES_ACCEPTED, {
            unit: '{entry}',
            description: 'Log entries put on the queue.',
        }),
        attempts: meter.createCounter(METRIC.PROCESSING_ATTEMPTS, {
            unit: '{attempt}',
            description: 'Processing attempts, by outcome.',
        }),
        deadLettered: meter.createCounter(METRIC.ENTRIES_DEAD_LETTERED, {
            unit: '{entry}',
            description: 'Log entries given up on, by reason.',
        }),
        throttled: meter.createCounter(METRIC.REQUESTS_THROTTLED, {
            unit: '{request}',
            description: 'Requests answered 429, by the limit that refused them.',
        }),
    };
    return counters;
}

export function recordAccepted(entries: number): void {
    getCounters().accepted.add(entries);
}

export function recordAttempt(outcome: AttemptOutcome): void {
    getCounters().attempts.add(1, { [ATTR.WORKER_OUTCOME]: outcome });
}

export function recordDeadLetter(reason: DeadLetterReason): void {
    getCounters().deadLettered.add(1, { [METRIC_ATTR.DEAD_LETTER_REASON]: reason });
}

export function recordThrottled(kind: RateLimitKind): void {
    getCounters().throttled.add(1, { [METRIC_ATTR.RATE_LIMIT_KIND]: kind });
}

/**
 * Registers the queue gauges. `read` is called on every collection. A gauge shows saturation even when the
 * workers are stalled and no span is being produced, which the `queue.depth` span attribute cannot.
 */
export function observeQueue(read: () => { depth: number; inFlight: number }): void {
    const meter = metrics.getMeter(METER_NAME);
    meter
        .createObservableGauge(METRIC.QUEUE_DEPTH, {
            unit: '{entry}',
            description: 'Entries waiting: ready, or delayed for a retry.',
        })
        .addCallback((result) => result.observe(read().depth));
    meter
        .createObservableGauge(METRIC.QUEUE_IN_FLIGHT, {
            unit: '{entry}',
            description: 'Entries a worker is processing.',
        })
        .addCallback((result) => result.observe(read().inFlight));
}
