import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PROCESSOR_PARAM_DEFAULTS } from '../../models/ProcessorCatalog';
import { createYeastProcessorProjection } from '../../models/YeastProcessorProjection';

const store = vi.hoisted(() => ({
    value: {
        processors: [],
        uiLevel: 1 as const,
    },
    set: vi.fn(),
}));

const setProjection = vi.hoisted(() => vi.fn());

vi.mock('../../stores/yeastStore', () => ({
    yeastStore: store,
    // Groove-assignment reconcile reads the union of every rack; the mocked
    // store's value is the only one these tests carry.
    readAllYeastRacks: () => [store.value ?? { processors: [], uiLevel: 1 }],
    readAllYeastRackEntries: () => [{ deviceId: 'device-a', state: store.value ?? { processors: [], uiLevel: 1 } }],
    LEGACY_SHARED_RACK_DEVICE_ID: '__legacy_shared_rack__',
    // Every edit addresses the active rack the mocked store holds.
    nonActiveYeastDeviceId: () => null,
}));
vi.mock('../readReachableYeastDeviceIds', () => ({
    readReachableYeastDeviceIds: () => new Set(['device-a']),
}));

vi.mock('../../engine/yeastRuntime', () => ({
    setYeastRuntimeProjection: setProjection,
}));

const { addYeastProcessor } = await import('../addYeastProcessor');

describe('addYeastProcessor — projection/runtime ownership', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        store.value = { processors: [], uiLevel: 1 };
        vi.stubGlobal('crypto', { randomUUID: () => 'uuid-1' });
    });

    it('writes serializable projection state and publishes the same snapshot to the runtime', () => {
        addYeastProcessor(null, 'arpeggiator');

        expect(store.set).toHaveBeenCalledWith({
            processors: [
                {
                    id: 'arpeggiator-uuid-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: PROCESSOR_PARAM_DEFAULTS.arpeggiator,
                },
            ],
            uiLevel: 1,
        });
        expect(setProjection).toHaveBeenCalledWith([
            {
                id: 'arpeggiator-uuid-1',
                type: 'arpeggiator',
                bypassed: false,
                params: PROCESSOR_PARAM_DEFAULTS.arpeggiator,
            },
        ]);
    });

    it('strips legacy Chord Memory command keys while retaining durable parameters', () => {
        expect(
            createYeastProcessorProjection([
                {
                    id: 'cm-1',
                    type: 'chordMemory',
                    bypassed: false,
                    params: { learn: 1, clear: 1, transpose_mode: 0 },
                },
            ])
        ).toEqual([
            {
                id: 'cm-1',
                type: 'chordMemory',
                bypassed: false,
                params: { transpose_mode: 0 },
            },
        ]);
    });
});
