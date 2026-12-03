import type { LogRecord } from '../log-record';

/** Must stay plain JSON: with a real broker it crosses a process boundary. */
export interface LogJob {
    id: string;
    keyId: string;
    record: LogRecord;
    /** W3C trace context of the request that enqueued it. */
    headers: Record<string, string>;
    enqueuedAt: number;
}

export type PublishResult = { ok: true } | { ok: false; reason: 'full'; retryAfterMs: number };

export type DeadLetterReason = 'exhausted' | 'shutdown';

export interface DeliveryError {
    name: string;
    message: string;
}

export interface Delivery {
    readonly job: LogJob;
    /** 1-based and owned by the queue, so the retry budget survives redelivery to another process. */
    readonly attempt: number;
    /** Jobs still waiting when this one was handed out. Approximate on a real broker. */
    readonly queueDepth: number;
    ack(): Promise<void>;
    /** `delayMs` is a lower bound; an adapter may round it up. */
    retry(delayMs: number): Promise<void>;
    deadLetter(reason: DeadLetterReason, error?: DeliveryError): Promise<void>;
}

/** Contract: at-least-once delivery, no ordering, all-or-nothing publish. */
export interface LogQueue {
    publish(jobs: readonly LogJob[]): Promise<PublishResult>;
    /** Long poll. Resolves with [] when `signal` aborts; never rejects because of it. */
    receive(max: number, signal: AbortSignal): Promise<Delivery[]>;
}
