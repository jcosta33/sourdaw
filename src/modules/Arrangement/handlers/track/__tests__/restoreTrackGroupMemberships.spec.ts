import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Track } from '../../../models/Track';
import { handleRestoreTrackGroupMemberships } from '../restoreTrackGroupMemberships';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setTrackStoreState: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/setTrackStoreState', () => ({
    setTrackStoreState: mocks.setTrackStoreState,
}));

type StoreTrack = Track;

let liveTracks: StoreTrack[] = [];
let liveSelectedTrackId: string | null = null;

function makeTrack(id: string, name: string, kind: Track['kind'] = 'audio', parentId?: string): Track {
    return createTrack({ id, name, kind, parentId });
}

function setTracks(tracks: StoreTrack[], selectedTrackId: string | null = null) {
    liveTracks = tracks;
    liveSelectedTrackId = selectedTrackId;
    mocks.getTrackStoreState.mockReturnValue({
        tracks: liveTracks,
        selectedTrackId: liveSelectedTrackId,
        ghostClips: [],
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.setTrackStoreState.mockImplementation((state: { tracks: StoreTrack[]; selectedTrackId: string | null }) => {
        liveTracks = state.tracks;
        liveSelectedTrackId = state.selectedTrackId;
        mocks.getTrackStoreState.mockReturnValue({
            tracks: liveTracks,
            selectedTrackId: liveSelectedTrackId,
            ghostClips: [],
        });
    });
    setTracks([
        { ...makeTrack('t1', 'Kick'), groupId: 'g1' },
        { ...makeTrack('t2', 'Snare'), groupId: 'g1' },
        { ...makeTrack('t3', 'Bass'), groupId: null },
    ]);
});

describe('handleRestoreTrackGroupMemberships — execute (legacy)', () => {
    it('writes the replacement memberships when every expected value still holds', () => {
        const result = handleRestoreTrackGroupMemberships.execute({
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

        expect(result).toEqual({ status: 'written' });
        expect(mocks.getTrackStoreState()?.tracks.map((t: Track) => [t.id, t.groupId])).toEqual([
            ['t1', null],
            ['t2', null],
            ['t3', null],
        ]);
    });

    it('conflicts rather than overwriting when one track live groupId changed since capture', () => {
        setTracks([
            { ...makeTrack('t1', 'Kick'), groupId: 'g1' },
            { ...makeTrack('t2', 'Snare'), groupId: 'g2' },
            { ...makeTrack('t3', 'Bass'), groupId: null },
        ]);

        const result = handleRestoreTrackGroupMemberships.execute({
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

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when an expected track no longer exists', () => {
        setTracks([{ ...makeTrack('t1', 'Kick'), groupId: 'g1' }]);

        const result = handleRestoreTrackGroupMemberships.execute({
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

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when the track store is unavailable', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [{ trackId: 't1', groupId: 'g1' }],
                replacement: [{ trackId: 't1', groupId: null }],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
    });
});

describe('handleRestoreTrackGroupMemberships — execute (folder groups)', () => {
    it('conflicts when a collaborator added a child to a folder scheduled for removal', () => {
        setTracks([
            makeTrack('f1', 'Drums', 'folder'),
            makeTrack('t1', 'Kick', 'audio', 'f1'),
            makeTrack('collab-child', 'Hat', 'audio', 'f1'),
        ]);

        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                removeFolderId: 'f1',
                expectedParents: [{ trackId: 't1', parentId: 'f1' }],
                replacementParents: [{ trackId: 't1', parentId: null }],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('reorders only the named subset while preserving collaborator-added tracks in place', () => {
        setTracks(
            [
                makeTrack('f1', 'Drums', 'folder'),
                makeTrack('t1', 'Kick', 'audio', 'f1'),
                makeTrack('collab', 'Vocal'),
                makeTrack('t3', 'Snare', 'audio', 'f1'),
                makeTrack('t2', 'Bass'),
            ],
            'f1'
        );

        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                removeFolderId: 'f1',
                expectedParents: [
                    { trackId: 't1', parentId: 'f1' },
                    { trackId: 't3', parentId: 'f1' },
                ],
                replacementParents: [
                    { trackId: 't1', parentId: null },
                    { trackId: 't3', parentId: null },
                ],
                expectedTrackOrder: ['f1', 't1', 't3', 't2'],
                replacementTrackOrder: ['t1', 't2', 't3'],
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(liveTracks.map((track) => track.id)).toEqual(['t1', 'collab', 't2', 't3']);
        expect(liveSelectedTrackId).toBe('t1');
    });

    it('conflicts when restoring a folder whose id already exists', () => {
        setTracks([makeTrack('f1', 'Existing', 'folder')]);
        const snapshot = {
            id: 'f1',
            name: 'Drums',
            color: '#fff',
            parentId: null,
            collapsed: false,
            hidden: false,
            disabled: false,
            height: 80,
            outputId: 'master',
            notes: '',
            initialAlternativeId: 'alt-1',
            index: 0,
        };
        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                restoreFolder: snapshot,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when restoring a folder whose parent is missing', () => {
        const snapshot = {
            id: 'f1',
            name: 'Drums',
            color: '#fff',
            parentId: 'missing-parent',
            collapsed: false,
            hidden: false,
            disabled: false,
            height: 80,
            outputId: 'master',
            notes: '',
            initialAlternativeId: 'alt-1',
            index: 0,
        };
        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                restoreFolder: snapshot,
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when expectedTrackOrder no longer matches live relative order', () => {
        setTracks([makeTrack('t2', 'Bass'), makeTrack('t1', 'Kick'), makeTrack('t3', 'Snare')]);

        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                expectedTrackOrder: ['t1', 't2', 't3'],
                replacementTrackOrder: ['t3', 't2', 't1'],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when replacementParents references a parent that will not exist after restore', () => {
        setTracks([makeTrack('t1', 'Kick')]);

        const result = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                expectedParents: [{ trackId: 't1', parentId: null }],
                replacementParents: [{ trackId: 't1', parentId: 'deleted-outer' }],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when removing a folder that holds a device or clip', () => {
        const folderWithDevice: Track = {
            ...makeTrack('f-dev', 'FX', 'folder'),
            devices: [{ id: 'd1', name: 'Comp', type: 'builtin-compressor', bypassed: false, parameterValues: {} }],
        };
        setTracks([folderWithDevice, makeTrack('t1', 'Kick', 'audio', 'f-dev')]);

        const resultDevice = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                removeFolderId: 'f-dev',
                expectedParents: [{ trackId: 't1', parentId: 'f-dev' }],
                replacementParents: [{ trackId: 't1', parentId: null }],
            },
        });
        expect(resultDevice).toEqual({ status: 'conflict' });

        const folderWithClip: Track = {
            ...makeTrack('f-clip', 'Clips', 'folder'),
            clips: [{ id: 'c1' } as Track['clips'][number]],
        };
        setTracks([folderWithClip, makeTrack('t1', 'Kick', 'audio', 'f-clip')]);

        const resultClip = handleRestoreTrackGroupMemberships.execute({
            type: 'restoreTrackGroupMemberships',
            payload: {
                expected: [],
                replacement: [],
                removeFolderId: 'f-clip',
                expectedParents: [{ trackId: 't1', parentId: 'f-clip' }],
                replacementParents: [{ trackId: 't1', parentId: null }],
            },
        });
        expect(resultClip).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('conflicts when removing a folder with incoming outputId or send routing', () => {
        const routedOutput: Track = { ...makeTrack('t1', 'Kick'), outputId: 'f1' };
        setTracks([makeTrack('f1', 'Drums', 'folder'), routedOutput]);

        expect(
            handleRestoreTrackGroupMemberships.execute({
                type: 'restoreTrackGroupMemberships',
                payload: { expected: [], replacement: [], removeFolderId: 'f1' },
            })
        ).toEqual({ status: 'conflict' });

        const routedSend: Track = {
            ...makeTrack('t2', 'Snare'),
            sends: [{ busId: 'f1', level: 0.5, preFader: false }],
        };
        setTracks([makeTrack('f1', 'Drums', 'folder'), routedSend]);

        expect(
            handleRestoreTrackGroupMemberships.execute({
                type: 'restoreTrackGroupMemberships',
                payload: { expected: [], replacement: [], removeFolderId: 'f1' },
            })
        ).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('rejects unguarded replacement, replacementParents, replacementTrackOrder, and empty precondition payloads', () => {
        const unguardedReplacement = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: { expected: [], replacement: [{ trackId: 't1', groupId: 'g1' }] },
        };
        const unguardedParents = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                replacementParents: [{ trackId: 't1', parentId: null }],
            },
        };
        const unguardedOrder = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                replacementTrackOrder: ['t1', 't2'],
            },
        };
        const emptyParents = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: { expected: [], replacement: [], expectedParents: [] },
        };
        const emptyOrder = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: { expected: [], replacement: [], expectedTrackOrder: [] },
        };

        const emptyOrderWithReplacement = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                expectedTrackOrder: [],
                replacementTrackOrder: ['t2', 't1'],
            },
        };
        const foreignOrderReplacement = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                expectedTrackOrder: ['t1', 't2'],
                replacementTrackOrder: ['t3', 't1', 't2'],
            },
        };

        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(unguardedReplacement)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(unguardedReplacement)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(unguardedParents)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(unguardedParents)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(unguardedOrder)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.isNoop?.(unguardedOrder)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(unguardedOrder)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(emptyParents)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.isNoop?.(emptyParents)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(emptyParents)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(emptyOrder)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.isNoop?.(emptyOrder)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(emptyOrder)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(emptyOrderWithReplacement)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.isNoop?.(emptyOrderWithReplacement)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(emptyOrderWithReplacement)).toEqual({ status: 'conflict' });
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(foreignOrderReplacement)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.isNoop?.(foreignOrderReplacement)).toBe(false);
        expect(handleRestoreTrackGroupMemberships.execute(foreignOrderReplacement)).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('certifies divergence reapplication for guarded groupTracks and empty-folder ungroupTracks shapes', () => {
        const folderSnapshot = {
            id: 'f1',
            name: 'Drums',
            color: '#fff',
            parentId: null,
            collapsed: false,
            hidden: false,
            disabled: false,
            height: 80,
            outputId: 'master',
            notes: '',
            initialAlternativeId: 'alt-1',
            index: 0,
        };
        const groupRedo = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                restoreFolder: folderSnapshot,
                expectedParents: [{ trackId: 't1', parentId: null }],
                replacementParents: [{ trackId: 't1', parentId: 'f1' }],
                expectedTrackOrder: ['t1', 't2'],
                replacementTrackOrder: ['f1', 't1', 't2'],
            },
        };
        const emptyFolderUngroupUndo = {
            type: 'restoreTrackGroupMemberships' as const,
            payload: {
                expected: [],
                replacement: [],
                restoreFolder: folderSnapshot,
                expectedParents: [],
                replacementParents: [],
            },
        };

        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(groupRedo)).toBe(true);
        expect(handleRestoreTrackGroupMemberships.canReapplyAfterDivergence?.(emptyFolderUngroupUndo)).toBe(true);
    });
});

