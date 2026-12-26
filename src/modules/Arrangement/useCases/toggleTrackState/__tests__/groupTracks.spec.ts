import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Track } from '../../../models/Track';
import { groupTracks } from '../groupTracks';

const mocks = vi.hoisted(() => ({
    getTrackState: vi.fn(),
    setTrackState: vi.fn(),
}));

vi.mock('#/modules/Arrangement/repositories/track/getTrackState', () => ({
    getTrackState: mocks.getTrackState,
}));

vi.mock('#/modules/Arrangement/repositories/track/setTrackState', () => ({
    setTrackState: mocks.setTrackState,
}));

function makeTrack(id: string, name: string, kind: Track['kind'] = 'audio', parentId?: string): Track {
    return createTrack({ id, name, kind, parentId });
}

describe('groupTracks', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns null and does not write when there is no track state', () => {
        mocks.getTrackState.mockReturnValue(null);

        expect(groupTracks(['a', 'b'], 'My Group')).toBeNull();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('returns null when no eligible non-master tracks match', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [makeTrack('master', 'Master', 'master')],
            selectedTrackId: 'master',
            ghostClips: [],
        });

        expect(groupTracks(['missing', 'master'], 'My Group')).toBeNull();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('returns null when folderTrackId already exists in tracks', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [makeTrack('f1', 'Existing', 'folder'), makeTrack('a', 'Kick')],
            selectedTrackId: 'a',
            ghostClips: [],
        });

        expect(groupTracks(['a'], 'Dup', 'f1')).toBeNull();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('inserts a folder before the moved block, reparents top-level targets, and preserves non-selected tracks', () => {
        const tracks = [
            makeTrack('t1', 'Kick'),
            makeTrack('t2', 'Bass'),
            makeTrack('t3', 'Snare'),
            makeTrack('master', 'Master', 'master'),
        ];
        mocks.getTrackState.mockReturnValue({ tracks, selectedTrackId: 't1', ghostClips: [] });

        const folderId = groupTracks(['t3', 't1', 't1', 'master'], '   ', 'folder-drums');

        expect(folderId).toBe('folder-drums');
        expect(mocks.setTrackState).toHaveBeenCalledTimes(1);
        const written = mocks.setTrackState.mock.calls[0]![0].tracks as Track[];
        expect(written.map((track) => track.id)).toEqual(['folder-drums', 't1', 't3', 't2', 'master']);
        const folder = written[0]!;
        expect(folder.kind).toBe('folder');
        expect(folder.name).toBe('Group');
        expect(folder.parentId).toBeNull();
        expect(written.find((track) => track.id === 't1')!.parentId).toBe('folder-drums');
        expect(written.find((track) => track.id === 't3')!.parentId).toBe('folder-drums');
        expect(written.find((track) => track.id === 't2')!.parentId).toBeNull();
        expect(written.find((track) => track.id === 'master')!.parentId).toBeNull();
    });

    it('preserves nested subtrees and inherits a shared parentId when all top-level targets share one', () => {
        const tracks = [
            makeTrack('outer', 'Outer', 'folder'),
            makeTrack('sub', 'Sub', 'folder', 'outer'),
            makeTrack('sub-child', 'Hat', 'audio', 'sub'),
            makeTrack('snare', 'Snare', 'audio', 'outer'),
        ];
        mocks.getTrackState.mockReturnValue({ tracks, selectedTrackId: 'sub', ghostClips: [] });

        const folderId = groupTracks(['sub', 'sub-child', 'snare'], 'Drums', 'folder-new');

        expect(folderId).toBe('folder-new');
        const written = mocks.setTrackState.mock.calls[0]![0].tracks as Track[];
        expect(written.map((track) => track.id)).toEqual(['outer', 'folder-new', 'sub', 'sub-child', 'snare']);
        expect(written.find((track) => track.id === 'folder-new')!.parentId).toBe('outer');
        expect(written.find((track) => track.id === 'sub')!.parentId).toBe('folder-new');
        expect(written.find((track) => track.id === 'sub-child')!.parentId).toBe('sub');
        expect(written.find((track) => track.id === 'snare')!.parentId).toBe('folder-new');
    });
});
