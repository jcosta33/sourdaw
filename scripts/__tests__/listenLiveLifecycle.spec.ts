import { describe, expect, it } from 'vitest';

import { runLive, type LiveRun } from '../listening/runner/runScenario.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { OutputWatch } from '../listening/runner/outputGuard.ts';

const CONFIRMED: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const UNCONFIRMED: TreeStop = { root: null, members: [], survivors: [], confirmed: false, error: 'pid unknown' };

type Plan = {
    armFails?: boolean;
    drive?: (watch: OutputWatch, trip: (observed: string) => void) => Promise<void>;
    tree: TreeStop | null;
};

function describeSettle(tree: TreeStop | null): string {
    if (tree === null) {
        return 'no app';
    }
    return tree.confirmed ? 'confirmed' : 'unconfirmed';
}

/** A live run whose every phase is a double; `events` records the order, and whether the watch was armed. */
function harness(plan: Plan) {
    const events: string[] = [];
    const watch = { armed: false, disarms: 0, tripped: false };
    const run: LiveRun = {
        armWatch: () => {
            if (plan.armFails === true) {
                events.push('arm failed');
                throw new Error('Could not switch the default output');
            }
            watch.armed = true;
            events.push('arm');
            return {
                assertHeld: () => {
                    if (watch.tripped) {
                        throw new Error('The default output changed');
                    }
                },
                stop: () => {
                    watch.armed = false;
                    watch.disarms += 1;
                    events.push('disarm');
                },
            };
        },
        drive: async (armedWatch) => {
            events.push(`drive (watch ${watch.armed ? 'armed' : 'off'})`);
            await plan.drive?.(armedWatch, () => {
                watch.tripped = true;
                events.push('trip');
            });
        },
        stopApp: () => {
            events.push(`stop app (watch ${watch.armed ? 'armed' : 'off'})`);
            return Promise.resolve(plan.tree);
        },
        settle: (tree) => {
            events.push(`settle ${describeSettle(tree)}`);
        },
    };
    return { run, events, watch };
}

describe('the live run lifecycle', () => {
    it('normal finish: armed before launch, disarmed once after the confirmed tree stop, then settled', async () => {
        const { run, events, watch } = harness({ tree: CONFIRMED });

        expect(await runLive(run)).toBeNull();

        expect(events).toEqual(['arm', 'drive (watch armed)', 'stop app (watch armed)', 'disarm', 'settle confirmed']);
        expect(watch.disarms).toBe(1);
    });

    it('step failure: the watch stays armed through the quit, then is disarmed once', async () => {
        const { run, events, watch } = harness({
            tree: CONFIRMED,
            drive: () => Promise.reject(new Error('pressPlay timed out waiting for "Pause"')),
        });

        expect(await runLive(run)).toContain('pressPlay timed out');

        expect(events).toEqual(['arm', 'drive (watch armed)', 'stop app (watch armed)', 'disarm', 'settle confirmed']);
        expect(watch.disarms).toBe(1);
    });

    it('capture failure: the watch stays armed after a Stop inside the step, until the tree is stopped', async () => {
        const { run, events, watch } = harness({
            tree: CONFIRMED,
            drive: () => {
                // The capture pressed Stop in its finally; Stop is not a safe state, so nothing disarms here.
                events.push('capture stopped the transport');
                return Promise.reject(new Error('Capture window lost'));
            },
        });

        expect(await runLive(run)).toContain('Capture window lost');

        expect(events).toEqual([
            'arm',
            'drive (watch armed)',
            'capture stopped the transport',
            'stop app (watch armed)',
            'disarm',
            'settle confirmed',
        ]);
        expect(watch.disarms).toBe(1);
    });

    it('trip: the failing step is reported and the watch is disarmed once, after the tree stop', async () => {
        const { run, events, watch } = harness({
            tree: CONFIRMED,
            drive: (armedWatch, trip) => {
                trip('Mac mini Speakers');
                armedWatch.assertHeld();
                return Promise.resolve();
            },
        });

        expect(await runLive(run)).toContain('default output changed');

        expect(events).toEqual([
            'arm',
            'drive (watch armed)',
            'trip',
            'stop app (watch armed)',
            'disarm',
            'settle confirmed',
        ]);
        expect(watch.disarms).toBe(1);
    });

    it('launch failure before the pid is known: the watch is never disarmed and the output is held', async () => {
        const { run, events, watch } = harness({
            tree: UNCONFIRMED,
            drive: () => Promise.reject(new Error('Electron launch timed out')),
        });

        expect(await runLive(run)).toContain('launch timed out');

        expect(events).toEqual(['arm', 'drive (watch armed)', 'stop app (watch armed)', 'settle unconfirmed']);
        expect(watch.disarms).toBe(0);
        expect(watch.armed).toBe(true);
    });

    it('launch failure after the pid is known: disarmed once after the confirmed tree stop', async () => {
        const { run, events, watch } = harness({
            tree: CONFIRMED,
            drive: () => Promise.reject(new Error('first window never appeared')),
        });

        expect(await runLive(run)).toContain('first window');

        expect(events).toEqual(['arm', 'drive (watch armed)', 'stop app (watch armed)', 'disarm', 'settle confirmed']);
        expect(watch.disarms).toBe(1);
    });

    it('a failed switch to BlackHole launches nothing and settles with no app', async () => {
        const { run, events, watch } = harness({ armFails: true, tree: null });

        expect(await runLive(run)).toContain('Could not switch');

        expect(events).toEqual(['arm failed', 'stop app (watch off)', 'settle no app']);
        expect(watch.disarms).toBe(0);
    });
});
