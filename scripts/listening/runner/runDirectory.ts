import { join } from 'node:path';

/** UTC, filesystem-safe and sortable: 2026-12-18T01-23-45-123Z. */
export function runDirectoryName(date: Date): string {
    return date.toISOString().replaceAll(/[:.]/gu, '-');
}

export function runDirectoryPath(out: string, scenarioId: string, date: Date): string {
    return join(out, scenarioId, runDirectoryName(date));
}
