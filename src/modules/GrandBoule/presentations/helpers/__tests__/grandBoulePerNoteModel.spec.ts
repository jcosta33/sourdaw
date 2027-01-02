import { describe, expect, it } from 'vitest';

import { type GrandBoulePerNoteValues, createDefaultPerNoteValues } from '../../../models/GrandBoulePerNoteParams';
import {
    PER_NOTE_BOARD_Y,
    PER_NOTE_KEY_WIDTH,
    PER_NOTE_MAP_HEIGHT,
    PER_NOTE_TOP_Y,
    PER_NOTE_X0,
    buildPerNoteMapGeometry,
    computeAllKeysStrikes,
    computePerNoteResultRows,
    hitTestPerNoteMap,
    perNoteKeyX,
} from '../grandBoulePerNoteModel';

const CLASSIC_MICHE_MORPH = {
    modelA: 'balanced-grand',
    modelB: 'singing-grand',
    morphPosition: 0.3,
    layerBalance: 0,
    enabled: true,
};

describe('grandBoulePerNoteModel', () => {
    it('matches Classic Miche C4 as-built strike and ring results', () => {
        const { asBuilt, current } = computeAllKeysStrikes({
            velocity: 84 / 127,
            stretchAmount: 1,
            temperament: 3,
            velocityCurve: 1,
            unaCorda: false,
            morph: CLASSIC_MICHE_MORPH,
            available: false,
            perNoteOverrides: new Map(),
        });

        expect(asBuilt).toHaveLength(88);
        expect(current).toBe(asBuilt);

        const c4Plain = asBuilt[39];
        expect(c4Plain).toBeDefined();
        const rows = computePerNoteResultRows({
            key: 40,
            asBuilt: c4Plain ?? asBuilt[0] ?? { f1: 261.6, B: 0, at: 0.125, contact: 0, partials: [] },
            current: c4Plain ?? asBuilt[0] ?? { f1: 261.6, B: 0, at: 0.125, contact: 0, partials: [] },
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            damperFirmness: 1,
        });

        expect(rows.map((row) => [row.label, row.asBuilt, row.now])).toEqual([
            ['Felt on the string', '2.4 ms', '2.4 ms'],
            ['Weakest partial', '8.0', '8.0'],
            ['Partial 10, sharp by', '84 ct', '84 ct'],
            ['Loudness', '0.0 dB', '0.0 dB'],
            ['Rings after letting go', '3.0 s', '3.0 s'],
        ]);
    });

    it('recomputes contact time, weakest partial, partial 10 sharpness, loudness, and ring time with overrides', () => {
        const c4Overrides: GrandBoulePerNoteValues = {
            hammerHardness: 1.45,
            hammerMass: 0.8,
            strikePosition: 0.86,
            stringStiffness: 1.3,
            toneBrightness: 1.2,
            damperFirmness: 1.5,
            sympatheticGain: 0.6,
            bridgeCoupling: 1.15,
        };
        const perNoteOverrides = new Map<number, GrandBoulePerNoteValues>([[40, c4Overrides]]);
        const { asBuilt, current } = computeAllKeysStrikes({
            velocity: 84 / 127,
            stretchAmount: 1,
            temperament: 3,
            velocityCurve: 1,
            unaCorda: false,
            morph: CLASSIC_MICHE_MORPH,
            available: true,
            perNoteOverrides,
        });

        expect(current).not.toBe(asBuilt);

        const c4AsBuilt = asBuilt[39];
        const c4Current = current[39];
        expect(c4AsBuilt).toBeDefined();
        expect(c4Current).toBeDefined();
        const rows = computePerNoteResultRows({
            key: 40,
            asBuilt: c4AsBuilt ?? { f1: 261.6, B: 0, at: 0.125, contact: 0, partials: [] },
            current: c4Current ?? { f1: 261.6, B: 0, at: 0.125, contact: 0, partials: [] },
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            damperFirmness: c4Overrides.damperFirmness,
        });

        expect(rows.map((row) => [row.label, row.asBuilt, row.now])).toEqual([
            ['Felt on the string', '2.4 ms', '2.1 ms'],
            ['Weakest partial', '8.0', '9.3'],
            ['Partial 10, sharp by', '84 ct', '107 ct'],
            ['Loudness', '0.0 dB', '+1.4 dB'],
            ['Rings after letting go', '3.0 s', '2.2 s'],
        ]);
    });

    it('hit-tests white keys, black keys with priority over white keys, partial columns, and rejects outside', () => {
        // C4 (key 40) column in partials region
        expect(hitTestPerNoteMap(perNoteKeyX(40) + 5, 100)).toBe(40);
        // C#4 (key 41) black key top half
        expect(hitTestPerNoteMap(perNoteKeyX(41) + 5, PER_NOTE_BOARD_Y + 10)).toBe(41);
        // Clicking below C#4 black key hits C4 (40) or D4 (42) white key
        expect(hitTestPerNoteMap(perNoteKeyX(41) + 2, PER_NOTE_MAP_HEIGHT - 4)).toBe(40);
        expect(hitTestPerNoteMap(perNoteKeyX(41) + 10, PER_NOTE_MAP_HEIGHT - 4)).toBe(42);
        // C8 white key (88)
        expect(hitTestPerNoteMap(perNoteKeyX(88) + 6, PER_NOTE_MAP_HEIGHT - 4)).toBe(88);
        // Outside bounds
        expect(hitTestPerNoteMap(PER_NOTE_X0 - 10, 100)).toBeNull();
        expect(hitTestPerNoteMap(perNoteKeyX(89) + PER_NOTE_KEY_WIDTH, 100)).toBeNull();
        expect(hitTestPerNoteMap(200, PER_NOTE_TOP_Y - 1)).toBeNull();
        expect(hitTestPerNoteMap(200, PER_NOTE_MAP_HEIGHT + 1)).toBeNull();
    });

    it('omits lane bars when unavailable and includes lane bars when available', () => {
        const overrides = new Map<number, GrandBoulePerNoteValues>([
            [40, { ...createDefaultPerNoteValues(), hammerHardness: 1.5 }],
        ]);
        const strikes = computeAllKeysStrikes({
            velocity: 84 / 127,
            stretchAmount: 1,
            temperament: 3,
            velocityCurve: 1,
            unaCorda: false,
            morph: CLASSIC_MICHE_MORPH,
            available: true,
            perNoteOverrides: overrides,
        });

        const offGeometry = buildPerNoteMapGeometry({
            selectedKey: 40,
            available: false,
            asBuilt: strikes.asBuilt,
            current: strikes.asBuilt,
            perNoteOverrides: overrides,
        });
        expect(offGeometry.selectedColumnHeight).toBe(222 - PER_NOTE_TOP_Y);
        expect(offGeometry.nowBarsPath).toBe('');
        for (const lane of offGeometry.lanes) {
            expect(lane.axisPath).toBe('');
            expect(lane.barsPath).toBe('');
            expect(lane.nowPath).toBe('');
        }

        const onGeometry = buildPerNoteMapGeometry({
            selectedKey: 40,
            available: true,
            asBuilt: strikes.asBuilt,
            current: strikes.current,
            perNoteOverrides: overrides,
        });
        expect(onGeometry.selectedColumnHeight).toBe(PER_NOTE_BOARD_Y - PER_NOTE_TOP_Y);
        expect(onGeometry.nowBarsPath).not.toBe('');
        const hardnessLane = onGeometry.lanes.find((lane) => lane.id === 'hammerHardness');
        expect(hardnessLane?.axisPath).not.toBe('');
        expect(hardnessLane?.nowPath).not.toBe('');
    });
});
