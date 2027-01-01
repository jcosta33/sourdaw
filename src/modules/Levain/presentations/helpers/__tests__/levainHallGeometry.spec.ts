import { describe, expect, it } from 'vitest';

import { ARTICULATION_ID_BY_TYPE, createDefaultPatch, type ArticulationType } from '../../../models/LevainPatch';
import { buildLevainHall, type LevainHallInput, type LevainHallPicture } from '../levainHallGeometry';

import type { LevainBankRecording } from '../../../models/LevainBankSummary';

type Velocities = readonly [number, number];

const TWO_LAYERS: readonly Velocities[] = [
    [0, 63],
    [64, 127],
];

const FOUR_LAYERS: readonly Velocities[] = [
    [0, 31],
    [32, 63],
    [64, 94],
    [95, 127],
];

function recording(type: ArticulationType, overrides: Partial<LevainBankRecording> = {}): LevainBankRecording {
    const rootNote = overrides.rootNote ?? 60;
    return {
        articulationId: ARTICULATION_ID_BY_TYPE[type],
        rootNote,
        loKey: rootNote - 1,
        hiKey: rootNote + 1,
        loVel: 0,
        hiVel: 127,
        take: 0,
        ...overrides,
    };
}

function layered(type: ArticulationType, layers: readonly Velocities[]): LevainBankRecording[] {
    return layers.map(([loVel, hiVel]) => recording(type, { loVel, hiVel }));
}

/** `count` recordings spread over two loudness layers and `takes` takes, a minor third apart. */
function spread(type: ArticulationType, count: number, takes: number): LevainBankRecording[] {
    return Array.from({ length: count }, (_, index) => {
        const cell = index % (2 * takes);
        const [loVel, hiVel] = TWO_LAYERS[cell % 2]!;
        const rootNote = 43 + 3 * Math.floor(index / (2 * takes));
        return recording(type, { rootNote, loVel, hiVel, take: Math.floor(cell / 2) });
    });
}

const violin = [
    ...spread('pizzicato', 44, 2),
    ...spread('spiccato', 60, 2),
    ...spread('sustain', 30, 1),
    ...spread('tremolo', 27, 1),
];

function hall(recordings: LevainBankRecording[], overrides: Partial<LevainHallInput> = {}): LevainHallPicture {
    return buildLevainHall({
        bank: { instrumentId: 'violin-1', recordings, recordedSlurs: false },
        articulations: createDefaultPatch('violin-1').articulations,
        currentArticulation: 'sustain',
        dynamics: 0.5,
        width: 792,
        ...overrides,
    });
}

/** The light of each seat of the lit block, front to back. */
function lights(picture: LevainHallPicture): number[] {
    const lit = picture.blocks.find((block) => block.chosen);
    return (lit?.seats ?? []).map((seat) => Number(seat.light.toFixed(3)));
}

