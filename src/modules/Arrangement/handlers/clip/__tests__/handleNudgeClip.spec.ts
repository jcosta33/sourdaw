import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { type AppAction } from '#/utils/handlerContract';

import { handleNudgeClip } from '../handleNudgeClip';

const mocks = vi.hoisted(() => ({
    nudgeClip: vi.fn(),
    getTrackStoreState: vi.fn<
        () => {
            tracks: { id: string; clips: { id: string; trackId?: string; startBeat: number; endBeat?: number }[] }[];
        } | null
    >(),
}));

vi.mock('../../../useCases/clipEditing/nudgeClip', () => ({
    nudgeClip: mocks.nudgeClip,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleNudgeClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
        automationStore.set({ lanes: [] });
    });

    afterEach(() => {
        automationStore.set({ lanes: [] });
    });

    it('executes nudgeClip with the provided payload', () => {
        void handleNudgeClip.execute({
            type: 'nudgeClip',
            payload: { clipId: 'c1', beats: 1.5 },
        });

        expect(mocks.nudgeClip).toHaveBeenCalledWith('c1', 1.5);
    });

    it('provides a description reflecting direction', () => {
        const desc1 = handleNudgeClip.describe({
            type: 'nudgeClip',
            payload: { clipId: 'c1', beats: 0.5 },
        });
        expect(desc1.label).toBe('Nudge clip right');

        const desc2 = handleNudgeClip.describe({
            type: 'nudgeClip',
            payload: { clipId: 'c1', beats: -0.5 },
        });
        expect(desc2.label).toBe('Nudge clip left');
    });

    it('describes an inverse nudge of the negated applied delta', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', startBeat: 2, endBeat: 6 }] }],
        });

        const desc = handleNudgeClip.describe({
            type: 'nudgeClip',
            payload: { clipId: 'c1', beats: 1.5 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'nudgeClip',
            payload: {
                clipId: 'c1',
                beats: -1.5,
                expectedPlacement: { startBeat: 3.5, endBeat: 7.5 },
                placement: { startBeat: 2, endBeat: 6 },
                expectedAutomationLanes: [],
                automationLanes: [],
            },
        });
    });

    it('describes an inverse of the post-clamp delta when the forward nudge clamps at beat 0', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', startBeat: 0.5, endBeat: 4.5 }] }],
        });

        const desc = handleNudgeClip.describe({
            type: 'nudgeClip',
            payload: { clipId: 'c1', beats: -1 },
        });

        // Forward nudge applies only -0.5 (clamped at 0); the inverse must be
        // +0.5, not +1, or undo/redo drift the clip's notes off its rectangle.
        expect(desc.inverseAction).toEqual({
            type: 'nudgeClip',
            payload: {
                clipId: 'c1',
                beats: 0.5,
                expectedPlacement: { startBeat: 0, endBeat: 4 },
                placement: { startBeat: 0.5, endBeat: 4.5 },
                expectedAutomationLanes: [],
                automationLanes: [],
            },
        });
    });

    it('describes a null inverse when the clip is not found', () => {
        const desc = handleNudgeClip.describe({
            type: 'nudgeClip',
            payload: { clipId: 'missing', beats: 1 },
        });

        expect(desc.inverseAction).toBeNull();
    });

    it('refuses a nudge whose expected start is not the live start, and runs one whose start holds', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', startBeat: 2, endBeat: 6 }] }],
        });
        mocks.nudgeClip.mockReturnValue(true);

        expect(
            handleNudgeClip.execute({
                type: 'nudgeClip',
                payload: { clipId: 'c1', beats: 1, expectedStartBeat: 5 },
            })
        ).toEqual({ status: 'conflict' });
        expect(mocks.nudgeClip).not.toHaveBeenCalled();

        expect(
            handleNudgeClip.execute({
                type: 'nudgeClip',
                payload: { clipId: 'c1', beats: 1, expectedStartBeat: 2 },
            })
        ).toEqual({ status: 'written' });
        expect(mocks.nudgeClip).toHaveBeenCalledWith('c1', 1);
    });

    it('describes prefix-projected automation lanes for a second nudge in a batch', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', clips: [{ id: 'c1', trackId: 't1', startBeat: 1, endBeat: 9 }] }],
        });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    clipId: 'c1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [
                        { id: 'p1', beat: 0.5, value: 0.25, curve: 'linear', tension: 0 },
                        { id: 'p2', beat: 1.25, value: 0.75, curve: 'linear', tension: 0 },
                    ],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });

        const actions: AppAction[] = [
            { type: 'nudgeClip', payload: { clipId: 'c1', beats: -2 } },
            { type: 'nudgeClip', payload: { clipId: 'c1', beats: 1 } },
        ];
        const desc = handleNudgeClip.describe(actions[1] as Extract<AppAction, { type: 'nudgeClip' }>, {
            actions,
            actionIndex: 1,
        });

        expect(desc.inverseAction).toEqual({
            type: 'nudgeClip',
            payload: {
                clipId: 'c1',
                beats: -1,
                expectedPlacement: { startBeat: 1, endBeat: 9 },
                placement: { startBeat: 0, endBeat: 8 },
                expectedAutomationLanes: [
                    {
                        id: 'lane-1',
                        trackId: 't1',
                        points: [
                            { id: 'p1', beat: 1, value: 0.25, curve: 'linear', tension: 0 },
                            { id: 'p2', beat: 1.25, value: 0.75, curve: 'linear', tension: 0 },
                        ],
                    },
                ],
                automationLanes: [
                    {
                        id: 'lane-1',
                        trackId: 't1',
                        points: [
                            { id: 'p1', beat: 0, value: 0.25, curve: 'linear', tension: 0 },
                            { id: 'p2', beat: 0.25, value: 0.75, curve: 'linear', tension: 0 },
                        ],
                    },
                ],
            },
        });
    });

    it('is undoable', () => {
        expect(handleNudgeClip.undoable).toBe(true);
    });
});
