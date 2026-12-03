import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Starts the real service from source as a child process, the way `pnpm dev` does, so the composition root and the
 * OpenTelemetry bootstrap are covered: neither can be imported into a test without side effects.
 */
const ROOT = path.resolve(__dirname, '..');
const START_ARGS = [
    path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    '--import',
    './src/observability/instrumentation.ts',
    'src/index.ts',
];
const CONSOLE_TELEMETRY = { OTEL_TRACES_EXPORTER: 'console', OTEL_METRICS_EXPORTER: 'console' };
const WAIT = { timeout: 20_000, interval: 25 };
const TEST_TIMEOUT_MS = 30_000;

type JsonLine = Record<string, unknown>;

function jsonLines(output: string): JsonLine[] {
    return output
        .split('\n')
        .filter((line) => line.startsWith('{"'))
        .flatMap((line) => {
            try {
                return [JSON.parse(line) as JsonLine];
            } catch {
                return [];
            }
        });
}

function startService(env: Record<string, string>) {
    const child = spawn(process.execPath, START_ARGS, {
        cwd: ROOT,
        // A clean environment: nothing from the developer's shell (OTEL_*, API_KEYS, NODE_ENV) leaks in.
        env: { PATH: process.env.PATH ?? '', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so a failed test can kill tsx together with the node process it starts.
        detached: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    // 'close', not 'exit': it fires once both output streams have been read to the end.
    const exited = once(child, 'close').then(([code]) => code as number | null);

    return {
        stdout: () => stdout,
        stderr: () => stderr,
        exited,
        async port(): Promise<number> {
            return vi.waitFor(() => {
                const started = jsonLines(stdout).find((line) => line.message === 'Server started');
                if (!started) throw new Error(`service did not start. stderr: ${stderr}`);
                return started.port as number;
            }, WAIT);
        },
        signal: (name: NodeJS.Signals) => child.kill(name),
        kill() {
            if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
            try {
                process.kill(-child.pid, 'SIGKILL');
            } catch {
                // Already gone.
            }
        },
    };
}

async function withService(
    env: Record<string, string>,
    run: (service: ReturnType<typeof startService>) => Promise<void>,
): Promise<void> {
    const service = startService(env);
    try {
        await run(service);
    } finally {
        service.kill();
    }
}

describe.concurrent('the service as a process', () => {
    it(
        'ingests a batch, traces and measures it end to end, and drains on SIGTERM',
        () =>
            withService({ PORT: '0', PROCESS_DELAY_MS: '10', ...CONSOLE_TELEMETRY }, async (service) => {
                const port = await service.port();

                const res = await fetch(`http://127.0.0.1:${port}/logs/json`, {
                    method: 'POST',
                    headers: { Authorization: 'Bearer dev-secret-key', 'Content-Type': 'application/json' },
                    body: JSON.stringify([
                        {
                            timestamp: '2024-11-01T12:00:00Z',
                            level: 'error',
                            message: 'smoke',
                            meta: { service: 'disk-monitor' },
                        },
                    ]),
                });
                expect(res.status).toBe(202);

                for (const probe of ['/livez', '/readyz?probe=1']) {
                    expect((await fetch(`http://127.0.0.1:${port}${probe}`)).status).toBe(200);
                }

                const processed = () => jsonLines(service.stdout()).filter((line) => line.event === 'log.processed');
                await vi.waitFor(() => expect(processed()).toHaveLength(1), WAIT);

                service.signal('SIGTERM');
                expect(await service.exited).toBe(0);

                expect(processed()[0]).toMatchObject({
                    record: { message: 'smoke', level: 'error' },
                    trace_id: expect.stringMatching(/^[0-9a-f]{32}$/),
                    span_id: expect.stringMatching(/^[0-9a-f]{16}$/),
                });
                // Spans are flushed on shutdown. The SERVER span comes from auto-instrumentation.
                const output = service.stdout();
                expect(output).toContain("name: 'POST /logs/json'");
                expect(output).toContain("name: 'send logs.ingest'");
                expect(output).toContain("name: 'process logs.ingest'");
                expect(output).toContain(`traceId: '${String(processed()[0].trace_id)}'`);
                expect(output).not.toMatch(/\/livez|\/readyz/);
                // So are metrics, which shows the gauges and counters reach the SDK's meter provider.
                for (const metric of [
                    'ingestion.queue.depth',
                    'ingestion.queue.in_flight',
                    'ingestion.entries.accepted',
                    'ingestion.processing.attempts',
                ]) {
                    expect(output).toContain(`name: '${metric}'`);
                }
                expect(jsonLines(output).find((line) => line.message === 'shutdown complete')).toMatchObject({
                    abandoned: 0,
                });
            }),
        TEST_TIMEOUT_MS,
    );

    it(
        'writes what it could not process to the dead-letter log on shutdown, and exits 1',
        () =>
            withService(
                {
                    PORT: '0',
                    WORKER_CONCURRENCY: '1',
                    PROCESS_DELAY_MS: '1000',
                    SHUTDOWN_DRAIN_MS: '50',
                    OTEL_METRICS_EXPORTER: 'console',
                },
                async (service) => {
                    const port = await service.port();
                    const batch = Array.from({ length: 5 }, (_, index) => ({
                        timestamp: '2024-11-01T12:00:00Z',
                        level: 'info',
                        message: `entry-${index}`,
                    }));

                    const res = await fetch(`http://127.0.0.1:${port}/logs/json`, {
                        method: 'POST',
                        headers: { Authorization: 'Bearer dev-secret-key', 'Content-Type': 'application/json' },
                        body: JSON.stringify(batch),
                    });
                    expect(res.status).toBe(202);

                    service.signal('SIGTERM');
                    expect(await service.exited).toBe(1);

                    const processed = jsonLines(service.stdout())
                        .filter((line) => line.event === 'log.processed')
                        .map((line) => (line.record as { message: string }).message);
                    const deadLettered = jsonLines(service.stderr())
                        .filter((line) => line.message === 'log entry dead-lettered')
                        .map((line) => [line.reason, (line.record as { message: string }).message]);

                    // Nothing is dropped silently: every accepted entry is either processed or dead-lettered.
                    expect(deadLettered.every(([reason]) => reason === 'shutdown')).toBe(true);
                    expect([...processed, ...deadLettered.map(([, message]) => message)].sort()).toEqual(
                        batch.map((entry) => entry.message),
                    );
                    expect(deadLettered.length).toBeGreaterThanOrEqual(4);
                    // Telemetry is flushed after the leftovers are reported, so the final export counts them.
                    expect(service.stdout()).toContain("name: 'ingestion.entries.dead_lettered'");
                    expect(jsonLines(service.stdout()).find((line) => line.message === 'shutdown complete')).toEqual({
                        level: 'info',
                        message: 'shutdown complete',
                        abandoned: deadLettered.length,
                    });
                },
            ),
        TEST_TIMEOUT_MS,
    );

    it(
        'exits 1 with one line naming the variable when the configuration is invalid',
        () =>
            withService({ PORT: 'abc' }, async (service) => {
                expect(await service.exited).toBe(1);

                expect(jsonLines(service.stderr()).filter((line) => line.level === 'error')).toEqual([
                    {
                        level: 'error',
                        message: 'invalid configuration',
                        error_name: 'Error',
                        error_message: expect.stringContaining('PORT'),
                    },
                ]);
                expect(service.stderr()).not.toMatch(/^\s+at /m);
            }),
        TEST_TIMEOUT_MS,
    );

    it(
        'exits 1 with a log line, not an uncaught exception, when the port is taken',
        async () => {
            const blocker = createServer().listen(0);
            await once(blocker, 'listening');
            const { port } = blocker.address() as AddressInfo;

            try {
                await withService({ PORT: String(port) }, async (service) => {
                    expect(await service.exited).toBe(1);

                    const errors = jsonLines(service.stderr()).filter((line) => line.level === 'error');
                    expect(errors).toEqual([
                        {
                            level: 'error',
                            message: 'http server error',
                            port,
                            error_name: 'Error',
                            error_message: expect.stringContaining('EADDRINUSE'),
                        },
                    ]);
                    expect(service.stderr()).not.toMatch(/^\s+at /m);
                    expect(service.stdout()).not.toContain('Server started');
                });
            } finally {
                blocker.close();
            }
        },
        TEST_TIMEOUT_MS,
    );
});
