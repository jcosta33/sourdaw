import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { handleDeleteTime } from '../handleDeleteTime';

const mocks = vi.hoisted(() => ({
    deleteTime: vi.fn(),
    executeSelectedTimeRangeDeletion: vi.fn(),
    getTrackStoreState: vi.fn(),
    reverseRestorePlan: vi.fn(),
}));

vi.mock('../../../useCases/timeOperations/deleteTime', () => ({
    deleteTime: mocks.deleteTime,
}));
vi.mock('../../../useCases/clipEditing/executeSelectedTimeRangeDeletion', () => ({
    executeSelectedTimeRangeDeletion: mocks.executeSelectedTimeRangeDeletion,
}));
vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));
vi.mock('../../../useCases/timeOperations/reverseRestorePlan', () => ({
    reverseRestorePlan: mocks.reverseRestorePlan,
}));

const action = { type: 'deleteTime' as const, payload: { startBeat: 4, endBeat: 8 } };

describe('handleDeleteTime', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
    });

    it('executes deleteTime with the provided payload', () => {
        mocks.deleteTime.mockReturnValue({ status: 'no-change', hasChanges: false, inversePlan: null });

        void handleDeleteTime.execute(action);

        expect(mocks.deleteTime).toHaveBeenCalledWith(4, 8);
    });

    it('provides a description', () => {
        const desc = handleDeleteTime.describe(action);
        expect(desc.label).toBe('Delete time');
    });

    it('is undoable', () => {
        expect(handleDeleteTime.undoable).toBe(true);
    });

    it('finalizes the inverse and redo plan the describe result carries once the delete applies', () => {
        const inversePlan = { version: 1, scope: 'global', marker: 'undo-plan' };
        const redoPlan = { version: 1, scope: 'global', marker: 'redo-plan' };
        mocks.deleteTime.mockReturnValue({ status: 'applied', hasChanges: true, inversePlan });
        mocks.reverseRestorePlan.mockReturnValue(redoPlan);

        const description = handleDeleteTime.describe(action);
        const result = handleDeleteTime.execute(action);

        expect(mocks.reverseRestorePlan).toHaveBeenCalledWith(inversePlan);
        expect(description.inverseAction).toEqual({
            type: 'restoreTimeOperationState',
            payload: { plan: inversePlan },
        });
        expect(description.redoAction).toEqual({
            type: 'restoreTimeOperationState',
            payload: { plan: redoPlan },
        });
        // The undo plan and the redo plan must diverge — a handler that carried the same
        // plan on both sides would undo and redo into the exact same project state.
        expect(description.inverseAction).not.toEqual(description.redoAction);
        expect(result).toEqual({ status: 'written' });
    });

    it('emits no inverse and reports no-write when the delete does not apply', () => {
        mocks.deleteTime.mockReturnValue({ status: 'no-change', hasChanges: false, inversePlan: null });

        const description = handleDeleteTime.describe(action);
        const result = handleDeleteTime.execute(action);

        expect(description.inverseAction).toBeNull();
        expect(description.redoAction).toBeUndefined();
        expect(result).toEqual({ status: 'no-write' });
    });

    it('routes selected-track deleteTime through executeSelectedTimeRangeDeletion without calling global deleteTime', () => {
        const selectedAction = {
            type: 'deleteTime' as const,
            payload: { startBeat: 2, endBeat: 6, trackIds: ['t1'] },
        };
        const inversePlan = { version: 1, scope: 'selected-range', marker: 'undo-selected' };
        const redoPlan = { version: 1, scope: 'selected-range', marker: 'redo-selected' };
        mocks.executeSelectedTimeRangeDeletion.mockReturnValue({
            status: 'applied',
            hasChanges: true,
            inversePlan,
        });
        mocks.reverseRestorePlan.mockReturnValue(redoPlan);

        const description = handleDeleteTime.describe(selectedAction);
        const result = handleDeleteTime.execute(selectedAction);

        expect(description.label).toBe('Delete Time Range');
        expect(mocks.deleteTime).not.toHaveBeenCalled();
        expect(mocks.executeSelectedTimeRangeDeletion).toHaveBeenCalledWith({
            startBeat: 2,
            endBeat: 6,
            trackIds: ['t1'],
        });
        expect(description.inverseAction).toEqual({
            type: 'restoreTimeOperationState',
            payload: { plan: inversePlan },
        });
        expect(description.redoAction).toEqual({
            type: 'restoreTimeOperationState',
            payload: { plan: redoPlan },
        });
        expect(result).toEqual({ status: 'written' });
    });

    it('clears inverse and reports no-write when selected-track deletion makes no change', () => {
        const selectedAction = {
            type: 'deleteTime' as const,
            payload: { startBeat: 2, endBeat: 6, trackIds: ['t1'] },
        };
        mocks.executeSelectedTimeRangeDeletion.mockReturnValue({
            status: 'no-change',
            hasChanges: false,
            inversePlan: null,
        });

        const description = handleDeleteTime.describe(selectedAction);
        const result = handleDeleteTime.execute(selectedAction);

        expect(description.inverseAction).toBeNull();
        expect(description.redoAction).toBeUndefined();
        expect(result).toEqual({ status: 'no-write' });
    });

    it('treats empty selected trackIds as a silent noop', () => {
        const emptyAction = { type: 'deleteTime' as const, payload: { startBeat: 2, endBeat: 6, trackIds: [] } };
        expect(handleDeleteTime.isNoop?.(emptyAction)).toBe(true);
        expect(
            handleDeleteTime.isNoop?.({ type: 'deleteTime', payload: { startBeat: 2, endBeat: 6, trackIds: ['t1'] } })
        ).toBe(false);
    });

    it('refuses malformed, untrimmed, empty-string, or duplicate trackIds', () => {
        for (const trackIds of [[''], ['  '], [' t1'], ['t1', 't1'], 't1']) {
            const invalidAction = {
                type: 'deleteTime' as const,
                payload: { startBeat: 2, endBeat: 6, trackIds: trackIds as string[] },
            };
            const context = { actions: [invalidAction], actionIndex: 0 };
            expect(handleDeleteTime.validate?.(invalidAction, context)).toBe(false);
            expect(handleDeleteTime.validationRefusalReason?.(invalidAction, context)).toBeTruthy();
        }
    });

    it('refuses frozen selected tracks and locked overlapping clips on selected tracks while ignoring unselected peers', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                TrackDummy.create({
                    id: 'selected-open',
                    name: 'Selected Open',
                    clips: [
                        ClipDummy.create({
                            id: 'locked-overlap',
                            trackId: 'selected-open',
                            startBeat: 3,
                            endBeat: 5,
                            locked: true,
                        }),
                        ClipDummy.create({
                            id: 'locked-after',
                            trackId: 'selected-open',
                            startBeat: 8,
                            endBeat: 12,
                            locked: true,
                        }),
                    ],
                }),
                TrackDummy.create({
                    id: 'selected-clean',
                    name: 'Selected Clean',
                    clips: [
                        ClipDummy.create({
                            id: 'locked-after-clean',
                            trackId: 'selected-clean',
                            startBeat: 8,
                            endBeat: 12,
                            locked: true,
                        }),
                    ],
                }),
                TrackDummy.create({
                    id: 'selected-frozen',
                    name: 'Selected Frozen',
                    frozen: true,
                    clips: [],
                }),
                TrackDummy.create({
                    id: 'unselected-frozen',
                    name: 'Unselected Frozen',
                    frozen: true,
                    clips: [
                        ClipDummy.create({
                            id: 'unselected-locked',
                            trackId: 'unselected-frozen',
                            startBeat: 2,
                            endBeat: 6,
                            locked: true,
                        }),
                    ],
                }),
            ],
        });

        expect(
            handleDeleteTime.admitForwardDispatch?.({
                type: 'deleteTime',
                payload: { startBeat: 2, endBeat: 6, trackIds: ['selected-open'] },
            })
        ).toContain('locked');
        expect(
            handleDeleteTime.admitForwardDispatch?.({
                type: 'deleteTime',
                payload: { startBeat: 2, endBeat: 6, trackIds: ['selected-frozen'] },
            })
        ).toContain('frozen');
        expect(
            handleDeleteTime.admitForwardDispatch?.({
                type: 'deleteTime',
                payload: { startBeat: 2, endBeat: 6, trackIds: ['selected-clean'] },
            })
        ).toBeNull();
    });
});
