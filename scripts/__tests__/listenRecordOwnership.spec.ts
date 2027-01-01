import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RecoveryRefusal } from '../listening/runner/harnessError.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import {
    clearAfterRestore,
    clearPendingRestoreIfOwned,
    readPendingRestore,
    writePendingRestore,
    type PendingRestore,
} from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { DeviceRestore } from '../listening/runner/deviceSession.ts';

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const CONFIRMED: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const SELF_ROW = { pid: process.pid, ppid: 1, pgid: process.pid, zombie: false };
const OLD: PendingRestore = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'old',
    runDir: '/runs/old',
    restoreTo: 'Old Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: 70_002,
};
const SETTLED_OK = { held: false, restore: { ok: true } };

describe('a record belongs to the run that wrote it (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-record-ownership-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    const recordPath = (): string => join(state.directory, 'restore.json');

    /** A fake host plus the real wiring of a new run that takes the lock while recovery is running. */
    function newRun(initialOutput: string) {
        const host = { output: initialOutput, switches: [] as string[] };
        const set = (who: string, name: string): string => {
            host.switches.push(`${who}:${name}`);
            host.output = name;
            return name;
        };
        const record = createRunRecord({
            scenarioId: 'new',
            scenarioPath: 'new.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: recordPath(),
        });
        const wiring = createLiveWiring(
            {
                record,
                runDir: state.directory,
                scenarioId: 'new',
                appMarker: '/lane/electron/out/main.js',
                lock: { path: 'lock', tookOverStale: null, release: () => undefined },
                restorePath: recordPath(),
            },
            {
                prepare: () => SNAPSHOT,
                install: () => () => undefined,
                switchOutput: (name) => set('new run', name),
                restore: (snapshot): DeviceRestore => {
                    const readBack = set('new run', snapshot.output);
                    return { ok: readBack === snapshot.output, readBack, error: null };
                },
                hold: (): DeviceRestore => ({ ok: true, readBack: set('new run', 'BlackHole 2ch'), error: null }),
                log: () => undefined,
            }
        );
        return { host, set, wiring, record };
    }

    /** Recovery of OLD on a host where a second lock taker arms its run inside the output read. */
    function recoverWhileNewRunArms(initialOutput: string, armsAfterRead: boolean) {
        const run = newRun(initialOutput);
        writePendingRestore(recordPath(), OLD);
        const armed = { done: false };
        const caught: { error: unknown } = { error: null };
        const result: { value: ReturnType<typeof recoverPendingRestore> } = { value: null };
        try {
            result.value = recoverPendingRestore(recordPath(), {
                isAlive: () => false,
                list: () => [SELF_ROW],
                findByMarker: () => [],
                readInput: () => SNAPSHOT.input,
                readOutput: () => {
                    const seen = run.host.output;
                    if (!armed.done) {
                        armed.done = true;
                        run.wiring.arm();
                    }
                    return armsAfterRead ? seen : run.host.output;
                },
                restore: (snapshot): DeviceRestore => {
                    const readBack = run.set('recovery', snapshot.output);
                    return { ok: true, readBack, error: null };
                },
                hold: (): DeviceRestore => ({ ok: true, readBack: run.set('recovery', 'BlackHole 2ch'), error: null }),
            });
        } catch (error) {
            caught.error = error;
        }
        return { run, result, caught };
    }

    it('does not restore over a new run that armed while recovery read the output', () => {
        const { run, result, caught } = recoverWhileNewRunArms('BlackHole 2ch', false);

        expect(caught.error).toBeInstanceOf(RecoveryRefusal);
        expect(caught.error).toMatchObject({ outputHeld: true });
        expect(caught.error).toMatchObject({
            message: expect.stringContaining('Another run took the pending-restore record'),
        });
        expect(caught.error).toMatchObject({
            message: expect.stringMatching(/Once that run has ended, run `pnpm listen:restore`\.$/u),
        });
        expect(result.value).toBeNull();
        expect(run.host.output).toBe('BlackHole 2ch');
        expect(run.host.switches.filter((entry) => entry.startsWith('recovery:Old'))).toEqual([]);
        const after = readPendingRestore(recordPath());
        expect(after.kind).toBe('pending');
        expect(after.kind === 'pending' ? after.pending.runnerPid : null).toBe(process.pid);
        expect(after.kind === 'pending' ? after.pending.restoreTo : null).toBe('Built-in Speakers');
    });

    it('does not clear a new run record on the already-moved path', () => {
        const { run, caught } = recoverWhileNewRunArms('Built-in Speakers', true);

        expect(caught.error).toBeInstanceOf(RecoveryRefusal);
        expect(caught.error).toMatchObject({ outputHeld: true });
        expect(run.host.output).toBe('BlackHole 2ch');
        const after = readPendingRestore(recordPath());
        expect(after.kind === 'pending' ? after.pending.runnerPid : null).toBe(process.pid);
    });

    it('refuses, holding, when the record vanished between the read and the restore', () => {
        writePendingRestore(recordPath(), OLD);
        const { set, host } = { host: { output: 'BlackHole 2ch' }, set: () => 'unused' };
        const caught: { error: unknown } = { error: null };
        try {
            recoverPendingRestore(recordPath(), {
                isAlive: () => false,
                list: () => [SELF_ROW],
                findByMarker: () => [],
                readInput: () => SNAPSHOT.input,
                readOutput: () => {
                    clearPendingRestoreIfOwned(recordPath(), OLD);
                    return host.output;
                },
                restore: (): DeviceRestore => ({ ok: true, readBack: set(), error: null }),
                hold: (): DeviceRestore => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
            });
        } catch (error) {
            caught.error = error;
        }

        expect(caught.error).toBeInstanceOf(RecoveryRefusal);
        expect(caught.error).toMatchObject({ outputHeld: true });
    });

    it('clears only the record a run wrote itself', () => {
        writePendingRestore(recordPath(), OLD);
        const lines: string[] = [];

        const failure = clearAfterRestore(recordPath(), SETTLED_OK, (line) => lines.push(line), {
            runnerPid: 5,
            startedAt: 'another',
        });

        expect(failure).toBeNull();
        expect(readPendingRestore(recordPath()).kind).toBe('pending');
        expect(lines.join('\n')).toContain("another run's");

        clearAfterRestore(recordPath(), SETTLED_OK, () => undefined, OLD);
        expect(readPendingRestore(recordPath()).kind).toBe('none');
    });

    it('leaves a record a new run wrote when the old run settles', () => {
        const run = newRun('Built-in Speakers');
        run.wiring.arm();
        // A second lock taker replaced the record after this run armed.
        writePendingRestore(recordPath(), OLD);

        run.wiring.settle(CONFIRMED);

        const after = readPendingRestore(recordPath());
        expect(after.kind === 'pending' ? after.pending.runnerPid : null).toBe(OLD.runnerPid);
    });

    it('reports what a compare-then-clear found', () => {
        expect(clearPendingRestoreIfOwned(recordPath(), OLD)).toBe('absent');
        writePendingRestore(recordPath(), OLD);
        expect(clearPendingRestoreIfOwned(recordPath(), { ...OLD, startedAt: 'later' })).toBe('foreign');
        expect(clearPendingRestoreIfOwned(recordPath(), { ...OLD, runnerPid: 3 })).toBe('foreign');
        expect(clearPendingRestoreIfOwned(recordPath(), OLD)).toBe('cleared');
    });
});
