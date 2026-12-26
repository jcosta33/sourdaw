import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Track } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { getEffectiveGain } from '../getEffectiveGain';

const mockGetTrackById = vi.fn();
vi.mock('../../../repositories/track/getTrackById', () => ({
    getTrackById: (...args: any[]) => mockGetTrackById(...args),
}));

describe('getEffectiveGain', () => {
    beforeEach(() => {
        trackStore.set(defaultTrackState);
        mockGetTrackById.mockReset();
    });

    it('should return raw gain when track has no VCA group', () => {
        const track = { id: 't1', kind: 'audio', vcaGroupId: null } as unknown as Track;
        mockGetTrackById.mockReturnValue(track);

        expect(getEffectiveGain('t1', 0.75)).toBe(0.75);
    });

    it('should return raw gain when track is missing', () => {
        mockGetTrackById.mockReturnValue(undefined);

        expect(getEffectiveGain('t1', 0.75)).toBe(0.75);
    });

    it('should multiply by canonical VCA track gain when active VCA track exists', () => {
        const track = { id: 't1', kind: 'audio', vcaGroupId: 'vca-1' } as unknown as Track;
        const vcaTrack = { id: 'vca-1', kind: 'vca', disabled: false, gain: 0.5 } as unknown as Track;
        trackStore.set({ tracks: [track, vcaTrack], selectedTrackId: null });
        mockGetTrackById.mockReturnValue(track);

        expect(getEffectiveGain('t1', 2)).toBe(1);
    });

    it('should return raw gain when VCA track id is missing from trackStore', () => {
        const track = { id: 't1', kind: 'audio', vcaGroupId: 'vca-1' } as unknown as Track;
        const otherVca = { id: 'other', kind: 'vca', disabled: false, gain: 0.25 } as unknown as Track;
        trackStore.set({ tracks: [track, otherVca], selectedTrackId: null });
        mockGetTrackById.mockReturnValue(track);

        expect(getEffectiveGain('t1', 2)).toBe(2);
    });
});
