import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Track } from '../../../models/Track';
import { ungroupTracks } from '../ungroupTracks';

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

describe('ungroupTracks', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns false when there is no track state', () => {
        mocks.getTrackState.mockReturnValue(null);
        expect(ungroupTracks('f1')).toBe(false);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('dissolves a plain folder, reparents children to folder.parentId, clears matching groupId, and selects first child', () => {
        const tracks: Track[] = [
            makeTrack('outer', 'Outer', 'folder'),
            makeTrack('f1', 'Drums', 'folder', 'outer'),
            { ...makeTrack('c1', 'Kick', 'audio', 'f1'), groupId: 'f1' },
            { ...makeTrack('c2', 'Snare', 'audio', 'f1'), groupId: 'other' },
        ];
        mocks.getTrackState.mockReturnValue({ tracks, selectedTrackId: 'f1', ghostClips: [] });

        expect(ungroupTracks('f1')).toBe(true);
        const written = mocks.setTrackState.mock.calls[0]![0] as { tracks: Track[]; selectedTrackId: string | null };
        expect(written.tracks.map((t) => t.id)).toEqual(['outer', 'c1', 'c2']);
        expect(written.tracks.find((t) => t.id === 'c1')).toMatchObject({ parentId: 'outer', groupId: null });
        expect(written.tracks.find((t) => t.id === 'c2')).toMatchObject({ parentId: 'outer', groupId: 'other' });
        expect(written.selectedTrackId).toBe('c1');
    });

    it('sets selectedTrackId to null when dissolving an empty selected folder', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [makeTrack('f1', 'Empty', 'folder')],
            selectedTrackId: 'f1',
            ghostClips: [],
        });

        expect(ungroupTracks('f1')).toBe(true);
        expect(mocks.setTrackState.mock.calls[0]![0]).toMatchObject({ tracks: [], selectedTrackId: null });
    });

    it('refuses dissolving a folder that holds devices or clips', () => {
        const withDevice: Track = {
            ...makeTrack('f1', 'FX', 'folder'),
            devices: [{ id: 'd1', name: 'Comp', type: 'builtin-compressor', bypassed: false, parameterValues: {} }],
        };
        mocks.getTrackState.mockReturnValue({ tracks: [withDevice], selectedTrackId: 'f1', ghostClips: [] });
        expect(ungroupTracks('f1')).toBe(false);

        const withClip: Track = {
            ...makeTrack('f1', 'Clips', 'folder'),
            clips: [{ id: 'c1' } as Track['clips'][number]],
        };
        mocks.getTrackState.mockReturnValue({ tracks: [withClip], selectedTrackId: 'f1', ghostClips: [] });
        expect(ungroupTracks('f1')).toBe(false);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('refuses dissolving a folder with incoming outputId or send routing', () => {
        const routedOut: Track = { ...makeTrack('t1', 'Kick'), outputId: 'f1' };
        mocks.getTrackState.mockReturnValue({
            tracks: [makeTrack('f1', 'Drums', 'folder'), routedOut],
            selectedTrackId: 'f1',
            ghostClips: [],
        });
        expect(ungroupTracks('f1')).toBe(false);

        const routedSend: Track = {
            ...makeTrack('t2', 'Snare'),
            sends: [{ id: 's1', busId: 'f1', gain: 0.5, preFader: false, muted: false }],
        };
        mocks.getTrackState.mockReturnValue({
            tracks: [makeTrack('f1', 'Drums', 'folder'), routedSend],
            selectedTrackId: 'f1',
            ghostClips: [],
        });
        expect(ungroupTracks('f1')).toBe(false);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('supports legacy groupId-only ungroup and returns false when nothing matches', () => {
        mocks.getTrackState.mockReturnValue({
            tracks: [{ ...makeTrack('t1', 'Kick'), groupId: 'g1' }],
            selectedTrackId: 't1',
            ghostClips: [],
        });

        expect(ungroupTracks('missing')).toBe(false);
        expect(mocks.setTrackState).not.toHaveBeenCalled();

        expect(ungroupTracks('g1')).toBe(true);
        const written = mocks.setTrackState.mock.calls[0]![0] as { tracks: Track[] };
        expect(written.tracks[0]!.groupId).toBeNull();
    });
});
