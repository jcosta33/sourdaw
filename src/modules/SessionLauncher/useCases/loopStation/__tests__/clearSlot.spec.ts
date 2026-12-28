import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type LoopSlot, type LoopStationState } from '../../../stores/loopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { clearSlot } from '../clearSlot';

const executeLoopSlotGesture = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../executeLoopSlotGesture', () => ({ executeLoopSlotGesture }));

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn(),
}));

vi.mock('../../../stores/loopStationStore', () => ({
    loopStationStore: loopStationStoreMock,
}));

describe('clearSlot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('requests Clear with the matching slot and its exact committed buffer', async () => {
        const slot: LoopSlot = {
            id: 'slot-a',
            trackId: 't1',
            row: 0,
            column: 0,
            state: 'playing',
            lengthBeats: 4,
            audioBufferId: 'L1',
            layers: [{ id: 'L1', layerIndex: 0, recordedAt: '', muted: false, volume: 1 }],
            loopCount: 1,
            volume: 1,
            quantize: true,
            fadeBeats: 0.125,
        };
        const baseState: LoopStationState = {
            slots: [slot],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        };

        loopStationStoreMock.value = baseState;

        await clearSlot('slot-a');

        expect(executeLoopSlotGesture).toHaveBeenCalledExactlyOnceWith({
            kind: 'clear',
            slotId: 'slot-a',
            expectedBufferId: 'L1',
        });
        expect(loopStationStore.set).not.toHaveBeenCalled();
    });
});
