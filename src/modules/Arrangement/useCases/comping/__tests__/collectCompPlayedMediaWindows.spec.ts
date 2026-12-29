import { afterEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { createTake, createTakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { collectCompPlayedMediaWindows } from '../collectCompPlayedMediaWindows';

describe('collectCompPlayedMediaWindows', () => {
    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
    });

    it('returns the promoted loop-recorded pass media window when activeCompRegions is empty', () => {
        const clip = ClipDummy.create({
            id: 'source',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        const pass1 = createTake('source', 'Pass 1', 0, 8);
        const pass2 = { ...createTake('source', 'Pass 2', 0, 8, 4), selected: true };
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    takes: [pass1, pass2],
                    activeCompRegions: [],
                },
            ],
        });

        expect(collectCompPlayedMediaWindows({ trackId: 'track-1', clip, pieceEndBeat: 2 })).toEqual([
            { start: 4, end: 6 },
        ]);
    });

    it('returns empty when activeCompRegions is empty and no take is selected', () => {
        const clip = ClipDummy.create({
            id: 'source',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        const pass1 = createTake('source', 'Pass 1', 0, 8);
        const pass2 = createTake('source', 'Pass 2', 0, 8, 4);
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    takes: [pass1, pass2],
                    activeCompRegions: [],
                },
            ],
        });

        expect(collectCompPlayedMediaWindows({ trackId: 'track-1', clip, pieceEndBeat: 2 })).toEqual([]);
    });

    it('prefers activeCompRegions over selected takes when non-empty', () => {
        const clip = ClipDummy.create({
            id: 'source',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        });
        const pass1 = createTake('source', 'Pass 1', 0, 8);
        const pass2 = { ...createTake('source', 'Pass 2', 0, 8, 4), selected: true };
        takeLaneStore.set({
            lanes: [
                {
                    ...createTakeLane('track-1'),
                    takes: [pass1, pass2],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: pass1.id }],
                },
            ],
        });

        expect(collectCompPlayedMediaWindows({ trackId: 'track-1', clip, pieceEndBeat: 2 })).toEqual([
            { start: 0, end: 2 },
        ]);
    });
});
