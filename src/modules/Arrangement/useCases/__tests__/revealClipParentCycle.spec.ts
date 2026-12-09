import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { type Clip } from '../../models/Track';
import { clipSelectionStore, defaultClipSelectionState } from '../../stores/clipSelectionStore';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { toggleFolderCollapse } from '../folder/toggleFolderCollapse';
import { revealClip } from '../revealClip';

const MAX_FOLDER_TOGGLES = 10;

// A parent walk that never ends would freeze the test runner itself, so the
// toggle (called once per folder step) turns an unbounded walk into a failure.
vi.mock('../folder/toggleFolderCollapse', () => ({
    toggleFolderCollapse: vi.fn(),
}));

const clip: Clip = {
    id: 'clip-in-cycle',
    trackId: 'folder-a',
    name: 'Take',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    audioBufferId: 'buffer',
    audioOffsetBeats: 0,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '',
    locked: false,
    muted: false,
};

describe('revealClip on tracks whose parents form a cycle', () => {
    beforeEach(() => {
        vi.mocked(toggleFolderCollapse).mockReset();
        vi.mocked(toggleFolderCollapse).mockImplementation(() => {
            if (vi.mocked(toggleFolderCollapse).mock.calls.length > MAX_FOLDER_TOGGLES) {
                throw new Error('expandOwningFolders walked the parent cycle without end');
            }
        });
        clipSelectionStore.set(defaultClipSelectionState);
        timelineViewStore.set({
            scrollX: 0,
            scrollY: 0,
            pixelsPerBeat: 10,
            autoScrollEnabled: true,
            viewportHeight: 100,
        });
    });

    it('returns after visiting each folder of a two-folder cycle once', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'folder-a',
                    kind: 'folder',
                    collapsed: true,
                    parentId: 'folder-b',
                    clips: [clip],
                }),
                TrackDummy.create({ id: 'folder-b', kind: 'folder', collapsed: true, parentId: 'folder-a' }),
            ],
            selectedTrackId: null,
        });

        // The mocked toggle leaves both folders collapsed, so the row is not
        // drawn and the reveal result is not what this case observes: the walk
        // must end after one step instead of looping between the two folders.
        expect(() => revealClip(clip.id)).not.toThrow();

        expect(vi.mocked(toggleFolderCollapse).mock.calls).toEqual([['folder-b']]);
    });

    it('returns for a track that is its own parent', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'folder-a',
                    kind: 'folder',
                    collapsed: true,
                    parentId: 'folder-a',
                    clips: [clip],
                }),
            ],
            selectedTrackId: null,
        });

        expect(() => revealClip(clip.id)).not.toThrow();

        expect(toggleFolderCollapse).not.toHaveBeenCalled();
    });

    it('stops on a track whose parent sits in a cycle it is not part of', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'tail', parentId: 'folder-a', clips: [{ ...clip, trackId: 'tail' }] }),
                TrackDummy.create({ id: 'folder-a', kind: 'folder', collapsed: true, parentId: 'folder-b' }),
                TrackDummy.create({ id: 'folder-b', kind: 'folder', collapsed: true, parentId: 'folder-a' }),
            ],
            selectedTrackId: null,
        });

        expect(() => revealClip(clip.id)).not.toThrow();

        expect(vi.mocked(toggleFolderCollapse).mock.calls).toEqual([['folder-a'], ['folder-b']]);
    });
});
