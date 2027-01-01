import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { timeSignatureMapStore } from '#/modules/Transport/stores';

import { moveClip } from '../../../useCases/clip/moveClip';
import { handleMoveClip } from '../handleMoveClip';

type TestClip = { id: string; trackId: string; name: string; startBeat: number; endBeat: number; gain: number };
type TestTrackState = { tracks: { id: string; name: string; clips: TestClip[] }[] };

const mocks = vi.hoisted(() => ({
    getClipAutomationMoveState: vi.fn(),
    getTrackStoreState: vi.fn<() => TestTrackState | null>(),
    moveClip: vi.fn<() => boolean>(),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    getClipAutomationMoveState: mocks.getClipAutomationMoveState,
}));

vi.mock('../../../useCases/clip/moveClip', () => ({
    moveClip: mocks.moveClip,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('clipHandlers', () => {
    beforeEach(() => {
        mocks.getClipAutomationMoveState.mockReturnValue({ previous: [], next: [] });
    });
    afterEach(() => {
        timeSignatureMapStore.set({ changes: [] });
    });
    it('handleMoveClip forwards to moveClip use case', () => {
        mocks.moveClip.mockReturnValueOnce(true);

        expect(
            handleMoveClip.execute({
                type: 'moveClip',
                payload: { clipId: 'c1', trackId: 't1', startBeat: 4 },
            })
        ).toEqual({ status: 'written' });

        expect(moveClip).toHaveBeenCalledWith('c1', 't1', 4);
    });

    it('reports no-write when the move use case rejects the request', () => {
        mocks.moveClip.mockReturnValueOnce(false);

        expect(
            handleMoveClip.execute({
                type: 'moveClip',
                payload: { clipId: 'missing', trackId: 't1', startBeat: 4 },
            })
        ).toEqual({ status: 'no-write' });
    });

    it('handleMoveClip describes an inverse back to the pre-move position', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't0',
                    name: 'Vocals',
                    clips: [{ id: 'c1', trackId: 't0', name: 'Clip c1', startBeat: 2, endBeat: 6, gain: 1 }],
                },
                { id: 't1', name: 'Drums', clips: [] },
            ],
        });

        const desc = handleMoveClip.describe({
            type: 'moveClip',
            payload: { clipId: 'c1', trackId: 't1', startBeat: 4 },
        });

        expect(desc).toEqual({
            label: 'Move clip "Clip c1" to track "Drums" at 2.1.1',
            inverseAction: {
                type: 'restoreClipPlacement',
                payload: {
                    clipId: 'c1',
                    expected: { trackId: 't1', startBeat: 4, endBeat: 8, automationLanes: [], clipIndex: 0 },
                    replacement: { trackId: 't0', startBeat: 2, endBeat: 6, automationLanes: [], clipIndex: 0 },
                },
            },
            redoAction: {
                type: 'restoreClipPlacement',
                payload: {
                    clipId: 'c1',
                    expected: { trackId: 't0', startBeat: 2, endBeat: 6, automationLanes: [], clipIndex: 0 },
                    replacement: { trackId: 't1', startBeat: 4, endBeat: 8, automationLanes: [], clipIndex: 0 },
                },
            },
        });
    });

    it('handleMoveClip describes a null inverse when the clip is not found', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', name: 'Drums', clips: [] }] });

        const desc = handleMoveClip.describe({
            type: 'moveClip',
            payload: { clipId: 'missing', trackId: 't1', startBeat: 4 },
        });

        expect(desc).toEqual({
            label: 'Move clip to track "Drums" at 2.1.1',
            inverseAction: null,
        });
    });

    it('handleMoveClip omits the destination track when state is unavailable', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        const desc = handleMoveClip.describe({
            type: 'moveClip',
            payload: { clipId: 'c1', trackId: 't1', startBeat: 4 },
        });

        expect(desc).toEqual({
            label: 'Move clip at 2.1.1',
            inverseAction: null,
        });
    });

    it('handleMoveClip omits an unresolvable destination track but keeps the inverse', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't0',
                    name: 'Vocals',
                    clips: [{ id: 'c1', trackId: 't0', name: 'Clip c1', startBeat: 2, endBeat: 6, gain: 1 }],
                },
            ],
        });

        const desc = handleMoveClip.describe({
            type: 'moveClip',
            payload: { clipId: 'c1', trackId: 't1', startBeat: 4 },
        });

        expect(desc).toEqual({
            label: 'Move clip "Clip c1" at 2.1.1',
            inverseAction: {
                type: 'restoreClipPlacement',
                payload: {
                    clipId: 'c1',
                    expected: { trackId: 't1', startBeat: 4, endBeat: 8, automationLanes: [] },
                    replacement: { trackId: 't0', startBeat: 2, endBeat: 6, automationLanes: [] },
                },
            },
            redoAction: {
                type: 'restoreClipPlacement',
                payload: {
                    clipId: 'c1',
                    expected: { trackId: 't0', startBeat: 2, endBeat: 6, automationLanes: [] },
                    replacement: { trackId: 't1', startBeat: 4, endBeat: 8, automationLanes: [] },
                },
            },
        });
    });

    it('handleMoveClip formats the label through the active time signature meter', () => {
        timeSignatureMapStore.set({
            changes: [{ id: 'meter-3-4', beat: 0, numerator: 3, denominator: 4 }],
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't0',
                    name: 'Vocals',
                    clips: [{ id: 'c1', trackId: 't0', name: 'Clip c1', startBeat: 2, endBeat: 6, gain: 1 }],
                },
                { id: 't1', name: 'Drums', clips: [] },
            ],
        });

        const desc = handleMoveClip.describe({
            type: 'moveClip',
            payload: { clipId: 'c1', trackId: 't1', startBeat: 4 },
        });

        expect(desc.label).toBe('Move clip "Clip c1" to track "Drums" at 2.2.1');
    });

    it('detects an exact no-op and disables duplicate CRDT compensation', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't0',
                    name: 'Vocals',
                    clips: [{ id: 'c1', trackId: 't0', name: 'Clip c1', startBeat: 2, endBeat: 6, gain: 1 }],
                },
            ],
        });

        expect(
            handleMoveClip.isNoop?.({
                type: 'moveClip',
                payload: { clipId: 'c1', trackId: 't0', startBeat: 2 },
            })
        ).toBe(true);
        expect(handleMoveClip.requiresAbortCompensation).toBe(false);
        expect(handleMoveClip.undoable).toBe(true);
    });
});
