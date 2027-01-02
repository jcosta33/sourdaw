import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CRASH_DUMPS_EXCLUDED_REASON, readLocalCrashDumps, startLocalCrashReporter } from '../crashDumps.js';

const tempDirs: string[] = [];

const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sourdaw-crash-dumps-'));
    tempDirs.push(dir);
    return dir;
};

describe('crashDumps', () => {
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('starts local crashReporter with uploadToServer: false and handles missing/throwing reporters', () => {
        const start = vi.fn();
        expect(startLocalCrashReporter({ start })).toBe(true);
        expect(start).toHaveBeenCalledExactlyOnceWith({ uploadToServer: false, compress: false });

        expect(startLocalCrashReporter(undefined)).toBe(false);
        expect(
            startLocalCrashReporter({
                start: () => {
                    throw new Error('unsupported');
                },
            })
        ).toBe(false);
    });

    it('scans root, completed, and pending for .dmp metadata sorted newest-first without reading contents', () => {
        const dir = makeTempDir();
        const completed = join(dir, 'completed');
        const pending = join(dir, 'pending');
        mkdirSync(completed, { recursive: true });
        mkdirSync(pending, { recursive: true });

        const rootDump = join(dir, 'root.dmp');
        const completedDump = join(completed, 'older.dmp');
        const pendingDump = join(pending, 'newest.dmp');
        const ignoredTxt = join(dir, 'notes.txt');

        writeFileSync(rootDump, 'RAW_MEMORY_SECRET_1', 'utf8');
        writeFileSync(completedDump, 'RAW_MEMORY_SECRET_22', 'utf8');
        writeFileSync(pendingDump, 'RAW_MEMORY_SECRET_333', 'utf8');
        writeFileSync(ignoredTxt, 'ignored', 'utf8');

        utimesSync(completedDump, new Date(1_700_000_001_000), new Date(1_700_000_001_000));
        utimesSync(rootDump, new Date(1_700_000_002_000), new Date(1_700_000_002_000));
        utimesSync(pendingDump, new Date(1_700_000_003_000), new Date(1_700_000_003_000));

        const dumps = readLocalCrashDumps(dir);

        expect(CRASH_DUMPS_EXCLUDED_REASON).toContain('.dmp');
        expect(dumps).toEqual([
            {
                fileName: 'newest.dmp',
                sizeBytes: 'RAW_MEMORY_SECRET_333'.length,
                modifiedAt: new Date(1_700_000_003_000).toISOString(),
            },
            {
                fileName: 'root.dmp',
                sizeBytes: 'RAW_MEMORY_SECRET_1'.length,
                modifiedAt: new Date(1_700_000_002_000).toISOString(),
            },
            {
                fileName: 'older.dmp',
                sizeBytes: 'RAW_MEMORY_SECRET_22'.length,
                modifiedAt: new Date(1_700_000_001_000).toISOString(),
            },
        ]);
        expect(JSON.stringify(dumps)).not.toContain('RAW_MEMORY_SECRET');
        expect(JSON.stringify(dumps)).not.toContain(dir);
        expect(readLocalCrashDumps(dir, { maxEntries: 2 })).toHaveLength(2);
    });

    it('returns an empty list when the crashDumps directory does not exist', () => {
        expect(readLocalCrashDumps(join(tmpdir(), 'nonexistent-sourdaw-dumps-dir-xyz'))).toEqual([]);
    });
});
