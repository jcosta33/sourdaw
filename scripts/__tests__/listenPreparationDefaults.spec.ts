import { afterEach, describe, expect, it, vi } from 'vitest';

import { snapshotDevices } from '../listening/runner/audioDevices.ts';
import { prepareHost } from '../listening/runner/hostPreparation.ts';
import { recoverPendingRestore, type RecoveredRestore } from '../listening/runner/pendingRecovery.ts';
import { LIVE_CAPTURE_RESTORE } from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

// The recovery and the device snapshot are the real seams of the host; the defining modules are mocked.
vi.mock('../listening/runner/pendingRecovery.ts', () => ({ recoverPendingRestore: vi.fn() }));
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    snapshotDevices: vi.fn(),
}));

const RECOVERED: RecoveredRestore = {
    action: 'restored',
    restoreTo: 'Built-in Speakers',
    foundOutput: 'BlackHole 2ch',
    fromRunnerPid: 70_001,
    fromScenario: 'seam',
    fromRunDir: '/runs/seam',
    inputAtStart: 'Built-in Microphone',
    currentInput: 'Built-in Microphone',
    message: 'default output restored to "Built-in Speakers"',
};

describe('the preparation defaults reach the real seams (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    it('recovers the real record path, then snapshots the devices, and logs a recovery to the console', () => {
        vi.mocked(recoverPendingRestore).mockReturnValue(RECOVERED);
        vi.mocked(snapshotDevices).mockReturnValue({ output: 'Built-in Speakers', input: 'Built-in Microphone' });
        const lines: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            lines.push(line);
        });
        const record = createRunRecord({
            scenarioId: 'defaults',
            scenarioPath: 'defaults.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: 'restore',
        });

        const snapshot = prepareHost(record);

        expect(recoverPendingRestore).toHaveBeenCalledWith(LIVE_CAPTURE_RESTORE);
        expect(snapshotDevices).toHaveBeenCalledTimes(1);
        expect(vi.mocked(recoverPendingRestore).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(snapshotDevices).mock.invocationCallOrder[0] ?? 0
        );
        expect(snapshot.output).toBe('Built-in Speakers');
        expect(record.recoveredRestore).toEqual(RECOVERED);
        expect(lines).toEqual([`Previous run's pending restore: ${RECOVERED.message}.`]);
    });

    it('recovers from the record path it is given, not the real one', () => {
        vi.mocked(recoverPendingRestore).mockReturnValue(null);
        vi.mocked(snapshotDevices).mockReturnValue({ output: 'Built-in Speakers', input: 'Built-in Microphone' });
        const record = createRunRecord({
            scenarioId: 'wired',
            scenarioPath: 'wired.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: '/tmp/wired-restore.json',
        });

        prepareHost(record, { restorePath: '/tmp/wired-restore.json' });

        expect(recoverPendingRestore).toHaveBeenCalledTimes(1);
        expect(recoverPendingRestore).toHaveBeenCalledWith('/tmp/wired-restore.json');
        expect(recoverPendingRestore).not.toHaveBeenCalledWith(LIVE_CAPTURE_RESTORE);
    });
});
