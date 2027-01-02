import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

export type CrashDumpSummary = {
    readonly fileName: string;
    readonly sizeBytes: number;
    readonly modifiedAt: string;
};

export type CrashDumpsInfo = {
    readonly enabled: boolean;
    readonly excludedByDefaultReason: string;
    readonly dumps: readonly CrashDumpSummary[];
};

export const CRASH_DUMPS_EXCLUDED_REASON =
    'Crash dump files (.dmp) contain raw process memory and may include sensitive data, so they are excluded by default.';

const DEFAULT_MAX_CRASH_DUMPS = 10;

type CrashDumpRecord = {
    readonly fileName: string;
    readonly sizeBytes: number;
    readonly modifiedAtMs: number;
};

export const startLocalCrashReporter = (reporter?: {
    readonly start?: (options: { uploadToServer: boolean; compress: boolean }) => void;
}): boolean => {
    if (reporter === undefined || typeof reporter.start !== 'function') {
        return false;
    }
    try {
        reporter.start({ uploadToServer: false, compress: false });
        return true;
    } catch (error) {
        console.warn('[diagnostic-report] Failed to start local crash reporter:', error);
        return false;
    }
};

const scanDumpDirectory = (dirPath: string): CrashDumpRecord[] => {
    let dirEntries;
    try {
        dirEntries = readdirSync(dirPath, { withFileTypes: true });
    } catch (error) {
        console.warn('[diagnostic-report] Failed to read crash dump directory:', error);
        return [];
    }

    const records: CrashDumpRecord[] = [];
    for (const entry of dirEntries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.dmp')) {
            continue;
        }
        try {
            const stats = statSync(join(dirPath, entry.name));
            records.push({
                fileName: basename(entry.name),
                sizeBytes: stats.size,
                modifiedAtMs: stats.mtimeMs,
            });
        } catch (error) {
            console.warn('[diagnostic-report] Failed to stat crash dump file:', error);
        }
    }
    return records;
};

export const readLocalCrashDumps = (
    crashDumpsDir: string,
    options?: { readonly maxEntries?: number }
): readonly CrashDumpSummary[] => {
    if (crashDumpsDir.trim().length === 0) {
        return [];
    }
    const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_CRASH_DUMPS);
    const searchDirs = [crashDumpsDir, join(crashDumpsDir, 'completed'), join(crashDumpsDir, 'pending')];
    const records: CrashDumpRecord[] = [];
    for (const dirPath of searchDirs) {
        records.push(...scanDumpDirectory(dirPath));
    }

    records.sort((left, right) => right.modifiedAtMs - left.modifiedAtMs);
    return records.slice(0, maxEntries).map((record) => ({
        fileName: record.fileName,
        sizeBytes: record.sizeBytes,
        modifiedAt: new Date(record.modifiedAtMs).toISOString(),
    }));
};
