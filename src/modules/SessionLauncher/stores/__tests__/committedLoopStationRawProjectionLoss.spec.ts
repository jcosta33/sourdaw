import { describe, expect, it } from 'vitest';

import { findAutomergeStorageRawProjectionLosses } from '#/infra/store/storage/createAutomergeStorage';

import { committedLoopStationStore } from '../committedLoopStationStore';

function legacySlot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'slot-1',
        trackId: 'track-1',
        row: 0,
        column: 0,
        lengthBeats: 4,
        recordedBeatsPerBar: 4,
        audioBufferId: 'layer-2',
        layers: [
            {
                id: 'layer-1',
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
                muted: false,
                volume: 1,
            },
            {
                id: 'layer-2',
                layerIndex: 1,
                recordedAt: '2026-12-10T12:01:00.000Z',
                muted: true,
                volume: 0.25,
                mixedOverdub: true,
            },
        ],
        volume: 0.75,
        quantize: true,
        fadeBeats: 0.125,
        ...overrides,
    };
}

function findLoopStationLosses(loopStation: unknown): string[] {
    return findAutomergeStorageRawProjectionLosses({
        docId: 'root',
        document: { loopStation },
    });
}

describe('committedLoopStationStore raw projection loss', () => {
    it('registers the store sanitizer and discards valid retired legacy fields without reporting loss', () => {
        expect(committedLoopStationStore.value).toEqual({ slots: [] });
        expect(findLoopStationLosses({ slots: [legacySlot()] })).toEqual([]);
    });

    it.each([
        { label: 'unknown station key', loopStation: { slots: [legacySlot()], extraStationKey: true } },
        { label: 'unknown slot key', loopStation: { slots: [legacySlot({ extraSlotKey: true })] } },
        {
            label: 'unknown layer key',
            loopStation: {
                slots: [
                    legacySlot({
                        audioBufferId: 'layer-1',
                        layers: [
                            {
                                id: 'layer-1',
                                layerIndex: 0,
                                recordedAt: '2026-12-10T12:00:00.000Z',
                                extraLayerKey: true,
                            },
                        ],
                    }),
                ],
            },
        },
        { label: 'negative fadeBeats', loopStation: { slots: [legacySlot({ fadeBeats: -1 })] } },
        {
            label: 'non-boolean layer muted',
            loopStation: {
                slots: [
                    legacySlot({
                        audioBufferId: 'layer-1',
                        layers: [
                            {
                                id: 'layer-1',
                                layerIndex: 0,
                                recordedAt: '2026-12-10T12:00:00.000Z',
                                muted: 'false',
                            },
                        ],
                    }),
                ],
            },
        },
        {
            label: 'out-of-range layer volume',
            loopStation: {
                slots: [
                    legacySlot({
                        audioBufferId: 'layer-1',
                        layers: [
                            {
                                id: 'layer-1',
                                layerIndex: 0,
                                recordedAt: '2026-12-10T12:00:00.000Z',
                                volume: 2,
                            },
                        ],
                    }),
                ],
            },
        },
    ])('still reports raw projection loss on $label', ({ loopStation }) => {
        expect(findLoopStationLosses(loopStation)).toEqual(['loopStation']);
    });
});
