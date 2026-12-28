import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleLockClip } from '../handleLockClip';

const mocks = vi.hoisted(() => ({
    lockClip: vi.fn(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string; clips: { id: string; locked: boolean }[] }[] } | null>(),
}));

vi.mock('../../../useCases/clipEditing/lockClip', () => ({
    lockClip: mocks.lockClip,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleLockClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes lockClip with the provided payload', () => {
        void handleLockClip.execute({
            type: 'lockClip',
            payload: { clipId: 'c1', locked: true },
        });

        expect(mocks.lockClip).toHaveBeenCalledWith('c1', true);
    });

    it('provides a description reflecting lock status', () => {
        const desc1 = handleLockClip.describe({
            type: 'lockClip',
            payload: { clipId: 'c1', locked: true },
        });
        expect(desc1.label).toBe('Lock clip');

        const desc2 = handleLockClip.describe({
            type: 'lockClip',
            payload: { clipId: 'c1', locked: false },
        });
        expect(desc2.label).toBe('Unlock clip');
    });

    it('is undoable', () => {
        expect(handleLockClip.undoable).toBe(true);
    });

    it('returns conflict when guarded lock writer returns false, while unguarded returns no-write', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', locked: true }] }],
        });
        mocks.lockClip.mockReturnValue(false);

        expect(
            handleLockClip.execute({
                type: 'lockClip',
                payload: { clipId: 'c1', locked: false, expectedLocked: true },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            handleLockClip.execute({
                type: 'lockClip',
                payload: { clipId: 'c1', locked: false },
            })
        ).toEqual({ status: 'no-write' });
    });
});
