import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// MIDI owns the overdub landings; Transport reads them through its use cases.
const overdub = vi.hoisted(() => {
    const state = { landing: null as Promise<void> | null, settled: 0 };
    return {
        state,
        land(landing: Promise<void>): void {
            const settle = (): void => {
                state.landing = null;
                state.settled += 1;
            };
            state.landing = landing.then(settle, settle);
        },
        reset(): void {
            state.landing = null;
            state.settled = 0;
        },
    };
});

vi.mock('#/modules/MIDI/useCases', () => ({
    isOverdubLanding: () => overdub.state.landing !== null,
    countSettledOverdubPasses: () => overdub.state.settled,
    waitForOverdubLanding: async () => {
        await overdub.state.landing;
    },
}));

import { recordingLifecycle } from '../recordingLifecycle';
import { waitUntilRecordingClosed } from '../waitUntilRecordingClosed';

describe('waitUntilRecordingClosed', () => {
    const pendingResolvers: Array<() => void> = [];

    function trackPending(): PromiseWithResolvers<void> {
        const deferred = Promise.withResolvers<void>();
        pendingResolvers.push(() => deferred.resolve());
        return deferred;
    }

    async function observePendingUntilResolved(resolve: () => void): Promise<{
        wait: Promise<void> | undefined;
        stateBeforeResolve: 'settled' | 'pending';
        settledBeforeResolve: boolean;
        settledAfterResolve: boolean;
        afterResolve: Promise<void> | undefined;
    }> {
        const wait = waitUntilRecordingClosed();
        let settled = false;
        const observed = wait?.then(() => {
            settled = true;
            return undefined;
        });

        const stateBeforeResolve = await Promise.race([
            (observed ?? Promise.resolve()).then(() => 'settled' as const),
            Promise.resolve()
                .then(() => undefined)
                .then(() => undefined)
                .then(() => undefined)
                .then(() => undefined)
                .then(() => undefined)
                .then(() => 'pending' as const),
        ]);
        const settledBeforeResolve = settled;

        resolve();
        await observed;
        const settledAfterResolve = settled;
        const afterResolve = waitUntilRecordingClosed();
        return { wait, stateBeforeResolve, settledBeforeResolve, settledAfterResolve, afterResolve };
    }

    beforeEach(async () => {
        overdub.reset();
        await recordingLifecycle.waitUntilRecordingClosed();
        await recordingLifecycle.waitForCommits();
    });

    afterEach(async () => {
        while (pendingResolvers.length > 0) {
            pendingResolvers.pop()?.();
        }
        await recordingLifecycle.waitUntilRecordingClosed();
        await recordingLifecycle.waitForCommits();
        overdub.reset();
    });

    it('returns undefined synchronously when no recording is closing', () => {
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expect(waitUntilRecordingClosed()).toBeUndefined();
    });

    it('returns a promise while a closing stop is in flight and undefined again once it resolves', async () => {
        const closing = trackPending();
        recordingLifecycle.trackClosing(closing.promise);

        const observed = await observePendingUntilResolved(() => closing.resolve());
        expect(observed.wait).toBeInstanceOf(Promise);
        expect(observed.stateBeforeResolve).toBe('pending');
        expect(observed.settledBeforeResolve).toBe(false);
        expect(observed.settledAfterResolve).toBe(true);
        expect(observed.afterResolve).toBeUndefined();
    });

    it('returns a promise while a take commit is in flight and undefined again once it resolves', async () => {
        const commit = trackPending();
        recordingLifecycle.trackCommit(commit.promise);

        const observed = await observePendingUntilResolved(() => commit.resolve());
        expect(observed.wait).toBeInstanceOf(Promise);
        expect(observed.stateBeforeResolve).toBe('pending');
        expect(observed.settledBeforeResolve).toBe(false);
        expect(observed.settledAfterResolve).toBe(true);
        expect(observed.afterResolve).toBeUndefined();
    });

    it('returns a promise while an overdub landing is in flight and undefined again once it resolves', async () => {
        const landing = trackPending();
        overdub.land(landing.promise);

        const observed = await observePendingUntilResolved(() => landing.resolve());
        expect(observed.wait).toBeInstanceOf(Promise);
        expect(observed.stateBeforeResolve).toBe('pending');
        expect(observed.settledBeforeResolve).toBe(false);
        expect(observed.settledAfterResolve).toBe(true);
        expect(observed.afterResolve).toBeUndefined();
    });
});
