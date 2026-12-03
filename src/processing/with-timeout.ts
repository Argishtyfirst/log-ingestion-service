export class ProcessTimeoutError extends Error {
    override name = 'ProcessTimeoutError';
}

export async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(new ProcessTimeoutError(`processing exceeded ${timeoutMs} ms`)),
        timeoutMs,
    );
    // Covers a `run` that ignores the signal and never settles.
    const aborted = new Promise<never>((_, reject) => {
        // The only abort is the timer above, so the reason is always its ProcessTimeoutError.
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason as ProcessTimeoutError), {
            once: true,
        });
    });

    try {
        return await Promise.race([run(controller.signal), aborted]);
    } catch (err) {
        throw controller.signal.aborted ? controller.signal.reason : err;
    } finally {
        clearTimeout(timer);
    }
}
