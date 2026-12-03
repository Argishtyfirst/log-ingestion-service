// Must be evaluated before express and http are loaded: the instrumentations patch them on require.
import { ExpressInstrumentation, ExpressLayerType } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

function applyEnvDefaults(env: NodeJS.ProcessEnv): void {
    if (!/(^|,)\s*service\.name=/.test(env.OTEL_RESOURCE_ATTRIBUTES ?? '')) {
        env.OTEL_SERVICE_NAME ??= 'log-ingestion-service';
    }
    // The SDK installs no diagnostic logger unless this is set, so a wrong endpoint or token would fail silently.
    env.OTEL_LOG_LEVEL ??= 'error';

    // Unset, the SDK also starts an OTLP log exporter; this service writes its logs to STDOUT and STDERR.
    env.OTEL_LOGS_EXPORTER ??= 'none';

    // Metrics go wherever OTLP is pointed. Without an endpoint the SDK would export to localhost:4318.
    const hasMetricsDestination = env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    env.OTEL_METRICS_EXPORTER ??= hasMetricsDestination ? 'otlp' : 'none';

    // The same for traces.
    const hasDestination =
        env.OTEL_TRACES_EXPORTER || env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    if (!hasDestination) {
        env.OTEL_TRACES_EXPORTER = 'none';
        process.stderr.write(
            JSON.stringify({
                level: 'warn',
                message:
                    'Tracing is off: no OTLP endpoint configured. Copy .env.example to .env, or run "pnpm start:console".',
            }) + '\n',
        );
    }
}

const PROBE_PATHS = new Set(['/livez', '/readyz']);

function startSdk(): NodeSDK {
    applyEnvDefaults(process.env);

    const sdk = new NodeSDK({
        instrumentations: [
            new HttpInstrumentation({
                // Match the path only: probes often add a query string.
                ignoreIncomingRequestHook: (request) => PROBE_PATHS.has(request.url?.split('?')[0] ?? ''),
            }),
            // Without layer spans the active span inside a handler is the SERVER span itself.
            new ExpressInstrumentation({
                ignoreLayersType: [
                    ExpressLayerType.MIDDLEWARE,
                    ExpressLayerType.ROUTER,
                    ExpressLayerType.REQUEST_HANDLER,
                ],
            }),
        ],
    });
    sdk.start();
    return sdk;
}

// This module is both preloaded (--import) and imported by index.ts; a global keeps it to one SDK.
const SDK_KEY = Symbol.for('log-ingestion-service.otel-sdk');
const globalStore = globalThis as { [SDK_KEY]?: NodeSDK };
const sdk = (globalStore[SDK_KEY] ??= startSdk());

export function shutdownTelemetry(): Promise<void> {
    return sdk.shutdown();
}
