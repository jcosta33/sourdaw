import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    clearPendingRestore,
    clearPendingRestoreIfOwned,
    LIVE_CAPTURE_RESTORE,
    readPendingRestore,
    writePendingRestore,
    type PendingRestore,
} from '../listening/runner/pendingRestore.ts';

// This spec tests an interlock on the real host record, so it must not depend on that interlock
// for safety: no `node:fs` function is the real one, and one the factory omits throws on use.
vi.mock('node:fs', () => ({
    closeSync: vi.fn(),
    mkdirSync: vi.fn(),
    openSync: vi.fn(),
    readFileSync: vi.fn(),
    renameSync: vi.fn(),
    rmSync: vi.fn(),
    unlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
    writeSync: vi.fn(),
}));

const PENDING: PendingRestore = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'seam',
    runDir: '/runs/seam',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: 70_002,
};

describe('the real pending-restore record under Vitest (#8651)', () => {
    afterEach(() => {
        vi.resetAllMocks();
    });

    it.each<[string, () => unknown]>([
        [
            'write',
            () => {
                writePendingRestore(LIVE_CAPTURE_RESTORE, PENDING);
            },
        ],
        ['read', () => readPendingRestore(LIVE_CAPTURE_RESTORE)],
        [
            'clear',
            () => {
                clearPendingRestore(LIVE_CAPTURE_RESTORE);
            },
        ],
        ['clear if owned', () => clearPendingRestoreIfOwned(LIVE_CAPTURE_RESTORE, PENDING)],
    ])('refuses to %s it before touching the filesystem', (_name, access) => {
        expect(access).toThrow(/refused under Vitest/u);

        for (const touched of [mkdirSync, readFileSync, renameSync, rmSync, writeFileSync]) {
            expect(touched).not.toHaveBeenCalled();
        }
    });
});
