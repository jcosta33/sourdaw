import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LoopSlot, type LoopStationState, loopStationStore } from '../../../stores/loopStationStore';
import { setSlotOverdubFeedback } from '../setSlotOverdubFeedback';

function makeSlot(id: string, overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id,
        trackId: 'track-a',
        row: 0,
        column: 0,
        state: 'playing',
        lengthBeats: 4,
        layers: [
            {
                id: `${id}-layer-0`,
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
                muted: false,
                volume: 1,
            },
        ],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
        ...overrides,
    };
}

function makeState(slots: LoopSlot[]): LoopStationState {
    return {
        slots,
        sceneCount: 8,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    };
}

describe('setSlotOverdubFeedback', () => {
    beforeEach(() => {
        loopStationStore.set(makeState([makeSlot('slot-a'), makeSlot('slot-b', { row: 1 })]));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        loopStationStore.set(makeState([]));
    });

    it('stores lowered feedback levels (50 and 0) on the target slot without affecting siblings', () => {
        setSlotOverdubFeedback('slot-a', 50);

        expect(loopStationStore.value?.slots[0]?.overdubFeedback).toBe(50);
        expect('overdubFeedback' in loopStationStore.value!.slots[1]!).toBe(false);

        setSlotOverdubFeedback('slot-a', 0);

        expect(loopStationStore.value?.slots[0]?.overdubFeedback).toBe(0);
        expect('overdubFeedback' in loopStationStore.value!.slots[1]!).toBe(false);
    });

    it('omits overdubFeedback when reset back to 100', () => {
        setSlotOverdubFeedback('slot-a', 50);
        expect(loopStationStore.value?.slots[0]?.overdubFeedback).toBe(50);

        setSlotOverdubFeedback('slot-a', 100);

        const updatedSlot = loopStationStore.value!.slots[0]!;
        expect('overdubFeedback' in updatedSlot).toBe(false);
        expect(updatedSlot.overdubFeedback).toBeUndefined();
    });

    it('does not call loopStationStore.set when setting the same value', () => {
        setSlotOverdubFeedback('slot-a', 40);
        const setSpy = vi.spyOn(loopStationStore, 'set');

        setSlotOverdubFeedback('slot-a', 40);

        expect(setSpy).not.toHaveBeenCalled();

        setSlotOverdubFeedback('slot-a', 100);
        setSpy.mockClear();

        setSlotOverdubFeedback('slot-a', 100);

        expect(setSpy).not.toHaveBeenCalled();
    });

    it('does not call loopStationStore.set when the slot is missing or has no layers', () => {
        loopStationStore.set(makeState([makeSlot('empty-slot', { state: 'empty', layers: [], lengthBeats: 0 })]));
        const setSpy = vi.spyOn(loopStationStore, 'set');

        setSlotOverdubFeedback('missing-slot', 50);
        setSlotOverdubFeedback('empty-slot', 50);

        expect(setSpy).not.toHaveBeenCalled();
    });

    it.each([-1, 101, Number.NaN, Number.POSITIVE_INFINITY])(
        'does not call loopStationStore.set for invalid feedback %s',
        (invalid) => {
            const setSpy = vi.spyOn(loopStationStore, 'set');

            setSlotOverdubFeedback('slot-a', invalid);

            expect(setSpy).not.toHaveBeenCalled();
            expect('overdubFeedback' in loopStationStore.value!.slots[0]!).toBe(false);
        }
    );
});
