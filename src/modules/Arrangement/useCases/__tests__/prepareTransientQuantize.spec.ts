import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { createTake, createTakeLane, type TakeLane } from '../../models/TakeLane';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { defaultTrackState, trackStore } from '../../stores/trackStore';
import { prepareTransientQuantize } from '../prepareTransientQuantize';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: () => undefined,
}));

function trackWithTwoClips() {
    return TrackDummy.create({
        id: 'track-a',
        clips: [
            ClipDummy.create({ id: 'clip-a', trackId: 'track-a', startBeat: 0, endBeat: 4 }),
            ClipDummy.create({ id: 'clip-b', trackId: 'track-a', startBeat: 0, endBeat: 8 }),
        ],
    });
}

function takeLaneWithSpanningTake(selected: boolean): TakeLane {
    const lane = createTakeLane('track-a');
    lane.takes = [{ ...createTake('clip-a', 'Spanning take', 0, 8), id: 'take-span', selected }];
    return lane;
}

describe('prepareTransientQuantize', () => {
    beforeEach(() => {
        trackStore.set({ ...defaultTrackState, tracks: [trackWithTwoClips()], selectedTrackId: 'track-a' });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        trackStore.set(defaultTrackState);
    });

    it('refuses a clip overlapped by the effective region of a selected take from another clip', () => {
        // clip-b has no take of its own; the selected take on clip-a spans over it.
        takeLaneStore.set({ lanes: [takeLaneWithSpanningTake(true)] });

        expect(prepareTransientQuantize({ clipId: 'clip-b', gridSize: 0.25 })).toEqual({
            status: 'refused',
            reason: 'Quantize transients cannot cut a take or comped clip',
        });
    });

    it('allows a clip no effective selection region overlaps to reach audio analysis', () => {
        takeLaneStore.set({ lanes: [takeLaneWithSpanningTake(false)] });

        expect(prepareTransientQuantize({ clipId: 'clip-b', gridSize: 0.25 })).toEqual({
            status: 'refused',
            reason: "The clip's audio is not loaded",
        });
    });

    it('refuses a clip overlapped by an explicit comp region', () => {
        const lane = takeLaneWithSpanningTake(false);
        lane.activeCompRegions = [{ startBeat: 0, endBeat: 8, takeId: 'take-span' }];
        takeLaneStore.set({ lanes: [lane] });

        expect(prepareTransientQuantize({ clipId: 'clip-b', gridSize: 0.25 })).toEqual({
            status: 'refused',
            reason: 'Quantize transients cannot cut a take or comped clip',
        });
    });
});
