import { describe, expect, it } from 'vitest';
import { loadConfig, parseApiKeys } from '../src/config';

describe('loadConfig', () => {
    it('uses the documented defaults when nothing is set', () => {
        const config = loadConfig({});

        expect(config).toMatchObject({
            port: 3003,
            usingDevApiKeys: true,
            rateLimit: { perSec: 10, burst: 10 },
            server: {
                trustProxyHops: 0,
                keepAliveTimeoutMs: 65_000,
                headersTimeoutMs: 10_000,
                requestTimeoutMs: 30_000,
            },
            http: { maxBodyBytes: 1_048_576, maxBatchEntries: 500 },
            queue: { capacity: 10_000 },
            worker: { concurrency: 5, maxRetries: 3, retryBaseMs: 200, retryMaxMs: 5000, processTimeoutMs: 2000 },
            processor: { delayMs: 100, failureRate: 0 },
            shutdownDrainMs: 10_000,
        });
    });

    it('reads overrides from the environment', () => {
        const config = loadConfig({
            WORKER_CONCURRENCY: '12',
            MAX_RETRIES: '0',
            RATE_LIMIT_BURST: '50',
            API_KEYS: 'a:x',
        });

        expect(config.worker.concurrency).toBe(12);
        expect(config.worker.maxRetries).toBe(0);
        expect(config.rateLimit).toEqual({ perSec: 10, burst: 50 });
        expect(config.usingDevApiKeys).toBe(false);
    });

    it('leaves entries unlimited unless an entry rate is set', () => {
        expect(loadConfig({}).entryRateLimit).toBeUndefined();
    });

    it('sizes the entry burst to fit a full batch by default', () => {
        expect(loadConfig({ ENTRY_RATE_LIMIT_PER_SEC: '100' }).entryRateLimit).toEqual({ perSec: 100, burst: 500 });
        expect(loadConfig({ ENTRY_RATE_LIMIT_PER_SEC: '2000' }).entryRateLimit).toEqual({ perSec: 2000, burst: 2000 });
        expect(loadConfig({ ENTRY_RATE_LIMIT_PER_SEC: '100', ENTRY_RATE_LIMIT_BURST: '800' }).entryRateLimit).toEqual({
            perSec: 100,
            burst: 800,
        });
    });

    it('leaves client addresses unlimited unless an address rate is set', () => {
        expect(loadConfig({}).ipRateLimit).toBeUndefined();
        expect(loadConfig({ IP_RATE_LIMIT_PER_SEC: '100' }).ipRateLimit).toEqual({ perSec: 100, burst: 100 });
        expect(loadConfig({ IP_RATE_LIMIT_PER_SEC: '100', IP_RATE_LIMIT_BURST: '300' }).ipRateLimit).toEqual({
            perSec: 100,
            burst: 300,
        });
        expect(loadConfig({ TRUST_PROXY_HOPS: '2' }).server.trustProxyHops).toBe(2);
    });

    it('starts in production once API_KEYS is set', () => {
        expect(loadConfig({ NODE_ENV: 'production', API_KEYS: 'a:x' }).usingDevApiKeys).toBe(false);
    });

    it('treats a blank value as unset rather than as 0', () => {
        const config = loadConfig({ PORT: '', MAX_RETRIES: ' ', SHUTDOWN_DRAIN_MS: '', PROCESS_FAILURE_RATE: '' });

        expect(config.port).toBe(3003);
        expect(config.worker.maxRetries).toBe(3);
        expect(config.shutdownDrainMs).toBe(10_000);
        expect(config.processor.failureRate).toBe(0);
    });

    it('flags the development key when it is set explicitly, not only when API_KEYS is unset', () => {
        expect(loadConfig({ API_KEYS: 'local-dev:dev-secret-key' }).usingDevApiKeys).toBe(true);
    });

    it('treats a blank API_KEYS as unset', () => {
        const config = loadConfig({ API_KEYS: '  ' });

        expect(config.usingDevApiKeys).toBe(true);
        expect(config.apiKeys).toHaveLength(1);
    });

    it('names every invalid variable in one readable message', () => {
        expect(() => loadConfig({ PORT: 'abc', WORKER_CONCURRENCY: '0' })).toThrow(/PORT: .+; WORKER_CONCURRENCY: /);
    });

    it.each([
        ['a non-numeric value', { PORT: 'abc' }],
        ['a concurrency of zero', { WORKER_CONCURRENCY: '0' }],
        ['a concurrency too large to start', { WORKER_CONCURRENCY: '10000000000' }],
        ['a timeout that is not above the processing delay', { PROCESS_TIMEOUT_MS: '100', PROCESS_DELAY_MS: '100' }],
        ['a retry base above the retry maximum', { RETRY_BASE_MS: '9000', RETRY_MAX_MS: '100' }],
        [
            'an entry burst too small for a full batch',
            { ENTRY_RATE_LIMIT_PER_SEC: '100', ENTRY_RATE_LIMIT_BURST: '499' },
        ],
        ['an entry burst without an entry rate', { ENTRY_RATE_LIMIT_BURST: '800' }],
        ['an address burst without an address rate', { IP_RATE_LIMIT_BURST: '50' }],
        ['a negative number of trusted proxies', { TRUST_PROXY_HOPS: '-1' }],
        [
            'a headers timeout above the request timeout',
            { HTTP_HEADERS_TIMEOUT_MS: '5000', HTTP_REQUEST_TIMEOUT_MS: '1000' },
        ],
        [
            'the development key set explicitly in production',
            { NODE_ENV: 'production', API_KEYS: 'local-dev:dev-secret-key' },
        ],
        [
            'the development key among other keys in production',
            { NODE_ENV: 'production', API_KEYS: 'a:x,b:dev-secret-key' },
        ],
        ['a blank API_KEYS in production', { NODE_ENV: 'production', API_KEYS: ' ' }],
        ['a failure rate above 1', { PROCESS_FAILURE_RATE: '1.5' }],
        ['a timeout too large for a timer', { PROCESS_TIMEOUT_MS: '3000000000' }],
        ['a drain budget too large for a timer', { SHUTDOWN_DRAIN_MS: '2147483648' }],
        ['a queue smaller than one batch', { QUEUE_CAPACITY: '10', MAX_BATCH_ENTRIES: '20' }],
        ['a port above 65535', { PORT: '70000' }],
        ['the development key in production', { NODE_ENV: 'production' }],
    ])('rejects %s', (_name, env) => {
        expect(() => loadConfig(env)).toThrow();
    });
});

describe('parseApiKeys', () => {
    it('parses comma-separated id:secret pairs, keeping colons inside the secret', () => {
        expect(parseApiKeys('a:one, b:two:three')).toEqual([
            { id: 'a', secret: 'one' },
            { id: 'b', secret: 'two:three' },
        ]);
    });

    it.each([
        ['no pairs at all', ' , '],
        ['a pair without a secret', 'a:'],
        ['a pair without an id', ':secret'],
        ['a secret containing whitespace', 'a:has space'],
        ['two ids sharing one secret', 'a:same,b:same'],
    ])('rejects %s', (_name, raw) => {
        expect(() => parseApiKeys(raw)).toThrow(/API_KEYS/);
    });

    it('never puts a secret in an error message', () => {
        let message = '';
        try {
            parseApiKeys('a:s3cr3t,b:s3cr3t');
        } catch (err) {
            message = (err as Error).message;
        }

        expect(message).toMatch(/API_KEYS/);
        expect(message).not.toContain('s3cr3t');
    });
});
