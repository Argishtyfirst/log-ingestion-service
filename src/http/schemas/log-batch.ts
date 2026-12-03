import { z } from 'zod';
import { LOG_LEVELS, type LogRecord } from '../../domain/log-record';

// Longest ISO 8601 form accepted in practice: nanoseconds plus a numeric offset is 35 characters.
const MAX_TIMESTAMP_CHARS = 40;
const MAX_MESSAGE_CHARS = 16 * 1024;
const MAX_META_STRING_CHARS = 1024;
const MAX_META_KEYS = 32;
const MAX_META_KEY_CHARS = 128;
const MAX_REPORTED_ISSUES = 20;
// One issue can name every unknown key of a record, so the number of issues alone does not bound the response.
const MAX_ISSUE_MESSAGE_CHARS = 200;

const metaValue = z.union([z.string().max(MAX_META_STRING_CHARS), z.number(), z.boolean(), z.null()]);

function hasBoundedKeys(meta: unknown): boolean {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return true;
    const keys = Object.keys(meta);
    return keys.length <= MAX_META_KEYS && keys.every((key) => key.length <= MAX_META_KEY_CHARS);
}

// JSON.parse creates "__proto__" as an own property, but copying it into the validated object would drop it.
function hasNoReservedKeys(meta: unknown): boolean {
    return typeof meta !== 'object' || meta === null || !Object.hasOwn(meta, '__proto__');
}

// The key checks run first, so an oversized meta is rejected before any of its values is validated.
const metaSchema = z
    .custom<Record<string, unknown>>(hasBoundedKeys, {
        message: `meta may have at most ${MAX_META_KEYS} keys, each at most ${MAX_META_KEY_CHARS} characters`,
    })
    .refine(hasNoReservedKeys, { message: 'meta must not contain the key "__proto__"' })
    .pipe(
        z
            .object({
                host: z.string().min(1).max(255).optional(),
                service: z.string().min(1).max(255).optional(),
            })
            .catchall(metaValue),
    );

// Strict: an unknown field is rejected rather than silently dropped. Extra data belongs in `meta`.
const logRecordSchema = z.strictObject({
    timestamp: z
        .string()
        .max(MAX_TIMESTAMP_CHARS)
        .pipe(z.iso.datetime({ offset: true })),
    level: z.string().toLowerCase().pipe(z.enum(LOG_LEVELS)),
    message: z.string().min(1).max(MAX_MESSAGE_CHARS),
    meta: metaSchema.optional(),
});

export interface ValidationIssue {
    /** RFC 6901 JSON Pointer into the request body, e.g. `/3/level`. */
    pointer: string;
    message: string;
}

export type LogBatchValidation =
    { ok: true; records: LogRecord[] } | { ok: false; status: 400 | 413; detail: string; issues: ValidationIssue[] };

function toJsonPointer(path: ReadonlyArray<PropertyKey>): string {
    return path.map((segment) => '/' + String(segment).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

function truncate(text: string, maxChars: number): string {
    return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function reject(status: 400 | 413, detail: string, issues: ValidationIssue[] = []): LogBatchValidation {
    return { ok: false, status, detail, issues };
}

export function validateLogBatch(body: unknown, maxEntries: number): LogBatchValidation {
    if (!Array.isArray(body)) return reject(400, 'Request body must be a JSON array of log records.');
    if (body.length === 0) return reject(400, 'Batch must contain at least one log record.');
    if (body.length > maxEntries) {
        return reject(413, `Batch has ${body.length} entries; the maximum is ${maxEntries}.`);
    }

    const parsed = z.array(logRecordSchema).safeParse(body);
    if (parsed.success) return { ok: true, records: parsed.data };

    const issues = parsed.error.issues.map((issue) => ({
        pointer: toJsonPointer(issue.path),
        message: truncate(issue.message, MAX_ISSUE_MESSAGE_CHARS),
    }));
    return reject(
        400,
        `${issues.length} validation error(s); no entries were accepted.`,
        issues.slice(0, MAX_REPORTED_ISSUES),
    );
}
