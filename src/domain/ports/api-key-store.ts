import type { ApiKey } from '../api-key';

export interface ApiKeyStore {
    findByHash(sha256Hex: string): Promise<ApiKey | null>;
}
