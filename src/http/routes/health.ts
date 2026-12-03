import type { RequestHandler } from 'express';

export function health(isDraining: () => boolean): RequestHandler {
    return (_req, res) => {
        if (isDraining()) {
            res.status(503).json({ status: 'draining' });
            return;
        }
        res.json({ status: 'ok' });
    };
}
