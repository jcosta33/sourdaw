import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleReorderTrack } from '../reorderTrack';

const mocks = vi.hoisted(() => ({
    reorderTrack: vi.fn(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string }[] } | null>(),
}));

vi.mock('#/modules/Arrangement/useCases/toggleTrackState/reorderTrack', () => ({
    reorderTrack: mocks.reorderTrack,
}));

vi.mock('#/modules/Arrangement/useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleReorderTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes reorderTrack with the provided payload', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't0' }, { id: 't1' }] });

        const result = handleReorderTrack.execute({
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 0 },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.reorderTrack).toHaveBeenCalledWith('t1', 0);
    });

    it('provides a description', () => {
        const desc = handleReorderTrack.describe({
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 0 },
        });
        expect(desc.label).toBe('Reorder track');
        expect(desc.inverseAction).toBeNull();
    });

    it('describes guarded inverse and redo restoring the pre-move and target indices', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't0' }, { id: 't1' }, { id: 't2' }] });

        const desc = handleReorderTrack.describe({
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 2 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 1, expectedIndex: 2 },
        });
        expect(desc.redoAction).toEqual({
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 2, expectedIndex: 1 },
        });
    });

    it('conflicts without writing when expectedIndex diverges from the live track index', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't0' }, { id: 't1' }, { id: 't2' }] });
        const action = {
            type: 'reorderTrack' as const,
            payload: { trackId: 't1', newIndex: 0, expectedIndex: 2 },
        };

        expect(handleReorderTrack.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleReorderTrack.isNoop?.(action)).toBe(false);
        expect(handleReorderTrack.canReapplyAfterDivergence?.(action)).toBe(true);
        expect(handleReorderTrack.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.reorderTrack).not.toHaveBeenCalled();
    });

    it('is a no-op when the track is already at the requested index', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't0' }, { id: 't1' }] });

        expect(
            handleReorderTrack.isNoop?.({
                type: 'reorderTrack',
                payload: { trackId: 't1', newIndex: 1 },
            })
        ).toBe(true);
    });

    it('does not claim compensation when the requested index is stale', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't0' }, { id: 't1' }] });
        const action = {
            type: 'reorderTrack',
            payload: { trackId: 't1', newIndex: 2 },
        } as const;

        expect(handleReorderTrack.describe(action).inverseAction).toBeNull();
        expect(handleReorderTrack.isNoop?.(action)).toBe(false);
        expect(handleReorderTrack.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.reorderTrack).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleReorderTrack.undoable).toBe(true);
    });
});
