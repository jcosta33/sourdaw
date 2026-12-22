import { describe, expect, it } from 'vitest';

import { type BacteriaSnapshot, DEFAULT_PATCH } from '../BacteriaPatch';
import {
    BACTERIA_SNAPSHOTS_STATE_VERSION,
    encodeBacteriaSnapshotsData,
    fromBacteriaSnapshotsState,
    snapshotsEqual,
    toBacteriaSnapshotsState,
} from '../BacteriaSnapshotsState';

function makeCorners(): BacteriaSnapshot[] {
    return [
        { id: 'A', name: 'Dry', paramValues: { mix: 0.1, band0_drive: 15 } },
        { id: 'B', name: 'Crunch', paramValues: { mix: 0.9, band0_drive: 85 } },
        { id: 'C', name: 'Wash', paramValues: { mix: 0.4, band0_drive: 30 } },
        { id: 'D', name: 'Chaos', paramValues: { mix: 1, band0_drive: 100 } },
    ];
}

describe('BacteriaSnapshotsState codec', () => {
    it('round-trips four valid morph corners unchanged', () => {
        const corners = makeCorners();

        const restored = fromBacteriaSnapshotsState(toBacteriaSnapshotsState(corners));

        expect(restored).toEqual(corners);
    });

    it('stamps the envelope version and preserves sibling existingData keys', () => {
        const chunk = toBacteriaSnapshotsState(makeCorners(), {
            modAssignments: [{ sourceId: 'macro1', targetParam: 'mix', amount: 0.25, bipolar: false }],
            exportMetadata: { label: 'Guitar' },
        });

        expect(chunk.version).toBe(BACTERIA_SNAPSHOTS_STATE_VERSION);
        expect(chunk.data).toMatchObject({
            modAssignments: [{ sourceId: 'macro1', targetParam: 'mix', amount: 0.25, bipolar: false }],
            exportMetadata: { label: 'Guitar' },
            snapshots: [
                { id: 'A', name: 'Dry', paramValues: { mix: 0.1, band0_drive: 15 } },
                { id: 'B', name: 'Crunch', paramValues: { mix: 0.9, band0_drive: 85 } },
                { id: 'C', name: 'Wash', paramValues: { mix: 0.4, band0_drive: 30 } },
                { id: 'D', name: 'Chaos', paramValues: { mix: 1, band0_drive: 100 } },
            ],
        });
    });

    it.each([
        [
            'a version this build does not know',
            { version: BACTERIA_SNAPSHOTS_STATE_VERSION + 1, data: { snapshots: makeCorners() } },
        ],
        [
            'a snapshots field that is not an array',
            { version: BACTERIA_SNAPSHOTS_STATE_VERSION, data: { snapshots: {} } },
        ],
        [
            'an array with no valid corner entry',
            {
                version: BACTERIA_SNAPSHOTS_STATE_VERSION,
                data: { snapshots: [{ id: 'Z', name: 'Bad', paramValues: { mix: 0.5 } }] },
            },
        ],
        ['undefined', undefined],
        ['null', null],
    ])('returns null for %s', (_label, chunk) => {
        expect(fromBacteriaSnapshotsState(chunk)).toBeNull();
    });

    it('filters non-finite values and prototype-polluting keys while filling missing single corners', () => {
        const parsed: unknown = JSON.parse(
            '{"mix": 0.35, "__proto__": 99, "constructor": 1, "prototype": 2, "badString": "nope"}'
        );
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('Expected JSON object');
        }
        Reflect.set(parsed, 'nonFinite', Number.NaN);
        Reflect.set(parsed, 'infinite', Number.POSITIVE_INFINITY);

        const chunk = {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: {
                snapshots: [
                    { id: 'A', name: 'Alpha', paramValues: parsed },
                    { id: 'B', name: 123, paramValues: { mix: 0.5 } },
                    { id: 'C', name: 'Gamma', paramValues: { band0_drive: 55 } },
                ],
            },
        };

        const restored = fromBacteriaSnapshotsState(chunk);

        expect(restored).toEqual([
            { id: 'A', name: 'Alpha', paramValues: { mix: 0.35 } },
            { id: 'B', name: 'B', paramValues: {} },
            { id: 'C', name: 'Gamma', paramValues: { band0_drive: 55 } },
            { id: 'D', name: 'D', paramValues: {} },
        ]);
        expect(Object.hasOwn(restored![0]!.paramValues, '__proto__')).toBe(false);
        expect(Object.hasOwn(restored![0]!.paramValues, 'constructor')).toBe(false);
        expect(Object.hasOwn(restored![0]!.paramValues, 'prototype')).toBe(false);
    });

    it('compares corners key-for-key regardless of key insertion order', () => {
        const a: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2, band0_drive: 40 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        const b: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { band0_drive: 40, mix: 0.2 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        const differentValue: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { band0_drive: 41, mix: 0.2 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        const extraKey: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { band0_drive: 40, mix: 0.2, inputGain: 0 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];

        expect(snapshotsEqual(a, b)).toBe(true);
        expect(snapshotsEqual(a, differentValue)).toBe(false);
        expect(snapshotsEqual(a, extraKey)).toBe(false);
    });

    it('strips non-finite numbers, non-numbers, and prototype-polluting keys in encodeBacteriaSnapshotsData and toBacteriaSnapshotsState', () => {
        const parsed: unknown = JSON.parse(
            '{"mix": 0.35, "band0_drive": 42, "__proto__": 99, "constructor": 1, "prototype": 2, "badString": "nope"}'
        );
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('Expected JSON object');
        }
        const dirtyParams: Record<string, number> = {};
        for (const key of Object.keys(parsed)) {
            const descriptor = Object.getOwnPropertyDescriptor(parsed, key);
            if (descriptor) {
                Object.defineProperty(dirtyParams, key, descriptor);
            }
        }
        Reflect.set(dirtyParams, 'nanValue', Number.NaN);
        Reflect.set(dirtyParams, 'posInf', Number.POSITIVE_INFINITY);
        Reflect.set(dirtyParams, 'negInf', Number.NEGATIVE_INFINITY);

        const input: BacteriaSnapshot[] = [
            { id: 'A', name: 'Alpha', paramValues: dirtyParams },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];

        const encoded = encodeBacteriaSnapshotsData(input);
        const chunk = toBacteriaSnapshotsState(input);
        const expectedCorners = [
            { id: 'A', name: 'Alpha', paramValues: { mix: 0.35, band0_drive: 42 } },
            { id: 'B', name: 'B', paramValues: {} },
            { id: 'C', name: 'C', paramValues: {} },
            { id: 'D', name: 'D', paramValues: {} },
        ];

        expect(encoded).toEqual(expectedCorners);
        expect(chunk).toEqual({
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: expectedCorners },
        });
        const firstEncoded = encoded[0];
        if (typeof firstEncoded !== 'object' || firstEncoded === null || Array.isArray(firstEncoded)) {
            throw new Error('Expected encoded snapshot object');
        }
        const firstParamValues = firstEncoded.paramValues;
        if (typeof firstParamValues !== 'object' || firstParamValues === null || Array.isArray(firstParamValues)) {
            throw new Error('Expected encoded paramValues object');
        }
        expect(Object.keys(firstParamValues)).toEqual(['mix', 'band0_drive']);
        expect(Object.hasOwn(firstParamValues, '__proto__')).toBe(false);
        expect(Object.hasOwn(firstParamValues, 'constructor')).toBe(false);
        expect(Object.hasOwn(firstParamValues, 'prototype')).toBe(false);
    });
});
