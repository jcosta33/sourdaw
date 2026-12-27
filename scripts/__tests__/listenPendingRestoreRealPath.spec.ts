import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDefaultOutput } from '../listening/runner/audioDevices.ts';
import {
    clearPendingRestore,
    clearPendingRestoreIfOwned,
    LIVE_CAPTURE_RESTORE,
    readPendingRestore,
    writePendingRestore,
    type PendingRestore,
} from '../listening/runner/pendingRestore.ts';

// This spec tests an interlock on the host's record, so it does not depend on that interlock for
// safety: the lock path, which the record path derives from, is moved into a disposable folder for
// the whole file, and no child process (so no SwitchAudioSource) can start.
const sandbox = await vi.hoisted(async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const directory = mkdtempSync(path.join(tmpdir(), 'listen-record-interlock-'));
    return { directory, lock: path.join(directory, '.live-capture.lock') };
});
/** `broken` turns the refusal into a no-op, without editing production source. */
const interlock = vi.hoisted(() => ({ broken: false }));

vi.mock('../listening/runner/lockFile.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/lockFile.ts')>()),
    LIVE_CAPTURE_LOCK: sandbox.lock,
}));
vi.mock('../listening/runner/hostInterlock.ts', async (importOriginal) => {
    const real = await importOriginal<typeof import('../listening/runner/hostInterlock.ts')>();
    return {
        ...real,
        refuseUnderTest: (action: string) => {
            if (!interlock.broken) {
                real.refuseUnderTest(action);
            }
        },
    };
});
vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    spawn: vi.fn(),
    spawnSync: vi.fn(),
}));

const { LIVE_CAPTURE_LOCK: PRODUCTION_LOCK } = await vi.importActual<typeof import('../listening/runner/lockFile.ts')>(
    '../listening/runner/lockFile.ts'
);
/** Compared as a string only; nothing here opens it. */
const PRODUCTION_RECORD = join(dirname(PRODUCTION_LOCK), '.live-capture.restore.json');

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
const SEEDED = `${JSON.stringify({ ...PENDING, scenario: 'seeded' })}\n`;

/** Stops every case before it touches a record that is not the disposable one. */
function assertSandboxed(): void {
    if (dirname(LIVE_CAPTURE_RESTORE) !== sandbox.directory || LIVE_CAPTURE_RESTORE === PRODUCTION_RECORD) {
        throw new Error(`The record path ${LIVE_CAPTURE_RESTORE} is not inside ${sandbox.directory}.`);
    }
}

function seedRecord(): void {
    assertSandboxed();
    writeFileSync(LIVE_CAPTURE_RESTORE, SEEDED);
}

describe('the real pending-restore record under Vitest (#8651)', () => {
    beforeEach(() => {
        assertSandboxed();
        interlock.broken = false;
        rmSync(LIVE_CAPTURE_RESTORE, { force: true });
    });

    afterEach(() => {
        for (const start of [execFile, execFileSync, spawn, spawnSync]) {
            expect(start).not.toHaveBeenCalled();
        }
    });

    afterAll(() => {
        rmSync(sandbox.directory, { recursive: true, force: true });
    });

    it('resolves inside the disposable folder, not to the production path', () => {
        expect(dirname(LIVE_CAPTURE_RESTORE)).toBe(sandbox.directory);
        expect(LIVE_CAPTURE_RESTORE).not.toBe(PRODUCTION_RECORD);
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
    ])('refuses to %s it and leaves the existing record as it was', (_name, access) => {
        seedRecord();

        expect(access).toThrow(/refused under Vitest/u);

        expect(readFileSync(LIVE_CAPTURE_RESTORE, 'utf8')).toBe(SEEDED);
        expect(readdirSync(sandbox.directory)).toEqual(['.live-capture.restore.json']);
    });

    it('lands every write and clear on the disposable record alone when the refusal is broken', () => {
        seedRecord();
        interlock.broken = true;

        writePendingRestore(LIVE_CAPTURE_RESTORE, PENDING);
        expect(readPendingRestore(LIVE_CAPTURE_RESTORE)).toEqual({ kind: 'pending', pending: PENDING });
        expect(clearPendingRestoreIfOwned(LIVE_CAPTURE_RESTORE, PENDING)).toBe('cleared');
        expect(readdirSync(sandbox.directory)).toEqual([]);

        writePendingRestore(LIVE_CAPTURE_RESTORE, PENDING);
        expect(readdirSync(sandbox.directory)).toEqual(['.live-capture.restore.json']);
        clearPendingRestore(LIVE_CAPTURE_RESTORE);
        expect(readdirSync(sandbox.directory)).toEqual([]);
    });
});

describe('the real device switch under Vitest (#8651)', () => {
    beforeEach(() => {
        // Stops the case before it could reach the host if the child-process double were missing.
        expect(vi.isMockFunction(execFileSync)).toBe(true);
        interlock.broken = false;
    });

    afterEach(() => {
        interlock.broken = false;
        vi.mocked(execFileSync).mockReset();
    });

    it('refuses the switch and starts nothing', () => {
        expect(() => setDefaultOutput('Built-in Speakers')).toThrow(/refused under Vitest/u);

        for (const start of [execFile, execFileSync, spawn, spawnSync]) {
            expect(start).not.toHaveBeenCalled();
        }
    });

    it('never leaves the child-process double when the refusal is broken', () => {
        interlock.broken = true;
        vi.mocked(execFileSync).mockReturnValue('Built-in Speakers\n');

        expect(setDefaultOutput('Built-in Speakers')).toBe('Built-in Speakers');

        expect(execFileSync).toHaveBeenNthCalledWith(
            1,
            'SwitchAudioSource',
            ['-s', 'Built-in Speakers', '-t', 'output'],
            expect.anything()
        );
        for (const start of [execFile, spawn, spawnSync]) {
            expect(start).not.toHaveBeenCalled();
        }
    });
});