describe('handleRestoreTrackGroupMemberships — isNoop', () => {
    it('returns true when both expected and replacement match live state', () => {
        expect(
            handleRestoreTrackGroupMemberships.isNoop!({
                type: 'restoreTrackGroupMemberships',
                payload: {
                    expected: [{ trackId: 't1', groupId: 'g1' }],
                    replacement: [{ trackId: 't1', groupId: 'g1' }],
                },
            })
        ).toBe(true);
    });

    it('returns false when live state diverged from expected even if it matches replacement', () => {
        expect(
            handleRestoreTrackGroupMemberships.isNoop!({
                type: 'restoreTrackGroupMemberships',
                payload: {
                    expected: [{ trackId: 't1', groupId: null }],
                    replacement: [{ trackId: 't1', groupId: 'g1' }],
                },
            })
        ).toBe(false);
    });

    it('returns false when the replacement differs from live state', () => {
        expect(
            handleRestoreTrackGroupMemberships.isNoop!({
                type: 'restoreTrackGroupMemberships',
                payload: {
                    expected: [{ trackId: 't1', groupId: 'g1' }],
                    replacement: [{ trackId: 't1', groupId: null }],
                },
            })
        ).toBe(false);
    });

    it('returns false when removeFolderId is still present', () => {
        setTracks([makeTrack('f1', 'Drums', 'folder')]);
        expect(
            handleRestoreTrackGroupMemberships.isNoop!({
                type: 'restoreTrackGroupMemberships',
                payload: { expected: [], replacement: [], removeFolderId: 'f1' },
            })
        ).toBe(false);
    });
});

describe('handleRestoreTrackGroupMemberships — describe', () => {
    it('returns a label with a null inverse', () => {
        const result = handleRestoreTrackGroupMemberships.describe({
            type: 'restoreTrackGroupMemberships',
            payload: { expected: [], replacement: [] },
        });
        expect(result.label).toBe('Restore track group memberships');
        expect(result.inverseAction).toBeNull();
    });

    it('is not undoable', () => {
        expect(handleRestoreTrackGroupMemberships.undoable).toBe(false);
    });
});
