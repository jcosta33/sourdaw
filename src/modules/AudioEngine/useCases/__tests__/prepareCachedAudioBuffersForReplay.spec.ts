import { describe, expect, it, vi } from 'vitest';

import { isAudioBufferHeld } from '../../stores/audioBufferResidencyHolds';
import { prepareCachedAudioBuffersForReplay } from '../prepareCachedAudioBuffersForReplay';

vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        has: () => false,
        restoreUnpinned: () =>
            Promise.resolve({
                absent: ['lost-take'],
                initiallyUncached: ['lost-take'],
                restored: new Map(),
                readFailed: false,
            }),
    },
}));

describe('prepareCachedAudioBuffersForReplay', () => {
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
});
