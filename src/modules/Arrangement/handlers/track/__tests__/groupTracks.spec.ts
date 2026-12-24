import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Track } from '../../../models/Track';
import { handleGroupTracks } from '../groupTracks';

const mocks = vi.hoisted(() => ({
    groupTracks: vi.fn(),
    getTrackStoreState: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases/toggleTrackState/groupTracks', () => ({
    groupTracks: mocks.groupTracks,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

function makeTrack(id: string, name: string, kind: Track['kind'] = 'audio', parentId?: string): Track {
    return createTrack({ id, name, kind, parentId });
}

function setTracks(tracks: Track[] | null) {
    mocks.getTrackStoreState.mockReturnValue(tracks ? { tracks, selectedTrackId: null, ghostClips: [] } : null);
}

describe('handleGroupTracks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setTracks([makeTrack('t1', 'Kick'), makeTrack('t2', 'Snare'), makeTrack('master', 'Master', 'master')]);
    });

    it('executes groupTracks with the provided payload and pinned identity', () => {
        mocks.groupTracks.mockReturnValue('folder-1');
        const action = {
            type: 'groupTracks' as const,
            payload: { trackIds: ['t1', 't2'], name: 'Guitars' },
        };
        const desc = handleGroupTracks.describe(action);

        mocks.groupTracks.mockImplementation(() => {
            setTracks([
                makeTrack('folder-1', 'Guitars', 'folder'),
                makeTrack('t1', 'Kick', 'audio', 'folder-1'),
                makeTrack('t2', 'Snare', 'audio', 'folder-1'),
                makeTrack('master', 'Master', 'master'),
            ]);
            return 'folder-1';
        });

        const result = handleGroupTracks.execute(action);

        expect(result).toEqual({ status: 'written' });
        expect(mocks.groupTracks).toHaveBeenCalledWith(
            ['t1', 't2'],
            'Guitars',
            undefined,
            expect.objectContaining({
                color: expect.any(String),
                initialAlternativeId: expect.any(String),
            })
        );
        expect(desc.inverseAction).toMatchObject({
            type: 'restoreTrackGroupMemberships',
            payload: {
                removeFolderId: 'folder-1',
                expectedParents: [
                    { trackId: 't1', parentId: 'folder-1' },
                    { trackId: 't2', parentId: 'folder-1' },
                ],
                replacementParents: [
                    { trackId: 't1', parentId: null },
                    { trackId: 't2', parentId: null },
                ],
                expectedTrackOrder: ['folder-1', 't1', 't2', 'master'],
                replacementTrackOrder: ['t1', 't2', 'master'],
            },
        });
        expect(desc.redoAction).toMatchObject({
            type: 'restoreTrackGroupMemberships',
            payload: {
                restoreFolder: expect.objectContaining({
                    id: 'folder-1',
                    name: 'Guitars',
                    index: 0,
                }),
                expectedParents: [
                    { trackId: 't1', parentId: null },
                    { trackId: 't2', parentId: null },
                ],
                replacementParents: [
                    { trackId: 't1', parentId: 'folder-1' },
                    { trackId: 't2', parentId: 'folder-1' },
                ],
                expectedTrackOrder: ['t1', 't2', 'master'],
                replacementTrackOrder: ['folder-1', 't1', 't2', 'master'],
            },
        });
    });

    it('returns no-write when groupTracks returns null', () => {
        mocks.groupTracks.mockReturnValue(null);
        const result = handleGroupTracks.execute({
            type: 'groupTracks',
            payload: { trackIds: ['t1'], name: 'Empty' },
        });
        expect(result).toEqual({ status: 'no-write' });
    });

    it('provides a description reflecting the group name', () => {
        const desc = handleGroupTracks.describe({
            type: 'groupTracks',
            payload: { trackIds: ['t1', 't2'], name: 'Guitars' },
        });
        expect(desc.label).toBe('Group tracks: "Guitars"');
    });

    it('conflicts when expectedParents diverges from live parent membership', () => {
        setTracks([makeTrack('f-peer', 'Peer', 'folder'), makeTrack('t1', 'Kick', 'audio', 'f-peer')]);
        const action = {
            type: 'groupTracks' as const,
            payload: {
                trackIds: ['t1'],
                name: 'Drums',
                folderTrackId: 'folder-new',
                expectedParents: [{ trackId: 't1', parentId: null }],
            },
        };

        expect(handleGroupTracks.canReapplyAfterDivergence?.(action)).toBe(true);
        expect(handleGroupTracks.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleGroupTracks.isNoop?.(action)).toBe(false);
        expect(handleGroupTracks.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.groupTracks).not.toHaveBeenCalled();
    });

    it('rejects empty, partial, duplicate, and foreign expectedParents entries', () => {
        setTracks([makeTrack('t1', 'Kick'), makeTrack('t2', 'Snare'), makeTrack('t3', 'Bass')]);
        const cases = [
            { label: 'empty', expectedParents: [] },
            { label: 'partial', expectedParents: [{ trackId: 't1', parentId: null }] },
            {
                label: 'duplicate',
                expectedParents: [
                    { trackId: 't1', parentId: null },
                    { trackId: 't1', parentId: null },
                ],
            },
            {
                label: 'foreign',
                expectedParents: [
                    { trackId: 't1', parentId: null },
                    { trackId: 't3', parentId: null },
                ],
            },
        ];

        for (const testCase of cases) {
            const action = {
                type: 'groupTracks' as const,
                payload: {
                    trackIds: ['t1', 't2'],
                    name: 'Drums',
                    folderTrackId: 'folder-new',
                    expectedParents: testCase.expectedParents,
                },
            };
            expect(handleGroupTracks.validate?.(action, { actions: [action], actionIndex: 0 }), testCase.label).toBe(
                false
            );
            expect(handleGroupTracks.isNoop?.(action), testCase.label).toBe(false);
            expect(handleGroupTracks.execute(action), testCase.label).toEqual({ status: 'conflict' });
        }
        expect(
            handleGroupTracks.canReapplyAfterDivergence?.({
                type: 'groupTracks',
                payload: { trackIds: ['t1'], name: 'Drums', expectedParents: [] },
            })
        ).toBe(false);
        expect(mocks.groupTracks).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleGroupTracks.undoable).toBe(true);
    });

    it('emits no inverse when none of the named eligible tracks exist', () => {
        expect(
            handleGroupTracks.describe({
                type: 'groupTracks',
                payload: { trackIds: ['missing', 'master'], name: 'Guitars' },
            })
        ).toEqual({ label: 'Group tracks: "Guitars"', inverseAction: null });
    });

    it('reports a no-op when no eligible non-master track exists', () => {
        expect(
            handleGroupTracks.isNoop?.({
                type: 'groupTracks',
                payload: { trackIds: ['missing', 'master'], name: 'Guitars' },
            })
        ).toBe(true);
    });

    it('is not a no-op when an eligible track exists', () => {
        expect(
            handleGroupTracks.isNoop?.({
                type: 'groupTracks',
                payload: { trackIds: ['t1'], name: 'Guitars' },
            })
        ).toBe(false);
    });
});
