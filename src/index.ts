// Must stay the first import: it starts OpenTelemetry before express is loaded.
import { shutdownTelemetry } from './observability/instrumentation';

import { writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config';
import { gracefulShutdown } from './graceful-shutdown';
import { createApp } from './http/app';
import { InMemoryApiKeyStore } from './infrastructure/in-memory-api-key-store';
import { InMemoryLogQueue, type DeadLetter } from './infrastructure/in-memory-log-queue';
import { StdoutLogProcessor } from './infrastructure/stdout-log-processor';
import { TokenBucketRateLimiter } from './infrastructure/token-bucket-rate-limiter';
import { drained, errorFields, logger } from './observability/logger';
import { observeQueue, recordDeadLetter } from './observability/metrics';
import { fullJitterBackoff } from './processing/retry-policy';
import { startWorker } from './processing/worker';

const TELEMETRY_TIMEOUT_MS = 5000;
const SERVER_CLOSE_GRACE_MS = 2000;
const MAX_TIMER_MS = 2 ** 31 - 1;

function loadConfigOrExit() {
    try {
        return loadConfig();
    } catch (err) {
        // Synchronous on purpose: process.exit() would drop an asynchronous write to a piped stderr.
        const line = JSON.stringify({ level: 'error', message: 'invalid configuration', ...errorFields(err) });
        writeSync(process.stderr.fd, line + '\n');
        process.exit(1);
    }
}

const config = loadConfigOrExit();
if (config.usingDevApiKeys) {
    logger.warn('The built-in development API key is active. NODE_ENV=production refuses to start like this.');
}

/** False when STDERR is backed up. */
function reportDeadLetter({ job, attempt, reason, error }: DeadLetter): boolean {
    recordDeadLetter(reason);
    return logger.error('log entry dead-lettered', {
        job_id: job.id,
        key_id: job.keyId,
        attempt,
        reason,
        error,
        record: job.record,
    });
}

const queue = new InMemoryLogQueue({ ...config.queue, onDeadLetter: reportDeadLetter });
observeQueue(() => ({ depth: queue.depth, inFlight: queue.outstanding - queue.depth }));

// This can be a full queue of whole records. Written one at a time, waiting whenever STDERR is backed up,
// so a slow reader does not make the process hold a second copy of everything it is giving up on.
async function reportAbandoned(): Promise<number> {
    const abandoned = queue.abandonRemaining();
    for (const deadLetter of abandoned) {
        if (!reportDeadLetter(deadLetter)) await drained(process.stderr);
    }
    return abandoned.length;
}

let draining = false;
let shuttingDown = false;
let exitCode = 0;

const app = createApp({
    keys: new InMemoryApiKeyStore(config.apiKeys),
    limiter: new TokenBucketRateLimiter({ ratePerSec: config.rateLimit.perSec, burst: config.rateLimit.burst }),
    entryLimiter:
        config.entryRateLimit &&
        new TokenBucketRateLimiter({ ratePerSec: config.entryRateLimit.perSec, burst: config.entryRateLimit.burst }),
    addressLimiter:
        config.ipRateLimit &&
        new TokenBucketRateLimiter({ ratePerSec: config.ipRateLimit.perSec, burst: config.ipRateLimit.burst }),
    trustProxyHops: config.server.trustProxyHops,
    queue,
    ...config.http,
    isDraining: () => draining,
});

const worker = startWorker({
    queue,
    processor: new StdoutLogProcessor(config.processor),
    concurrency: config.worker.concurrency,
    maxRetries: config.worker.maxRetries,
    backoffMs: fullJitterBackoff({ baseMs: config.worker.retryBaseMs, maxMs: config.worker.retryMaxMs }),
    processTimeoutMs: config.worker.processTimeoutMs,
});

// Created here, not with app.listen(), so the timeouts are chosen and not inherited from Node's defaults.
const server = createServer(
    {
        keepAliveTimeout: config.server.keepAliveTimeoutMs,
        headersTimeout: config.server.headersTimeoutMs,
        requestTimeout: config.server.requestTimeoutMs,
    },
    app,
);

server.listen(config.port, () => {
    // With PORT=0 the operating system picks the port, so report the one actually bound.
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    logger.info('Server started', { port, worker_concurrency: config.worker.concurrency });
});

// Without a listener a failed listen (port already in use) is an uncaught exception.
server.on('error', (err) => {
    logger.error('http server error', { port: config.port, ...errorFields(err) });
    exitCode = 1;
    void shutdown('server-error');
});

function closeServer(): Promise<void> {
    // close() rejects on a server that never started listening.
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
        // A half-sent request would otherwise hold close() open until the backstop fires.
        setTimeout(() => server.closeAllConnections(), SERVER_CLOSE_GRACE_MS).unref();
    });
}

// Writes to a piped stdout/stderr are asynchronous; process.exit() would drop whatever is still buffered.
function flushOutput(): Promise<unknown> {
    const flushed = (stream: NodeJS.WriteStream) => new Promise<void>((resolve) => stream.write('', () => resolve()));
    return Promise.all([flushed(process.stdout), flushed(process.stderr)]);
}

async function shutdown(reason: string): Promise<void> {
    // One Ctrl+C can arrive twice: the terminal signals the process group and tsx forwards it again.
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown started', { reason, outstanding: queue.outstanding });

    const hardLimitMs =
        config.shutdownDrainMs + SERVER_CLOSE_GRACE_MS + config.worker.processTimeoutMs + TELEMETRY_TIMEOUT_MS + 2000;
    setTimeout(
        () => {
            logger.error('shutdown timed out, forcing exit');
            void Promise.race([flushOutput(), sleep(1000)]).then(() => process.exit(1));
        },
        Math.min(hardLimitMs, MAX_TIMER_MS),
    ).unref();

    const { abandoned } = await gracefulShutdown({
        beginDraining: () => {
            draining = true;
        },
        closeServer,
        outstanding: () => queue.outstanding,
        stopWorker: () => worker.stop(),
        abandonRemaining: reportAbandoned,
        shutdownTelemetry,
        drainMs: config.shutdownDrainMs,
        telemetryTimeoutMs: TELEMETRY_TIMEOUT_MS,
    });

    logger.info('shutdown complete', { abandoned });
    await flushOutput();
    process.exit(abandoned > 0 ? 1 : exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
