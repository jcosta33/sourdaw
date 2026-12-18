import { describe, expect, it } from 'vitest';

import { teardownLive } from '../listening/runner/runScenario.ts';

/** A stand-in for the output watch: records whether it was still armed when each step ran. */
function fakeSession() {
    const events: string[] = [];
    const watch = { armed: true };
    return {
        events,
        watch,
        stopWatch: () => {
            watch.armed = false;
            events.push('stopWatch');
        },
        settle: () => {
            events.push(`settle(watch ${watch.armed ? 'armed' : 'off'})`);
        },
    };
}

describe('tearing a live session down', () => {
    it('keeps the output watch armed while the app is quit, and disarms it before the output is settled', async () => {
        const session = fakeSession();

        await teardownLive({
            stopApp: async () => {
                // A quit can take seconds while the transport is still rolling after a failed step.
                await new Promise((resolve) => setTimeout(resolve, 5));
                session.events.push(`stopApp(watch ${session.watch.armed ? 'armed' : 'off'})`);
            },
            stopWatch: session.stopWatch,
            settle: session.settle,
        });

        expect(session.events).toEqual(['stopApp(watch armed)', 'stopWatch', 'settle(watch off)']);
    });

    it('disarms the watch but leaves the output unsettled (on BlackHole) when stopping the app throws', async () => {
        const session = fakeSession();

        await expect(
            teardownLive({
                stopApp: () => Promise.reject(new Error('stop failed')),
                stopWatch: session.stopWatch,
                settle: session.settle,
            })
        ).rejects.toThrow('stop failed');

        expect(session.events).toEqual(['stopWatch']);
    });
});
