import { describe, it, expect, vi, beforeEach } from 'vitest';

import { deriveVcaMultiplier, getVcaGroupsState, trackStore } from '#/modules/Arrangement/stores';
import { setTrackGain, setTrackVcaMultiplier } from '#/modules/AudioEngine/useCases';

import { applyVcaGains } from '../applyVcaGains';

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: { value: { tracks: [] } },
        getVcaGroupsState: vi.fn(() => []),
        deriveVcaMultiplier: vi.fn(actual.deriveVcaMultiplier),
    };
});
vi.mock('#/modules/AudioEngine/useCases', () => ({
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
}));

type MutableTrackStore = { value: { tracks: unknown[] } | null };

const mutableTrackStore = trackStore as unknown as MutableTrackStore;

describe('applyVcaGains', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getVcaGroupsState).mockReturnValue([]);
    });

    it('does nothing when the track store has no tracks snapshot', () => {
        mutableTrackStore.value = null;

        applyVcaGains();

        expect(setTrackVcaMultiplier).not.toHaveBeenCalled();
        expect(setTrackGain).not.toHaveBeenCalled();
    });

    it('skips tracks that are not part of a VCA group and skips VCA tracks themselves', () => {
        mutableTrackStore.value = {
            tracks: [
                { id: 'vca-1', kind: 'vca', disabled: false, vcaGroupId: null, muted: false, gain: 0.5 },
                { id: 'track-1', kind: 'audio', vcaGroupId: undefined, muted: false, gain: 0.8 },
            ],
        };

        applyVcaGains();

        expect(setTrackVcaMultiplier).not.toHaveBeenCalled();
        expect(setTrackGain).not.toHaveBeenCalled();
    });

    it('keeps muted member tracks vcaGainNode current so unmuting does not jump', () => {
        mutableTrackStore.value = {
            tracks: [
                { id: 'vca-1', kind: 'vca', disabled: false, muted: false, gain: 0.5 },
                { id: 'track-1', kind: 'audio', vcaGroupId: 'vca-1', muted: true, gain: 0.8 },
            ],
        };

        applyVcaGains();

        expect(setTrackVcaMultiplier).toHaveBeenCalledWith('track-1', 0.5);
        expect(setTrackGain).not.toHaveBeenCalled();
    });

    it('drives setTrackVcaMultiplier from canonical VCA track without touching faderNode', () => {
        mutableTrackStore.value = {
            tracks: [
                { id: 'vca-1', kind: 'vca', disabled: false, muted: false, gain: 0.5 },
                { id: 'track-1', kind: 'audio', vcaGroupId: 'vca-1', muted: false, gain: 0.8 },
                { id: 'track-2', kind: 'audio', vcaGroupId: undefined, muted: false, gain: 0.9 },
                { id: 'track-3', kind: 'audio', vcaGroupId: 'vca-1', muted: false, gain: 0.25 },
            ],
        };

        applyVcaGains();

        expect(setTrackGain).not.toHaveBeenCalled();
        expect(setTrackVcaMultiplier).toHaveBeenCalledTimes(2);
        expect(setTrackVcaMultiplier).toHaveBeenNthCalledWith(1, 'track-1', 0.5);
        expect(setTrackVcaMultiplier).toHaveBeenNthCalledWith(2, 'track-3', 0.5);
        expect(deriveVcaMultiplier).toHaveBeenCalledTimes(2);
    });

    it('falls back to legacy vcaGroupStore when no canonical VCA track exists for the id', () => {
        vi.mocked(getVcaGroupsState).mockReturnValue([
            { id: 'legacy-vca', name: 'Legacy', gain: 0.4, muted: false, trackIds: ['track-1'] },
        ]);
        mutableTrackStore.value = {
            tracks: [{ id: 'track-1', kind: 'audio', vcaGroupId: 'legacy-vca', muted: false, gain: 0.8 }],
        };

        applyVcaGains();

        expect(setTrackGain).not.toHaveBeenCalled();
        expect(setTrackVcaMultiplier).toHaveBeenCalledWith('track-1', 0.4);
    });

    it('defers on members whose controlling VCA track is gain-automated this tick', () => {
        mutableTrackStore.value = {
            tracks: [
                { id: 'vca-1', kind: 'vca', disabled: false, muted: false, gain: 0.5 },
                { id: 'track-1', kind: 'audio', vcaGroupId: 'vca-1', muted: false, gain: 0.8 },
            ],
        };

        applyVcaGains(new Set(['vca-1']));

        expect(setTrackVcaMultiplier).not.toHaveBeenCalled();
        expect(setTrackGain).not.toHaveBeenCalled();
    });
});
