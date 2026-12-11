/**
 * The renderer's one route for letting go what the player holds on a hosted
 * instrument when input stops reaching it (#7685).
 *
 * What decides it: the engine is asked in a `release-live-holds` command that
 * names only what to release; a release the engine did not apply stays owed per
 * channel and holds, and is paid ahead of the next live message in the same
 * batch or after the next batch the engine applies, so it can never land behind
 * a re-press issued after it.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { type AudioGraphApplyResult, type AudioGraphBackend } from '../../../models/AudioGraphBackend';
import { clearPendingLiveHoldReleases } from '../clearPendingLiveHoldReleases';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { pendingLiveHoldMasks } from '../pendingLiveHoldReleaseState';
import {
    discardNativeLiveHoldReleases,
    flushPendingLiveHoldReleasesAfterApply,
    releaseNativeLiveHolds,
} from '../releaseNativeLiveHolds';
import { sendNativeLiveMidiChannel } from '../sendNativeLiveMidiChannel';

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

const REFUSED: AudioGraphApplyResult = {
    acceptance: 'rejected',
    application: 'not-applied',
    reason: 'engine-not-running',
};

const PEDAL_DOWN = {
    trackId: 'track-1',
    deviceId: 'device-a',
    channel: 2,
    message: { kind: 'control-change', controller: 64, value: 127 },
} as const;

function armedSession(): Mock<AudioGraphBackend['apply']> {
    const apply = vi.fn<AudioGraphBackend['apply']>(async () => APPLIED);
    nativeLiveGraphSession.backend = { backendId: 'stub-backend', apply, dispose: () => {} };
    return apply;
}

function owed(): number[] {
    return Array.from(pendingLiveHoldMasks);
}

describe('releaseNativeLiveHolds', () => {
    beforeEach(() => {
        clearPendingLiveHoldReleases();
    });

    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        clearPendingLiveHoldReleases();
    });

    it('sends one channel-less command naming nothing for a release of every hold on every channel', async () => {
        const apply = armedSession();

        await releaseNativeLiveHolds({});

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith({ schemaVersion: 1, commands: [{ kind: 'release-live-holds' }] });
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    it('names the channel and the holds it was asked for, and no others', async () => {
        const apply = armedSession();

        await releaseNativeLiveHolds({ channel: 5, holds: ['sustain', 'wheel'] });

        expect(apply).toHaveBeenCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 5, holds: ['sustain', 'wheel'] }],
        });
    });

    it('unions two releases on one channel into one command carrying both holds', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 3, holds: ['sustain'] });
        await releaseNativeLiveHolds({ channel: 3, holds: ['soft'] });

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 3, holds: ['sustain', 'soft'] }],
        });
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    it('keeps a refused release owed, and pays it with the next one', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 1, holds: ['sostenuto'] });

        expect(owed()[1]).toBe(2);

        await releaseNativeLiveHolds({ channel: 4, holds: ['wheel'] });

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [
                { kind: 'release-live-holds', channel: 1, holds: ['sostenuto'] },
                { kind: 'release-live-holds', channel: 4, holds: ['wheel'] },
            ],
        });
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    /**
     * The #8008 race: a release the engine refused as a whole, then the player
     * presses the same pedal again. The press must not be undone by the release
     * arriving after it, so the press's own batch carries the owed release first.
     */
    it('rides a refused release ahead of the re-press in the same batch, so the pedal ends down', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });
        await expect(sendNativeLiveMidiChannel(PEDAL_DOWN)).resolves.toBe(true);

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [
                { kind: 'release-live-holds', channel: 2, holds: ['sustain'] },
                {
                    kind: 'send-midi-channel',
                    target: { trackId: 'track-1', deviceId: 'device-a' },
                    channel: 2,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
        });
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    it('keeps a release owed when the batch carrying it with a message is refused', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        apply.mockResolvedValueOnce(REFUSED);

        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });
        await expect(sendNativeLiveMidiChannel(PEDAL_DOWN)).resolves.toBe(false);

        expect(owed()[2]).toBe(1);
    });

    it('keeps a release unioned while an earlier one is in flight', async () => {
        const apply = armedSession();
        const inFlight = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => inFlight.promise);

        const first = releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
        const second = releaseNativeLiveHolds({ channel: 0, holds: ['wheel'] });
        inFlight.resolve(APPLIED);
        await first;
        await second;

        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 0, holds: ['wheel'] }],
        });
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    it('clears only the bits it sent when a release is unioned during the send', async () => {
        const apply = armedSession();
        const inFlight = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => inFlight.promise);

        const first = releaseNativeLiveHolds({ channel: 0, holds: ['sustain'] });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
        pendingLiveHoldMasks[0] = (pendingLiveHoldMasks[0] ?? 0) | 8;
        inFlight.resolve(APPLIED);
        await first;

        expect(owed()[0]).toBe(8);
    });

    it('pays what a refused batch left owed after the next batch another source gets applied', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 7, holds: ['soft'] });

        flushPendingLiveHoldReleasesAfterApply();
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));

        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 7, holds: ['soft'] }],
        });
        await vi.waitFor(() => expect(owed()).toEqual(new Array(16).fill(0)));
    });

    it('sends nothing after a batch when nothing is owed', async () => {
        const apply = armedSession();

        flushPendingLiveHoldReleasesAfterApply();
        await nativeLiveGraphSession.pending;

        expect(apply).not.toHaveBeenCalled();
    });

    it('sends nothing and forgets the release when no session is armed', async () => {
        const apply = armedSession();
        nativeLiveGraphSession.backend = null;

        await releaseNativeLiveHolds({});

        expect(apply).not.toHaveBeenCalled();
        expect(owed()).toEqual(new Array(16).fill(0));
    });

    it('is discarded, never resent, once the input is torn down', async () => {
        const apply = armedSession();
        apply.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 2, holds: ['sustain'] });

        await discardNativeLiveHoldReleases();
        await sendNativeLiveMidiChannel(PEDAL_DOWN);

        expect(owed()).toEqual(new Array(16).fill(0));
        expect(apply).toHaveBeenLastCalledWith({
            schemaVersion: 1,
            commands: [expect.objectContaining({ kind: 'send-midi-channel' })],
        });
    });

    it('is discarded after the release attempt queued ahead of it, not before', async () => {
        const apply = armedSession();

        void releaseNativeLiveHolds({ channel: 9, holds: ['sustain'] });
        await discardNativeLiveHoldReleases();

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith({
            schemaVersion: 1,
            commands: [{ kind: 'release-live-holds', channel: 9, holds: ['sustain'] }],
        });
    });
});
