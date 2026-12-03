import type { DeadLetterReason, Delivery, DeliveryError, LogJob, LogQueue, PublishResult } from '../domain/ports';
import { Fifo } from './fifo';

export interface DeadLetter {
    job: LogJob;
    attempt: number;
    reason: DeadLetterReason;
    error?: DeliveryError;
}

export interface InMemoryLogQueueOptions {
    capacity: number;
    onDeadLetter: (deadLetter: DeadLetter) => void;
    fullRetryAfterMs?: number;
}

interface Entry {
    job: LogJob;
    attempt: number;
}

interface Waiter {
    max: number;
    resolve: (deliveries: Delivery[]) => void;
}

/**
 * Invariant: ready + delayed + inFlight <= capacity. Capacity is checked only on publish and a job
 * keeps its slot until it is acked or dead-lettered, so retry() can never be refused.
 */
export class InMemoryLogQueue implements LogQueue {
    private readonly ready = new Fifo<Entry>();
    private readonly delayed = new Map<NodeJS.Timeout, Entry>();
    private readonly waiters: Waiter[] = [];
    private inFlight = 0;
    private closed = false;

    private readonly capacity: number;
    private readonly onDeadLetter: (deadLetter: DeadLetter) => void;
    private readonly fullRetryAfterMs: number;

    constructor(options: InMemoryLogQueueOptions) {
        this.capacity = options.capacity;
        this.onDeadLetter = options.onDeadLetter;
        this.fullRetryAfterMs = options.fullRetryAfterMs ?? 1000;
    }

    get depth(): number {
        return this.ready.length + this.delayed.size;
    }

    get outstanding(): number {
        return this.depth + this.inFlight;
    }

    async publish(jobs: readonly LogJob[]): Promise<PublishResult> {
        if (this.closed || this.outstanding + jobs.length > this.capacity) {
            return { ok: false, reason: 'full', retryAfterMs: this.fullRetryAfterMs };
        }
        for (const job of jobs) {
            // Serialise as a broker would, so a job that is not plain JSON fails here too.
            this.ready.push({ job: JSON.parse(JSON.stringify(job)) as LogJob, attempt: 1 });
        }
        this.wakeWaiters();
        return { ok: true };
    }

    async receive(max: number, signal: AbortSignal): Promise<Delivery[]> {
        if (signal.aborted) return [];
        if (this.ready.length > 0) return this.take(max);

        return new Promise<Delivery[]>((resolve) => {
            const waiter: Waiter = {
                max,
                resolve: (deliveries) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(deliveries);
                },
            };
            const onAbort = () => {
                const index = this.waiters.indexOf(waiter);
                if (index >= 0) this.waiters.splice(index, 1);
                resolve([]);
            };
            signal.addEventListener('abort', onAbort, { once: true });
            this.waiters.push(waiter);
        });
    }

    /**
     * Shutdown only, and deliberately not on the port: a broker would redeliver instead.
     * Returns what was still queued instead of passing it to the sink: this can be a full queue, and the
     * caller reports it at the pace its output can take.
     */
    abandonRemaining(): DeadLetter[] {
        this.closed = true;
        const remaining = this.ready.drain();
        for (const [timer, entry] of this.delayed) {
            clearTimeout(timer);
            remaining.push(entry);
        }
        this.delayed.clear();
        return remaining.map(({ job, attempt }) => ({ job, attempt, reason: 'shutdown' }));
    }

    private take(max: number): Delivery[] {
        const deliveries: Delivery[] = [];
        while (deliveries.length < max) {
            const entry = this.ready.shift();
            if (!entry) break;
            this.inFlight += 1;
            deliveries.push(this.toDelivery(entry, this.depth));
        }
        return deliveries;
    }

    private wakeWaiters(): void {
        while (this.waiters.length > 0 && this.ready.length > 0) {
            const waiter = this.waiters.shift()!;
            waiter.resolve(this.take(waiter.max));
        }
    }

    private toDelivery(entry: Entry, queueDepth: number): Delivery {
        let settled = false;
        const settleOnce = (action: () => void): void => {
            if (settled) return;
            settled = true;
            this.inFlight -= 1;
            action();
        };
        const { job, attempt } = entry;

        return {
            job,
            attempt,
            queueDepth,
            ack: async () => settleOnce(() => {}),
            retry: async (delayMs) => settleOnce(() => this.scheduleRetry(entry, delayMs)),
            deadLetter: async (reason, error) => settleOnce(() => this.onDeadLetter({ job, attempt, reason, error })),
        };
    }

    private scheduleRetry(entry: Entry, delayMs: number): void {
        if (this.closed) {
            this.onDeadLetter({ job: entry.job, attempt: entry.attempt, reason: 'shutdown' });
            return;
        }
        const next: Entry = { job: entry.job, attempt: entry.attempt + 1 };
        const timer = setTimeout(
            () => {
                this.delayed.delete(timer);
                this.ready.push(next);
                this.wakeWaiters();
            },
            Math.max(0, delayMs),
        );
        this.delayed.set(timer, next);
    }
}
