import express, { type Express } from 'express';
import type { ApiKeyStore, LogQueue, RateLimiter } from '../domain/ports';
import { authenticate } from './middleware/authenticate';
import { errorHandler, methodNotAllowed, notFound } from './middleware/error-handler';
import { rateLimit } from './middleware/rate-limit';
import { refuseWhileDraining } from './middleware/refuse-while-draining';
import { requireJson } from './middleware/require-json';
import { liveness, readiness } from './routes/health';
import { ingestLogs } from './routes/ingest-logs';

export interface AppDeps {
    keys: ApiKeyStore;
    limiter: RateLimiter;
    queue: LogQueue;
    maxBodyBytes: number;
    maxBatchEntries: number;
    isDraining?: () => boolean;
    now?: () => number;
}

export function createApp(deps: AppDeps): Express {
    const { keys, limiter, queue, maxBodyBytes, maxBatchEntries } = deps;
    const isDraining = deps.isDraining ?? (() => false);
    const now = deps.now ?? Date.now;

    const app = express();
    app.disable('x-powered-by');

    app.get('/livez', liveness);
    app.get('/readyz', readiness(isDraining));

    // The body is parsed only after auth and rate limiting, so rejected callers cost no parsing.
    app.post(
        '/logs/json',
        refuseWhileDraining(isDraining),
        authenticate(keys),
        rateLimit(limiter),
        requireJson,
        express.json({ limit: maxBodyBytes }),
        ingestLogs({ queue, maxBatchEntries, now }),
    );
    app.all('/logs/json', methodNotAllowed('POST'));

    app.use(notFound);
    app.use(errorHandler);

    return app;
}
