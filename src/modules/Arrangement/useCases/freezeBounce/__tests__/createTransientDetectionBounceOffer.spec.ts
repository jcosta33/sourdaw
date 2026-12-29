import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTake, createTakeLane, type TakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { createTransientDetectionBounceOffer } from '../createTransientDetectionBounceOffer';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({ sampleRate: 48000 }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

function selectedTakeLane(): TakeLane {
    const lane = createTakeLane('track-a');
    lane.takes = [
        { ...createTake('clip-a', 'Selected take', 0, 4), id: 'take-selected', selected: true },
        { ...createTake('clip-a', 'Other take', 4, 8), id: 'take-other', selected: false },
    ];
    return lane;
}

function unselectedTakeLane(): TakeLane {
    const lane = createTakeLane('track-a');
    lane.takes = [
        { ...createTake('clip-a', 'First take', 0, 4), id: 'take-first', selected: false },
        { ...createTake('clip-a', 'Second take', 4, 8), id: 'take-second', selected: false },
    ];
    return lane;
}

function trackWithClip() {
    return TrackDummy.create({
        id: 'track-a',
        clips: [ClipDummy.create({ id: 'clip-a', trackId: 'track-a', startBeat: 0, endBeat: 8 })],
    });
}

describe('createTransientDetectionBounceOffer', () => {
    beforeEach(() => {
        projectStore.set({ ...defaultProjectStoreState, initialized: true });
        trackStore.set({ ...defaultTrackState, tracks: [trackWithClip()], selectedTrackId: 'track-a' });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        trackStore.set(defaultTrackState);
        projectStore.set(defaultProjectStoreState);
    });

    it('refuses the offer when a selected take overlaps the clip and no comp regions exist', () => {
        takeLaneStore.set({ lanes: [selectedTakeLane()] });

        const offer = createTransientDetectionBounceOffer('clip-a');

        expect(offer.kind).toBe('own-track');
    });

    it('offers the bounce when no take is selected and no comp regions exist', () => {
        takeLaneStore.set({ lanes: [unselectedTakeLane()] });

        const offer = createTransientDetectionBounceOffer('clip-a');

        expect(offer.kind).toBe('offered');
    });

    it('refuses an explicit comp region that overlaps the clip', () => {
        const lane = unselectedTakeLane();
        lane.activeCompRegions = [{ startBeat: 0, endBeat: 4, takeId: 'take-first' }];
        takeLaneStore.set({ lanes: [lane] });

        const offer = createTransientDetectionBounceOffer('clip-a');

        expect(offer.kind).toBe('own-track');
    });
});
