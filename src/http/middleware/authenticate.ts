import { trace } from '@opentelemetry/api';
import type { RequestHandler, Response } from 'express';
import { hashApiKey, type ApiKey } from '../../domain/api-key';
import type { ApiKeyStore } from '../../domain/ports';
import { errorFields, logger } from '../../observability/logger';
import { ATTR } from '../../observability/tracing';
import { sendProblem, setRetryAfter } from '../problem';

const BEARER = /^Bearer +(\S+)$/i;

export function authenticatedKey(res: Response): ApiKey {
    return res.locals.apiKey as ApiKey;
}

export function authenticate(keys: ApiKeyStore): RequestHandler {
    return async (req, res, next) => {
        const token = BEARER.exec(req.get('authorization') ?? '')?.[1];
        if (!token) {
            res.set('WWW-Authenticate', 'Bearer realm="logs"');
            return sendProblem(res, 401, 'Send the API key as "Authorization: Bearer <key>".');
        }

        let apiKey: ApiKey | null;
        try {
            apiKey = await keys.findByHash(hashApiKey(token));
        } catch (err) {
            logger.error('api key store unavailable', errorFields(err));
            setRetryAfter(res, 1000);
            return sendProblem(res, 503, 'Authentication is temporarily unavailable.');
        }

        if (!apiKey) {
            res.set('WWW-Authenticate', 'Bearer realm="logs", error="invalid_token"');
            return sendProblem(res, 401, 'Unknown API key.');
        }

        res.locals.apiKey = apiKey;
        trace.getActiveSpan()?.setAttribute(ATTR.API_KEY_ID, apiKey.id);
        next();
    };
}
