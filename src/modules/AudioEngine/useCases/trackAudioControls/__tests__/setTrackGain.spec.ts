import { describe, expect, it, vi } from 'vitest';

import { setTrackGain } from '../setTrackGain';

const { setEngineGain, projectTrackFader } = vi.hoisted(() => ({
    setEngineGain: vi.fn(),
    projectTrackFader: vi.fn(() => 0.25),
}));

vi.mock('../../engineAccess/readAudioEngine', () => ({
    readAudioEngine: () => ({ setTrackGain: setEngineGain }),
}));
vi.mock('../../adjustmentLayer/projectTrackFaderWithAdjustmentLayers', () => ({
    projectTrackFaderWithAdjustmentLayers: projectTrackFader,
}));

describe('setTrackGain', () => {
    it('forwards an ordinary gain without reading adjustment layers', () => {
        setTrackGain('track-1', 0.5);

        expect(projectTrackFader).not.toHaveBeenCalled();
        expect(setEngineGain).toHaveBeenCalledExactlyOnceWith('track-1', 0.5);
    });
});
