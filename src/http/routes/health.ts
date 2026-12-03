import type { RequestHandler } from 'express';

/** Liveness: the process is up. Stays 200 during shutdown, so nothing restarts it while the queue drains. */
export const liveness: RequestHandler = (_req, res) => {
    res.json({ status: 'ok' });
};

/** Readiness: whether new traffic should be routed here. 503 once shutdown has begun. */
export function readiness(isDraining: () => boolean): RequestHandler {
    return (_req, res) => {
        if (isDraining()) {
            res.status(503).json({ status: 'draining' });
            return;
        }
        res.json({ status: 'ok' });
    };
}
