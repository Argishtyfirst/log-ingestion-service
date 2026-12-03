import { trace } from '@opentelemetry/api';

type Fields = Record<string, unknown>;

function withTraceContext(fields: Fields): Fields {
    const spanContext = trace.getActiveSpan()?.spanContext();
    if (!spanContext || !trace.isSpanContextValid(spanContext)) return fields;
    return { ...fields, trace_id: spanContext.traceId, span_id: spanContext.spanId };
}

/** False when the stream's buffer is full: the line is still accepted, but the caller should wait for `drained`. */
function write(stream: NodeJS.WriteStream, fields: Fields): boolean {
    return stream.write(JSON.stringify(withTraceContext(fields)) + '\n');
}

export const logger = {
    info: (message: string, fields: Fields = {}) => write(process.stdout, { level: 'info', message, ...fields }),
    warn: (message: string, fields: Fields = {}) => write(process.stderr, { level: 'warn', message, ...fields }),
    error: (message: string, fields: Fields = {}) => write(process.stderr, { level: 'error', message, ...fields }),
};

export function writeStdoutLine(fields: Fields): boolean {
    return write(process.stdout, fields);
}

/** Resolves once the stream has emptied its buffer. Only for use after a write returned false. */
export function drained(stream: NodeJS.WriteStream): Promise<void> {
    return new Promise((resolve) => stream.once('drain', resolve));
}

export function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

export function errorFields(value: unknown): { error_name: string; error_message: string } {
    const error = toError(value);
    return { error_name: error.name, error_message: error.message };
}
