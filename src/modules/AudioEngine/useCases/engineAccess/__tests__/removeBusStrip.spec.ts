import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { removeBusStrip } from '../removeBusStrip';

const mocks = {
    engineRemoveBusStrip: vi.fn<(busId: string) => void>(),
};

const audioEngine = {
    removeBusStrip: mocks.engineRemoveBusStrip,
} satisfies Partial<AudioEngine>;

describe('removeBusStrip', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        vi.clearAllMocks();
    });

    it('delegates the bus id to the engine repository', () => {
        removeBusStrip('bus-1');

        expect(mocks.engineRemoveBusStrip).toHaveBeenCalledTimes(1);
        expect(mocks.engineRemoveBusStrip).toHaveBeenCalledWith('bus-1');
    });
});
