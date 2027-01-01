import { beforeEach, describe, expect, it } from 'vitest';

import { loopStationStore, type LoopSlot, type LoopSlotState } from '../loopStationStore';
import { readLoopStationNativeLoopBusy } from '../readLoopStationNativeLoopBusy';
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

    it.each<{ state: LoopSlotState; busy: boolean }>([
        { state: 'empty', busy: false },
        { state: 'waiting', busy: true },
        { state: 'queuedRecord', busy: true },
        { state: 'recording', busy: true },
        { state: 'queuedFinish', busy: true },
        { state: 'finishing', busy: true },
        { state: 'ready', busy: false },
        { state: 'playing', busy: true },
        { state: 'overdubbing', busy: true },
        { state: 'stopped', busy: false },
    ])('reports native loop eligibility for a $state slot', ({ state, busy }) => {
        setSlots([slot('a', state)]);
        expect(readLoopStationNativeLoopBusy()).toBe(busy);
    });

    it('blocks a synced arm but not an unsynced arm', () => {
        const state = loopStationStore.value!;
        loopStationStore.set({ ...state, armed: true, syncToTransport: true });
        expect(readLoopStationNativeLoopBusy()).toBe(true);
        loopStationStore.set({ ...state, armed: true, syncToTransport: false });
        expect(readLoopStationNativeLoopBusy()).toBe(false);
    });
});
