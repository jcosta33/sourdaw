import { afterEach, describe, expect, it, vi } from 'vitest';

import { readDefaultDevice, setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { acquireLock, LIVE_CAPTURE_LOCK, LockRefusal } from '../listening/runner/lockFile.ts';
import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { LIVE_CAPTURE_RESTORE, readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { runListenRestore } from '../listening/runner/runListenRestore.ts';

// The lock, the recovery and the device read are the real seams of the host; the modules that
// define them are mocked so the command's own defaults run and reach a double.
vi.mock('../listening/runner/lockFile.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/lockFile.ts')>()),
    acquireLock: vi.fn(),
}));
vi.mock('../listening/runner/pendingRecovery.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/pendingRecovery.ts')>()),
    recoverPendingRestore: vi.fn(),
}));
vi.mock('../listening/runner/pendingRestore.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/pendingRestore.ts')>()),
    readPendingRestore: vi.fn(),
}));
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    readDefaultDevice: vi.fn(),
    setDefaultOutput: vi.fn(),
}));

describe('the pnpm listen:restore defaults reach the real seams (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    it('takes the live-capture lock as listen:restore, recovers the real record path and releases the lock', () => {
        const events: string[] = [];
        vi.mocked(acquireLock).mockReturnValue({
            path: LIVE_CAPTURE_LOCK,
            tookOverStale: null,
            release: () => {
                events.push('release');
            },
        });
        vi.mocked(recoverPendingRestore).mockImplementation(() => {
            events.push('recover');
            return null;
        });
        vi.mocked(readDefaultDevice).mockReturnValue('Built-in Speakers');
        const lines: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            lines.push(line);
        });

        const code = runListenRestore();

        expect(code).toBe(0);
        expect(acquireLock).toHaveBeenCalledWith(LIVE_CAPTURE_LOCK, 'listen:restore');
        expect(recoverPendingRestore).toHaveBeenCalledWith(LIVE_CAPTURE_RESTORE);
        expect(readDefaultDevice).toHaveBeenCalledWith('output');
        expect(events).toEqual(['recover', 'release']);
        expect(lines).toEqual([
            'Nothing to restore: no pending-restore record. The default output is "Built-in Speakers".',
        ]);
    });

    it('does not switch when the lock is refused and the real record path holds no record', () => {
        vi.mocked(acquireLock).mockImplementation(() => {
            throw new LockRefusal('live', 'Another live capture holds the lock');
        });
        vi.mocked(readPendingRestore).mockReturnValue({ kind: 'none' });
        vi.mocked(readDefaultDevice).mockReturnValue('Built-in Speakers');
        const lines: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            lines.push(line);
        });

        expect(runListenRestore()).toBe(2);

        expect(readPendingRestore).toHaveBeenCalledWith(LIVE_CAPTURE_RESTORE);
        expect(setDefaultOutput).not.toHaveBeenCalled();
        expect(lines[0]).toContain('No pending-restore record exists');
    });

    it('never switches the output through the real setter when a record is owed and a live run holds the lock', () => {
        vi.mocked(acquireLock).mockImplementation(() => {
            throw new LockRefusal('live', 'Another live capture holds the lock');
        });
        vi.mocked(readPendingRestore).mockReturnValue({
            kind: 'pending',
            pending: {
                runnerPid: 1,
                startedAt: '2026-01-01T00:00:00.000Z',
                scenario: 'defaults',
                runDir: '/runs/defaults',
                restoreTo: 'Built-in Speakers',
                inputAtStart: 'Built-in Microphone',
                appMarker: '/lane/electron/out/main.js',
                appPid: null,
            },
        });
        vi.mocked(readDefaultDevice).mockReturnValue('Built-in Speakers');
        vi.mocked(setDefaultOutput).mockImplementation((name) => name);
        const lines: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            lines.push(line);
        });

        const code = runListenRestore();

        expect(code).toBe(2);
        expect(readPendingRestore).toHaveBeenCalledWith(LIVE_CAPTURE_RESTORE);
        expect(setDefaultOutput).not.toHaveBeenCalled();
        expect(recoverPendingRestore).not.toHaveBeenCalled();
        expect(lines[0]).toContain('restores to "Built-in Speakers"');
        expect(lines[0]).toContain('The output was not switched.');
        expect(lines[0]).toContain('Rerun `pnpm listen:restore` once no listening run holds the lock.');
    });
});
