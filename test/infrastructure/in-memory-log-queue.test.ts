import { afterEach, describe, expect, it, vi } from 'vitest';
import { job, jobs, queueWithDeadLetters } from '../support/fixtures';

const never = new AbortController().signal;

afterEach(() => {
    vi.useRealTimers();
});

describe('InMemoryLogQueue', () => {
    it('delivers in FIFO order, as attempt 1, stamped with the depth left behind', async () => {
        const { queue } = queueWithDeadLetters();
        await queue.publish(jobs(3));

        const [first] = await queue.receive(1, never);
        const rest = await queue.receive(5, never);

        expect([first, ...rest].map((d) => d.job.id)).toEqual(['job-0', 'job-1', 'job-2']);
        expect([first, ...rest].map((d) => d.attempt)).toEqual([1, 1, 1]);
        expect([first, ...rest].map((d) => d.queueDepth)).toEqual([2, 1, 0]);
    });

    it('stores a JSON copy of the job, as a broker would', async () => {
        const { queue } = queueWithDeadLetters();
        const original = job('a', { headers: { traceparent: '00-abc-def-01' } });
        await queue.publish([original]);
        original.headers.traceparent = 'mutated';

        const [delivery] = await queue.receive(1, never);

        expect(delivery.job).not.toBe(original);
        expect(delivery.job.headers.traceparent).toBe('00-abc-def-01');
    });

    it('rejects a batch that does not fit, without enqueuing part of it', async () => {
        const { queue } = queueWithDeadLetters(3);
        expect(await queue.publish(jobs(2, 'a'))).toEqual({ ok: true });

        const result = await queue.publish(jobs(2, 'b'));

        expect(result).toEqual({ ok: false, reason: 'full', retryAfterMs: 1000 });
        expect(queue.depth).toBe(2);
    });

    it('counts in-flight and delayed jobs against capacity, so a retry always has room', async () => {
        vi.useFakeTimers();
        const { queue } = queueWithDeadLetters(2);
        await queue.publish(jobs(2));

        const [first, second] = await queue.receive(2, never);
        expect((await queue.publish([job('x')])).ok).toBe(false);

        await first.retry(1000);
        expect(queue.outstanding).toBe(2);
        expect((await queue.publish([job('x')])).ok).toBe(false);

        await second.ack();
        expect((await queue.publish([job('x')])).ok).toBe(true);
    });

    it('parks receive until a job is published', async () => {
        const { queue } = queueWithDeadLetters();
        const pending = queue.receive(1, never);

        await queue.publish([job('late')]);

        expect((await pending).map((d) => d.job.id)).toEqual(['late']);
    });

    it('hands each parked receiver its own job', async () => {
        const { queue } = queueWithDeadLetters();
        const a = queue.receive(1, never);
        const b = queue.receive(1, never);

        await queue.publish(jobs(2));

        expect((await a)[0].job.id).toBe('job-0');
        expect((await b)[0].job.id).toBe('job-1');
    });

    it('resolves a parked receive with [] on abort and loses nothing published afterwards', async () => {
        const { queue } = queueWithDeadLetters();
        const controller = new AbortController();
        const pending = queue.receive(1, controller.signal);

        controller.abort();
        expect(await pending).toEqual([]);
        expect(await queue.receive(1, controller.signal)).toEqual([]);

        await queue.publish([job('after-abort')]);
        expect((await queue.receive(1, never))[0].job.id).toBe('after-abort');
    });

    it('redelivers a retried job after the delay, with the attempt incremented', async () => {
        vi.useFakeTimers();
        const { queue } = queueWithDeadLetters();
        await queue.publish([job('a')]);
        const [first] = await queue.receive(1, never);

        await first.retry(500);
        expect(queue.depth).toBe(1);
        const pending = queue.receive(1, never);

        await vi.advanceTimersByTimeAsync(499);
        let settled = false;
        void pending.then(() => (settled = true));
        await Promise.resolve();
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        const [second] = await pending;
        expect(second.job.id).toBe('a');
        expect(second.attempt).toBe(2);
    });

    it('settles a delivery only once', async () => {
        const { queue, deadLetters } = queueWithDeadLetters();
        await queue.publish([job('a')]);
        const [delivery] = await queue.receive(1, never);

        await delivery.ack();
        await delivery.ack();
        await delivery.retry(0);
        await delivery.deadLetter('exhausted');

        expect(queue.outstanding).toBe(0);
        expect(deadLetters).toEqual([]);
    });

    it('passes dead-lettered jobs to the sink and frees their slot', async () => {
        const { queue, deadLetters } = queueWithDeadLetters();
        await queue.publish([job('a')]);
        const [delivery] = await queue.receive(1, never);

        await delivery.deadLetter('exhausted', { name: 'Error', message: 'boom' });

        expect(deadLetters).toEqual([
            { job: delivery.job, attempt: 1, reason: 'exhausted', error: { name: 'Error', message: 'boom' } },
        ]);
        expect(queue.outstanding).toBe(0);
    });

    it('abandonRemaining hands back ready and delayed jobs for the caller to report, and refuses new ones', async () => {
        vi.useFakeTimers();
        const { queue, deadLetters } = queueWithDeadLetters();
        await queue.publish(jobs(3));
        const [first] = await queue.receive(1, never);
        await first.retry(10_000);

        const abandoned = queue.abandonRemaining();

        expect(abandoned.map((d) => [d.job.id, d.attempt, d.reason]).sort()).toEqual([
            ['job-0', 2, 'shutdown'],
            ['job-1', 1, 'shutdown'],
            ['job-2', 1, 'shutdown'],
        ]);
        // Not passed to the sink: the caller paces the reporting.
        expect(deadLetters).toEqual([]);
        expect(queue.outstanding).toBe(0);
        expect((await queue.publish([job('late')])).ok).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps FIFO order across the internal compaction threshold', async () => {
        const { queue } = queueWithDeadLetters(5000);
        await queue.publish(jobs(3000));

        const seen: string[] = [];
        while (queue.depth > 0) {
            for (const delivery of await queue.receive(7, never)) {
                seen.push(delivery.job.id);
                await delivery.ack();
            }
        }

        expect(seen).toEqual(jobs(3000).map((j) => j.id));
        expect(queue.outstanding).toBe(0);
    });
});
