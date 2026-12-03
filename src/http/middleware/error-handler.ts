import type { ErrorRequestHandler, RequestHandler } from 'express';
import { errorFields, logger } from '../../observability/logger';
import { sendProblem } from '../problem';

export const notFound: RequestHandler = (_req, res) => {
    sendProblem(res, 404);
};

/** Mount after a route's real handlers: any other method on that path is answered here. */
export function methodNotAllowed(allow: string): RequestHandler {
    return (_req, res) => {
        res.set('Allow', allow);
        sendProblem(res, 405);
    };
}

const BODY_PARSER_ERRORS: Record<string, { status: number; detail: string }> = {
    'entity.too.large': { status: 413, detail: 'Request body is too large.' },
    'entity.parse.failed': { status: 400, detail: 'Request body is not valid JSON.' },
    'request.aborted': { status: 400, detail: 'Request body was not fully received.' },
    'request.size.invalid': { status: 400, detail: 'Request body does not match Content-Length.' },
    'charset.unsupported': { status: 415, detail: 'Unsupported charset.' },
    'encoding.unsupported': { status: 415, detail: 'Unsupported content encoding.' },
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);

    const known = BODY_PARSER_ERRORS[(err as { type?: string } | null)?.type ?? ''];
    if (known) return sendProblem(res, known.status, known.detail);

    logger.error('unhandled request error', errorFields(err));
    sendProblem(res, 500);
};
