export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export type MetaValue = string | number | boolean | null;

export interface LogRecord {
    timestamp: string;
    level: LogLevel;
    message: string;
    meta?: { host?: string; service?: string; [key: string]: MetaValue | undefined };
}
