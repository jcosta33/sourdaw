import { type LogWriter } from './types';

export const MAX_RECENT_ERROR_LOGS = 200;

const MAX_LOG_MESSAGE_CHARS = 512;
const MAX_ERROR_CAUSE_DEPTH = 3;

export type RecentErrorLogEntry = {
    readonly timestamp: string;
    readonly level: 'warn' | 'error';
    readonly message: string;
};

const recentErrorLogs: RecentErrorLogEntry[] = [];

const readErrorText = (value: unknown, fallback: string): string => {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
};

const formatErrorValue = (error: Error, depth: number): string => {
    let name: string;
    let message: string;
    let cause: unknown;
    try {
        name = readErrorText(error.name, 'Error');
        message = readErrorText(error.message, '');
        cause = error.cause;
    } catch {
        return 'Error: [unreadable error]';
    }
    const base = message.length > 0 ? `${name}: ${message}` : name;
    if (cause === undefined || depth >= MAX_ERROR_CAUSE_DEPTH) {
        return base;
    }
    return `${base} (cause: ${formatLogArg(cause, depth + 1)})`;
};

const formatLogArg = (value: unknown, depth: number): string => {
    if (value instanceof Error) {
        return formatErrorValue(value, depth);
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
        return String(value);
    }
    try {
        const serialized: unknown = JSON.stringify(value);
        return typeof serialized === 'string' ? serialized : '[unserializable]';
    } catch {
        return '[unserializable]';
    }
};

const boundMessage = (raw: string): string => {
    const collapsed = raw.replaceAll(/[\r\n]+/gu, ' ').trim();
    if (collapsed.length <= MAX_LOG_MESSAGE_CHARS) {
        return collapsed;
    }
    return `${collapsed.slice(0, MAX_LOG_MESSAGE_CHARS - 1)}…`;
};

const recordLogEntry = (level: 'warn' | 'error', message: string): void => {
    recentErrorLogs.push({
        timestamp: new Date().toISOString(),
        level,
        message: boundMessage(message),
    });
    while (recentErrorLogs.length > MAX_RECENT_ERROR_LOGS) {
        recentErrorLogs.shift();
    }
};

export const createRecentErrorLogWriter = (): LogWriter => ({
    debug: () => undefined,
    info: () => undefined,
    warn: (...args: unknown[]) => {
        const message = args.map((arg) => formatLogArg(arg, 0)).join(' ');
        recordLogEntry('warn', message);
    },
    error: (error: Error) => {
        recordLogEntry('error', formatErrorValue(error, 0));
    },
});

export const getRecentErrorLogs = (): readonly RecentErrorLogEntry[] => [...recentErrorLogs];

export const clearRecentErrorLogs = (): void => {
    recentErrorLogs.length = 0;
};
