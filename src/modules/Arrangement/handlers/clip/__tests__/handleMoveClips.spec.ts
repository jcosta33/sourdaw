import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleMoveClips } from '../handleMoveClips';
import { handleRestoreClipMoves } from '../handleRestoreClipMoves';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    moveClip: vi.fn(),
    planRippleMove: vi.fn(),
    rippleMoveClip: vi.fn(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/clip/moveClip', () => ({ moveClip: mocks.moveClip }));
vi.mock('../../../useCases/rippleMove/planRippleMove', () => ({ planRippleMove: mocks.planRippleMove }));
vi.mock('../../../useCases/rippleMove/rippleMoveClip', () => ({ rippleMoveClip: mocks.rippleMoveClip }));

const baseTracks = [
    {
        id: 't1',
        clips: [
            { id: 'c1', startBeat: 0, endBeat: 4 },
            { id: 'c2', startBeat: 4, endBeat: 8 },
        ],
    },
    { id: 't2', clips: [] },
];

const moveAction = (moves: { clipId: string; trackId: string; startBeat: number }[], ripple = false) => ({
    type: 'moveClips' as const,
    payload: { moves, ripple },
});

describe('handleMoveClips', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: structuredClone(baseTracks) });
        mocks.moveClip.mockReturnValue(true);
        mocks.planRippleMove.mockReturnValue(null);
        mocks.rippleMoveClip.mockReturnValue(true);
    });

    it('writes every requested move with the pre-gesture position as the automation anchor', () => {
        void handleMoveClips.execute(moveAction([{ clipId: 'c1', trackId: 't2', startBeat: 6 }]));

        expect(mocks.moveClip).toHaveBeenCalledWith('c1', 't2', 6, 0);
    });

    it('skips a clip with no pre-gesture placement and a release in place', () => {
        const result = handleMoveClips.execute(
            moveAction([
                { clipId: 'ghost', trackId: 't2', startBeat: 3 },
                { clipId: 'c2', trackId: 't1', startBeat: 4 },
            ])
        );

        expect(mocks.moveClip).not.toHaveBeenCalled();
        expect(result).toEqual({ status: 'no-write' });
    });

    it('ripple-moves a same-track target with its own plan and skips nothing else', () => {
        const plan = {
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        };
        mocks.planRippleMove.mockReturnValue(plan);
        void handleMoveClips.execute(moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 2 }], true));

        expect(mocks.planRippleMove).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: 'c1',
            oldStartBeat: 0,
            newStartBeat: 2,
            clipDuration: 4,
        });
        expect(mocks.rippleMoveClip).toHaveBeenCalledWith({
            trackId: 't1',
            clipId: 'c1',
            newStartBeat: 2,
            clipDuration: 4,
            plan,
        });
        expect(mocks.moveClip).not.toHaveBeenCalled();
    });

    it('records nothing when the ripple move itself is refused', () => {
        // A refused move (a legacy clip whose cross-host target the placement
        // rule rejects) must contribute no history entry and no neighbor-shift
        // record: the plan describes shifts around a move that never landed.
        const plan = {
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        };
        mocks.planRippleMove.mockReturnValue(plan);
        mocks.rippleMoveClip.mockReturnValue(false);
        const action = moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 2 }], true);
        const desc = handleMoveClips.describe(action);

        expect(handleMoveClips.execute(action)).toEqual({ status: 'no-write' });
        expect(desc.inverseAction).toBeNull();
        expect(desc.redoAction).toBeUndefined();
        expect(mocks.rippleMoveClip).toHaveBeenCalledTimes(1);
        expect(mocks.moveClip).not.toHaveBeenCalled();
    });

    it('falls through to a plain move when the ripple plan is unavailable', () => {
        mocks.planRippleMove.mockReturnValue(null);
        void handleMoveClips.execute(moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 2 }], true));

        expect(mocks.rippleMoveClip).not.toHaveBeenCalled();
        expect(mocks.moveClip).toHaveBeenCalledWith('c1', 't1', 2, 0);
    });

    it('shifts no neighbors and records no entry when the clip is gone at execution time (stale-origin replay)', () => {
        // A redo/macro replay re-runs the same action object, so the memoized
        // origins still remember the clip — but a later macro step deleted it.
        // The callback's `if (clip)` guard: no clip in the live store, no plan,
        // no neighbor shift, no history entry for that clip.
        const plan = {
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        };
        mocks.planRippleMove.mockReturnValue(plan);
        const action = moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 2 }], true);
        handleMoveClips.describe(action);

        // A later macro step removes the moved clip before this action replays.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c2', startBeat: 4, endBeat: 8 }] }],
        });
        // The real moveClip refuses a clip it cannot find.
        mocks.moveClip.mockReturnValue(false);

        expect(handleMoveClips.execute(action)).toEqual({ status: 'no-write' });
        expect(mocks.planRippleMove).not.toHaveBeenCalled();
        expect(mocks.rippleMoveClip).not.toHaveBeenCalled();
    });

    it('finalizes the inverse to the exact pre-gesture placements and first-wins neighbor shifts while excluding moved clips', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                        { id: 'c3', startBeat: 8, endBeat: 12 },
                    ],
                },
                { id: 't2', clips: [] },
            ],
        });
        const firstPlan = {
            gapClosedClips: [
                { clipId: 'c2', origStartBeat: 4, origEndBeat: 8 },
                { clipId: 'c3', origStartBeat: 8, origEndBeat: 12 },
            ],
            destinationOpenedClips: [],
        };
        const secondPlan = {
            gapClosedClips: [],
            destinationOpenedClips: [{ clipId: 'c3', origStartBeat: 10, origEndBeat: 14 }],
        };
        mocks.planRippleMove.mockReturnValueOnce(firstPlan).mockReturnValueOnce(secondPlan);

        const action = moveAction(
            [
                { clipId: 'c1', trackId: 't1', startBeat: 2 },
                { clipId: 'c2', trackId: 't1', startBeat: 9 },
            ],
            true
        );
        const desc = handleMoveClips.describe(action);
        void handleMoveClips.execute(action);

        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4 },
                ],
                // Moved clips (c1, c2) are restored by movedClips and omitted from neighborShifts;
                // unmoved neighbor c3 keeps its true pre-gesture origin rather than a shifted intermediate.
                neighborShifts: [{ clipId: 'c3', origStartBeat: 8, origEndBeat: 12 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4, endBeat: 8 },
                    { clipId: 'c3', trackId: 't1', startBeat: 8, endBeat: 12 },
                ],
            },
        });
    });

    it('records a guarded restoreClipMoves redo that expects the pre-gesture placement and targets the post-gesture one', () => {
        type MovingClip = { id: string; startBeat: number; endBeat: number };
        const liveState: { tracks: { id: string; clips: MovingClip[] }[] } = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                    ],
                },
                { id: 't2', clips: [] },
            ],
        };
        mocks.getTrackStoreState.mockImplementation(() => liveState);
        mocks.moveClip.mockImplementation((clipId: string, trackId: string, startBeat: number) => {
            const source = liveState.tracks.find((track) => track.clips.some((clip) => clip.id === clipId));
            const target = liveState.tracks.find((track) => track.id === trackId);
            const clip = source?.clips.find((candidate) => candidate.id === clipId);
            if (!source || !target || !clip) {
                return false;
            }
            const duration = clip.endBeat - clip.startBeat;
            source.clips = source.clips.filter((candidate) => candidate.id !== clipId);
            target.clips.push({ id: clipId, startBeat, endBeat: startBeat + duration });
            return true;
        });

        const action = moveAction([{ clipId: 'c1', trackId: 't2', startBeat: 6 }]);
        const desc = handleMoveClips.describe(action);
        expect(handleMoveClips.execute(action)).toEqual({ status: 'written' });

        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [],
                expectedPlacements: [{ clipId: 'c1', trackId: 't2', startBeat: 6, endBeat: 10 }],
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't2', startBeat: 6 }],
                neighborShifts: [],
                expectedPlacements: [{ clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 }],
            },
        });
    });

    it('mirrors ripple neighbor shifts into the guarded redo', () => {
        type MovingClip = { id: string; startBeat: number; endBeat: number };
        const liveState: { tracks: { id: string; clips: MovingClip[] }[] } = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                    ],
                },
            ],
        };
        mocks.getTrackStoreState.mockImplementation(() => liveState);
        mocks.planRippleMove.mockReturnValue({
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        });
        mocks.rippleMoveClip.mockImplementation(
            ({ clipId, newStartBeat }: { clipId: string; newStartBeat: number }) => {
                const clips = liveState.tracks[0]!.clips;
                const moved = clips.find((clip) => clip.id === clipId)!;
                const duration = moved.endBeat - moved.startBeat;
                moved.startBeat = newStartBeat;
                moved.endBeat = newStartBeat + duration;
                const neighbor = clips.find((clip) => clip.id === 'c2')!;
                neighbor.startBeat = 0;
                neighbor.endBeat = 4;
                return true;
            }
        );

        const action = moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 6 }], true);
        const desc = handleMoveClips.describe(action);
        expect(handleMoveClips.execute(action)).toEqual({ status: 'written' });

        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 6, endBeat: 10 },
                    { clipId: 'c2', trackId: 't1', startBeat: 0, endBeat: 4 },
                ],
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 6 }],
                neighborShifts: [{ clipId: 'c2', origStartBeat: 0, origEndBeat: 4 }],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4, endBeat: 8 },
                ],
            },
        });
    });

    it('plans subsequent legs from live clip coordinates and skips planning on a no-op leg', () => {
        const liveState = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                        { id: 'c3', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        };
        mocks.getTrackStoreState.mockImplementation(() => liveState);
        mocks.planRippleMove.mockReturnValueOnce({
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        });
        mocks.rippleMoveClip.mockImplementationOnce(() => {
            // Simulate Leg 1 moving c1 -> [4, 8) and rippling c2 -> [0, 4).
            liveState.tracks[0]!.clips[0] = { id: 'c1', startBeat: 4, endBeat: 8 };
            liveState.tracks[0]!.clips[1] = { id: 'c2', startBeat: 0, endBeat: 4 };
            return true;
        });

        const action = moveAction(
            [
                { clipId: 'c1', trackId: 't1', startBeat: 4 },
                { clipId: 'c2', trackId: 't1', startBeat: 0 },
            ],
            true
        );
        const desc = handleMoveClips.describe(action);
        void handleMoveClips.execute(action);

        // Leg 2 sees c2 already at target 0: it records c2's origin without calling planRippleMove or rippleMoveClip.
        expect(mocks.planRippleMove).toHaveBeenCalledTimes(1);
        expect(mocks.rippleMoveClip).toHaveBeenCalledTimes(1);
        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4 },
                ],
                neighborShifts: [],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 4, endBeat: 8 },
                    { clipId: 'c2', trackId: 't1', startBeat: 0, endBeat: 4 },
                ],
            },
        });
    });

    it('anchors a subsequent cross-track move on the collateral-rippled beat while preserving pre-gesture anchors elsewhere', () => {
        const liveState = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                        { id: 'c3', startBeat: 8, endBeat: 12 },
                    ],
                },
                { id: 't2', clips: [] },
            ],
        };
        mocks.getTrackStoreState.mockImplementation(() => liveState);
        mocks.planRippleMove.mockReturnValueOnce({
            gapClosedClips: [{ clipId: 'c2', origStartBeat: 4, origEndBeat: 8 }],
            destinationOpenedClips: [],
        });
        mocks.rippleMoveClip.mockImplementationOnce(() => {
            // Simulate Leg 1 moving c1 -> [4, 8) and rippling collateral c2 -> [0, 4)
            // (which already shifted c2's clip-scoped automation by -4).
            liveState.tracks[0]!.clips[0] = { id: 'c1', startBeat: 4, endBeat: 8 };
            liveState.tracks[0]!.clips[1] = { id: 'c2', startBeat: 0, endBeat: 4 };
            return true;
        });

        const action = moveAction(
            [
                { clipId: 'c1', trackId: 't1', startBeat: 4 },
                { clipId: 'c2', trackId: 't2', startBeat: 10 },
                { clipId: 'c3', trackId: 't2', startBeat: 14 },
            ],
            true
        );
        const desc = handleMoveClips.describe(action);
        void handleMoveClips.execute(action);

        // c2 was shifted -4 by Leg 1's ripple (anchor 4 + (-4) = 0); unrippled c3 keeps origin 8.
        expect(mocks.moveClip).toHaveBeenCalledWith('c2', 't2', 10, 0);
        expect(mocks.moveClip).toHaveBeenCalledWith('c3', 't2', 14, 8);
        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4 },
                    { clipId: 'c3', trackId: 't1', startBeat: 8 },
                ],
                neighborShifts: [],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 4, endBeat: 8 },
                    { clipId: 'c2', trackId: 't1', startBeat: 0, endBeat: 4 },
                    { clipId: 'c3', trackId: 't1', startBeat: 8, endBeat: 12 },
                ],
            },
        });
    });

    it('omits net-zero clips in both sets while retaining gap-close-only and destination-open-only shifts', () => {
        const plan = {
            gapClosedClips: [
                { clipId: 'c2', origStartBeat: 4, origEndBeat: 8 },
                { clipId: 'c3', origStartBeat: 8, origEndBeat: 12 },
            ],
            destinationOpenedClips: [
                { clipId: 'c3', origStartBeat: 8, origEndBeat: 12 },
                { clipId: 'c4', origStartBeat: 12, origEndBeat: 16 },
            ],
        };
        mocks.planRippleMove.mockReturnValue(plan);
        const action = moveAction([{ clipId: 'c1', trackId: 't1', startBeat: 4 }], true);
        const desc = handleMoveClips.describe(action);
        void handleMoveClips.execute(action);

        expect(desc.inverseAction).toEqual({
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'c1', trackId: 't1', startBeat: 0 }],
                neighborShifts: [
                    { clipId: 'c2', origStartBeat: 4, origEndBeat: 8 },
                    { clipId: 'c4', origStartBeat: 12, origEndBeat: 16 },
                ],
                expectedPlacements: [
                    { clipId: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
                    { clipId: 'c2', trackId: 't1', startBeat: 4, endBeat: 8 },
                ],
            },
        });
    });

    it('labels a mixed ripple gesture as a ripple move', () => {
        const action = moveAction(
            [
                { clipId: 'c1', trackId: 't1', startBeat: 2 },
                { clipId: 'c2', trackId: 't2', startBeat: 0 },
            ],
            true
        );
        expect(handleMoveClips.describe(action).label).toBe('Move clip (ripple)');
    });

    it('labels a plain multi-clip move with its count and a single move without one', () => {
        const pair = handleMoveClips.describe(
            moveAction([
                { clipId: 'c1', trackId: 't2', startBeat: 1 },
                { clipId: 'c2', trackId: 't2', startBeat: 5 },
            ])
        );
        const single = handleMoveClips.describe(moveAction([{ clipId: 'c1', trackId: 't2', startBeat: 1 }]));

        expect(pair.label).toBe('Move 2 clips');
        expect(single.label).toBe('Move clip');
    });

    it('is undoable', () => {
        expect(handleMoveClips.undoable).toBe(true);
    });

    it('refuses undo of moveClips when a collaborator moved a moved clip or shifted neighbor before undo', () => {
        const liveState = {
            tracks: [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 8 },
                    ],
                },
                { id: 't2', clips: [] as { id: string; startBeat: number; endBeat: number }[] },
            ],
        };
        mocks.getTrackStoreState.mockImplementation(() => liveState);
        mocks.moveClip.mockImplementation((clipId: string, trackId: string, startBeat: number) => {
            const sourceTrack = liveState.tracks.find((t) => t.clips.some((c) => c.id === clipId));
            const clip = sourceTrack?.clips.find((c) => c.id === clipId);
            if (!sourceTrack || !clip) {
                return false;
            }
            const duration = clip.endBeat - clip.startBeat;
            sourceTrack.clips = sourceTrack.clips.filter((c) => c.id !== clipId);
            liveState.tracks
                .find((t) => t.id === trackId)!
                .clips.push({
                    id: clipId,
                    startBeat,
                    endBeat: startBeat + duration,
                });
            return true;
        });

        const action = moveAction([{ clipId: 'c1', trackId: 't2', startBeat: 6 }]);
        const desc = handleMoveClips.describe(action);
        expect(handleMoveClips.execute(action)).toEqual({ status: 'written' });

        // Collaborator moves c1 from [6, 10) to [12, 16) before undo runs.
        liveState.tracks[1]!.clips[0] = { id: 'c1', startBeat: 12, endBeat: 16 };
        mocks.moveClip.mockClear();

        const restoreResult = handleRestoreClipMoves.execute(
            desc.inverseAction! as Extract<import('#/utils/handlerContract').AppAction, { type: 'restoreClipMoves' }>
        );
        expect(restoreResult).toEqual({ status: 'conflict' });
        expect(mocks.moveClip).not.toHaveBeenCalled();
    });
});
