import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { handlePlace } from '../../renderers/drawEffectPicture';
import { effectPicture } from '../effectPicture';
import { HANDLE_LABEL, placeHandleLabels } from '../placeHandleLabels';

type Rect = ReturnType<typeof placeHandleLabels>[number];
type Point = { x: number; y: number };

/** The smallest plot the panel shows: a window 320 wide, and the picture at its least height. */
const BOX = { width: 280, height: 72 };

const meet = (a: Rect, b: Rect): boolean =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** Whatever the names run into or out of. */
function faults(dots: readonly Point[]): string[] {
    const names = placeHandleLabels(dots, BOX);
    const marks = dots.map(({ x, y }) => ({ left: x - 4, top: y - 4, width: 8, height: 8 }));

    return names.flatMap((name, at) => {
        const found: string[] = [];
        if (
            name.left < 0 ||
            name.top < 0 ||
            name.left + name.width > BOX.width ||
            name.top + name.height > BOX.height
        ) {
            found.push(`name ${at} leaves the plot`);
        }
        if (names.some((other, otherAt) => otherAt !== at && meet(name, other))) {
            found.push(`name ${at} covers a name`);
        }
        if (marks.some((mark) => meet(name, mark))) {
            found.push(`name ${at} covers a dot`);
        }
        return found;
    });
}

describe('placeHandleLabels', () => {
    it('stands a lone name right of its dot, level with it', () => {
        expect(placeHandleLabels([{ x: 100, y: 36 }], BOX)).toEqual([{ left: 106, top: 29, ...HANDLE_LABEL }]);
    });

    it('stands a lone name above its dot where there is a line, though the line leaves every side free', () => {
        const line = [
            { x: 0, y: 5 },
            { x: 280, y: 5 },
        ];

        expect(placeHandleLabels([{ x: 100, y: 36 }], BOX, [line])).toEqual([{ left: 86, top: 15, ...HANDLE_LABEL }]);
    });

    // Level lines 6px apart run through every place a name could take.
    const ruled = [3, 9, 15, 21, 27, 33, 39, 45, 51, 57, 63, 69].map((y) => [
        { x: 0, y },
        { x: 280, y },
    ]);

    it('stands a name with no clear place 16px right of its dot, on a patch, where both sides run alike', () => {
        expect(placeHandleLabels([{ x: 140, y: 36 }], BOX, ruled)).toEqual([
            { left: 156, top: 29, ...HANDLE_LABEL, onLine: true },
        ]);
    });

    it.each([
        ['more line runs behind it on the right', 140, 170, 96],
        ['more line runs behind it on the left', 140, 110, 156],
        ['the right would leave the plot', 260, 0, 216],
        ['the left would leave the plot', 20, 250, 36],
    ])('takes the other side where %s', (_case, x, upright, left) => {
        const stroke = [
            { x: upright, y: 0 },
            { x: upright, y: 72 },
        ];

        expect(placeHandleLabels([{ x, y: 36 }], BOX, [...ruled, stroke])).toEqual([
            { left, top: 29, ...HANDLE_LABEL, onLine: true },
        ]);
    });

    it('keeps one name’s patch off the next name', () => {
        const dots = [
            { x: 140, y: 29 },
            { x: 140, y: 43 },
        ];

        // Right of the second dot, the two names would only touch, and the patches round them would overlap.
        expect(placeHandleLabels(dots, BOX, ruled).map(({ left, top }) => [left, top])).toEqual([
            [156, 22],
            [96, 36],
        ]);
    });

    it.each([
        {
            name: 'two on one point',
            points: [
                [140, 36],
                [140, 36],
            ],
        },
        {
            name: 'three on one point',
            points: [
                [140, 36],
                [140, 36],
                [140, 36],
            ],
        },
        {
            name: 'three on one point at the top edge',
            points: [
                [140, 0],
                [140, 0],
                [140, 0],
            ],
        },
        {
            name: 'three on one point at the foot',
            points: [
                [140, 72],
                [140, 72],
                [140, 72],
            ],
        },
        {
            name: 'three close together',
            points: [
                [130, 36],
                [142, 36],
                [154, 36],
            ],
        },
    ] as const)('keeps names by their dots, covering none, with $name on the lines', ({ points }) => {
        const dots = points.map(([x, y]) => ({ x, y }));

        expect(labelFaults(dots, placeHandleLabels(dots, BOX, ruled), BOX)).toEqual([]);
    });

    it.each([
        {
            name: 'on one point',
            points: [
                [140, 36],
                [140, 36],
                [140, 36],
            ],
        },
        {
            name: 'on one point in the top left corner',
            points: [
                [4, 0],
                [4, 0],
                [4, 0],
            ],
        },
        {
            name: 'on one point in the bottom right corner',
            points: [
                [276, 72],
                [276, 72],
                [276, 72],
            ],
        },
        {
            name: 'close together across',
            points: [
                [100, 36],
                [112, 36],
                [124, 36],
            ],
        },
        {
            name: 'close together up and down',
            points: [
                [100, 20],
                [100, 34],
                [100, 48],
            ],
        },
        {
            name: 'two on the right edge',
            points: [
                [276, 36],
                [276, 36],
                [200, 36],
            ],
        },
    ] as const)('covers neither a name nor a dot with the dots $name', ({ points }) => {
        const dots = points.map(([x, y]) => ({ x, y }));

        expect(faults(dots)).toEqual([]);
    });
});

