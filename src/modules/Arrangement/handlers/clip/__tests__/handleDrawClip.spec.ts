import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleDiscardDrawnClip } from '../handleDiscardDrawnClip';
import { handleDrawClip } from '../handleDrawClip';
import { handleRestoreDrawnClip } from '../handleRestoreDrawnClip';

const mocks = vi.hoisted(() => ({
    addClip: vi.fn(),
    getNextAppActionClipId: vi.fn(() => 'clip-next'),
    getTrackStoreState: vi.fn(),
    planRippleInsert: vi.fn(),
    rippleInsertClip: vi.fn(),
    undoRippleInsertClip: vi.fn(),
    removeClip: vi.fn(),
}));

vi.mock('../../../useCases/clip/addClip', () => ({ addClip: mocks.addClip }));
vi.mock('../../../useCases/clip/getNextAppActionClipId', () => ({
    getNextAppActionClipId: mocks.getNextAppActionClipId,
}));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/clip/removeClip', () => ({ removeClip: mocks.removeClip }));
vi.mock('../../../useCases/rippleInsert/planRippleInsert', () => ({ planRippleInsert: mocks.planRippleInsert }));
vi.mock('../../../useCases/rippleInsert/rippleInsertClip', () => ({ rippleInsertClip: mocks.rippleInsertClip }));
vi.mock('../../../useCases/rippleInsert/undoRippleInsertClip', () => ({
    undoRippleInsertClip: mocks.undoRippleInsertClip,
}));

const drawPayload = (overrides: Record<string, unknown> = {}) => ({
    type: 'drawClip' as const,
    payload: {
        trackId: 't1',
        startBeat: 2,
        endBeat: 5,
        name: 'Clip 2',
        type: 'audio' as const,
        ripple: false,
        ...overrides,
    },
});

