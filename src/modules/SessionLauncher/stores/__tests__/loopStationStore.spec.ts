import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { loopStationStore, type LoopLayer, type LoopSlot } from '../loopStationStore';

describe('loopStationStore', () => {
    beforeEach(() => {
        loopStationStore.set({
            slots: [],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        });
    });

    it('should have initial state', () => {
        expect(loopStationStore.value?.slots).toHaveLength(0);
        expect(loopStationStore.value?.sceneCount).toBe(8);
    });

    it('defaults recordQuantization to bar', async () => {
        vi.resetModules();
        const { loopStationStore: freshStore } = await import('../loopStationStore');

        expect(freshStore.value?.recordQuantization).toBe('bar');
    });

    it('retires fadeBeats from LoopSlot and muted/volume from LoopLayer at the type level', () => {
        expectTypeOf<LoopSlot>().not.toHaveProperty('fadeBeats');
        expectTypeOf<LoopSlot>().toHaveProperty('volume');
        expectTypeOf<LoopLayer>().not.toHaveProperty('muted');
        expectTypeOf<LoopLayer>().not.toHaveProperty('volume');
    });

    it('should update state', () => {
        loopStationStore.update((state) => ({ ...state!, armed: true }));
        expect(loopStationStore.value?.armed).toBe(true);
    });
});