/** A wide window's plot, and the smallest one. */
const PLOTS = { wide: { width: 766, height: 324 }, small: BOX };
const BANDS = ['low', 'mid', 'high'] as const;

type EqSettings = Partial<typeof DEFAULT_PATCH>;

/** The EQ picture's dots, curve and placed names on a plot, as the panel lays them out. */
function eqPlot(settings: EqSettings, box: typeof BOX) {
    const { shapes } = effectPicture('eq', { ...DEFAULT_PATCH, ...settings });
    const dots = (shapes.handles ?? []).map((handle) => handlePlace(handle, box.width, { top: 0, bottom: box.height }));
    const curve = shapes.lines[0]!.points.map(({ x, y }) => ({ x: x * box.width, y: (1 - y) * box.height }));
    return { dots, curve, names: placeHandleLabels(dots, box, [curve]) };
}

/** Whether any point of the drawn curve, taken every quarter pixel along it, falls in the name. */
function curveEnters(curve: readonly Point[], name: Rect): boolean {
    const half = 0.7;
    return curve.slice(1).some((to, index) => {
        const from = curve[index]!;
        const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) * 4) || 1;
        return Array.from({ length: steps + 1 }, (_, at) => at / steps).some((share) => {
            const x = from.x + (to.x - from.x) * share;
            const y = from.y + (to.y - from.y) * share;
            return (
                x > name.left - half &&
                x < name.left + name.width + half &&
                y > name.top - half &&
                y < name.top + name.height + half
            );
        });
    });
}

/** What a name takes up: its box, and the 2px of its patch above and below where it stands on the line. */
const space = ({ left, top, width, height, onLine }: Rect): Rect =>
    onLine ? { left, top: top - 2, width, height: height + 4 } : { left, top, width, height };

/** From a dot's centre to the nearest edge of a name's box. */
const distance = ({ x, y }: Point, { left, top, width, height }: Rect): number =>
    Math.hypot(Math.max(left - x, 0, x - left - width), Math.max(top - y, 0, y - top - height));

/** Whatever names by their dots run into, out of, or too far from. */
function labelFaults(dots: readonly Point[], names: readonly Rect[], box: typeof BOX): string[] {
    const marks = dots.map(({ x, y }) => ({ left: x - 4, top: y - 4, width: 8, height: 8 }));

    return names.flatMap((name, at) => {
        const found: string[] = [];
        if (
            name.left < 0 ||
            name.top < 0 ||
            name.left + name.width > box.width ||
            name.top + name.height > box.height
        ) {
            found.push(`${BANDS[at] ?? BANDS[0]} leaves the plot`);
        }
        if (names.some((other, otherAt) => otherAt !== at && meet(space(name), space(other)))) {
            found.push(`${BANDS[at] ?? BANDS[0]} covers a name`);
        }
        if (marks.some((mark) => meet(space(name), mark))) {
            found.push(`${BANDS[at] ?? BANDS[0]} covers a dot`);
        }
        // A dot's own position is a fraction, so 16px off it comes out a hair over.
        if (distance(dots[at]!, name) > 16 + 1e-9) {
            found.push(`${BANDS[at] ?? BANDS[0]} stands ${distance(dots[at]!, name).toFixed(1)}px away`);
        }
        return found;
    });
}

