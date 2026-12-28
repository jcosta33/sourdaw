import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleDiscardDrawnClip } from '../handleDiscardDrawnClip';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    removeClip: vi.fn(),
    undoRippleInsertClip: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/clip/removeClip', () => ({ removeClip: mocks.removeClip }));
vi.mock('../../../useCases/rippleInsert/undoRippleInsertClip', () => ({
    undoRippleInsertClip: mocks.undoRippleInsertClip,
}));

describe('handleDiscardDrawnClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReset();
    });

    it('removes exactly the drawn clip', () => {
        void handleDiscardDrawnClip.execute({
            type: 'discardDrawnClip',
            payload: { clipId: 'clip-drawn', trackId: 't1', ripplePlan: null },
        });

        expect(mocks.removeClip).toHaveBeenCalledWith('clip-drawn');
        expect(mocks.undoRippleInsertClip).not.toHaveBeenCalled();
    });

    it('restores the ripple-shifted neighbors the draw inserted', () => {
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        void handleDiscardDrawnClip.execute({
            type: 'discardDrawnClip',
            payload: { clipId: 'clip-drawn', trackId: 't1', ripplePlan: plan },
        });

        expect(mocks.removeClip).toHaveBeenCalledWith('clip-drawn');
        expect(mocks.undoRippleInsertClip).toHaveBeenCalledWith({ trackId: 't1', plan });
    });

    it('describes without an inverse and is not undoable', () => {
        const desc = handleDiscardDrawnClip.describe({
            type: 'discardDrawnClip',
            payload: { clipId: 'clip-drawn', trackId: 't1', ripplePlan: null },
        });

        expect(desc.label).toBe('Discard drawn clip');
        expect(desc.inverseAction).toBeUndefined();
        expect(handleDiscardDrawnClip.undoable).toBe(false);
    });

    it('declares canReportConflict and conflicts without mutating when expectedPlacements diverge', () => {
        expect(handleDiscardDrawnClip.canReportConflict).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'clip-drawn', startBeat: 6, endBeat: 9 }] }],
        });

        const result = handleDiscardDrawnClip.execute({
            type: 'discardDrawnClip',
            payload: {
                clipId: 'clip-drawn',
                trackId: 't1',
                ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
                expectedPlacements: [
                    { clipId: 'clip-drawn', trackId: 't1', startBeat: 2, endBeat: 5 },
                    { clipId: 'c9', trackId: 't1', startBeat: 8, endBeat: 12 },
                ],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.removeClip).not.toHaveBeenCalled();
        expect(mocks.undoRippleInsertClip).not.toHaveBeenCalled();
    });

    it('conflicts without mutating when the drawn clip or a shifted neighbor is locked', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'clip-drawn', startBeat: 2, endBeat: 5, locked: true },
                        { id: 'c9', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        });

        const payload = {
            clipId: 'clip-drawn',
            trackId: 't1',
            ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
            expectedPlacements: [
                { clipId: 'clip-drawn', trackId: 't1', startBeat: 2, endBeat: 5 },
                { clipId: 'c9', trackId: 't1', startBeat: 8, endBeat: 12 },
            ],
        };

        expect(handleDiscardDrawnClip.execute({ type: 'discardDrawnClip', payload })).toEqual({ status: 'conflict' });

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'clip-drawn', startBeat: 2, endBeat: 5 },
                        { id: 'c9', startBeat: 8, endBeat: 12, locked: true },
                    ],
                },
            ],
        });
        expect(handleDiscardDrawnClip.execute({ type: 'discardDrawnClip', payload })).toEqual({ status: 'conflict' });
        expect(mocks.removeClip).not.toHaveBeenCalled();
        expect(mocks.undoRippleInsertClip).not.toHaveBeenCalled();
    });

    it('conflicts on unguarded replay when live trackStore shows missing, locked, or ineligible targets', () => {
        const unguarded = {
            type: 'discardDrawnClip' as const,
            payload: {
                clipId: 'clip-drawn',
                trackId: 't1',
                ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
            },
        };

        // Locked drawn clip
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'clip-drawn', startBeat: 2, endBeat: 5, locked: true },
                        { id: 'c9', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        });
        expect(handleDiscardDrawnClip.execute(unguarded)).toEqual({ status: 'conflict' });

        // Missing drawn clip
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', clips: [{ id: 'c9', startBeat: 8, endBeat: 12 }] }],
        });
        expect(handleDiscardDrawnClip.execute(unguarded)).toEqual({ status: 'conflict' });

        // Ineligible VCA track
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'vca',
                    clips: [
                        { id: 'clip-drawn', startBeat: 2, endBeat: 5 },
                        { id: 'c9', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        });
        expect(handleDiscardDrawnClip.execute(unguarded)).toEqual({ status: 'conflict' });

        // Locked ripple neighbor
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'clip-drawn', startBeat: 2, endBeat: 5 },
                        { id: 'c9', startBeat: 8, endBeat: 12, locked: true },
                    ],
                },
            ],
        });
        expect(handleDiscardDrawnClip.execute(unguarded)).toEqual({ status: 'conflict' });

        // Ripple neighbor missing from t1
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', clips: [{ id: 'clip-drawn', startBeat: 2, endBeat: 5 }] }],
        });
        expect(handleDiscardDrawnClip.execute(unguarded)).toEqual({ status: 'conflict' });

        expect(mocks.removeClip).not.toHaveBeenCalled();
        expect(mocks.undoRippleInsertClip).not.toHaveBeenCalled();
    });
});
