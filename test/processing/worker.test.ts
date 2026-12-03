import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Delivery, LogProcessor, LogQueue } from '../../src/domain/ports';
import { ScriptedProcessor, deferred, job, jobs, queueWithDeadLetters, type Deferred } from '../support/fixtures';
import { fullJitterBackoff } from '../../src/processing/retry-policy';
import { ProcessTimeoutError } from '../../src/processing/with-timeout';
import { startWorker, type WorkerOptions } from '../../src/processing/worker';

function start(options: Partial<WorkerOptions> & Pick<WorkerOptions, 'queue' | 'processor'>) {
    return startWorker({
        concurrency: 5,
        maxRetries: 3,
        backoffMs: () => 0,
        processTimeoutMs: 1000,
        ...options,
    });
}

let stderr: MockInstance;

beforeEach(() => {
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('startWorker', () => {
    it('never processes more entries at once than the concurrency limit', async () => {
        const { queue } = queueWithDeadLetters();
        const gates: Deferred<void>[] = [];
        let active = 0;
        let maxActive = 0;
        const processor: LogProcessor = {
            async process() {
                active += 1;
                maxActive = Math.max(maxActive, active);
                const gate = deferred();
                gates.push(gate);
                await gate.promise;
                active -= 1;
            },
        };
        const worker = start({ queue, processor, concurrency: 3 });
        await queue.publish(jobs(10));

        for (let released = 0; released < 10; released += 1) {
            await vi.waitFor(() => {
                expect(gates.length).toBe(Math.min(10, released + 3));
                expect(active).toBe(Math.min(3, 10 - released));
            });
            gates[released].resolve();
        }

        await vi.waitFor(() => expect(queue.outstanding).toBe(0));
        expect(maxActive).toBe(3);
        await worker.stop();
    });

    it('retries a failed entry and acks it once it succeeds', async () => {
        const { queue, deadLetters } = queueWithDeadLetters();
        const processor = new ScriptedProcessor({ flaky: 2 });
        const worker = start({ queue, processor });

        await queue.publish([job('flaky'), job('fine')]);
        await vi.waitFor(() => expect(queue.outstanding).toBe(0));

        expect(processor.calls.filter((id) => id === 'flaky')).toHaveLength(3);
        expect(processor.processed.sort()).toEqual(['fine', 'flaky']);
        expect(deadLetters).toEqual([]);
        await worker.stop();
    });

    it('gives up after 1 attempt + 3 retries and dead-letters the entry', async () => {
        const { queue, deadLetters } = queueWithDeadLetters();
        const processor = new ScriptedProcessor({ poison: Infinity });
        const backoffMs = vi.fn((_attempt: number) => 0);
        const worker = start({ queue, processor, backoffMs });

        await queue.publish([job('poison')]);
        await vi.waitFor(() => expect(deadLetters).toHaveLength(1));

        expect(processor.calls).toHaveLength(4);
        expect(backoffMs.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 3]);
        expect(deadLetters[0]).toMatchObject({
            attempt: 4,
            reason: 'exhausted',
            error: { name: 'Error', message: 'boom: poison' },
        });
        expect(queue.outstanding).toBe(0);
        await worker.stop();
    });

    it('does not hold a concurrency slot while an entry waits out its backoff', async () => {
        const { queue } = queueWithDeadLetters();
        const processor = new ScriptedProcessor({ slow: 1 });
        const worker = start({ queue, processor, concurrency: 1, backoffMs: () => 60_000 });

        await queue.publish([job('slow'), job('next')]);
        await vi.waitFor(() => expect(processor.processed).toEqual(['next']));

        expect(queue.depth).toBe(1);
        await worker.stop();
        queue.abandonRemaining();
    });

    it('fails an attempt that exceeds the timeout and aborts the processor', async () => {
        const { queue, deadLetters } = queueWithDeadLetters();
        let observedSignal: AbortSignal | undefined;
        const processor: LogProcessor = {
            process: (_record, signal) => {
                observedSignal = signal;
                return new Promise(() => {});
            },
        };
        const worker = start({ queue, processor, maxRetries: 0, processTimeoutMs: 20 });

        await queue.publish([job('hung')]);
        await vi.waitFor(() => expect(deadLetters).toHaveLength(1));

        expect(deadLetters[0].error?.name).toBe(new ProcessTimeoutError().name);
        expect(observedSignal?.aborted).toBe(true);
        await worker.stop();
    });

    it('stop() waits for the in-flight attempt and settles it', async () => {
        const { queue } = queueWithDeadLetters();
        const gate = deferred();
        const started = deferred();
        const processor: LogProcessor = {
            async process() {
                started.resolve();
                await gate.promise;
            },
        };
        const worker = start({ queue, processor, concurrency: 1 });
        await queue.publish(jobs(2));
        await started.promise;

        let stopped = false;
        const stopping = worker.stop().then(() => (stopped = true));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(stopped).toBe(false);

        gate.resolve();
        await stopping;

        expect(queue.outstanding).toBe(1);
        expect(queue.depth).toBe(1);
    });

    it('keeps running when settling a delivery fails', async () => {
        const acked: string[] = [];
        const pending: Delivery[] = ['a', 'b'].map((id) => ({
            job: job(id),
            attempt: 1,
            queueDepth: 0,
            ack: async () => {
                if (id === 'a') throw new Error('lease expired');
                acked.push(id);
            },
            retry: async () => {},
            deadLetter: async () => {},
        }));
        const queue: LogQueue = {
            publish: async () => ({ ok: true }),
            receive: (_max, signal) =>
                new Promise((resolve) => {
                    const next = pending.shift();
                    if (next) return resolve([next]);
                    signal.addEventListener('abort', () => resolve([]), { once: true });
                }),
        };
        const worker = start({ queue, processor: new ScriptedProcessor(), concurrency: 1 });

        await vi.waitFor(() => expect(acked).toEqual(['b']));
        await worker.stop();

        expect(stderr.mock.calls.some(([line]) => String(line).includes('failed to settle delivery'))).toBe(true);
    });
});

describe('fullJitterBackoff', () => {
    it('doubles the ceiling per attempt, up to the maximum', () => {
        const ceiling = fullJitterBackoff({ baseMs: 200, maxMs: 1000, random: () => 0.999999 });
        expect([1, 2, 3, 4, 5].map(ceiling)).toEqual([199, 399, 799, 999, 999]);
    });

    it('picks a delay between zero and the ceiling', () => {
        expect(fullJitterBackoff({ baseMs: 200, maxMs: 1000, random: () => 0 })(3)).toBe(0);
        expect(fullJitterBackoff({ baseMs: 200, maxMs: 1000, random: () => 0.5 })(3)).toBe(400);
    });
});
