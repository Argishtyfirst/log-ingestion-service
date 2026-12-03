import { z } from 'zod';

const DEV_SECRET = 'dev-secret-key';
const DEV_API_KEYS = `local-dev:${DEV_SECRET}`;

const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_WORKER_CONCURRENCY = 1_000;

// A blank value (`PORT=` in a .env file) means "unset", not 0.
const blankAsUnset = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value);

const int = (fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    z.preprocess(blankAsUnset, z.coerce.number().int().min(min).max(max).default(fallback));

const optionalInt = (min: number) => z.preprocess(blankAsUnset, z.coerce.number().int().min(min).optional());

// setTimeout fires after 1 ms for delays above 2^31 - 1.
const ms = (fallback: number, min = 0) => int(fallback, min, MAX_TIMER_MS);

const envSchema = z.object({
    PORT: int(3003, 0, 65_535),
    API_KEYS: z.preprocess(blankAsUnset, z.string().default(DEV_API_KEYS)),

    RATE_LIMIT_PER_SEC: int(10, 1),
    RATE_LIMIT_BURST: optionalInt(1),
    // Unset: entries are not limited per key, and the bounded queue is the only backstop.
    ENTRY_RATE_LIMIT_PER_SEC: optionalInt(1),
    ENTRY_RATE_LIMIT_BURST: optionalInt(1),
    // Unset: requests are not limited per client address, so unauthenticated traffic is unbounded.
    IP_RATE_LIMIT_PER_SEC: optionalInt(1),
    IP_RATE_LIMIT_BURST: optionalInt(1),
    // Reverse proxies in front of the service. 0: the socket's peer is the client.
    TRUST_PROXY_HOPS: int(0, 0, 32),

    // Above the 60 s idle timeout common to load balancers, so the balancer closes idle connections, not the service.
    HTTP_KEEP_ALIVE_TIMEOUT_MS: ms(65_000),
    HTTP_HEADERS_TIMEOUT_MS: ms(10_000, 1),
    HTTP_REQUEST_TIMEOUT_MS: ms(30_000, 1),

    MAX_BODY_BYTES: int(1_048_576, 1),
    MAX_BATCH_ENTRIES: int(500, 1),
    QUEUE_CAPACITY: int(10_000, 1),
    QUEUE_FULL_RETRY_AFTER_MS: ms(1_000),

    // Each unit is a worker loop; an unbounded value would fail when the loops are created.
    WORKER_CONCURRENCY: int(5, 1, MAX_WORKER_CONCURRENCY),
    MAX_RETRIES: int(3),
    RETRY_BASE_MS: ms(200),
    RETRY_MAX_MS: ms(5_000),

    PROCESS_DELAY_MS: ms(100),
    PROCESS_TIMEOUT_MS: ms(2_000, 1),
    PROCESS_FAILURE_RATE: z.preprocess(blankAsUnset, z.coerce.number().min(0).max(1).default(0)),

    SHUTDOWN_DRAIN_MS: ms(10_000),
});

export function parseApiKeys(raw: string): Array<{ id: string; secret: string }> {
    const keys = raw
        .split(',')
        .map((pair) => pair.trim())
        .filter(Boolean)
        .map((pair) => {
            const separator = pair.indexOf(':');
            const id = pair.slice(0, separator).trim();
            const secret = pair.slice(separator + 1).trim();
            if (separator < 1 || !secret) {
                throw new Error('API_KEYS must be a comma-separated list of id:secret pairs');
            }
            return { id, secret };
        });

    if (keys.length === 0) throw new Error('API_KEYS must contain at least one id:secret pair');
    if (keys.some((key) => /\s/.test(key.secret))) throw new Error('API_KEYS secrets must not contain whitespace');
    if (new Set(keys.map((key) => key.secret)).size !== keys.length) throw new Error('API_KEYS secrets must be unique');
    return keys;
}

interface Bucket {
    perSec: number;
    burst: number;
}

function entryRateLimitFrom(parsed: z.infer<typeof envSchema>): Bucket | undefined {
    const perSec = parsed.ENTRY_RATE_LIMIT_PER_SEC;
    if (perSec === undefined) {
        if (parsed.ENTRY_RATE_LIMIT_BURST !== undefined) {
            throw new Error('ENTRY_RATE_LIMIT_BURST has no effect without ENTRY_RATE_LIMIT_PER_SEC');
        }
        return undefined;
    }
    // One request can cost a whole batch, and a cost above the burst can never be allowed.
    const burst = parsed.ENTRY_RATE_LIMIT_BURST ?? Math.max(perSec, parsed.MAX_BATCH_ENTRIES);
    if (burst < parsed.MAX_BATCH_ENTRIES) {
        throw new Error(
            'ENTRY_RATE_LIMIT_BURST must be >= MAX_BATCH_ENTRIES, or a full-size batch could never be accepted',
        );
    }
    return { perSec, burst };
}

function ipRateLimitFrom(parsed: z.infer<typeof envSchema>): Bucket | undefined {
    const perSec = parsed.IP_RATE_LIMIT_PER_SEC;
    if (perSec === undefined) {
        if (parsed.IP_RATE_LIMIT_BURST !== undefined) {
            throw new Error('IP_RATE_LIMIT_BURST has no effect without IP_RATE_LIMIT_PER_SEC');
        }
        return undefined;
    }
    return { perSec, burst: parsed.IP_RATE_LIMIT_BURST ?? perSec };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
    const result = envSchema.safeParse(env);
    if (!result.success) {
        // One readable line naming each variable. Messages describe the rule, never the value.
        throw new Error(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const parsed = result.data;

    if (parsed.QUEUE_CAPACITY < parsed.MAX_BATCH_ENTRIES) {
        throw new Error('QUEUE_CAPACITY must be >= MAX_BATCH_ENTRIES, or a full-size batch could never be accepted');
    }
    if (parsed.PROCESS_TIMEOUT_MS <= parsed.PROCESS_DELAY_MS) {
        throw new Error('PROCESS_TIMEOUT_MS must be > PROCESS_DELAY_MS, or every attempt would time out');
    }
    if (parsed.RETRY_BASE_MS > parsed.RETRY_MAX_MS) {
        throw new Error('RETRY_BASE_MS must be <= RETRY_MAX_MS');
    }
    if (parsed.HTTP_HEADERS_TIMEOUT_MS > parsed.HTTP_REQUEST_TIMEOUT_MS) {
        throw new Error(
            'HTTP_HEADERS_TIMEOUT_MS must be <= HTTP_REQUEST_TIMEOUT_MS: the headers are part of the request',
        );
    }

    const entryRateLimit = entryRateLimitFrom(parsed);
    const ipRateLimit = ipRateLimitFrom(parsed);

    // Checked on the parsed keys, not on whether API_KEYS is set: .env.example can put the development key there.
    const apiKeys = parseApiKeys(parsed.API_KEYS);
    const usingDevApiKeys = apiKeys.some((key) => key.secret === DEV_SECRET);
    if (usingDevApiKeys && env.NODE_ENV === 'production') {
        throw new Error('API_KEYS must be set, and must not contain the development key, when NODE_ENV is production');
    }

    return {
        port: parsed.PORT,
        apiKeys,
        usingDevApiKeys,
        rateLimit: {
            perSec: parsed.RATE_LIMIT_PER_SEC,
            burst: parsed.RATE_LIMIT_BURST ?? parsed.RATE_LIMIT_PER_SEC,
        },
        entryRateLimit,
        ipRateLimit,
        server: {
            trustProxyHops: parsed.TRUST_PROXY_HOPS,
            keepAliveTimeoutMs: parsed.HTTP_KEEP_ALIVE_TIMEOUT_MS,
            headersTimeoutMs: parsed.HTTP_HEADERS_TIMEOUT_MS,
            requestTimeoutMs: parsed.HTTP_REQUEST_TIMEOUT_MS,
        },
        http: {
            maxBodyBytes: parsed.MAX_BODY_BYTES,
            maxBatchEntries: parsed.MAX_BATCH_ENTRIES,
        },
        queue: {
            capacity: parsed.QUEUE_CAPACITY,
            fullRetryAfterMs: parsed.QUEUE_FULL_RETRY_AFTER_MS,
        },
        worker: {
            concurrency: parsed.WORKER_CONCURRENCY,
            maxRetries: parsed.MAX_RETRIES,
            retryBaseMs: parsed.RETRY_BASE_MS,
            retryMaxMs: parsed.RETRY_MAX_MS,
            processTimeoutMs: parsed.PROCESS_TIMEOUT_MS,
        },
        processor: {
            delayMs: parsed.PROCESS_DELAY_MS,
            failureRate: parsed.PROCESS_FAILURE_RATE,
        },
        shutdownDrainMs: parsed.SHUTDOWN_DRAIN_MS,
    };
}
