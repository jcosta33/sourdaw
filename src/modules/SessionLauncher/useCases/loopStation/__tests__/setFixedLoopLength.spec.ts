import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type LoopStationState } from '../../../stores/loopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { MAX_FIXED_LOOP_BARS, setFixedLoopLength } from '../setFixedLoopLength';

const loopStationStoreMock = vi.hoisted(() => ({
    value: null as import('../../../stores/loopStationStore').LoopStationState | null,
    set: vi.fn(),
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

describe('setFixedLoopLength', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('writes fixedLoopLengthBars', () => {
        loopStationStoreMock.value = emptyLoopState();

        setFixedLoopLength(8);

        expect(loopStationStore.set).toHaveBeenCalledWith(expect.objectContaining({ fixedLoopLengthBars: 8 }));
    });
    it.each([2.5, Number.NaN, Infinity, MAX_FIXED_LOOP_BARS + 1])(
        'keeps the committed bar count for an invalid draft (%s)',
        (draft) => {
            loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 12 };

            expect(setFixedLoopLength(draft)).toBe(12);
            expect(loopStationStore.set).not.toHaveBeenCalled();
        }
    );

    it('clamps a negative integer to the zero/manual setting', () => {
        loopStationStoreMock.value = { ...emptyLoopState(), fixedLoopLengthBars: 12 };

        expect(setFixedLoopLength(-7)).toBe(0);
        expect(loopStationStore.set).toHaveBeenCalledWith(expect.objectContaining({ fixedLoopLengthBars: 0 }));
    });
});
