import type { RequestHandler } from 'express';
import { sendProblem } from '../problem';

export const requireJson: RequestHandler = (req, res, next) => {
    // req.is() returns null for a request without a body, which would misreport a missing body as a wrong type.
    const declared = (req.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (declared === 'application/json') return next();
    sendProblem(res, 415, 'Content-Type must be application/json.');
};
