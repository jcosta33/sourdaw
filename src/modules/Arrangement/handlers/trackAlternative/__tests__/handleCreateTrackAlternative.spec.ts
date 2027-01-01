import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleCreateTrackAlternative } from '../handleCreateTrackAlternative';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setTrackStoreState: vi.fn(),
    resolveEligibleClipWriteTarget: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/setTrackStoreState', () => ({
    setTrackStoreState: mocks.setTrackStoreState,
}));

vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

describe('handleCreateTrackAlternative', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Setup a basic state with one track and one alternative
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                },
            ],
        });
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'eligible', trackId: 't1' });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('validate refuses an alternative id already held by a device', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                    devices: [{ id: 'device-1', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
                },
            ],
        });
        const action = {
            type: 'createTrackAlternative' as const,
            payload: {
                trackId: 't1',
                name: 'New Alt',
                duplicateActive: false,
                alternativeId: 'device-1',
            },
        };

        expect(handleCreateTrackAlternative.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
    });

    it('refuses execute when the alternative id collides with a device id and writes nothing', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                    devices: [{ id: 'device-1', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
                },
            ],
        });

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: {
                trackId: 't1',
                name: 'New Alt',
                duplicateActive: false,
                alternativeId: 'device-1',
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('creates an alternative with an explicitly unused id', () => {
        const action = {
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'New Alt', duplicateActive: false, alternativeId: 'alt-unused' },
        } as const;

        expect(handleCreateTrackAlternative.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        const result = handleCreateTrackAlternative.execute(action);
        expect(result).toEqual({ status: 'written' });
        const newState = mocks.setTrackStoreState.mock.calls[0]?.[0];
        expect(newState.tracks[0].activeAlternativeId).toBe('alt-unused');
    });

    it('refuses a minted clip id that collides with a device id and writes nothing', () => {
        const uuid = '00000000-0000-4000-8000-000000000000';
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                    devices: [
                        {
                            id: `clip-${uuid}`,
                            name: 'EQ',
                            type: 'builtin-eq',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
        });
        const randomUuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: {
                trackId: 't1',
                name: 'New Alt',
                duplicateActive: true,
                alternativeId: 'alt-unused',
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(randomUuid).toHaveBeenCalledTimes(1);
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('refuses a minted clip id that repeats the new alternative id', () => {
        const uuid = '00000000-0000-4000-8000-000000000000';
        const duplicateId = `clip-${uuid}`;
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                },
            ],
        });
        vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: {
                trackId: 't1',
                name: 'New Alt',
                duplicateActive: true,
                alternativeId: duplicateId,
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('creates a new empty alternative and switches to it', () => {
        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'New Alt', duplicateActive: false },
        });

        expect(mocks.setTrackStoreState).toHaveBeenCalledTimes(1);
        const firstCall = mocks.setTrackStoreState.mock.calls[0];
        if (!firstCall) {
            throw new Error('expected setTrackStoreState to be called');
        }
        const newState = firstCall[0];
        const track = newState.tracks[0];

        expect(track.alternatives).toHaveLength(2);
        expect(track.alternatives[1].name).toBe('New Alt');
        expect(track.alternatives[1].clips).toHaveLength(0);
        expect(track.activeAlternativeId).toBe(track.alternatives[1].id);

        // Verify current clips were saved to previous alternative
        expect(track.alternatives[0].clips).toEqual([{ id: 'clip1' }]);
        expect(result).toEqual({ status: 'written' });
    });

    it('passes sibling tracks through untouched when creating on the target track', async () => {
        const sibling = {
            id: 'sibling',
            activeAlternativeId: 'sib-alt',
            clips: [{ id: 'sib-clip' }],
            alternatives: [{ id: 'sib-alt', name: 'Sib', clips: [] }],
        };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [{ id: 'clip1' }],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                },
                sibling,
            ],
        });

        await handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'New Alt', duplicateActive: false },
        });

        const firstCall = mocks.setTrackStoreState.mock.calls[0];
        if (!firstCall) {
            throw new Error('expected setTrackStoreState to have been called');
        }
        // The sibling is the same object reference — untouched by the map.
        expect(firstCall[0].tracks[1]).toBe(sibling);
    });

    it('rejects an ineligible track before allocating ids or publishing', () => {
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'ineligible' });
        const randomUuid = vi.spyOn(crypto, 'randomUUID');

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'Blocked', duplicateActive: true },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(randomUuid).not.toHaveBeenCalled();
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('returns no-write when the resolved track is absent from the current snapshot', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'Missing', duplicateActive: false },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('rejects a non-string name before allocating, cloning, or publishing', () => {
        const cloneProbe = vi.fn(() => 'clip1');
        const clip = {};
        Object.defineProperty(clip, 'id', { enumerable: true, get: cloneProbe });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [clip],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                },
            ],
        });
        const action = {
            type: 'createTrackAlternative' as const,
            payload: { trackId: 't1', name: 'Invalid', duplicateActive: true },
        };
        Object.defineProperty(action.payload, 'name', { value: 42 });
        const randomUuid = vi.spyOn(crypto, 'randomUUID');

        const result = handleCreateTrackAlternative.execute(action);

        expect(result).toEqual({ status: 'no-write' });
        expect(randomUuid).not.toHaveBeenCalled();
        expect(cloneProbe).not.toHaveBeenCalled();
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('rejects a non-boolean duplicate flag before allocating, cloning, or publishing', () => {
        const cloneProbe = vi.fn(() => 'clip1');
        const clip = {};
        Object.defineProperty(clip, 'id', { enumerable: true, get: cloneProbe });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [clip],
                    alternatives: [{ id: 'alt1', name: 'Alt 1', clips: [] }],
                },
            ],
        });
        const action = {
            type: 'createTrackAlternative' as const,
            payload: { trackId: 't1', name: 'Invalid', duplicateActive: true },
        };
        Object.defineProperty(action.payload, 'duplicateActive', { value: 'yes' });
        const randomUuid = vi.spyOn(crypto, 'randomUUID');

        const result = handleCreateTrackAlternative.execute(action);

        expect(result).toEqual({ status: 'no-write' });
        expect(randomUuid).not.toHaveBeenCalled();
        expect(cloneProbe).not.toHaveBeenCalled();
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('creates a new duplicated alternative and switches to it', () => {
        void handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'Dupe', duplicateActive: true },
        });

        const firstCall = mocks.setTrackStoreState.mock.calls[0];
        if (!firstCall) {
            throw new Error('expected setTrackStoreState to be called');
        }
        const newState = firstCall[0];
        const track = newState.tracks[0];

        expect(track.alternatives).toHaveLength(2);
        expect(track.alternatives[1].clips).toHaveLength(1);
        expect(track.alternatives[1].clips[0].id).toMatch(/^clip-/);
        expect(track.activeAlternativeId).toBe(track.alternatives[1].id);
    });

    it('is undoable', () => {
        expect(handleCreateTrackAlternative.undoable).toBe(true);
    });

    it('describe mints one id shared by execute and the delete inverse with the pre-create active as fallback', () => {
        const action: {
            type: 'createTrackAlternative';
            payload: { trackId: string; name: string; duplicateActive: boolean; alternativeId?: string };
        } = { type: 'createTrackAlternative', payload: { trackId: 't1', name: 'New Alt', duplicateActive: false } };

        const desc = handleCreateTrackAlternative.describe(action);
        void handleCreateTrackAlternative.execute(action);

        const inverse = desc.inverseAction;
        if (inverse?.type !== 'deleteTrackAlternative') {
            throw new Error('expected a deleteTrackAlternative inverse');
        }
        expect(inverse.payload.alternativeId).toMatch(/^alt-/);
        // Undo must fall back to the pre-create active alternative — not
        // deleteTrackAlternative's default first-in-list fallback.
        expect(inverse.payload.fallbackAlternativeId).toBe('alt1');
        const newState = mocks.setTrackStoreState.mock.calls[0]?.[0];
        expect(newState.tracks[0].activeAlternativeId).toBe(inverse.payload.alternativeId);
    });

    it('describe honors a caller-supplied alternative id', () => {
        const action: {
            type: 'createTrackAlternative';
            payload: { trackId: string; name: string; duplicateActive: boolean; alternativeId?: string };
        } = {
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'New Alt', duplicateActive: false, alternativeId: 'alt-fixed' },
        };

        const desc = handleCreateTrackAlternative.describe(action);
        void handleCreateTrackAlternative.execute(action);

        expect(desc.inverseAction).toEqual({
            type: 'deleteTrackAlternative',
            payload: {
                trackId: 't1',
                alternativeId: 'alt-fixed',
                fallbackAlternativeId: 'alt1',
                expectedActiveAlternativeId: 'alt-fixed',
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'createTrackAlternative',
            payload: {
                trackId: 't1',
                name: 'New Alt',
                duplicateActive: false,
                alternativeId: 'alt-fixed',
                expectedActiveAlternativeId: 'alt1',
            },
        });
        const newState = mocks.setTrackStoreState.mock.calls[0]?.[0];
        expect(newState.tracks[0].activeAlternativeId).toBe('alt-fixed');
    });

    it('describe returns a null inverse when the track has no valid active alternative', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', activeAlternativeId: '', clips: [], alternatives: [] }],
        });

        const desc = handleCreateTrackAlternative.describe({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'X', duplicateActive: false },
        });

        expect(desc.inverseAction).toBeNull();
    });

    it('returns no-write when the track store is unavailable', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'X', duplicateActive: false },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('returns no-write when the active alternative id matches more than one alternative', () => {
        // Duplicate active ids break the single-active invariant.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [],
                    alternatives: [
                        { id: 'alt1', name: 'A', clips: [] },
                        { id: 'alt1', name: 'Dupe', clips: [] },
                    ],
                },
            ],
        });

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'X', duplicateActive: false },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it('returns conflict without allocating ids when expectedActiveAlternativeId diverges', () => {
        const randomUuid = vi.spyOn(crypto, 'randomUUID');
        try {
            const result = handleCreateTrackAlternative.execute({
                type: 'createTrackAlternative',
                payload: {
                    trackId: 't1',
                    name: 'Diverged',
                    duplicateActive: false,
                    expectedActiveAlternativeId: 'alt-stale',
                },
            });

            expect(result).toEqual({ status: 'conflict' });
            expect(randomUuid).not.toHaveBeenCalled();
            expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
        } finally {
            randomUuid.mockRestore();
        }
    });

    it('returns no-write when the caller-supplied alternative id already exists', () => {
        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'X', duplicateActive: false, alternativeId: 'alt1' },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([
        ['not an array', 'garbage'],
        ['a non-object element', [{ id: 'alt1', name: 'A', clips: [] }, 'garbage']],
        ['an element with an empty id', [{ id: '', name: 'A', clips: [] }]],
        ['an element with a non-array clips', [{ id: 'alt1', name: 'A', clips: 'x' }]],
    ])('returns no-write when the alternatives collection is %s', (_label, alternatives) => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    activeAlternativeId: 'alt1',
                    clips: [],
                    alternatives,
                },
            ],
        });

        const result = handleCreateTrackAlternative.execute({
            type: 'createTrackAlternative',
            payload: { trackId: 't1', name: 'X', duplicateActive: false },
        });

        expect(result).toEqual({ status: 'no-write' });
        expect(mocks.setTrackStoreState).not.toHaveBeenCalled();
    });
});
