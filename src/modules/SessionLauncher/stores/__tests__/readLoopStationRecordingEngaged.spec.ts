import { beforeEach, describe, expect, it } from 'vitest';

import { loopStationStore, type LoopSlot, type LoopSlotState } from '../loopStationStore';
import { readLoopStationRecordingEngaged } from '../readLoopStationRecordingEngaged';

const slot = (id: string, state: LoopSlotState): LoopSlot => ({
    id,
    trackId: 't1',
    row: 0,
    column: 0,
    state,
    lengthBeats: 4,
    layers: [],
    loopCount: 0,
    volume: 1,
    quantize: true,
    fadeBeats: 0,
});

const setSlots = (slots: LoopSlot[]) => {
    loopStationStore.set({
        slots,
        sceneCount: 8,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    });
};

describe('readLoopStationRecordingEngaged', () => {
    beforeEach(() => {
        setSlots([]);
    });

    it('is false with no slots', () => {
        expect(readLoopStationRecordingEngaged()).toBe(false);
    });

    it.each<{ state: LoopSlotState; engaged: boolean }>([
        { state: 'empty', engaged: false },
        { state: 'waiting', engaged: true },
        { state: 'queuedRecord', engaged: true },
        { state: 'recording', engaged: true },
        { state: 'queuedFinish', engaged: true },
        { state: 'finishing', engaged: true },
        { state: 'ready', engaged: false },
        { state: 'playing', engaged: false },
        { state: 'overdubbing', engaged: true },
        { state: 'stopped', engaged: false },
    ])('is $engaged for a $state slot', ({ state, engaged }) => {
        setSlots([slot('a', state)]);

        expect(readLoopStationRecordingEngaged()).toBe(engaged);
    });

    it('is true when one slot among idle ones is recording', () => {
        setSlots([slot('a', 'playing'), slot('b', 'recording'), slot('c', 'empty')]);

        expect(readLoopStationRecordingEngaged()).toBe(true);
    });
});
