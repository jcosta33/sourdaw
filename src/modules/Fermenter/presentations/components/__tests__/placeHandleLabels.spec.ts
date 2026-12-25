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

    it.each([
        ['on one point', [140, 36], [140, 36], [140, 36]],
        ['on one point in the top left corner', [4, 0], [4, 0], [4, 0]],
        ['on one point in the bottom right corner', [276, 72], [276, 72], [276, 72]],
        ['close together across', [100, 36], [112, 36], [124, 36]],
        ['close together up and down', [100, 20], [100, 34], [100, 48]],
        ['two on the right edge', [276, 36], [276, 36], [200, 36]],
    ])('covers neither a name nor a dot with the dots %s', (_case, ...points) => {
        const dots = points.map((point) => ({ x: point[0]!, y: point[1]! }));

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

function eqFaults(settings: EqSettings, box: typeof BOX): string[] {
    const { dots, curve, names } = eqPlot(settings, box);
    const marks = dots.map(({ x, y }) => ({ left: x - 4, top: y - 4, width: 8, height: 8 }));

    return names.flatMap((name, at) => {
        const found: string[] = [];
        if (
            name.left < 0 ||
            name.top < 0 ||
            name.left + name.width > box.width ||
            name.top + name.height > box.height
        ) {
            found.push(`${BANDS[at]} leaves the plot`);
        }
        if (names.some((other, otherAt) => otherAt !== at && meet(name, other))) {
            found.push(`${BANDS[at]} covers a name`);
        }
        if (marks.some((mark) => meet(name, mark))) {
            found.push(`${BANDS[at]} covers a dot`);
        }
        if (curveEnters(curve, name)) {
            found.push(`${BANDS[at]} is crossed by the curve`);
        }
        return found;
    });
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
    if (Math.abs(across) < 0.5) {
        return upright;
    }
    return `${upright} ${across < 0 ? 'left' : 'right'}`;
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
    ])('keeps every name clear with the bands %s', (_case, settings) => {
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
    ])('finds each name a free place further off with %s', (_case, low, mid, high) => {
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
        expect(standing(0, q)).toEqual(everyBand('above'));
    });

    it('stands the name of a broad band raised to the top edge below its point', () => {
        expect(standing(24, 0.1)).toEqual(everyBand('below'));
    });

    it('stands the name of a broad band cut to the foot above its point', () => {
        expect(standing(-24, 0.1)).toEqual(everyBand('above'));
    });

    // The curve's walls pass through both the place above and the place below a narrow band's point.
    it.each([
        [24, 1],
        [24, 10],
        [-24, 1],
        [-24, 10],
    ])('stands the name of a narrow band at %i dB and Q %s beside its point', (gain, q) => {
        // On the small plot the High band's point is so near the right edge that at Q 1 only the left is free.
        const smallHigh = q === 1 ? 'level left' : 'level right';

        expect(standing(gain, q)).toEqual([...everyBand('level right').slice(0, 5), smallHigh]);
    });
});
