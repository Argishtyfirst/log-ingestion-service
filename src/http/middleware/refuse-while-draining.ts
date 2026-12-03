import type { RequestHandler } from 'express';
import { sendProblem, setRetryAfter } from '../problem';

export function refuseWhileDraining(isDraining: () => boolean): RequestHandler {
    return (_req, res, next) => {
        if (!isDraining()) return next();
        setRetryAfter(res, 5000);
        res.set('Connection', 'close');
        sendProblem(res, 503, 'The service is shutting down.');
    };
}
