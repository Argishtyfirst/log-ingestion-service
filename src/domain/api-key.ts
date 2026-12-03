import { createHash } from 'node:crypto';

export interface ApiKey {
    id: string;
}

export function hashApiKey(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
}
