import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HarnessError } from '../listening/runner/harnessError.ts';
import { createLiveWiring, type WiringDependencies } from '../listening/runner/liveSessionWiring.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { EmergencyDependencies, EmergencyOutcome, EmergencyState } from '../listening/runner/deviceSession.ts';

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const CONFIRMED: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const OK = { ok: true, readBack: 'Built-in Speakers', error: null };

describe('the live session wiring a killed run depends on (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-live-wiring-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    const recordPath = (): string => join(state.directory, 'restore.json');

    function newRecord() {
        return createRunRecord({
            scenarioId: 'wiring',
            scenarioPath: 'wiring.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: recordPath(),
        });
    }

    /** The wiring over doubles: handlers are captured, not installed, and the output is a list of switches. */
    function build(overrides: Partial<WiringDependencies> = {}, restorePath: string = recordPath()) {
        const record = newRecord();
        const seen: {
            overrides: Partial<EmergencyDependencies> | undefined;
            state: EmergencyState | undefined;
            installs: number;
            removes: number;
        } = { overrides: undefined, state: undefined, installs: 0, removes: 0 };
        const outputs: string[] = [];
        const switched: Array<{ name: string; recordExisted: boolean }> = [];
        const wiring = createLiveWiring(
            {
                record,
                runDir: state.directory,
                scenarioId: 'wiring',
                appMarker: '/lane/electron/out/main.js',
                lock: { path: 'lock', tookOverStale: null, release: () => undefined },
                restorePath,
            },
            {
                prepare: () => SNAPSHOT,
                install: (handlerState, handlerOverrides) => {
                    seen.state = handlerState;
                    seen.installs += 1;
                    seen.overrides = handlerOverrides;
                    return () => {
                        seen.removes += 1;
                    };
                },
                switchOutput: (name) => {
                    switched.push({ name, recordExisted: existsSync(restorePath) });
                    return name;
                },
                restore: (snapshot) => {
                    outputs.push(`restore ${snapshot.output}`);
                    return OK;
                },
                hold: () => {
                    outputs.push('hold');
                    return { ok: true, readBack: 'BlackHole 2ch', error: null };
                },
                log: () => undefined,
                ...overrides,
            }
        );
        return { record, wiring, seen, switched, outputs };
    }

    it('writes the pending record, with the input at the start, before it switches to BlackHole', () => {
        const { wiring, switched } = build();

        wiring.arm();

        expect(switched).toEqual([{ name: 'BlackHole 2ch', recordExisted: true }]);
        expect(readPendingRestore(recordPath())).toMatchObject({
            kind: 'pending',
            pending: {
                runnerPid: process.pid,
                scenario: 'wiring',
                restoreTo: 'Built-in Speakers',
                inputAtStart: 'Built-in Microphone',
                appMarker: '/lane/electron/out/main.js',
                appPid: null,
            },
        });
    });

    it('does not switch when the record cannot be written', () => {
        const blocker = join(state.directory, 'blocker');
        writeFileSync(blocker, '');
        const { wiring, switched } = build({}, join(blocker, 'restore.json'));

        expect(() => {
            wiring.arm();
        }).toThrow();
        expect(switched).toEqual([]);
    });

    it('throws when the output does not read back as BlackHole', () => {
        const { wiring } = build({ switchOutput: () => 'Built-in Speakers' });

        expect(() => {
            wiring.arm();
        }).toThrow(HarnessError);
    });

    it('follows the app pid in the emergency state and in the record', () => {
        const { wiring } = build();
        wiring.arm();

        wiring.onAppPid(4242);

        expect(wiring.emergency.appPid).toBe(4242);
        expect(readPendingRestore(recordPath())).toMatchObject({ kind: 'pending', pending: { appPid: 4242 } });
    });

    it('installs the emergency handlers with an onSettled that records the run and retires a restored output', () => {
        const { record, wiring, seen } = build();
        wiring.arm();
        const outcome: EmergencyOutcome = {
            reason: 'SIGTERM',
            tree: CONFIRMED,
            settled: { restore: OK, held: false },
        };

        expect(seen.installs).toBe(1);
        seen.overrides?.onSettled?.(outcome);

        expect(record.appTree).toEqual(CONFIRMED);
        expect(record.outputHeld).toBe(false);
        expect(existsSync(join(state.directory, 'run.json'))).toBe(true);
        expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
    });

    it('keeps the record when the emergency settlement holds the output', () => {
        const { record, wiring, seen } = build();
        wiring.arm();
        const held: TreeStop = { ...CONFIRMED, survivors: [4243], confirmed: false };

        seen.overrides?.onSettled?.({
            reason: 'SIGTERM',
            tree: held,
            settled: { restore: { ok: true, readBack: 'BlackHole 2ch', error: null }, held: true },
        });

        expect(record.outputHeld).toBe(true);
        expect(readPendingRestore(recordPath()).kind).toBe('pending');
        expect(JSON.parse(readFileSync(join(state.directory, 'run.json'), 'utf8'))).toMatchObject({
            outputHeld: true,
        });
    });

    it('hands the handlers the very state the run keeps updating', () => {
        const { wiring, seen } = build();

        wiring.onAppPid(4242);
        wiring.emergency.launchStarted = true;

        expect(seen.state).toBe(wiring.emergency);
        expect(seen.state?.appPid).toBe(4242);
        expect(seen.state?.launchStarted).toBe(true);
    });

    it('removes the handlers it installed', () => {
        const { wiring, seen } = build();

        wiring.removeHandlers();

        expect(seen.removes).toBe(1);
    });

    describe('the settle at the end of a run', () => {
        it('records the restore and retires the pending record after a restore that read back ok', () => {
            const { record, wiring } = build();
            wiring.arm();

            wiring.settle(CONFIRMED);

            expect(record.deviceRestore).toEqual(OK);
            expect(record.outputHeld).toBe(false);
            expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
        });

        it('holds the output and keeps the pending record when the tree is not confirmed gone', () => {
            const { record, wiring, outputs } = build();
            wiring.arm();

            wiring.settle({ ...CONFIRMED, survivors: [4243], confirmed: false });

            expect(outputs).toEqual(['hold']);
            expect(record.outputHeld).toBe(true);
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('restores and retires the record when no launch was started', () => {
            const { record, wiring, outputs } = build();
            wiring.arm();

            wiring.settle(null);

            expect(outputs).toEqual(['restore Built-in Speakers']);
            expect(record.outputHeld).toBe(false);
            expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
        });

        it('restores the snapshot output when the tree is confirmed gone', () => {
            const { wiring, outputs } = build();
            wiring.arm();

            wiring.settle(CONFIRMED);

            expect(outputs).toEqual(['restore Built-in Speakers']);
        });
    });
});

describe('runScenario uses the wiring for every step that keeps a run recoverable', () => {
    it('calls the wiring rather than handling the record or the handlers itself', () => {
        const source = readFileSync(join(import.meta.dirname, '..', 'listening', 'runner', 'runScenario.ts'), 'utf8');

        expect(source).toContain('createLiveWiring(');
        expect(source).toContain('session.wiring.arm()');
        expect(source).toContain('session.wiring.onAppPid(');
        expect(source).toContain('session.wiring.settle(');
        expect(source).toContain('session.wiring.removeHandlers()');
        expect(source).not.toContain('setDefaultOutput');
    });
});
