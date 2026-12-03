import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SimulatedProcessingError, StdoutLogProcessor } from '../../src/infrastructure/stdout-log-processor';
import { record } from '../support/fixtures';

const never = new AbortController().signal;

let stdout: MockInstance;
let stderr: MockInstance;

beforeEach(() => {
    vi.useFakeTimers();
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('StdoutLogProcessor', () => {
    it('writes the entry to STDOUT as one JSON line, after the simulated delay', async () => {
        const processor = new StdoutLogProcessor({ delayMs: 100 });
        const done = processor.process(record(), never);

        await vi.advanceTimersByTimeAsync(99);
        expect(stdout).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await done;

        expect(stdout).toHaveBeenCalledTimes(1);
        const line = String(stdout.mock.calls[0][0]);
        expect(line.endsWith('\n')).toBe(true);
        expect(JSON.parse(line)).toEqual({ event: 'log.processed', record: record() });
        expect(stderr).not.toHaveBeenCalled();
    });

    it('fails the configured share of attempts without writing anything', async () => {
        const processor = new StdoutLogProcessor({ delayMs: 10, failureRate: 0.5, random: () => 0.1 });
        const done = processor.process(record(), never);
        const rejection = expect(done).rejects.toBeInstanceOf(SimulatedProcessingError);

        await vi.advanceTimersByTimeAsync(10);
        await rejection;

        expect(stdout).not.toHaveBeenCalled();
    });

    it('succeeds when the draw is above the failure rate', async () => {
        const processor = new StdoutLogProcessor({ delayMs: 10, failureRate: 0.5, random: () => 0.5 });
        const done = processor.process(record(), never);

        await vi.advanceTimersByTimeAsync(10);
        await done;

        expect(stdout).toHaveBeenCalledTimes(1);
    });

    it('stops waiting when the signal aborts', async () => {
        const controller = new AbortController();
        const processor = new StdoutLogProcessor({ delayMs: 10_000 });
        const done = processor.process(record(), controller.signal);
        const rejection = expect(done).rejects.toMatchObject({ name: 'AbortError' });

        controller.abort();
        await rejection;

        expect(stdout).not.toHaveBeenCalled();
    });

    describe('when STDOUT is backed up', () => {
        // The processor sleeps with node:timers/promises, which fake timers do not control.
        beforeEach(() => {
            vi.useRealTimers();
        });

        // Timers fire in order of expiry, so by the time this resolves an attempt with no delay has run as far
        // as it can. That holds on a slow machine too: it depends on ordering, not on elapsed time.
        const untilParked = () => sleep(5);

        async function backedUpProcessor() {
            const processor = new StdoutLogProcessor({ delayMs: 0 });
            stdout.mockImplementationOnce(() => false);
            await processor.process(record({ message: 'first' }), never);
            return processor;
        }

        it('still writes the entry that found the buffer full', async () => {
            await backedUpProcessor();

            expect(stdout).toHaveBeenCalledTimes(1);
        });

        it('holds the next entry until the stream drains', async () => {
            const processor = await backedUpProcessor();

            const second = processor.process(record({ message: 'second' }), never);
            await untilParked();
            expect(stdout).toHaveBeenCalledTimes(1);

            process.stdout.emit('drain');
            await second;
            expect(stdout).toHaveBeenCalledTimes(2);
        });

        it('fails an attempt that times out while waiting, without writing it', async () => {
            const processor = await backedUpProcessor();
            const controller = new AbortController();

            const second = processor.process(record({ message: 'second' }), controller.signal);
            const rejection = expect(second).rejects.toThrow('timed out');
            await untilParked();
            controller.abort(new Error('timed out'));
            await rejection;

            expect(stdout).toHaveBeenCalledTimes(1);
        });
    });
});
