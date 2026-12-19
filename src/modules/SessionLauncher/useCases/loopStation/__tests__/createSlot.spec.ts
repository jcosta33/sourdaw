import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type LoopStationState } from '../../../stores/loopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { createSlot } from '../createSlot';

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn(),
}));

vi.mock('../../../stores/loopStationStore', () => ({
    loopStationStore: loopStationStoreMock,
}));

describe('createSlot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('appends a slot when store state exists', () => {
        const baseState: LoopStationState = {
            slots: [],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        };

        loopStationStoreMock.value = baseState;

        createSlot('track-1', 0, 0);

        expect(loopStationStore.set).toHaveBeenCalledTimes(1);
        const nextState = vi.mocked(loopStationStore.set).mock.calls[0]![0] as LoopStationState;
        expect(nextState.slots).toHaveLength(1);
        expect(nextState.slots[0]!.trackId).toBe('track-1');
    });
});
