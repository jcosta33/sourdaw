import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { scheduleTrackGain } from '../scheduleTrackGain';

const audioEngine = vi.hoisted(() => ({ scheduleTrackGain: vi.fn() }));

describe('scheduleTrackGain', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
    });

    it('forwards trackId, gain, and the compensation-aligned land time to the engine', () => {
        scheduleTrackGain('track-7', 0.42, 12.25);

        expect(audioEngine.scheduleTrackGain).toHaveBeenCalledTimes(1);
        expect(audioEngine.scheduleTrackGain).toHaveBeenCalledWith('track-7', 0.42, 12.25);
    });
});
