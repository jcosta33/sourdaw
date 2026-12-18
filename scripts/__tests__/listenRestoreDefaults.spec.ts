import { afterEach, describe, expect, it, vi } from 'vitest';

import { readDefaultDevice, setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { acquireLock, LIVE_CAPTURE_LOCK } from '../listening/runner/lockFile.ts';
import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { LIVE_CAPTURE_RESTORE } from '../listening/runner/pendingRestore.ts';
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

    it('moves a real-device output onto BlackHole through the real setter when a live run holds the lock', () => {
        vi.mocked(acquireLock).mockImplementation(() => {
            throw new Error('Another live capture holds the lock');
        });
        vi.mocked(readDefaultDevice).mockReturnValue('Built-in Speakers');
        vi.mocked(setDefaultOutput).mockImplementation((name) => name);
        const lines: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            lines.push(line);
        });

        const code = runListenRestore();

        expect(code).toBe(2);
        expect(setDefaultOutput).toHaveBeenCalledWith('BlackHole 2ch', undefined);
        expect(recoverPendingRestore).not.toHaveBeenCalled();
        expect(lines[0]).toContain('it reads back BlackHole 2ch');
    });
});
