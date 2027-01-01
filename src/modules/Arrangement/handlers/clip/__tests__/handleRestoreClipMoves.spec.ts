import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleRestoreClipMoves } from '../handleRestoreClipMoves';

const mocks = vi.hoisted(() => ({
    moveClip: vi.fn(),
    getTrackStoreState: vi.fn(),
    setTrackState: vi.fn(),
    shiftClipAutomation: vi.fn<(clipId: string, delta: number) => void>(),
}));

vi.mock('#/modules/Automation/useCases', () => ({ shiftClipAutomation: mocks.shiftClipAutomation }));
vi.mock('../../../useCases/clip/moveClip', () => ({ moveClip: mocks.moveClip }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/setTrackState', () => ({ setTrackState: mocks.setTrackState }));

const restoreAction = (
    movedClips: { clipId: string; trackId: string; startBeat: number }[],
    neighborShifts: { clipId: string; origStartBeat: number; origEndBeat: number }[]
) => ({ type: 'restoreClipMoves' as const, payload: { movedClips, neighborShifts } });

describe('handleRestoreClipMoves', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReset();
        mocks.moveClip.mockReset();
    });

    it('restores every moved clip to its pre-gesture placement', () => {
        void handleRestoreClipMoves.execute(
            restoreAction(
                [
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                    { clipId: 'c2', trackId: 't2', startBeat: 3 },
                ],
                []
            )
        );

        // `historicalPlacement`: each target names a pre-gesture placement the
        // document itself held, so the replay must not refuse it.
        expect(mocks.moveClip).toHaveBeenCalledWith('c1', 't1', 0, undefined, true, { historicalPlacement: true });
        expect(mocks.moveClip).toHaveBeenCalledWith('c2', 't2', 3, undefined, true, { historicalPlacement: true });
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('restores ripple-shifted neighbors to their recorded positions across all tracks', () => {
        const state = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 2, endBeat: 6 },
                        { id: 'c9', startBeat: 7, endBeat: 11 },
                    ],
                },
                { id: 't2', clips: [{ id: 'c8', startBeat: 1, endBeat: 3 }] },
            ],
        };
        mocks.getTrackStoreState.mockReturnValue(state);
        void handleRestoreClipMoves.execute(
            restoreAction(
                [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                [
                    { clipId: 'c9', origStartBeat: 4, origEndBeat: 8 },
                    { clipId: 'c8', origStartBeat: 0, origEndBeat: 2 },
                ]
            )
        );

        expect(mocks.setTrackState).toHaveBeenCalledWith({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 2, endBeat: 6 },
                        { id: 'c9', startBeat: 4, endBeat: 8 },
                    ],
                },
                { id: 't2', clips: [{ id: 'c8', startBeat: 0, endBeat: 2 }] },
            ],
        });
        expect(mocks.shiftClipAutomation).toHaveBeenCalledTimes(2);
        expect(mocks.shiftClipAutomation).toHaveBeenCalledWith('c9', -3);
        expect(mocks.shiftClipAutomation).toHaveBeenCalledWith('c8', -1);
    });

    it('restores a shifted neighbor loop anchor by the same delta as the rectangle (#4988)', () => {
        // The forward ripple relocated this anchored looped clip from start 4
        // (anchor 1, a trim-earned advance of 3) to start 7 (anchor 4). The
        // undo must reverse both numbers: an anchor left at 4 under the
        // restored start 4 would read advance 0 and re-roll the loop passes.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c9',
                            startBeat: 7,
                            endBeat: 11,
                            loopOriginBeat: 4,
                            audioOffsetSeconds: -0.25,
                            audioUnwrappedOffsetSeconds: 3.5,
                            audioLoopStartSeconds: 1.5,
                            audioLoopPassEntrySeconds: 4.5,
                            audioLoopPassOriginBeat: 5,
                        },
                    ],
                },
            ],
        });
        void handleRestoreClipMoves.execute(restoreAction([], [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }]));

        expect(mocks.setTrackState).toHaveBeenCalledWith({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        {
                            id: 'c9',
                            startBeat: 4,
                            endBeat: 8,
                            loopOriginBeat: 1,
                            audioOffsetSeconds: -0.25,
                            audioUnwrappedOffsetSeconds: 3.5,
                            audioLoopStartSeconds: 1.5,
                            audioLoopPassEntrySeconds: 4.5,
                            audioLoopPassOriginBeat: 2,
                        },
                    ],
                },
            ],
        });
    });

    it('restores positions from the live store, not the recorded state', () => {
        // The moved clips are already back (moveClip above), so the neighbor
        // restore must read the CURRENT store — a stale snapshot would clobber
        // the moves just performed.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c9', startBeat: 7, endBeat: 11 }] }],
        });
        void handleRestoreClipMoves.execute(restoreAction([], [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }]));

        expect(mocks.setTrackState).toHaveBeenCalledWith({
            tracks: [{ id: 't1', clips: [{ id: 'c9', startBeat: 4, endBeat: 8 }] }],
        });
    });

    it('describes without an inverse and is not undoable', () => {
        const desc = handleRestoreClipMoves.describe(restoreAction([], []));

        expect(desc.label).toBe('Restore clip moves');
        expect(desc.inverseAction).toBeUndefined();
        expect(handleRestoreClipMoves.undoable).toBe(false);
    });

    it('returns an unchanged neighbor by reference and skips automation shift when start and end match', () => {
        const unchanged = { id: 'c9', startBeat: 4, endBeat: 8 };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [unchanged] }],
        });

        void handleRestoreClipMoves.execute(restoreAction([], [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }]));

        const writtenClips = mocks.setTrackState.mock.calls[0]?.[0].tracks[0]?.clips;
        expect(writtenClips?.[0]).toBe(unchanged);
        expect(mocks.shiftClipAutomation).not.toHaveBeenCalled();
    });

    it('restores origEndBeat without shifting automation when startBeat matches but endBeat differs', () => {
        const stretched = { id: 'c9', startBeat: 4, endBeat: 10 };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [stretched] }],
        });

        void handleRestoreClipMoves.execute(restoreAction([], [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }]));

        const writtenClips = mocks.setTrackState.mock.calls[0]?.[0].tracks[0]?.clips;
        expect(writtenClips?.[0]).toEqual({ id: 'c9', startBeat: 4, endBeat: 8 });
        expect(mocks.shiftClipAutomation).not.toHaveBeenCalled();
    });

    it('does not let neighborShifts clobber a clip already restored by movedClips', () => {
        const alreadyRestored = { id: 'c1', startBeat: 0, endBeat: 4 };
        const neighbor = { id: 'c2', startBeat: 8, endBeat: 12 };
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [alreadyRestored, neighbor] }],
        });

        void handleRestoreClipMoves.execute(
            restoreAction(
                [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                [
                    { clipId: 'c1', origStartBeat: 6, origEndBeat: 10 },
                    { clipId: 'c2', origStartBeat: 4, origEndBeat: 8 },
                ]
            )
        );

        const writtenClips = mocks.setTrackState.mock.calls[0]?.[0].tracks[0]?.clips;
        expect(writtenClips?.[0]).toBe(alreadyRestored);
        expect(writtenClips?.[1]).toEqual({ id: 'c2', startBeat: 4, endBeat: 8 });
        expect(mocks.shiftClipAutomation).toHaveBeenCalledExactlyOnceWith('c2', -4);
    });

    it('declares canReportConflict and returns conflict without mutating when expectedPlacements diverge', () => {
        expect(handleRestoreClipMoves.canReportConflict).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 2, endBeat: 6 },
                        { id: 'c9', startBeat: 9, endBeat: 13 }, // diverged from expected 7..11
                    ],
                },
            ],
        });

        const result = handleRestoreClipMoves.execute({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 2, endBeat: 6 },
                    { clipId: 'c9', trackId: 't1', startBeat: 7, endBeat: 11 },
                ],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.shiftClipAutomation).not.toHaveBeenCalled();
    });

    it('conflicts without mutating when a moved clip is locked', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'c1', startBeat: 2, endBeat: 6, locked: true },
                        { id: 'c9', startBeat: 7, endBeat: 11 },
                    ],
                },
            ],
        });

        const result = handleRestoreClipMoves.execute({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 2, endBeat: 6 },
                    { clipId: 'c9', trackId: 't1', startBeat: 7, endBeat: 11 },
                ],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('conflicts without mutating when a ripple neighbor clip is locked', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'c1', startBeat: 2, endBeat: 6 },
                        { id: 'c9', startBeat: 7, endBeat: 11, locked: true },
                    ],
                },
            ],
        });

        const result = handleRestoreClipMoves.execute({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [{ clipId: 'c9', origStartBeat: 4, origEndBeat: 8 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 2, endBeat: 6 },
                    { clipId: 'c9', trackId: 't1', startBeat: 7, endBeat: 11 },
                ],
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('conflicts without mutating when a pre-gesture target track was deleted or became ineligible', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't2',
                    kind: 'audio',
                    clips: [{ id: 'c1', startBeat: 2, endBeat: 6 }],
                },
                {
                    id: 't-vca',
                    kind: 'vca',
                    clips: [],
                },
            ],
        });

        expect(
            handleRestoreClipMoves.execute(restoreAction([{ clipId: 'c1', trackId: 't-deleted', startBeat: 0 }], []))
        ).toEqual({ status: 'conflict' });
        expect(
            handleRestoreClipMoves.execute(restoreAction([{ clipId: 'c1', trackId: 't-vca', startBeat: 0 }], []))
        ).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });

    it('returns conflict when moveClip refuses and returns false', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', clips: [{ id: 'c1', startBeat: 2, endBeat: 6 }] }],
        });
        mocks.moveClip.mockReturnValue(false);

        const result = handleRestoreClipMoves.execute(
            restoreAction([{ clipId: 'c1', trackId: 't1', startBeat: 0 }], [])
        );

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).toHaveBeenCalledOnce();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
    });
});
