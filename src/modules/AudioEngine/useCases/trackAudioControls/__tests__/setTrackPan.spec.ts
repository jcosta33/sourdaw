import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { setTrackPan } from '../setTrackPan';

const audioEngine = vi.hoisted(() => ({
    setTrackPan: vi.fn(),
}));

describe('setTrackPan', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.mocked(audioEngine.setTrackPan).mockClear();
    });

    it('should forward pan to the audio engine', () => {
        setTrackPan('t1', -0.5);

        expect(audioEngine.setTrackPan).toHaveBeenCalledWith('t1', -0.5);
    });
});
