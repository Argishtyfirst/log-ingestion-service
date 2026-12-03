import type { LogRecord } from '../log-record';

export interface LogProcessor {
    /**
     * Must stop when `signal` aborts. The worker frees its slot at the timeout either way, so an implementation
     * that ignores the signal keeps running beyond the concurrency limit and may finish after the retry started.
     * Must be safe to repeat: delivery is at-least-once.
     */
    process(record: LogRecord, signal: AbortSignal): Promise<void>;
}
