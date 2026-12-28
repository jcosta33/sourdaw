import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { stopAllScheduled } from '../stopAllScheduled';

const audioEngine = vi.hoisted(() => ({
    stopAllScheduled: vi.fn(),
}));

describe('stopAllScheduled', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.mocked(audioEngine.stopAllScheduled).mockClear();
    });

    it('should forward to the audio engine', () => {
        stopAllScheduled();

        expect(audioEngine.stopAllScheduled).toHaveBeenCalledTimes(1);
    });
});