function eqFaults(settings: EqSettings, box: typeof BOX): string[] {
    const { dots, curve, names } = eqPlot(settings, box);
    const crossed = names.flatMap((name, at) => {
        if (!name.onLine && curveEnters(curve, name)) {
            return [`${BANDS[at] ?? BANDS[0]} is crossed by the curve with no patch`];
        }
        return [];
    });

    return [...labelFaults(dots, names, box), ...crossed];
}

/** Where a band's name stands from its own dot. */
function stance(settings: EqSettings, box: typeof BOX, band: (typeof BANDS)[number]): string {
    const { dots, names } = eqPlot(settings, box);
    const at = BANDS.indexOf(band);
    const dot = dots[at]!;
    const name = names[at]!;
    const across = name.left + name.width / 2 - dot.x;
    let upright = 'level';
    if (name.top + name.height <= dot.y - 4) {
        upright = 'above';
    } else if (name.top >= dot.y + 4) {
        upright = 'below';
    }
    let side = '';
    if (Math.abs(across) >= 0.5) {
        side = across < 0 ? ' left' : ' right';
    }
    const patch = name.onLine ? ' patched' : '';
    return `${upright}${side} ${Math.round(distance(dot, name))}px${patch}`;
}

const GAIN_KEYS = { low: 'eqLowGain', mid: 'eqMidGain', high: 'eqHighGain' } as const;
const Q_KEYS = { low: 'eqLowQ', mid: 'eqMidQ', high: 'eqHighQ' } as const;