describe('handleDrawClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.addClip.mockReturnValue({ id: 'clip-next' });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'audio', clips: [] }] });
        mocks.planRippleInsert.mockReturnValue(null);
    });

    it('adds the clip with the pre-allocated id and no ripple plan when ripple is off', () => {
        const action = drawPayload();
        void handleDrawClip.execute(action);

        expect(mocks.planRippleInsert).not.toHaveBeenCalled();
        expect(mocks.addClip).toHaveBeenCalledWith({
            id: 'clip-next',
            trackId: 't1',
            startBeat: 2,
            endBeat: 5,
            name: 'Clip 2',
            type: 'audio',
        });
        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
    });

    it('computes the ripple plan before the add and inserts with it', () => {
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        mocks.planRippleInsert.mockReturnValue(plan);
        const action = drawPayload({ ripple: true });
        void handleDrawClip.execute(action);

        expect(mocks.planRippleInsert).toHaveBeenCalledWith({
            trackId: 't1',
            insertBeat: 2,
            insertDuration: 3,
        });
        expect(mocks.rippleInsertClip).toHaveBeenCalledWith({ trackId: 't1', insertDuration: 3, plan });
    });

    it('skips the ripple insert when the plan shifts nothing', () => {
        mocks.planRippleInsert.mockReturnValue({ shiftedClips: [] });
        const action = drawPayload({ ripple: true });
        void handleDrawClip.execute(action);

        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
    });

    it('reports no-write and never inserts when the add is refused', () => {
        mocks.planRippleInsert.mockReturnValue({ shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] });
        mocks.addClip.mockReturnValue(null);
        const action = drawPayload({ ripple: true });

        expect(handleDrawClip.execute(action)).toEqual({ status: 'no-write' });
        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
    });

    it('describes a plain draw with an id-pinned redo and a discard inverse', () => {
        const desc = handleDrawClip.describe(drawPayload());

        expect(desc.label).toBe('Draw clip');
        expect(desc.inverseAction).toEqual({
            type: 'discardDrawnClip',
            payload: {
                clipId: 'clip-next',
                trackId: 't1',
                ripplePlan: null,
                retiredTakeLanes: [],
                expectedPlacements: [{ clipId: 'clip-next', trackId: 't1', startBeat: 2, endBeat: 5 }],
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'restoreDrawnClip',
            payload: {
                clipId: 'clip-next',
                trackId: 't1',
                startBeat: 2,
                endBeat: 5,
                name: 'Clip 2',
                type: 'audio',
                ripplePlan: null,
                retiredTakeLanes: [],
            },
        });
    });

    it('shares one retired-take-lane holder between the discard inverse and the redo', () => {
        const desc = handleDrawClip.describe(drawPayload());
        if (desc.inverseAction?.type !== 'discardDrawnClip' || desc.redoAction?.type !== 'restoreDrawnClip') {
            throw new Error('expected a discardDrawnClip inverse and a restoreDrawnClip redo');
        }

        // The discard fills this in place at undo time; the redo must read the very
        // same array, because the take it captures does not exist at describe time.
        expect(desc.inverseAction.payload.retiredTakeLanes).toBe(desc.redoAction.payload.retiredTakeLanes);
    });

    it('describes a ripple draw whose inverse restores the exact shifted neighbors', () => {
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        mocks.planRippleInsert.mockReturnValue(plan);
        const action = drawPayload({ ripple: true });

        const desc = handleDrawClip.describe(action);

        expect(desc.label).toBe('Draw clip (ripple)');
        expect(desc.inverseAction).toEqual({
            type: 'discardDrawnClip',
            payload: {
                clipId: 'clip-next',
                trackId: 't1',
                ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
                retiredTakeLanes: [],
                expectedPlacements: [
                    { clipId: 'clip-next', trackId: 't1', startBeat: 2, endBeat: 5 },
                    { clipId: 'c9', trackId: 't1', startBeat: 8, endBeat: 12 },
                ],
            },
        });
    });

    it('reuses one plan across describe and execute so undo restores what was written', () => {
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        mocks.planRippleInsert.mockReturnValue(plan);
        const action = drawPayload({ ripple: true });

        const desc = handleDrawClip.describe(action);
        void handleDrawClip.execute(action);

        expect(mocks.planRippleInsert).toHaveBeenCalledTimes(1);
        expect(desc.inverseAction).toEqual({
            type: 'discardDrawnClip',
            payload: {
                clipId: 'clip-next',
                trackId: 't1',
                ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
                retiredTakeLanes: [],
                expectedPlacements: [
                    { clipId: 'clip-next', trackId: 't1', startBeat: 2, endBeat: 5 },
                    { clipId: 'c9', trackId: 't1', startBeat: 8, endBeat: 12 },
                ],
            },
        });
    });

    it('re-plays the captured ripple plan on redo even after the ripple preference is switched off', () => {
        // Failure scenario A: draw with ripple ON (a neighbor shifts), undo,
        // toggle ripple OFF, redo. Re-planning live would return no plan and
        // the neighbor would stay shifted forward — the recorded edit would
        // not come back. The redo carries the captured plan instead.
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        mocks.planRippleInsert.mockReturnValue(plan);
        const action = drawPayload({ ripple: true });

        const desc = handleDrawClip.describe(action);
        void handleDrawClip.execute(action);

        // Undo through the guarded inverse; the user then flips ripple off —
        // irrelevant, because redo must not consult the live preference.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'clip-next', startBeat: 2, endBeat: 5 },
                        { id: 'c9', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        });
        const inverse = desc.inverseAction;
        expect(inverse).not.toBeNull();
        // The toEqual above proved the concrete payload shape.
        void handleDiscardDrawnClip.execute(inverse! as Extract<AppAction, { type: 'discardDrawnClip' }>);
        expect(mocks.undoRippleInsertClip).toHaveBeenCalledWith({
            trackId: 't1',
            plan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
        });
        // The undo removed the drawn clip and restored its neighbor; redo sees
        // that post-undo state.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'audio', clips: [{ id: 'c9', startBeat: 5, endBeat: 9 }] }],
        });

        const redo = desc.redoAction;
        expect(redo).toEqual({
            type: 'restoreDrawnClip',
            payload: {
                clipId: 'clip-next',
                trackId: 't1',
                startBeat: 2,
                endBeat: 5,
                name: 'Clip 2',
                type: 'audio',
                ripplePlan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
                retiredTakeLanes: [],
            },
        });

        mocks.addClip.mockClear();
        mocks.rippleInsertClip.mockClear();
        mocks.planRippleInsert.mockClear();
        // The toEqual above proved the concrete payload shape.
        void handleRestoreDrawnClip.execute(redo! as Extract<AppAction, { type: 'restoreDrawnClip' }>);

        // The clip comes back with the same id and the CAPTURED plan shifts the
        // same neighbor — planRippleInsert is never consulted on redo.
        expect(mocks.planRippleInsert).not.toHaveBeenCalled();
        expect(mocks.addClip).toHaveBeenCalledWith({
            id: 'clip-next',
            trackId: 't1',
            startBeat: 2,
            endBeat: 5,
            name: 'Clip 2',
            type: 'audio',
        });
        expect(mocks.rippleInsertClip).toHaveBeenCalledWith({
            trackId: 't1',
            insertDuration: 3,
            plan: { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] },
        });
    });

    it('redoes an empty-plan draw as a plain re-add that shifts nothing', () => {
        // Failure scenario B: a draw whose plan shifted nobody must never grow
        // a plan on redo — a clip a user added since sits at that beat and
        // would be shifted by a gesture that never touched it.
        mocks.planRippleInsert.mockReturnValue({ shiftedClips: [] });
        const action = drawPayload({ ripple: true });

        const desc = handleDrawClip.describe(action);
        void handleDrawClip.execute(action);
        expect(desc.redoAction).toEqual({
            type: 'restoreDrawnClip',
            payload: expect.objectContaining({ ripplePlan: null }),
        });

        mocks.addClip.mockClear();
        mocks.rippleInsertClip.mockClear();
        // The toEqual above proved the concrete payload shape.
        void handleRestoreDrawnClip.execute(desc.redoAction! as Extract<AppAction, { type: 'restoreDrawnClip' }>);

        expect(mocks.addClip).toHaveBeenCalledWith(expect.objectContaining({ id: 'clip-next' }));
        expect(mocks.rippleInsertClip).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleDrawClip.undoable).toBe(true);
    });

    it('refuses discardDrawnClip undo when a collaborator moved the drawn clip before undo', () => {
        const plan = { shiftedClips: [{ clipId: 'c9', origStartBeat: 5, origEndBeat: 9 }] };
        mocks.planRippleInsert.mockReturnValue(plan);
        const action = drawPayload({ ripple: true });

        const desc = handleDrawClip.describe(action);
        expect(handleDrawClip.execute(action)).toEqual({ status: 'written' });

        // Collaborator moved the drawn clip from [2, 5) to [10, 13) before undo runs.
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    kind: 'audio',
                    clips: [
                        { id: 'clip-next', startBeat: 10, endBeat: 13 },
                        { id: 'c9', startBeat: 8, endBeat: 12 },
                    ],
                },
            ],
        });
        const restoreResult = handleDiscardDrawnClip.execute(
            desc.inverseAction! as Extract<AppAction, { type: 'discardDrawnClip' }>
        );
        expect(restoreResult).toEqual({ status: 'conflict' });
        expect(mocks.removeClip).not.toHaveBeenCalled();
        expect(mocks.undoRippleInsertClip).not.toHaveBeenCalled();
    });
});
