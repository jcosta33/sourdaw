import { describe, expect, expectTypeOf, it } from 'vitest';

import {
    type CommittedLoopLayer,
    type CommittedLoopSlot,
    discardRetiredLoopStationRawFields,
    isCommittedLoopSlot,
    isCommittedLoopStation,
    readCommittedLoopSlot,
    readCommittedLoopStation,
} from '../loopStationProjectData';

function slotWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'slot-1',
        trackId: 'track-1',
        row: 0,
        column: 0,
        lengthBeats: 4,
        audioBufferId: 'layer-1',
        layers: [
            {
                id: 'layer-1',
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
            },
        ],
        volume: 1,
        quantize: true,
        ...overrides,
    };
}

describe('loopStationProjectData', () => {
    it('retires fadeBeats from CommittedLoopSlot and muted/volume from CommittedLoopLayer at the type level', () => {
        expectTypeOf<CommittedLoopSlot>().not.toHaveProperty('fadeBeats');
        expectTypeOf<CommittedLoopSlot>().toHaveProperty('volume');
        expectTypeOf<CommittedLoopLayer>().not.toHaveProperty('muted');
        expectTypeOf<CommittedLoopLayer>().not.toHaveProperty('volume');
    });

    it('accepts omitted recordedBeatsPerBar for legacy loops', () => {
        const slot = slotWith();

        expect(isCommittedLoopSlot(slot)).toBe(true);
        expect(readCommittedLoopStation({ slots: [slot] })).toEqual({
            slots: [slot as CommittedLoopSlot],
        });
    });

    it.each([null, 3, 2.5, 4])('accepts valid recordedBeatsPerBar (%s)', (recordedBeatsPerBar) => {
        const slot = slotWith({ recordedBeatsPerBar });

        expect(isCommittedLoopSlot(slot)).toBe(true);
        expect(readCommittedLoopStation({ slots: [slot] })).toEqual({
            slots: [slot as CommittedLoopSlot],
        });
    });

    it.each([undefined, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, '3', true, {}])(
        'rejects invalid recordedBeatsPerBar (%s)',
        (recordedBeatsPerBar) => {
            const slot = slotWith({ recordedBeatsPerBar });

            expect(isCommittedLoopSlot(slot)).toBe(false);
            expect(() => readCommittedLoopStation({ slots: [slot] })).toThrow(
                'Invalid committed Loop Station project data'
            );
        }
    );

    it('validates and strips legacy fadeBeats, layer.muted, and layer.volume when reading', () => {
        const legacySlot = slotWith({
            recordedBeatsPerBar: 3,
            audioBufferId: 'layer-2',
            fadeBeats: 0.125,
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
        });

        expect(isCommittedLoopSlot(legacySlot)).toBe(true);
        expect(isCommittedLoopStation({ slots: [legacySlot] })).toBe(true);

        const canonicalSlot = readCommittedLoopSlot(legacySlot);
        const canonicalStation = readCommittedLoopStation({ slots: [legacySlot] });
        const expectedCanonical: CommittedLoopSlot = {
            id: 'slot-1',
            trackId: 'track-1',
            row: 0,
            column: 0,
            lengthBeats: 4,
            recordedBeatsPerBar: 3,
            audioBufferId: 'layer-2',
            layers: [
                {
                    id: 'layer-1',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                },
                {
                    id: 'layer-2',
                    layerIndex: 1,
                    recordedAt: '2026-12-10T12:01:00.000Z',
                    mixedOverdub: true,
                },
            ],
            volume: 1,
            quantize: true,
        };

        expect(canonicalSlot).toEqual(expectedCanonical);
        expect(canonicalStation).toEqual({ slots: [expectedCanonical] });
        expect('fadeBeats' in canonicalSlot).toBe(false);
        for (const layer of canonicalSlot.layers) {
            expect('muted' in layer).toBe(false);
            expect('volume' in layer).toBe(false);
        }
        for (const layer of canonicalStation.slots[0]!.layers) {
            expect('muted' in layer).toBe(false);
            expect('volume' in layer).toBe(false);
        }
    });

    it.each([
        { label: 'negative fadeBeats', slot: slotWith({ fadeBeats: -1 }) },
        { label: 'string fadeBeats', slot: slotWith({ fadeBeats: '0.125' }) },
        { label: 'undefined fadeBeats', slot: slotWith({ fadeBeats: undefined }) },
        {
            label: 'non-boolean layer muted',
            slot: slotWith({
                layers: [
                    {
                        id: 'layer-1',
                        layerIndex: 0,
                        recordedAt: '2026-12-10T12:00:00.000Z',
                        muted: 'false',
                    },
                ],
            }),
        },
        {
            label: 'out-of-range high layer volume',
            slot: slotWith({
                layers: [
                    {
                        id: 'layer-1',
                        layerIndex: 0,
                        recordedAt: '2026-12-10T12:00:00.000Z',
                        volume: 1.5,
                    },
                ],
            }),
        },
        {
            label: 'negative layer volume',
            slot: slotWith({
                layers: [
                    {
                        id: 'layer-1',
                        layerIndex: 0,
                        recordedAt: '2026-12-10T12:00:00.000Z',
                        volume: -0.1,
                    },
                ],
            }),
        },
        { label: 'unknown slot property', slot: slotWith({ extraSlotKey: true }) },
        {
            label: 'unknown layer property',
            slot: slotWith({
                layers: [
                    {
                        id: 'layer-1',
                        layerIndex: 0,
                        recordedAt: '2026-12-10T12:00:00.000Z',
                        extraLayerKey: true,
                    },
                ],
            }),
        },
    ])('rejects invalid legacy or unknown fields ($label)', ({ slot }) => {
        expect(isCommittedLoopSlot(slot)).toBe(false);
        expect(isCommittedLoopStation({ slots: [slot] })).toBe(false);
        expect(() => readCommittedLoopSlot(slot)).toThrow('Invalid committed Loop Station slot data');
        expect(() => readCommittedLoopStation({ slots: [slot] })).toThrow(
            'Invalid committed Loop Station project data'
        );
    });

    it('discards only valid retired fields from raw CRDT data so canonical projection matches', () => {
        const legacyStation = {
            slots: [
                slotWith({
                    recordedBeatsPerBar: 3,
                    audioBufferId: 'layer-2',
                    fadeBeats: 0.125,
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
                }),
            ],
        };

        expect(discardRetiredLoopStationRawFields(legacyStation)).toEqual(readCommittedLoopStation(legacyStation));

        const canonicalStation = readCommittedLoopStation(legacyStation);
        expect(discardRetiredLoopStationRawFields(canonicalStation)).toBe(canonicalStation);
        expect(discardRetiredLoopStationRawFields(undefined)).toBeUndefined();
        expect(discardRetiredLoopStationRawFields({ slots: 'invalid' })).toEqual({ slots: 'invalid' });
    });

    it('preserves unknown keys and invalid legacy values in discardRetiredLoopStationRawFields', () => {
        const invalidAndUnknown = {
            extraStationKey: 'keep-me',
            slots: [
                slotWith({
                    fadeBeats: -1,
                    extraSlotKey: 'keep-slot',
                    layers: [
                        {
                            id: 'layer-1',
                            layerIndex: 0,
                            recordedAt: '2026-12-10T12:00:00.000Z',
                            muted: 'false',
                            volume: 1.5,
                            extraLayerKey: 'keep-layer',
                        },
                    ],
                }),
            ],
        };

        expect(discardRetiredLoopStationRawFields(invalidAndUnknown)).toBe(invalidAndUnknown);
    });
});
