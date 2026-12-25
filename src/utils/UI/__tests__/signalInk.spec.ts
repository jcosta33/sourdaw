import { describe, expect, it } from 'vitest';

import { clampRgba, colorToRgba, liftSignalColor, mixOklab, parseCssColor, scaleChroma, type Rgba } from '../signalInk';

function expectRgba(actual: Rgba | null, expected: Rgba): void {
    expect(actual).not.toBeNull();
    for (const [index, channel] of expected.entries()) {
        expect(actual?.[index]).toBeCloseTo(channel, 6);
    }
}

function liftedParts(color: string): number[] {
    return (liftSignalColor(color).match(/[\d.]+/g) ?? []).map(Number);
}

describe('colorToRgba', () => {
    // Values the timeline's WebGPU renderer produced with its own parser.
    it.each<[string, Rgba]>([
        ['oklch(0.40 0.08 250)', [0.13385163, 0.29025419, 0.44294088, 1]],
        ['oklch(0.62 0.18 35)', [0.86523669, 0.32273552, 0.18801991, 1]],
        ['oklch(0.002 0 0)', [0.0000001, 0.0000001, 0.0000001, 1]],
        ['#336699', [0.2, 0.4, 0.6, 1]],
        ['336699', [0.2, 0.4, 0.6, 1]],
        ['#abc', [0.66666667, 0.73333333, 0.8, 1]],
        ['#11223344', [0.06666667, 0.13333333, 0.2, 1]],
        ['#zzzzzz', [0.4, 0.4, 0.4, 1]],
        ['', [0.4, 0.4, 0.4, 1]],
    ])('reads %s', (color, expected) => {
        expectRgba(colorToRgba(color), expected);
    });

    it('takes the alpha the caller asks for over the one in the colour', () => {
        expectRgba(colorToRgba('rgba(255, 0, 0, 0.5)', 0.25), [1, 0, 0, 0.25]);
    });
});

describe('parseCssColor', () => {
    it.each<[string, Rgba]>([
        ['#11223380', [0.06666667, 0.13333333, 0.2, 0.50196078]],
        ['rgb(255, 0, 51)', [1, 0, 0.2, 1]],
        ['rgba(255, 240, 218, 0.1)', [1, 0.94117647, 0.85490196, 0.1]],
        ['rgb(255 0 51 / 50%)', [1, 0, 0.2, 0.5]],
        ['oklch(1 0 0 / 0.4)', [1, 1, 1, 0.4]],
    ])('reads %s with its own alpha', (color, expected) => {
        expectRgba(parseCssColor(color), expected);
    });

    it.each(['', 'red', '#12', 'var(--color-lit)', '#zzzzzz'])('returns null for "%s"', (color) => {
        expect(parseCssColor(color)).toBeNull();
    });
});

describe('mixOklab', () => {
    it('mixes black and white at the perceptual midpoint', () => {
        const mixed = mixOklab([1, 1, 1, 1], 0.5, [0, 0, 0, 1]);

        // Oklab lightness 0.5 is sRGB 0.3885, not the channel average.
        expect(mixed[0]).toBeCloseTo(0.3885, 3);
        expect(mixed[1]).toBeCloseTo(0.3885, 3);
        expect(mixed[2]).toBeCloseTo(0.3885, 3);
    });

    it('returns each end at full weight', () => {
        expectRgba(mixOklab([0.2, 0.4, 0.6, 1], 1, [0, 0, 0, 1]), [0.2, 0.4, 0.6, 1]);
        expectRgba(mixOklab([0.2, 0.4, 0.6, 1], 0, [0.8, 0.1, 0.3, 1]), [0.8, 0.1, 0.3, 1]);
    });
});

describe('scaleChroma', () => {
    it('drains a colour to its own grey at zero and leaves it alone at one', () => {
        const [red, green, blue] = scaleChroma([0.2, 0.4, 0.6, 1], 0);

        expect(green).toBeCloseTo(red, 3);
        expect(blue).toBeCloseTo(red, 3);
        expectRgba(scaleChroma([0.2, 0.4, 0.6, 1], 1), [0.2, 0.4, 0.6, 1]);
    });
});

describe('a colour outside sRGB', () => {
    // oklch(0.62 0.16 185), whose red is below zero in sRGB.
    const TEAL = 'oklch(0.62 0.16 185)';
    const rounded = (color: Rgba) => color.slice(0, 3).map((channel) => Math.round(channel * 255));

    it('keeps its full channels while it is worked with', () => {
        expect(parseCssColor(TEAL)?.[0]).toBeCloseTo(-0.3513, 3);
    });

    it('is clamped where it leaves for drawing', () => {
        expect(colorToRgba(TEAL)[0]).toBe(0);
        expect(clampRgba([-0.2, 1.3, 0.5, 1])).toEqual([0, 1, 0.5, 1]);
    });

    // What color-mix(in oklab, TEAL 40%, #171412) gives: the full colour mixed, clamped last.
    it('mixes as color-mix does', () => {
        const mixed = mixOklab(parseCssColor(TEAL)!, 0.4, parseCssColor('#171412')!);

        expect(rounded(clampRgba(mixed))).toEqual([8, 73, 65]);
    });
});

describe('liftSignalColor', () => {
    it('lifts a dark palette colour to lightness 0.6, scaling chroma with it and keeping the hue', () => {
        const [lightness, chroma, hue] = liftedParts('oklch(0.40 0.08 250)');

        expect(lightness).toBeCloseTo(0.6, 3);
        expect(chroma).toBeCloseTo(0.12, 3);
        expect(hue).toBeCloseTo(250, 0);
    });

    it('caps chroma', () => {
        expect(liftedParts('oklch(0.30 0.15 30)')[1]).toBeCloseTo(0.19, 4);
    });

    it('leaves a colour already inside the range where it is', () => {
        const [lightness, chroma, hue] = liftedParts('oklch(0.66 0.10 120)');

        expect(lightness).toBeCloseTo(0.66, 3);
        expect(chroma).toBeCloseTo(0.1, 3);
        expect(hue).toBeCloseTo(120, 0);
    });

    it('lowers white to the upper limit as a neutral', () => {
        expect(liftedParts('#ffffff').slice(0, 2)).toEqual([0.72, 0]);
    });

    it('lowers yellow to the upper limit, scaling its chroma and keeping its hue', () => {
        const [lightness, chroma, hue] = liftedParts('#ffff00');

        // Yellow is oklch(0.968 0.211 109.77).
        expect(lightness).toBeCloseTo(0.72, 3);
        expect(chroma).toBeCloseTo(0.211 * (0.72 / 0.968), 3);
        expect(hue).toBeCloseTo(109.77, 0);
    });

    it('lifts black to a neutral', () => {
        expect(liftedParts('#000000').slice(0, 2)).toEqual([0.6, 0]);
    });

    it('returns an unparsable colour unchanged', () => {
        expect(liftSignalColor('var(--color-lit)')).toBe('var(--color-lit)');
    });
});
