import { setTimeout as sleep } from 'node:timers/promises';
import type { Delivery, LogProcessor, LogQueue } from '../domain/ports';
import { errorFields, logger } from '../observability/logger';
import type { Backoff } from './retry-policy';
import { runAttempt } from './run-attempt';

export interface WorkerOptions {
    queue: LogQueue;
    processor: LogProcessor;
    concurrency: number;
    /** Retries after the first attempt: an entry is tried at most 1 + maxRetries times. */
    maxRetries: number;
    backoffMs: Backoff;
    processTimeoutMs: number;
}

export interface Worker {
    stop(): Promise<void>;
}

const RECEIVE_ERROR_PAUSE_MS = 1000;

/**
 * Runs `concurrency` loops; each finishes and settles one entry before taking the next, so the
 * loop count is the concurrency limit. Retries go back to the queue and never hold a loop.
 */
export function startWorker(options: WorkerOptions): Worker {
    const { queue, processor, concurrency, maxRetries, backoffMs, processTimeoutMs } = options;
    const stopping = new AbortController();

    async function handle(delivery: Delivery): Promise<void> {
        const willRetryOnFailure = delivery.attempt <= maxRetries;
        const result = await runAttempt(delivery, { processor, timeoutMs: processTimeoutMs, willRetryOnFailure });

        if (result.ok) return delivery.ack();
        if (willRetryOnFailure) return delivery.retry(backoffMs(delivery.attempt));
        return delivery.deadLetter('exhausted', { name: result.error.name, message: result.error.message });
    }

    async function loop(): Promise<void> {
        while (!stopping.signal.aborted) {
            try {
                for (const delivery of await queue.receive(1, stopping.signal)) {
                    // Settling can fail on a real broker (e.g. an expired lease); the loop must survive it.
                    await handle(delivery).catch((err) =>
                        logger.error('failed to settle delivery', { job_id: delivery.job.id, ...errorFields(err) }),
                    );
                }
            } catch (err) {
                logger.error('queue receive failed', errorFields(err));
                await sleep(RECEIVE_ERROR_PAUSE_MS, undefined, { signal: stopping.signal }).catch(() => {});
            }
        }
    }

    const loops = Array.from({ length: concurrency }, loop);

    return {
        async stop() {
            stopping.abort();
            await Promise.all(loops);
        },
    };
}
