import { describe, it, expect } from 'vitest';

import { isSessionSceneLaunched } from '../isSessionSceneLaunched';

describe('isSessionSceneLaunched', () => {
    const track1 = { id: 'track-1', clips: [{ id: 'clip-a' }, { id: 'clip-b' }] };
    const track2 = { id: 'track-2', clips: [{ id: 'clip-c' }] };

    it('returns true when every clip in the scene is launched', () => {
        expect(isSessionSceneLaunched([track1, track2], { 'track-1': 'clip-a', 'track-2': 'clip-c' }, 0)).toBe(true);
    });

    it('counts an empty slot in the scene as no gap', () => {
        expect(isSessionSceneLaunched([track1, track2], { 'track-1': 'clip-b' }, 1)).toBe(true);
    });

    it('returns false for an empty scene even when activeSlots contains stale or deleted clip ids', () => {
        expect(
            isSessionSceneLaunched([track1, track2], { 'track-1': 'deleted-1', 'track-2': 'deleted-2' }, 2)
        ).toBe(false);
    });

    it('returns false when a clip in the scene is not launched', () => {
        expect(isSessionSceneLaunched([track1, track2], { 'track-1': 'clip-a' }, 0)).toBe(false);
    });

    it('returns false when another existing clip is playing on a track with an empty slot in the scene', () => {
        expect(isSessionSceneLaunched([track1, track2], { 'track-1': 'clip-b', 'track-2': 'clip-c' }, 1)).toBe(false);
    });

    it('ignores a stale or deleted clip id on a track with no clip in that scene', () => {
        expect(isSessionSceneLaunched([track1, track2], { 'track-1': 'clip-b', 'track-2': 'deleted-clip' }, 1)).toBe(
            true
        );
    });

    it('keeps the scene containing a shifted clip launched and the old index unlit after deleting an earlier clip', () => {
        const track1AfterDelete = { id: 'track-1', clips: [{ id: 'clip-b' }] };
        const activeSlots = { 'track-1': 'clip-b' };

        expect(isSessionSceneLaunched([track1AfterDelete], activeSlots, 0)).toBe(true);
        expect(isSessionSceneLaunched([track1AfterDelete], activeSlots, 1)).toBe(false);
    });

    it('keeps the launched check tied to clip id when clips are reordered', () => {
        const track1Reordered = { id: 'track-1', clips: [{ id: 'clip-b' }, { id: 'clip-a' }] };
        const activeSlots = { 'track-1': 'clip-b' };

        expect(isSessionSceneLaunched([track1Reordered], activeSlots, 0)).toBe(true);
        expect(isSessionSceneLaunched([track1Reordered], activeSlots, 1)).toBe(false);
    });
});
