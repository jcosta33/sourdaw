import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getSelectedTrackIds } from '../getSelectedTrackIds';

const mocks = vi.hoisted(() => ({
    trackStore: { value: null as null | { tracks: unknown[]; selectedTrackId: string | null } },
    clipSelectionStore: {
        value: null as null | {
            selectedClipId: string | null;
            selectedClipIds: string[];
            marqueeSelection: { startBeat: number; endBeat: number; trackIds: string[] } | null;
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mocks.trackStore,
    clipSelectionStore: mocks.clipSelectionStore,
}));

describe('getSelectedTrackIds', () => {
    beforeEach(() => {
        mocks.trackStore.value = {
            tracks: [
                { id: 't1', kind: 'audio', clips: [{ id: 'c1' }] },
                { id: 't2', kind: 'midi', clips: [{ id: 'c2' }] },
                { id: 't3', kind: 'audio', clips: [{ id: 'c3' }] },
                { id: 'master', kind: 'master', clips: [] },
            ],
            selectedTrackId: null,
        };
        mocks.clipSelectionStore.value = {
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: null,
        };
    });

    it('returns empty array when no tracks are loaded', () => {
        mocks.trackStore.value = null;
        expect(getSelectedTrackIds()).toEqual([]);
    });

    it('collects marquee trackIds, selectedClipIds owners, and selectedTrackId in project order, deduplicated and excluding master', () => {
        mocks.trackStore.value!.selectedTrackId = 't3';
        mocks.clipSelectionStore.value = {
            selectedClipId: 'c2',
            selectedClipIds: ['c1'],
            marqueeSelection: { startBeat: 0, endBeat: 4, trackIds: ['t3', 'master', 't1'] },
        };

        expect(getSelectedTrackIds()).toEqual(['t1', 't3']);
    });

    it('falls back to selectedClipId when selectedClipIds is empty', () => {
        mocks.clipSelectionStore.value = {
            selectedClipId: 'c2',
            selectedClipIds: [],
            marqueeSelection: null,
        };

        expect(getSelectedTrackIds()).toEqual(['t2']);
    });

    it('excludes master even when selected', () => {
        mocks.trackStore.value!.selectedTrackId = 'master';
        expect(getSelectedTrackIds()).toEqual([]);
    });
});
