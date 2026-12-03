import { setTimeout as sleep } from 'node:timers/promises';
import type { LogRecord } from '../domain/log-record';
import type { LogProcessor } from '../domain/ports';
import { drained, writeStdoutLine } from '../observability/logger';

export class SimulatedProcessingError extends Error {
    override name = 'SimulatedProcessingError';
}

export interface StdoutLogProcessorOptions {
    delayMs: number;
    failureRate?: number;
    random?: () => number;
}

/** Rejects with the abort reason if `signal` aborts before `promise` settles. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason as Error);
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

export class StdoutLogProcessor implements LogProcessor {
    private readonly delayMs: number;
    private readonly failureRate: number;
    private readonly random: () => number;
    /** Settles when STDOUT has room again. Replaced whenever a write reports a full buffer. */
    private writable: Promise<void> = Promise.resolve();

    constructor(options: StdoutLogProcessorOptions) {
        this.delayMs = options.delayMs;
        this.failureRate = options.failureRate ?? 0;
        this.random = options.random ?? Math.random;
    }

    async process(record: LogRecord, signal: AbortSignal): Promise<void> {
        await sleep(this.delayMs, undefined, { signal });
        // Fail before writing, so an entry that is retried is still printed exactly once.
        if (this.random() < this.failureRate) {
            throw new SimulatedProcessingError('simulated processing failure');
        }

        // Backpressure: while STDOUT is backed up, attempts wait here before they write. A slow reader then
        // slows the workers and fills the queue, instead of growing the output buffer without bound. An attempt
        // that times out here has written nothing, so its retry cannot print the entry twice.
        await abortable(this.writable, signal);
        if (!writeStdoutLine({ event: 'log.processed', record })) {
            this.writable = drained(process.stdout);
        }
    }
}
