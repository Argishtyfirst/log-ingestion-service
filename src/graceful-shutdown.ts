import { setTimeout as timerSleep } from 'node:timers/promises';
import { errorFields, logger } from './observability/logger';

export interface ShutdownSteps {
    beginDraining: () => void;
    closeServer: () => Promise<void>;
    outstanding: () => number;
    stopWorker: () => Promise<void>;
    /** How many entries were given up on. May take time: reporting them is paced by the output stream. */
    abandonRemaining: () => number | Promise<number>;
    shutdownTelemetry: () => Promise<void>;
    drainMs: number;
    telemetryTimeoutMs?: number;
    pollMs?: number;
    /** Clock and sleep are injectable so the timing can be tested without waiting. */
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Order matters: refuse new work (the listener stays up and answers 503 while the queue drains),
 * close the server, drain what in-flight requests published meanwhile, stop the workers (so their spans end),
 * give up on what is left, flush telemetry last.
 */
export async function gracefulShutdown(steps: ShutdownSteps): Promise<{ abandoned: number }> {
    const { drainMs, pollMs = 50, telemetryTimeoutMs = 5000, now = Date.now, sleep = timerSleep } = steps;

    const deadline = now() + drainMs;
    const drain = async () => {
        while (steps.outstanding() > 0 && now() < deadline) {
            await sleep(pollMs);
        }
    };

    steps.beginDraining();
    await drain();

    await steps.closeServer().catch((err) => logger.warn('error closing http server', errorFields(err)));
    // A request that passed the draining check before the signal can still publish until the server has closed.
    await drain();
    await steps.stopWorker();
    const abandoned = await steps.abandonRemaining();

    await Promise.race([steps.shutdownTelemetry(), sleep(telemetryTimeoutMs)]).catch((err) =>
        logger.warn('error flushing telemetry', errorFields(err)),
    );
    return { abandoned };
}
