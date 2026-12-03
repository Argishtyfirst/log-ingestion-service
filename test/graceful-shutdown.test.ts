import { afterEach, describe, expect, it, vi } from 'vitest';
import { gracefulShutdown, type ShutdownSteps } from '../src/graceful-shutdown';

/** Time moves only when the code under test sleeps, so no test waits or depends on machine speed. */
function fakeClock() {
    let time = 0;
    const sleeps: number[] = [];
    return {
        now: () => time,
        sleep: async (ms: number) => {
            sleeps.push(ms);
            time += ms;
        },
        sleeps,
    };
}

function deps(overrides: Partial<ShutdownSteps> = {}) {
    const calls: string[] = [];
    const clock = fakeClock();
    const base: ShutdownSteps = {
        beginDraining: () => void calls.push('beginDraining'),
        closeServer: async () => void calls.push('closeServer'),
        outstanding: () => 0,
        stopWorker: async () => void calls.push(`stopWorker@${clock.now()}`),
        abandonRemaining: () => {
            calls.push('abandonRemaining');
            return 0;
        },
        shutdownTelemetry: async () => void calls.push('shutdownTelemetry'),
        drainMs: 1000,
        pollMs: 5,
        now: clock.now,
        sleep: clock.sleep,
        ...overrides,
    };
    return { calls, clock, deps: base };
}

const step = (calls: string[], name: string) => calls.findIndex((call) => call.startsWith(name));

afterEach(() => {
    vi.restoreAllMocks();
});

describe('gracefulShutdown', () => {
    it('refuses new work first and flushes telemetry last', async () => {
        const { calls, deps: d } = deps();

        await gracefulShutdown(d);

        expect(calls).toEqual([
            'beginDraining',
            'closeServer',
            'stopWorker@0',
            'abandonRemaining',
            'shutdownTelemetry',
        ]);
    });

    it('keeps the server up while the queue drains, then closes it and stops the worker', async () => {
        let outstanding = 3;
        const { calls, deps: d } = deps({
            outstanding: () => {
                calls.push(`outstanding=${outstanding}`);
                return outstanding--;
            },
        });

        const result = await gracefulShutdown(d);

        expect(calls.indexOf('outstanding=0')).toBeLessThan(calls.indexOf('closeServer'));
        expect(calls.indexOf('closeServer')).toBeLessThan(step(calls, 'stopWorker'));
        const beforeClose = calls.slice(0, calls.indexOf('closeServer'));
        expect(beforeClose.filter((call) => call.startsWith('outstanding='))).toHaveLength(4);
        expect(result).toEqual({ abandoned: 0 });
    });

    it('drains a batch that an in-flight request publishes while the server is closing', async () => {
        let outstanding = 0;
        const { calls, deps: d } = deps({
            closeServer: async () => {
                calls.push('closeServer');
                outstanding = 2;
            },
            outstanding: () => {
                if (calls.includes('closeServer')) calls.push(`outstanding=${outstanding}`);
                return outstanding > 0 ? outstanding-- : 0;
            },
        });

        const result = await gracefulShutdown(d);

        expect(calls.indexOf('outstanding=2')).toBeGreaterThan(calls.indexOf('closeServer'));
        expect(calls.indexOf('outstanding=0')).toBeLessThan(step(calls, 'stopWorker'));
        expect(result).toEqual({ abandoned: 0 });
    });

    it('spends one drain budget across both drains, not one each', async () => {
        const { calls, clock, deps: d } = deps({ outstanding: () => 1, abandonRemaining: () => 1, drainMs: 40 });

        await gracefulShutdown(d);

        // The first drain uses the whole budget, so the second must not wait at all.
        expect(calls).toContain('stopWorker@40');
        expect(clock.sleeps.filter((ms) => ms === 5)).toHaveLength(8);
    });

    it('polls again after the server closes while budget remains', async () => {
        let outstanding = 0;
        const { calls, deps: d } = deps({
            closeServer: async () => {
                outstanding = 1;
            },
            outstanding: () => outstanding,
            drainMs: 40,
        });

        await gracefulShutdown(d);

        expect(calls).toContain('stopWorker@40');
    });

    it('gives up after the drain budget and reports what was abandoned', async () => {
        const { calls, deps: d } = deps({ outstanding: () => 7, abandonRemaining: () => 7, drainMs: 30 });

        const result = await gracefulShutdown(d);

        expect(calls).toContain('stopWorker@30');
        expect(result).toEqual({ abandoned: 7 });
    });

    it('waits for the abandoned entries to be reported before flushing telemetry', async () => {
        const { calls, deps: d } = deps({
            abandonRemaining: async () => {
                await Promise.resolve();
                calls.push('abandonRemaining');
                return 2;
            },
        });

        const result = await gracefulShutdown(d);

        expect(calls.indexOf('abandonRemaining')).toBeLessThan(calls.indexOf('shutdownTelemetry'));
        expect(result).toEqual({ abandoned: 2 });
    });

    it('does not hang when the telemetry flush never finishes', async () => {
        const { clock, deps: d } = deps({ shutdownTelemetry: () => new Promise(() => {}), telemetryTimeoutMs: 20 });

        await expect(gracefulShutdown(d)).resolves.toEqual({ abandoned: 0 });
        expect(clock.sleeps).toEqual([20]);
    });

    it('carries on when closing the server fails', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const { calls, deps: d } = deps({ closeServer: async () => Promise.reject(new Error('not running')) });

        await gracefulShutdown(d);

        expect(calls).toContain('shutdownTelemetry');
        expect(stderr.mock.calls.some(([line]) => String(line).includes('error closing http server'))).toBe(true);
    });

    it('uses the real clock and timers when none are injected', async () => {
        let outstanding = 2;
        const { deps: d } = deps({
            outstanding: () => outstanding--,
            telemetryTimeoutMs: 1,
            now: undefined,
            sleep: undefined,
        });

        await expect(gracefulShutdown(d)).resolves.toEqual({ abandoned: 0 });
    });
});
