import type { Response } from 'express';

const TITLES: Record<number, string> = {
    400: 'Bad Request',
    401: 'Unauthorized',
    404: 'Not Found',
    405: 'Method Not Allowed',
    413: 'Content Too Large',
    415: 'Unsupported Media Type',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    503: 'Service Unavailable',
};

/** RFC 9457 problem details. */
export function sendProblem(res: Response, status: number, detail?: string, extensions: object = {}): void {
    res.status(status)
        .type('application/problem+json')
        .send(JSON.stringify({ type: 'about:blank', title: TITLES[status], status, detail, ...extensions }));
}

export function setRetryAfter(res: Response, delayMs: number): void {
    res.set('Retry-After', String(Math.max(1, Math.ceil(delayMs / 1000))));
}
