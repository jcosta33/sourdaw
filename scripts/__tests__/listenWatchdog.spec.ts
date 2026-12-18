import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { watchOutput } from '../listening/runner/outputGuard.ts';
import { createRunRecord, type RunRecord } from '../listening/runner/runRecord.ts';
import { finalExitCode } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';
import { createTripHandler, type TripDependencies } from '../listening/runner/watchdogTrip.ts';

const SNAPSHOT = { output: 'Mac mini Speakers', input: 'BlackHole 2ch' };

function newRecord(): RunRecord {
    return createRunRecord({
        scenarioId: 'watchdog',
        scenarioPath: 'watchdog.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
    });
}

describe('output watchdog', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('fires the trip callback once with the observed device and makes assertHeld throw', () => {
        const reader = { value: 'BlackHole 2ch' };
        const onTrip = vi.fn();
        const watch = watchOutput(onTrip, 'BlackHole 2ch', () => reader.value);

        vi.advanceTimersByTime(1000);
        expect(onTrip).not.toHaveBeenCalled();
        expect(() => watch.assertHeld()).not.toThrow();

        reader.value = 'Mac mini Speakers';
        vi.advanceTimersByTime(250);
        vi.advanceTimersByTime(1000);

        expect(onTrip).toHaveBeenCalledTimes(1);
        expect(onTrip).toHaveBeenCalledWith('Mac mini Speakers');
        expect(() => watch.assertHeld()).toThrow(/Mac mini Speakers/u);
        watch.stop();
    });

    it('treats an unreadable device as a change', () => {
        const onTrip = vi.fn();
        watchOutput(onTrip, 'BlackHole 2ch', () => {
            throw new Error('no SwitchAudioSource');
        });

        vi.advanceTimersByTime(250);

        expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
    });
});

describe('watchdog trip', () => {
    function dependencies(order: string[], overrides: Partial<TripDependencies> = {}): TripDependencies {
        return {
            kill: (pid) => {
                order.push(`kill ${pid}`);
            },
            restore: (snapshot) => {
                order.push(`restore ${snapshot.output}`);
                return { ok: true, readBack: snapshot.output, error: null };
            },
            readInput: () => {
                order.push('read input');
                return 'BlackHole 2ch';
            },
            ...overrides,
        };
    }

    it('kills the app first, then restores the output and reads the input back, all in one synchronous call', () => {
        const order: string[] = [];
        const record = newRecord();
        const trip = createTripHandler({ record, snapshot: SNAPSHOT, appPid: () => 4242, ...dependencies(order) });

        trip('Mac mini Speakers');

        expect(order).toEqual(['kill 4242', 'restore Mac mini Speakers', 'read input']);
        expect(record.watchdog).toMatchObject({
            observedOutput: 'Mac mini Speakers',
            kill: { pid: 4242, signalled: true, error: null },
            restore: { ok: true, readBack: 'Mac mini Speakers' },
            inputReadBack: 'BlackHole 2ch',
        });
        expect(record.watchdog?.message).toContain('Mac mini Speakers');
    });

    it('still restores the output when the app is already gone', () => {
        const order: string[] = [];
        const record = newRecord();
        const trip = createTripHandler({
            record,
            snapshot: SNAPSHOT,
            appPid: () => 4242,
            ...dependencies(order, {
                kill: () => {
                    throw new Error('ESRCH');
                },
            }),
        });

        trip('Mac mini Speakers');

        expect(order).toEqual(['restore Mac mini Speakers', 'read input']);
        expect(record.watchdog?.kill).toMatchObject({
            pid: 4242,
            signalled: false,
            error: expect.stringContaining('ESRCH'),
        });
    });

    it('records the trip without a kill when no app pid is known', () => {
        const order: string[] = [];
        const record = newRecord();
        createTripHandler({ record, snapshot: SNAPSHOT, appPid: () => null, ...dependencies(order) })('Elsewhere');

        expect(order).toEqual(['restore Mac mini Speakers', 'read input']);
        expect(record.watchdog?.kill).toMatchObject({ pid: null, signalled: false });
    });

    it('makes the run a harness failure that names the device, in run.json terms and in summary.md', () => {
        const record = newRecord();
        createTripHandler({ record, snapshot: SNAPSHOT, appPid: () => 7, ...dependencies([]) })('Mac mini Speakers');

        expect(finalExitCode(record)).toBe(2);
        expect(renderSummary(record)).toMatch(/## Output watchdog[\s\S]*Mac mini Speakers[\s\S]*killed/u);
    });
});

describe('app quit report', () => {
    it('exits 2 when the app was not confirmed to have exited', () => {
        const record = newRecord();
        record.appQuit = { closedGracefully: false, exited: false, killed: true, error: 'still running' };

        expect(finalExitCode(record)).toBe(2);
    });

    it('does not fail a run whose app exited', () => {
        const record = newRecord();
        record.appQuit = { closedGracefully: true, exited: true, killed: false, error: null };

        expect(finalExitCode(record)).toBe(0);
    });
});
