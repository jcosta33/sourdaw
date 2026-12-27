import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { watchOutput } from '../listening/runner/outputGuard.ts';
import { createRunRecord, type RunRecord } from '../listening/runner/runRecord.ts';
import { finalExitCode } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';
import { createTripHandler, type TripDependencies, type TripOptions } from '../listening/runner/watchdogTrip.ts';

const SNAPSHOT = { output: 'Mac mini Speakers', input: 'BlackHole 2ch' };

function newRecord(): RunRecord {
    return createRunRecord({
        scenarioId: 'watchdog',
        scenarioPath: 'watchdog.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
        restorePath: 'restore',
    });
}

describe('output watchdog', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('fires the trip callback once with the observed device and makes assertHeld throw', async () => {
        const reader = { value: 'BlackHole 2ch' };
        const onTrip = vi.fn();
        const watch = watchOutput(onTrip, 'BlackHole 2ch', () => Promise.resolve(reader.value));

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTrip).not.toHaveBeenCalled();
        expect(() => watch.assertHeld()).not.toThrow();

        reader.value = 'Mac mini Speakers';
        await vi.advanceTimersByTimeAsync(250);
        await vi.advanceTimersByTimeAsync(1000);

        expect(onTrip).toHaveBeenCalledTimes(1);
        expect(onTrip).toHaveBeenCalledWith('Mac mini Speakers');
        expect(() => watch.assertHeld()).toThrow(/Mac mini Speakers/u);
        watch.stop();
    });

    it('treats an unreadable device as a change', async () => {
        const onTrip = vi.fn();
        watchOutput(onTrip, 'BlackHole 2ch', () => Promise.reject(new Error('no SwitchAudioSource')));

        await vi.advanceTimersByTimeAsync(250);

        expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
    });

    // A blocking read stalled the runner's event loop for ~60 ms every 250 ms and Playwright's
    // Electron launch handshake timed out; the poll reads asynchronously and never overlaps reads.
    it('polls without blocking: a slow read is awaited, not stacked, and is not taken for a change', async () => {
        const onTrip = vi.fn();
        const pending: ((device: string) => void)[] = [];
        const watch = watchOutput(
            onTrip,
            'BlackHole 2ch',
            () =>
                new Promise<string>((resolve) => {
                    pending.push(resolve);
                })
        );

        await vi.advanceTimersByTimeAsync(1000);

        expect(pending).toHaveLength(1);
        expect(onTrip).not.toHaveBeenCalled();

        pending[0]?.('BlackHole 2ch');
        await vi.advanceTimersByTimeAsync(250);

        expect(pending).toHaveLength(2);
        expect(onTrip).not.toHaveBeenCalled();
        watch.stop();

        // A read still in flight when the watch is disarmed cannot trip it afterwards.
        pending[1]?.('Mac mini Speakers');
        await vi.advanceTimersByTimeAsync(250);
        expect(onTrip).not.toHaveBeenCalled();
        expect(() => watch.assertHeld()).not.toThrow();
    });
});

describe('watchdog trip', () => {
    function dependencies(
        order: string[],
        overrides: Partial<TripDependencies> = {}
    ): TripDependencies & Pick<TripOptions, 'saveSurvivors'> {
        return {
            saveSurvivors: () => undefined,
            stopTree: (root) => {
                order.push(`stop tree ${root}`);
                return { root, members: [root, root + 1], survivors: [], confirmed: true, error: null };
            },
            restore: (snapshot) => {
                order.push(`restore ${snapshot.output}`);
                return { ok: true, readBack: snapshot.output, error: null };
            },
            hold: () => {
                order.push('hold BlackHole 2ch');
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
            readInput: () => {
                order.push('read input');
                return 'BlackHole 2ch';
            },
            ...overrides,
        };
    }

    const launched = (appPid: number | null, launchStarted = false) => ({
        appPid,
        launchStarted,
        known: new Map(),
    });

    it('stops the app tree first, then restores the output and reads the input back, all in one synchronous call', () => {
        const order: string[] = [];
        const record = newRecord();
        const trip = createTripHandler({ record, snapshot: SNAPSHOT, state: launched(4242), ...dependencies(order) });

        trip('Mac mini Speakers');

        expect(order).toEqual(['stop tree 4242', 'restore Mac mini Speakers', 'read input']);
        expect(record.watchdog).toMatchObject({
            observedOutput: 'Mac mini Speakers',
            tree: { root: 4242, confirmed: true, survivors: [] },
            outputHeld: false,
            restore: { ok: true, readBack: 'Mac mini Speakers' },
            inputReadBack: 'BlackHole 2ch',
        });
        expect(record.watchdog?.message).toContain('Mac mini Speakers');
    });

    it('holds the output on BlackHole instead of restoring when the tree is not confirmed gone', () => {
        const order: string[] = [];
        const record = newRecord();
        const trip = createTripHandler({
            record,
            snapshot: SNAPSHOT,
            state: launched(4242),
            ...dependencies(order, {
                stopTree: (root) => {
                    order.push(`stop tree ${root}`);
                    return { root, members: [root], survivors: [], confirmed: false, error: 'ps failed' };
                },
            }),
        });

        trip('Mac mini Speakers');

        expect(order).toEqual(['stop tree 4242', 'hold BlackHole 2ch', 'read input']);
        expect(record.watchdog).toMatchObject({ outputHeld: true, tree: { error: 'ps failed' } });
    });

    it('saves the survivors after the output is held and before it reads the input back (#8965)', () => {
        const order: string[] = [];
        const saved: unknown[] = [];
        const tree = { root: 4242, members: [4242], survivors: [4243], confirmed: false, error: null };

        createTripHandler({
            record: newRecord(),
            snapshot: SNAPSHOT,
            state: launched(4242),
            ...dependencies(order, { stopTree: () => tree }),
            saveSurvivors: (stopped) => {
                order.push('save survivors');
                saved.push(stopped);
            },
        })('Mac mini Speakers');

        expect(order).toEqual(['hold BlackHole 2ch', 'save survivors', 'read input']);
        expect(saved).toEqual([tree]);
    });

    it('records the trip without a stop when no app pid is known', () => {
        const order: string[] = [];
        const record = newRecord();
        createTripHandler({ record, snapshot: SNAPSHOT, state: launched(null), ...dependencies(order) })('Elsewhere');

        expect(order).toEqual(['restore Mac mini Speakers', 'read input']);
        expect(record.watchdog?.tree).toBeNull();
    });

    it('holds the output when it trips during a launch whose pid is not yet known', () => {
        const order: string[] = [];
        const record = newRecord();
        createTripHandler({
            record,
            snapshot: SNAPSHOT,
            state: launched(null, true),
            ...dependencies(order),
        })('Mac mini Speakers');

        expect(order).toEqual(['hold BlackHole 2ch', 'read input']);
        expect(record.watchdog).toMatchObject({ outputHeld: true, tree: { root: null, confirmed: false } });
    });

    it('makes the run a harness failure that names the device, in run.json terms and in summary.md', () => {
        const record = newRecord();
        createTripHandler({ record, snapshot: SNAPSHOT, state: launched(7), ...dependencies([]) })('Mac mini Speakers');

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
