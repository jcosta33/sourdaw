import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type LoopStationState } from '../../../stores/loopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { undoLastLayer } from '../undoLastLayer';

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn<(state: import('../../../stores/loopStationStore').LoopStationState) => void>(),
}));

vi.mock('../../../stores/loopStationStore', () => ({
    loopStationStore: loopStationStoreMock,
}));

function emptyLoopState(): LoopStationState {
    return {
        slots: [],
        sceneCount: 8,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    };
}

describe('undoLastLayer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('drops last layer, clears slot, and drops overdubFeedback when no layers remain', async () => {
        loopStationStoreMock.value = {
            ...emptyLoopState(),
            slots: [
                {
                    id: 's1',
                    trackId: 't',
                    row: 0,
                    column: 0,
                    state: 'playing',
                    lengthBeats: 4,
                    recordedBeatsPerBar: 3,
                    overdubFeedback: 45,
                    layers: [
                        {
                            id: 'L1',
                            layerIndex: 0,
                            recordedAt: '',
                            muted: false,
                            volume: 1,
                        },
                    ],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                    fadeBeats: 0.125,
                },
            ],
        };

        await undoLastLayer('s1');

        const next = vi.mocked(loopStationStore.set).mock.calls[0]![0] as LoopStationState;
        expect(next.slots[0]!.layers).toHaveLength(0);
        expect(next.slots[0]!.state).toBe('empty');
        expect('overdubFeedback' in next.slots[0]!).toBe(false);
        expect('recordedBeatsPerBar' in next.slots[0]!).toBe(false);
    });

    it('does not update the store when no session is loaded', async () => {
        loopStationStoreMock.value = null;

        await undoLastLayer('s1');

        expect(loopStationStore.set).not.toHaveBeenCalled();
    });

    it('leaves a slot with no layers untouched', async () => {
        loopStationStoreMock.value = {
            ...emptyLoopState(),
            slots: [
                {
                    id: 's1',
                    trackId: 't',
                    row: 0,
                    column: 0,
                    state: 'empty',
                    lengthBeats: 0,
                    layers: [],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                    fadeBeats: 0.125,
                },
            ],
        };

        await undoLastLayer('s1');

        expect(loopStationStore.set).not.toHaveBeenCalled();
        expect(loopStationStoreMock.value.slots[0]).toMatchObject({ state: 'empty', layers: [] });
    });

    it('drops only the top layer and keeps the current state when other layers remain', async () => {
        loopStationStoreMock.value = {
            ...emptyLoopState(),
            slots: [
                {
                    id: 's1',
                    trackId: 't',
                    row: 0,
                    column: 0,
                    state: 'playing',
                    lengthBeats: 4,
                    recordedBeatsPerBar: 3,
                    layers: [
                        { id: 'L1', layerIndex: 0, recordedAt: '', muted: false, volume: 1 },
                        { id: 'L2', layerIndex: 1, recordedAt: '', muted: false, volume: 1 },
                    ],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                    fadeBeats: 0.125,
                },
            ],
        };

        await undoLastLayer('s1');

        const next = vi.mocked(loopStationStore.set).mock.calls[0]![0] as LoopStationState;
        expect(next.slots[0]!.layers).toEqual([{ id: 'L1', layerIndex: 0, recordedAt: '', muted: false, volume: 1 }]);
        expect(next.slots[0]!.state).toBe('playing');
        expect(next.slots[0]!.recordedBeatsPerBar).toBe(3);
    });
});
