export interface FullJitterOptions {
    baseMs: number;
    maxMs: number;
    random?: () => number;
}

/** Delay before the retry that follows failed attempt `attempt` (1-based). */
export type Backoff = (attempt: number) => number;

export function fullJitterBackoff({ baseMs, maxMs, random = Math.random }: FullJitterOptions): Backoff {
    return (attempt) => {
        const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
        return Math.floor(random() * ceiling);
    };
}
