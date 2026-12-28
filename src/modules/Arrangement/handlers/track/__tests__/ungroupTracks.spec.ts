import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Track } from '../../../models/Track';
import { handleUngroupTracks } from '../ungroupTracks';

const mocks = vi.hoisted(() => ({
    ungroupTracks: vi.fn(),
    getTrackStoreState: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases/toggleTrackState/ungroupTracks', () => ({
    ungroupTracks: mocks.ungroupTracks,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

function makeTrack(id: string, name: string, kind: Track['kind'] = 'audio', parentId?: string): Track {
    return createTrack({ id, name, kind, parentId });
}

function setTracks(tracks: Track[]) {
    mocks.getTrackStoreState.mockReturnValue({ tracks, selectedTrackId: null, ghostClips: [] });
}

describe('handleUngroupTracks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setTracks([
            { ...makeTrack('t1', 'Kick'), groupId: 'g1' },
            { ...makeTrack('t2', 'Snare'), groupId: 'g1' },
            { ...makeTrack('t3', 'Bass'), groupId: 'g2' },
        ]);
    });

    it('executes legacy ungroupTracks with the provided payload', () => {
        const result = handleUngroupTracks.execute({
            type: 'ungroupTracks',
            payload: { groupId: 'g1' },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.ungroupTracks).toHaveBeenCalledWith('g1');
    });

    it('provides a description', () => {
        const desc = handleUngroupTracks.describe({
            type: 'ungroupTracks',
            payload: { groupId: 'g1' },
        });
        expect(desc.label).toBe('Ungroup tracks');
    });

    it('conflicts when expectedParents or expectedMemberships diverge from live state', () => {
        setTracks([
            makeTrack('f1', 'Drums', 'folder'),
            makeTrack('c1', 'Kick', 'audio', 'f1'),
            makeTrack('c-peer', 'Hat', 'audio', 'f1'),
        ]);
        const folderAction = {
            type: 'ungroupTracks' as const,
            payload: { groupId: 'f1', expectedParents: [{ trackId: 'c1', parentId: 'f1' }] },
        };

        expect(handleUngroupTracks.canReapplyAfterDivergence?.(folderAction)).toBe(true);
        expect(handleUngroupTracks.validate?.(folderAction, { actions: [folderAction], actionIndex: 0 })).toBe(false);
        expect(handleUngroupTracks.isNoop?.(folderAction)).toBe(false);
        expect(handleUngroupTracks.execute(folderAction)).toEqual({ status: 'conflict' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();

        setTracks([
            { ...makeTrack('t1', 'Kick'), groupId: 'g1' },
            { ...makeTrack('t-peer', 'Clap'), groupId: 'g1' },
        ]);
        const legacyAction = {
            type: 'ungroupTracks' as const,
            payload: { groupId: 'g1', expectedMemberships: [{ trackId: 't1', groupId: 'g1' }] },
        };

        expect(handleUngroupTracks.validate?.(legacyAction, { actions: [legacyAction], actionIndex: 0 })).toBe(false);
        expect(handleUngroupTracks.execute(legacyAction)).toEqual({ status: 'conflict' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();

        const duplicateEntries = {
            type: 'ungroupTracks' as const,
            payload: {
                groupId: 'g1',
                expectedMemberships: [
                    { trackId: 't1', groupId: 'g1' },
                    { trackId: 't1', groupId: 'g1' },
                ],
            },
        };
        expect(handleUngroupTracks.validate?.(duplicateEntries, { actions: [duplicateEntries], actionIndex: 0 })).toBe(
            false
        );
        expect(handleUngroupTracks.execute(duplicateEntries)).toEqual({ status: 'conflict' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();

        setTracks([
            { ...makeTrack('t1', 'Kick'), groupId: 'g1' },
            { ...makeTrack('t2', 'Snare'), groupId: 'g2' },
        ]);
        const foreignGroupEntry = {
            type: 'ungroupTracks' as const,
            payload: {
                groupId: 'g1',
                expectedMemberships: [{ trackId: 't2', groupId: 'g2' }],
            },
        };
        expect(
            handleUngroupTracks.validate?.(foreignGroupEntry, { actions: [foreignGroupEntry], actionIndex: 0 })
        ).toBe(false);
        expect(handleUngroupTracks.execute(foreignGroupEntry)).toEqual({ status: 'conflict' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();

        setTracks([makeTrack('f1', 'Drums', 'folder'), makeTrack('c1', 'Kick', 'audio', 'f1')]);
        const folderWithoutExpectedParents = {
            type: 'ungroupTracks' as const,
            payload: { groupId: 'f1', expectedMemberships: [] },
        };
        expect(handleUngroupTracks.canReapplyAfterDivergence?.(folderWithoutExpectedParents)).toBe(false);
        expect(
            handleUngroupTracks.validate?.(folderWithoutExpectedParents, {
                actions: [folderWithoutExpectedParents],
                actionIndex: 0,
            })
        ).toBe(false);
        expect(handleUngroupTracks.isNoop?.(folderWithoutExpectedParents)).toBe(false);
        expect(handleUngroupTracks.execute(folderWithoutExpectedParents)).toEqual({ status: 'conflict' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleUngroupTracks.undoable).toBe(true);
    });

    it('captures legacy groupId memberships as the inverse replacement', () => {
        const description = handleUngroupTracks.describe({
            type: 'ungroupTracks',
            payload: { groupId: 'g1' },
        });

        expect(description.inverseAction).toEqual({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [
                    { trackId: 't1', groupId: null },
                    { trackId: 't2', groupId: null },
                ],
                replacement: [
                    { trackId: 't1', groupId: 'g1' },
                    { trackId: 't2', groupId: 'g1' },
                ],
            },
        });
        expect(description.redoAction).toEqual({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [
                    { trackId: 't1', groupId: 'g1' },
                    { trackId: 't2', groupId: 'g1' },
                ],
                replacement: [
                    { trackId: 't1', groupId: null },
                    { trackId: 't2', groupId: null },
                ],
            },
        });
    });

    it('describes and executes dissolving a plain folder', () => {
        setTracks([
            makeTrack('f1', 'Drums', 'folder'),
            makeTrack('c1', 'Kick', 'audio', 'f1'),
            makeTrack('c2', 'Snare', 'audio', 'f1'),
        ]);
        mocks.ungroupTracks.mockReturnValue(true);

        const desc = handleUngroupTracks.describe({ type: 'ungroupTracks', payload: { groupId: 'f1' } });
        expect(desc.inverseAction).toMatchObject({
            type: 'restoreTrackGroupMemberships',
            payload: {
                restoreFolder: expect.objectContaining({ id: 'f1', name: 'Drums', index: 0 }),
                expectedParents: [
                    { trackId: 'c1', parentId: null },
                    { trackId: 'c2', parentId: null },
                ],
                replacementParents: [
                    { trackId: 'c1', parentId: 'f1' },
                    { trackId: 'c2', parentId: 'f1' },
                ],
            },
        });
        expect(desc.redoAction).toMatchObject({
            type: 'restoreTrackGroupMemberships',
            payload: {
                removeFolderId: 'f1',
                expectedParents: [
                    { trackId: 'c1', parentId: 'f1' },
                    { trackId: 'c2', parentId: 'f1' },
                ],
                replacementParents: [
                    { trackId: 'c1', parentId: null },
                    { trackId: 'c2', parentId: null },
                ],
            },
        });
        expect(handleUngroupTracks.execute({ type: 'ungroupTracks', payload: { groupId: 'f1' } })).toEqual({
            status: 'written',
        });
    });

    it('treats folders with devices or clips as no-op and returns no-write', () => {
        setTracks([
            {
                ...makeTrack('f-dev', 'FX', 'folder'),
                devices: [{ id: 'd1', name: 'Comp', type: 'builtin-compressor', bypassed: false, parameterValues: {} }],
            },
        ]);
        mocks.ungroupTracks.mockReturnValue(false);

        expect(handleUngroupTracks.isNoop?.({ type: 'ungroupTracks', payload: { groupId: 'f-dev' } })).toBe(true);
        expect(handleUngroupTracks.describe({ type: 'ungroupTracks', payload: { groupId: 'f-dev' } })).toEqual({
            label: 'Ungroup tracks',
            inverseAction: null,
        });
        expect(handleUngroupTracks.execute({ type: 'ungroupTracks', payload: { groupId: 'f-dev' } })).toEqual({
            status: 'no-write',
        });
    });

    it('emits no inverse when no track carries the group id', () => {
        expect(
            handleUngroupTracks.describe({
                type: 'ungroupTracks',
                payload: { groupId: 'missing' },
            })
        ).toEqual({ label: 'Ungroup tracks', inverseAction: null });
    });

    it('returns no-write when no track carries the group id', () => {
        expect(
            handleUngroupTracks.execute({
                type: 'ungroupTracks',
                payload: { groupId: 'missing' },
            })
        ).toEqual({ status: 'no-write' });
        expect(mocks.ungroupTracks).not.toHaveBeenCalled();
    });

    it('reports a no-op when no track carries the group id', () => {
        expect(
            handleUngroupTracks.isNoop?.({
                type: 'ungroupTracks',
                payload: { groupId: 'missing' },
            })
        ).toBe(true);
    });

    it('is not a no-op when a track carries the group id', () => {
        expect(
            handleUngroupTracks.isNoop?.({
                type: 'ungroupTracks',
                payload: { groupId: 'g1' },
            })
        ).toBe(false);
    });
});
