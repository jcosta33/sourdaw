import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { triggerScene } from '../triggerScene';
import { triggerSlot } from '../triggerSlot';

vi.mock('../triggerSlot', () => ({
    triggerSlot: vi.fn((id: string) =>
        loopStationStore.update(
            (state) =>
                state && {
                    ...state,
                    slots: state.slots.map((slot) => (slot.id === id ? { ...slot, state: 'playing' } : slot)),
                }
        )
    ),
}));

function makeSlot(id: string, column: number, state: LoopSlot['state']): LoopSlot {
    return {
        id,
        trackId: 't1',
        row: 0,
        column,
        state,
        lengthBeats: 4,
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
        layers:
            state === 'empty' ? [] : [{ id: `layer-${id}`, layerIndex: 0, recordedAt: '', muted: false, volume: 1 }],
    };
}

describe('triggerScene', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loopStationStore.set({
            slots: [],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        });
    });

    it('does not publish when no session is loaded', () => {
        loopStationStore.set(null);
        triggerScene(3);
        expect(loopStationStore.value).toBeNull();
    });

    it('publishes one scene snapshot with the launched and retired slots', () => {
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [
                makeSlot('recorded', 3, 'stopped'),
                makeSlot('empty', 3, 'empty'),
                makeSlot('playing', 1, 'playing'),
                makeSlot('overdub', 1, 'overdubbing'),
            ],
        });
        const subscriber = vi.fn();
        const unsubscribe = loopStationStore.subscribe(subscriber);
        try {
            triggerScene(3);
            expect(triggerSlot).toHaveBeenCalledExactlyOnceWith('recorded');
            expect(subscriber).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    activeScene: 3,
                    slots: [
                        expect.objectContaining({ id: 'recorded', state: 'playing' }),
                        expect.objectContaining({ id: 'empty', state: 'empty' }),
                        expect.objectContaining({ id: 'playing', state: 'stopped' }),
                        expect.objectContaining({ id: 'overdub', state: 'stopped' }),
                    ],
                })
            );
        } finally {
            unsubscribe();
        }
    });
});
