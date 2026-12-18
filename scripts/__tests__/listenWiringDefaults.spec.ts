import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDefaultOutput } from '../listening/runner/audioDevices.ts';
import {
    holdOnBlackHole,
    installEmergencyHandlers,
    restoreOutput,
    writeStderrSync,
} from '../listening/runner/deviceSession.ts';
import { prepareHost } from '../listening/runner/hostPreparation.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';

// The host seams of the wiring are the defining modules: preparation, the emergency handlers,
// the output switch and the restore and hold. They are mocked, so `createLiveWiring` runs with
// no overrides and its own defaults reach a double instead of the host.
vi.mock('../listening/runner/hostPreparation.ts', () => ({ prepareHost: vi.fn() }));
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    setDefaultOutput: vi.fn(),
}));
vi.mock('../listening/runner/deviceSession.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/deviceSession.ts')>()),
    installEmergencyHandlers: vi.fn(),
    restoreOutput: vi.fn(),
    holdOnBlackHole: vi.fn(),
    writeStderrSync: vi.fn(),
}));

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const GONE: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const ALIVE: TreeStop = { root: 4242, members: [4242, 4243], survivors: [4243], confirmed: false, error: null };
const OK = { ok: true, readBack: 'Built-in Speakers', error: null };
const HELD = { ok: true, readBack: 'BlackHole 2ch', error: null };

describe('the live session wiring defaults reach the real seams (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-wiring-defaults-'));
        vi.mocked(prepareHost).mockReturnValue(SNAPSHOT);
        vi.mocked(installEmergencyHandlers).mockReturnValue(() => undefined);
        vi.mocked(setDefaultOutput).mockImplementation((name) => name);
        vi.mocked(restoreOutput).mockReturnValue(OK);
        vi.mocked(holdOnBlackHole).mockReturnValue(HELD);
    });

    afterEach(() => {
        vi.resetAllMocks();
        rmSync(state.directory, { recursive: true, force: true });
    });

    const restorePath = (): string => join(state.directory, 'restore.json');

    function build() {
        const record = createRunRecord({
            scenarioId: 'defaults',
            scenarioPath: 'defaults.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: restorePath(),
        });
        const wiring = createLiveWiring({
            record,
            runDir: state.directory,
            scenarioId: 'defaults',
            appMarker: '/lane/electron/out/main.js',
            lock: { path: 'lock', tookOverStale: null, release: () => undefined },
            restorePath: restorePath(),
        });
        return { record, wiring };
    }

    it('prepares the host with the run record, which recovers a killed run before the snapshot', () => {
        const { record } = build();

        expect(prepareHost).toHaveBeenCalledTimes(1);
        // Recovery reads the wired record path, not a fixed one.
        expect(prepareHost).toHaveBeenCalledWith(record, { restorePath: restorePath() });
    });

    it('installs the real emergency handlers over the emergency state, and hands back their remover', () => {
        const remove = vi.fn();
        vi.mocked(installEmergencyHandlers).mockReturnValue(remove);

        const { wiring } = build();
        wiring.removeHandlers();

        expect(installEmergencyHandlers).toHaveBeenCalledTimes(1);
        expect(vi.mocked(installEmergencyHandlers).mock.calls[0]?.[0]).toBe(wiring.emergency);
        expect(vi.mocked(installEmergencyHandlers).mock.calls[0]?.[1]).toEqual({ onSettled: expect.any(Function) });
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it('switches to BlackHole through the real output setter, after the record is written', () => {
        vi.mocked(setDefaultOutput).mockImplementation((name) => {
            expect(readPendingRestore(restorePath()).kind).toBe('pending');
            return name;
        });
        const { wiring } = build();

        wiring.arm();

        expect(setDefaultOutput).toHaveBeenCalledWith('BlackHole 2ch');
    });

    it('restores the snapshot through restoreOutput when the tree is confirmed gone, and clears the record', () => {
        const { wiring, record } = build();
        wiring.arm();

        wiring.settle(GONE);

        expect(restoreOutput).toHaveBeenCalledWith(SNAPSHOT);
        expect(holdOnBlackHole).not.toHaveBeenCalled();
        expect(record.outputHeld).toBe(false);
        expect(readPendingRestore(restorePath())).toEqual({ kind: 'none' });
    });

    it('holds through holdOnBlackHole, never restoring, when the tree is not confirmed gone', () => {
        const { wiring, record } = build();
        wiring.arm();

        wiring.settle(ALIVE);

        expect(holdOnBlackHole).toHaveBeenCalledTimes(1);
        expect(restoreOutput).not.toHaveBeenCalled();
        expect(record.outputHeld).toBe(true);
        expect(readPendingRestore(restorePath()).kind).toBe('pending');
        expect(writeStderrSync).toHaveBeenCalledWith(expect.stringContaining('NOT CONFIRMED DEAD'));
    });
});
