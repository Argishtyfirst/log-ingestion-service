import { setTimeout as sleep } from 'node:timers/promises';
import type { LogRecord } from '../domain/log-record';
import type { LogProcessor } from '../domain/ports';
import { writeStdoutLine } from '../observability/logger';

export class SimulatedProcessingError extends Error {
    override name = 'SimulatedProcessingError';
}

export interface StdoutLogProcessorOptions {
    delayMs: number;
    failureRate?: number;
    random?: () => number;
}

export class StdoutLogProcessor implements LogProcessor {
    private readonly delayMs: number;
    private readonly failureRate: number;
    private readonly random: () => number;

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
        writeStdoutLine({ event: 'log.processed', record });
    }
}
