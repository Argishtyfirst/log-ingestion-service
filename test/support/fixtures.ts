import type { LogRecord } from '../../src/domain/log-record';
import type { LogJob, LogProcessor } from '../../src/domain/ports';
import { InMemoryLogQueue, type DeadLetter } from '../../src/infrastructure/in-memory-log-queue';

export function record(overrides: Partial<LogRecord> = {}): LogRecord {
    return {
        timestamp: '2024-11-01T12:00:00Z',
        level: 'error',
        message: 'Disk usage above 90%',
        meta: { host: 'prod-server-1', service: 'disk-monitor' },
        ...overrides,
    };
}

export function job(id: string, overrides: Partial<LogJob> = {}): LogJob {
    return { id, keyId: 'key-1', record: record({ message: id }), headers: {}, enqueuedAt: Date.now(), ...overrides };
}

export function jobs(count: number, prefix = 'job'): LogJob[] {
    return Array.from({ length: count }, (_, index) => job(`${prefix}-${index}`));
}

export function queueWithDeadLetters(capacity = 100) {
    const deadLetters: DeadLetter[] = [];
    const queue = new InMemoryLogQueue({ capacity, onDeadLetter: (deadLetter) => deadLetters.push(deadLetter) });
    return { queue, deadLetters };
}

export interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** Fails each entry (keyed by `record.message`) the given number of times, then succeeds. */
export class ScriptedProcessor implements LogProcessor {
    readonly calls: string[] = [];
    readonly processed: string[] = [];
    private readonly remainingFailures: Map<string, number>;

    constructor(failures: Record<string, number> = {}) {
        this.remainingFailures = new Map(Object.entries(failures));
    }

    async process(rec: LogRecord): Promise<void> {
        this.calls.push(rec.message);
        const remaining = this.remainingFailures.get(rec.message) ?? 0;
        if (remaining > 0) {
            this.remainingFailures.set(rec.message, remaining - 1);
            throw new Error(`boom: ${rec.message}`);
        }
        this.processed.push(rec.message);
    }
}
