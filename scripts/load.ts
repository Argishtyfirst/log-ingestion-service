// Usage: RPS=20 DURATION_S=10 BATCH=5 pnpm load   (also: URL, API_KEY)
const url = process.env.URL ?? 'http://localhost:3003/logs/json';
const apiKey = process.env.API_KEY ?? 'dev-secret-key';
const rps = Number(process.env.RPS ?? 8);
const durationS = Number(process.env.DURATION_S ?? 10);
const batchSize = Number(process.env.BATCH ?? 5);

const levels = ['debug', 'info', 'warn', 'error'];
const services = ['checkout', 'search', 'disk-monitor', 'auth'];

function batch(sequence: number): string {
    return JSON.stringify(
        Array.from({ length: batchSize }, (_, index) => ({
            timestamp: new Date().toISOString(),
            level: levels[(sequence + index) % levels.length],
            message: `load test entry ${sequence}:${index}`,
            meta: { host: 'load-generator', service: services[(sequence + index) % services.length] },
        })),
    );
}

async function main(): Promise<void> {
    const statuses = new Map<number | string, number>();
    const latencies: number[] = [];
    let acceptedEntries = 0;
    const inFlight: Promise<void>[] = [];
    const total = rps * durationS;
    const startedAt = performance.now();

    for (let sequence = 0; sequence < total; sequence += 1) {
        const dueAt = startedAt + (sequence * 1000) / rps;
        const wait = dueAt - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));

        const sentAt = performance.now();
        inFlight.push(
            fetch(url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                body: batch(sequence),
            })
                .then(async (res) => {
                    latencies.push(performance.now() - sentAt);
                    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
                    if (res.status === 202) acceptedEntries += batchSize;
                    await res.arrayBuffer();
                })
                .catch(() => {
                    statuses.set('network error', (statuses.get('network error') ?? 0) + 1);
                }),
        );
    }
    await Promise.all(inFlight);

    latencies.sort((a, b) => a - b);
    const percentile = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0;
    console.log(
        JSON.stringify(
            {
                target: { url, rps, durationS, batchSize },
                requests: total,
                statuses: Object.fromEntries(statuses),
                acceptedEntries,
                latencyMs: {
                    p50: +percentile(0.5).toFixed(1),
                    p95: +percentile(0.95).toFixed(1),
                    max: +percentile(1).toFixed(1),
                },
            },
            null,
            2,
        ),
    );
}

void main();