describe('placeHandleLabels by the EQ’s curve', () => {
    const cases = (['wide', 'small'] as const).flatMap((plot) =>
        BANDS.flatMap((band) => [0, 24, -24].flatMap((gain) => [0.1, 1, 10].map((q) => [plot, band, gain, q] as const)))
    );

    it.each(cases)('keeps every name clear on the %s plot, %s band at %i dB and Q %s', (plot, band, gain, q) => {
        expect(eqFaults({ [GAIN_KEYS[band]]: gain, [Q_KEYS[band]]: q }, PLOTS[plot])).toEqual([]);
    });

    it.each([
        ['all boosted hard', { eqLowGain: 24, eqMidGain: 24, eqHighGain: 24 }],
        ['all cut hard', { eqLowGain: -24, eqMidGain: -24, eqHighGain: -24 }],
        ['low and mid on one frequency', { eqLowFreq: 500, eqMidFreq: 500, eqLowGain: 12, eqMidGain: -12 }],
        ['low and mid close', { eqLowFreq: 400, eqMidFreq: 500, eqLowGain: 6, eqMidGain: 6, eqMidQ: 10 }],
        ['mid and high close', { eqMidFreq: 8000, eqHighFreq: 8000, eqMidGain: 24, eqHighGain: -24 }],
        ['three close', { eqLowFreq: 500, eqMidFreq: 600, eqHighFreq: 2000 }],
        [
            'three close and raised',
            { eqLowFreq: 500, eqMidFreq: 600, eqHighFreq: 2000, eqLowGain: 24, eqMidGain: 24, eqHighGain: 24 },
        ],
        [
            'three close and cut',
            { eqLowFreq: 500, eqMidFreq: 600, eqHighFreq: 2000, eqLowGain: -24, eqMidGain: -24, eqHighGain: -24 },
        ],
        ['low and mid on one point, flat', { eqLowFreq: 500, eqMidFreq: 500 }],
        ['low and mid on one point at the top', { eqLowFreq: 500, eqMidFreq: 500, eqLowGain: 24, eqMidGain: 24 }],
        ['low and mid on one point at the foot', { eqLowFreq: 500, eqMidFreq: 500, eqLowGain: -24, eqMidGain: -24 }],
        ['mid and high on one point at the top', { eqMidFreq: 4000, eqHighFreq: 4000, eqMidGain: 24, eqHighGain: 24 }],
        [
            'mid and high on one point at the foot',
            { eqMidFreq: 4000, eqHighFreq: 4000, eqMidGain: -24, eqHighGain: -24 },
        ],
        ['low and high in the top corners', { eqLowFreq: 20, eqHighFreq: 20_000, eqLowGain: 24, eqHighGain: 24 }],
        ['low and high in the bottom corners', { eqLowFreq: 20, eqHighFreq: 20_000, eqLowGain: -24, eqHighGain: -24 }],
    ])('keeps every name by its point with the bands %s', (_case, settings) => {
        expect(eqFaults(settings, PLOTS.wide)).toEqual([]);
        expect(eqFaults(settings, PLOTS.small)).toEqual([]);
    });

    // On the small plot these put the curve or a dot in every place by some point.
    it.each([
        ['all three raised high', [399, 24, 7.5], [1664, 22, 3.4], [13_411, 19.5, 1.3]],
        ['two cut to the foot, one raised', [49, -24, 4.4], [339, -24, 0.3], [13_928, 17, 0.7]],
        ['a raised band among two cut', [328, 24, 7.8], [228, -24, 0.2], [2405, -23, 7.5]],
        ['all three cut, the high one below the mid', [307, -20.5, 1.8], [2823, -13, 5.7], [2031, -24, 5.7]],
        ['low and mid together and raised', [447, 15, 3.7], [399, 24, 0.1], [10_399, 15, 0.4]],
        ['mid and high together and raised', [162, -7, 4.5], [7443, 24, 3.5], [9654, 23, 7]],
        // Here the mid name's first choice leaves the high one no place, until the two are placed the other way.
        ['a cut low band under two raised', [84, -24, 8.2], [7671, 24, 0.6], [10_544, 22, 0.6]],
        ['all three high, the low one broad', [106, 12.5, 0.2], [6508, 24, 4.1], [10_198, 20.5, 0.4]],
        ['a flat mid between a cut and a raised band', [46, -24, 0.8], [7307, 1.5, 0.2], [8133, 24, 0.2]],
        ['mid and high both cut', [25, 24, 2.3], [4524, -24, 4.2], [9014, -24, 0.2]],
    ])('keeps each name by its point, crowded out, with %s', (_case, low, mid, high) => {
        const settings = {
            eqLowFreq: low[0],
            eqLowGain: low[1],
            eqLowQ: low[2],
            eqMidFreq: mid[0],
            eqMidGain: mid[1],
            eqMidQ: mid[2],
            eqHighFreq: high[0],
            eqHighGain: high[1],
            eqHighQ: high[2],
        };

        expect(eqFaults(settings, PLOTS.small)).toEqual([]);
    });

    const standing = (gain: number, q: number) =>
        cases
            .filter(([, , caseGain, caseQ]) => caseGain === gain && caseQ === q)
            .map(([plot, band]) => stance({ [GAIN_KEYS[band]]: gain, [Q_KEYS[band]]: q }, PLOTS[plot], band));
    const everyBand = (where: string): string[] => Array<string>(6).fill(where);

    it.each([0.1, 1, 10])('stands each name above its point on a flat band of Q %s', (q) => {
        expect(standing(0, q)).toEqual(everyBand('above 7px'));
    });

    it('stands the name of a broad band raised to the top edge below its point', () => {
        expect(standing(24, 0.1)).toEqual(everyBand('below 7px'));
    });

    it('stands the name of a broad band cut to the foot above its point', () => {
        expect(standing(-24, 0.1)).toEqual(everyBand('above 7px'));
    });

    // The curve's walls pass through both the place above and the place below a narrow band's point, save where
    // the small plot leaves only those within reach.
    it.each([
        [24, 10, everyBand('level right 6px')],
        [-24, 10, everyBand('level right 6px')],
        [
            24,
            1,
            ['level left 14px', 'level left 14px', 'level left 12px', 'below 16px', 'below 16px', 'level left 16px'],
        ],
        [
            -24,
            1,
            ['level left 14px', 'level left 14px', 'level left 12px', 'above 16px', 'above 16px', 'level left 16px'],
        ],
    ])('stands the name of a narrow band at %i dB and Q %s clear and within 16px', (gain, q, where) => {
        expect(standing(gain, q)).toEqual(where);
    });
});
