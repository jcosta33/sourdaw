import { afterEach, describe, expect, it, vi } from 'vitest';

import { isAudioBufferHeld } from '../../stores/audioBufferResidencyHolds';
import { setLiveAudioBufferReferenceReader } from '../../stores/liveAudioBufferReferences';
import { prepareCachedAudioBuffersForReplay } from '../prepareCachedAudioBuffersForReplay';

const storage = vi.hoisted(() => ({ readFailed: false, superseded: false }));

vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        has: () => false,
        restoreUnpinned: () =>
            Promise.resolve({
                absent: storage.readFailed || storage.superseded ? [] : ['lost-take'],
                initiallyUncached: ['lost-take'],
                restored: new Map(),
                readFailed: storage.readFailed,
                superseded: storage.superseded,
            }),
    },
}));

describe('prepareCachedAudioBuffersForReplay', () => {
    afterEach(() => {
        storage.readFailed = false;
        storage.superseded = false;
    });

    /**
     * The preparation holds every named buffer before it reads storage and hands
     * the release to its caller only with a ready result. Any other exit must
     * release the hold itself, or the buffer stays held for the rest of the
     * session: here the live reference reader is not registered, so reading it
     * after the restore throws (#8006).
     */
    it('releases its hold when it fails after reading storage', async () => {
        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).rejects.toThrow(
            'live audio buffer references are not registered'
        );

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('refuses a replay whose newly missing audio storage could not read, and releases its hold', async () => {
        storage.readFailed = true;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the audio it restores could not be read from storage',
        });

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('refuses a replay superseded by a project transition and releases its hold', async () => {
        storage.superseded = true;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });
});
