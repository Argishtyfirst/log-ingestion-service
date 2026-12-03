import { hashApiKey, type ApiKey } from '../domain/api-key';
import type { ApiKeyStore } from '../domain/ports';

export class InMemoryApiKeyStore implements ApiKeyStore {
    private readonly keysByHash = new Map<string, ApiKey>();

    constructor(keys: ReadonlyArray<{ id: string; secret: string }>) {
        for (const { id, secret } of keys) {
            this.keysByHash.set(hashApiKey(secret), { id });
        }
    }

    async findByHash(sha256Hex: string): Promise<ApiKey | null> {
        return this.keysByHash.get(sha256Hex) ?? null;
    }
}
