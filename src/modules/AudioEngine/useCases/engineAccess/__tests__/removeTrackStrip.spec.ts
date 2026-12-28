import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { removeTrackStrip } from '../removeTrackStrip';

const mocks = {
    engineRemoveTrackStrip: vi.fn<(trackId: string) => void>(),
};

const audioEngine = {
    removeTrackStrip: mocks.engineRemoveTrackStrip,
} satisfies Partial<AudioEngine>;

describe('removeTrackStrip', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        vi.clearAllMocks();
    });

    it('delegates the track id to the engine repository', () => {
        removeTrackStrip('t1');

        expect(mocks.engineRemoveTrackStrip).toHaveBeenCalledTimes(1);
        expect(mocks.engineRemoveTrackStrip).toHaveBeenCalledWith('t1');
    });
});
