import { redactDiagnosticText } from './diagnosticPrivacy.js';

export const MAX_DIAGNOSTIC_LOG_LINES = 200;

const MAX_DIAGNOSTIC_LOG_MESSAGE_CHARS = 512;

export type DiagnosticLogEntry = {
    readonly timestamp: string;
    readonly level: 'warn' | 'error';
    readonly message: string;
};

export type CreateDiagnosticLogBufferOptions = {
    readonly maxEntries?: number;
    readonly now?: () => number;
    readonly homeDir?: string;
};

export type DiagnosticLogBuffer = {
    readonly record: (level: 'warn' | 'error', message: string) => void;
    readonly snapshot: () => readonly DiagnosticLogEntry[];
};

const boundMessage = (raw: string, homeDir: string | undefined): string => {
    const collapsed = redactDiagnosticText(raw, homeDir !== undefined ? { homeDir } : undefined)
        .replaceAll(/[\r\n]+/gu, ' ')
        .trim();
    if (collapsed.length <= MAX_DIAGNOSTIC_LOG_MESSAGE_CHARS) {
        return collapsed;
    }
    return `${collapsed.slice(0, MAX_DIAGNOSTIC_LOG_MESSAGE_CHARS - 1)}…`;
};

export const createDiagnosticLogBuffer = (options?: CreateDiagnosticLogBufferOptions): DiagnosticLogBuffer => {
    const maxEntries = Math.max(1, options?.maxEntries ?? MAX_DIAGNOSTIC_LOG_LINES);
    const now = options?.now ?? (() => Date.now());
    const homeDir = options?.homeDir;
    const entries: DiagnosticLogEntry[] = [];

    return {
        record: (level, message) => {
            entries.push({
                timestamp: new Date(now()).toISOString(),
                level,
                message: boundMessage(message, homeDir),
            });
            while (entries.length > maxEntries) {
                entries.shift();
            }
        },
        snapshot: () => [...entries],
    };
};
