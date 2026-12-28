import { describe, it, expect, vi, beforeEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';

import { handleEditLoopStationSlot } from '../../../handlers/sessionLauncher/handleEditLoopStationSlot';
import { loopStationStore, type LoopStationState } from '../../../stores/loopStationStore';
import { createSlot } from '../createSlot';

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn(),
}));

vi.mock('../../../stores/loopStationStore', () => ({
    loopStationStore: loopStationStoreMock,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track-1', kind: 'audio' }],
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    DOC_PREFIX_ROOT: 'root',
    captureProjectRootIdentity: () => 'create-slot-project',
}));

describe('createSlot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('appends a slot when store state exists', async () => {
        const baseState: LoopStationState = {
            slots: [],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        };

        loopStationStoreMock.value = baseState;

        vi.mocked(executeUserAppAction).mockImplementationOnce(async (action, options) => {
            if (action.type !== 'editLoopStationSlot' || !options?.shouldExecute?.()) {
                throw new Error('The create-slot gesture was not admitted.');
            }
            const result = await handleEditLoopStationSlot.execute(action);
            if (result?.status !== 'written' || !options.shouldCommit?.()) {
                throw new Error('The create-slot action did not commit.');
            }
            await result.afterCommit?.();
        });

        await createSlot('track-1', 0, 0);

        expect(loopStationStore.set).toHaveBeenCalledTimes(1);
        const nextState = vi.mocked(loopStationStore.set).mock.calls[0]![0] as LoopStationState;
        expect(nextState.slots).toHaveLength(1);
        expect(nextState.slots[0]!.trackId).toBe('track-1');
    });
});