describe('buildLevainHall', () => {
    it("draws one seat per recording, in blocks ordered as the patch's articulations", () => {
        const picture = hall(violin, { currentArticulation: 'spiccato' });

        expect(picture.blocks.map((block) => [block.name, block.seats.length])).toEqual([
            ['Long', 30],
            ['Tremolo', 27],
            ['Spiccato', 60],
            ['Pizzicato', 44],
        ]);
        expect(picture.blocks.map((block) => block.chosen)).toEqual([false, false, true, false]);
        expect(picture.choice).toMatchObject({ name: 'Spiccato', detail: '60 of 161 recordings' });
    });

    it('fills a 341px radius with 11px rows at full width', () => {
        const picture = hall(violin);

        expect(picture.height).toBe(400);
        expect(picture.axis).toBe('M 55 376.5 H 737');
        expect(picture.blocks[0]!.area).toContain('A 109 109');
        expect(picture.blocks.at(-1)!.area).toContain('A 341 341');
        expect(picture.keyLabels.slice(0, 3).map((label) => label.text)).toEqual(['G2', 'C3', 'C4']);
    });

    it.each([
        { dynamics: 0, expected: [0.7, 0] },
        { dynamics: 0.5, expected: [0.495, 0.495] },
        { dynamics: 1, expected: [0, 0.7] },
    ])('moves the light from soft to loud at Dynamics $dynamics', ({ dynamics, expected }) => {
        expect(lights(hall(layered('sustain', TWO_LAYERS), { dynamics }))).toEqual(expected);
    });

    it.each([
        { dynamics: 0, expected: [0, 0, 0.7, 0] },
        { dynamics: 0.5, expected: [0, 0, 0.495, 0.495] },
        { dynamics: 1, expected: [0, 0, 0, 0.7] },
    ])('blends only the two loudest of four layers at Dynamics $dynamics', ({ dynamics, expected }) => {
        expect(lights(hall(layered('sustain', FOUR_LAYERS), { dynamics }))).toEqual(expected);
    });

    // At this width the softest layer ends, and the loudest begins, this far from the middle.
    it.each([
        { count: 2, layers: TWO_LAYERS, loud: 326, soft: 316 },
        {
            count: 3,
            layers: [
                [0, 42],
                [43, 85],
                [86, 127],
            ] as const,
            loud: 323,
            soft: 297,
        },
        { count: 4, layers: FOUR_LAYERS, loud: 323, soft: 275 },
    ])('puts the loudness words under the outer layers of $count', ({ layers, loud, soft }) => {
        const words = hall(layered('sustain', layers)).loudnessWords;

        expect(words.map(({ text, x, anchor }) => ({ text, x, anchor }))).toEqual([
            { text: 'Loud', x: 396 - loud, anchor: 'end' },
            { text: 'Soft', x: 396 - soft, anchor: 'start' },
            { text: 'Soft', x: 396 + soft, anchor: 'end' },
            { text: 'Loud', x: 396 + loud, anchor: 'start' },
        ]);
    });

    it.each([
        {
            name: 'the top two of three layers',
            layers: [
                [0, 42],
                [43, 85],
                [86, 127],
            ] as const,
            soft: [0, 0.7, 0],
            loud: [0, 0, 0.7],
        },
        {
            name: 'the layer a velocity of 100 picks and its louder neighbour',
            layers: [
                [0, 63],
                [64, 105],
                [106, 127],
            ] as const,
            soft: [0, 0.7, 0],
            loud: [0, 0, 0.7],
        },
        {
            name: 'the top two of four layers',
            layers: [
                [0, 31],
                [32, 63],
                [64, 94],
                [95, 127],
            ] as const,
            soft: [0, 0, 0.7, 0],
            loud: [0, 0, 0, 0.7],
        },
    ])('lights $name', ({ layers, soft, loud }) => {
        expect(lights(hall(layered('sustain', layers), { dynamics: 0 }))).toEqual(soft);
        expect(lights(hall(layered('sustain', layers), { dynamics: 1 }))).toEqual(loud);
    });

    it.each([
        { dynamics: 0, expected: [0.7, 0, 0, 0] },
        { dynamics: 0.5, expected: [0.495, 0, 0.495, 0.495] },
    ])('lights one take of the partner layer at Dynamics $dynamics', ({ dynamics, expected }) => {
        const takes = [0, 1].flatMap((take) => layered('sustain', TWO_LAYERS).map((layer) => ({ ...layer, take })));

        expect(lights(hall(takes, { dynamics }))).toEqual(expected);
    });

    it('keeps a key recorded at one loudness fully lit', () => {
        const oneLayer = hall([recording('sustain')], { dynamics: 0 });
        expect(lights(oneLayer)).toEqual([0.7]);
        expect(oneLayer.loudnessWords).toEqual([]);

        const gap = [...layered('sustain', TWO_LAYERS), recording('sustain', { rootNote: 72, loVel: 0, hiVel: 63 })];
        expect(lights(hall(gap, { dynamics: 1 }))).toEqual([0, 0.7, 0.7]);
    });

    it('lights the Long recordings for an articulation the bank does not hold', () => {
        const picture = hall([recording('sustain'), recording('pizzicato')], { currentArticulation: 'staccato' });

        expect(picture.blocks.find((block) => block.chosen)?.type).toBe('sustain');
        expect(picture.choice).toMatchObject({ name: 'Staccato', detail: 'Plays the Long recordings' });
    });

    it('names a seat by its articulation, keys, loudness and take', () => {
        const keys = { rootNote: 64, loKey: 63, hiKey: 66, loVel: 64, hiVel: 127 };
        const picture = hall([
            recording('sustain', { ...keys, take: 0 }),
            recording('sustain', { ...keys, take: 1 }),
            recording('sustain', { rootNote: 64, loKey: 63, hiKey: 66, loVel: 0, hiVel: 63 }),
        ]);

        expect(picture.blocks[0]!.seats.map((seat) => seat.label)).toEqual([
            'Long, D♯4 to F♯4, soft',
            'Long, D♯4 to F♯4, loud, take 1 of 2',
            'Long, D♯4 to F♯4, loud, take 2 of 2',
        ]);
    });

    it('spells the sharps of the axis labels as the seat names spell them', () => {
        const picture = hall([recording('sustain', { rootNote: 61, loVel: 0, hiVel: 127 })]);

        expect(picture.keyLabels[0]?.text).toBe('C♯4');
    });

    it('shrinks to a narrow screen and then names only the lit block', () => {
        const picture = hall(violin, { width: 320 });

        expect(picture.blocks.map((block) => block.namePath !== null)).toEqual([true, false, false, false]);
        for (const seat of picture.blocks.flatMap((block) => block.seats)) {
            expect(seat.anchor.x).toBeGreaterThanOrEqual(0);
            expect(seat.anchor.x).toBeLessThanOrEqual(320);
        }
    });
});
