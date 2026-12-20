import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { deactivateTrackStrip } from '../deactivateTrackStrip';

const mocks = {
    engineDeactivateTrackStrip: vi.fn<(trackId: string) => void>(),
    engineRemoveTrackStrip: vi.fn<(trackId: string) => void>(),
};

const audioEngine = {
    deactivateTrackStrip: mocks.engineDeactivateTrackStrip,
    removeTrackStrip: mocks.engineRemoveTrackStrip,
} satisfies Partial<AudioEngine>;

describe('deactivateTrackStrip', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        vi.clearAllMocks();
    });

    // The track stays in the project, so the strip must not go through the
    // removal that announces its devices as leaving.
    it('delegates the track id to the engine deactivation, never the track removal', () => {
        deactivateTrackStrip('folder-1');

        expect(mocks.engineDeactivateTrackStrip).toHaveBeenCalledTimes(1);
        expect(mocks.engineDeactivateTrackStrip).toHaveBeenCalledWith('folder-1');
        expect(mocks.engineRemoveTrackStrip).not.toHaveBeenCalled();
    });
});
