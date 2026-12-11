import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { scheduleTrackPan } from '../scheduleTrackPan';

const audioEngine = vi.hoisted(() => ({ scheduleTrackPan: vi.fn() }));

describe('scheduleTrackPan', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        vi.clearAllMocks();
    });

    it('forwards trackId, the canonical pan value, and the land time to the engine', () => {
        scheduleTrackPan('track-3', 37.5, 4.5);

        expect(audioEngine.scheduleTrackPan).toHaveBeenCalledTimes(1);
        expect(audioEngine.scheduleTrackPan).toHaveBeenCalledWith('track-3', 37.5, 4.5);
    });
});
