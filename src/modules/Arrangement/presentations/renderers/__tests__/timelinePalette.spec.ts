import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import {
    clampRgba,
    liftSignalColor,
    mixOklab,
    parseCssColor,
    scaleChroma,
    type Rgba,
} from '#/utils/UI/signalInk';

import { applyTimelineTestTokens, removeTimelineTestTokens } from '../../../__tests__/timelineThemeTokens';
import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import { getPlayheadShape } from '../playheadShape';
import { readTimelinePalette } from '../timelinePalette';

const tokenSource = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    ''
);

function declarationsOf(selector: string): [string, string][] {
    const start = tokenSource.indexOf(`${selector} {`);
    const block = tokenSource.slice(start, tokenSource.indexOf('\n}', start));
    return [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]);
}

const applied = new Set<string>();

function applyTheme(theme: 'dark' | 'light'): void {
    const declarations = [...declarationsOf('@theme'), ...(theme === 'light' ? declarationsOf(':root.light') : [])];
    for (const [property, value] of declarations) {
        document.documentElement.style.setProperty(property, value);
        applied.add(property);
    }
    resetResolvedTokenCache();
}

function luminance([red, green, blue]: Rgba): number {
    const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(first: Rgba, second: Rgba): number {
    const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
    return (high! + 0.05) / (low! + 0.05);
}

/** Distance in OKLab, scaled by 100; about 2 is barely visible. */
function separation(first: Rgba, second: Rgba): number {
    const lab = ([red, green, blue]: Rgba): number[] => {
        const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        const r = linear(red);
        const g = linear(green);
        const b = linear(blue);
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
        return [
            0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
        ];
    };
    const [a, b] = [lab(first), lab(second)];
    return 100 * Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

const STOCK_COLOURS = [...TRACK_COLOR_PALETTE, ...SECTION_COLORS];
const EXTREME_COLOURS = ['#ffffff', '#000000', '#ffff00', '#0000ff'];
/** Every hue at a strength partly outside sRGB, as a saved project may hold. */
const HUE_SWEEP = Array.from({ length: 72 }, (_unused, index) => `oklch(0.6 0.15 ${index * 5})`);

afterEach(() => {
    for (const property of applied) {
        document.documentElement.style.removeProperty(property);
    }
    applied.clear();
    removeTimelineTestTokens();
});

describe('readTimelinePalette', () => {
    it('returns the same palette and clip ink until a token changes, then drops both', () => {
        applyTimelineTestTokens();
        const first = readTimelinePalette();
        const ink = first.clipInk('#336699', 'rest');

        expect(readTimelinePalette()).toBe(first);
        expect(first.clipInk('#336699', 'rest')).toBe(ink);

        document.documentElement.style.setProperty('--color-clip-body-bottom-ground', '#ffffff');
        resetResolvedTokenCache();
        const next = readTimelinePalette();

        expect(next).not.toBe(first);
        expect(next.clipInk('#336699', 'rest').bodyBottom.css).not.toBe(ink.bodyBottom.css);
    });
});

describe('liftSignalColor on the stock palettes', () => {
    // What the law gave before it had an upper limit; every stock colour is under the lower one.
    it.each([
        ['oklch(0.40 0.08 250)', 'oklch(0.6000 0.1200 250.00)'],
        ['oklch(0.38 0.09 20)', 'oklch(0.6000 0.1421 20.00)'],
        ['oklch(0.40 0.08 150)', 'oklch(0.6000 0.1200 150.00)'],
        ['oklch(0.40 0.08 70)', 'oklch(0.6000 0.1200 70.00)'],
        ['oklch(0.38 0.08 300)', 'oklch(0.6000 0.1263 300.00)'],
        ['oklch(0.38 0.08 340)', 'oklch(0.6000 0.1263 340.00)'],
        ['oklch(0.40 0.07 200)', 'oklch(0.6000 0.1020 200.20)'],
        ['oklch(0.39 0.08 45)', 'oklch(0.6000 0.1231 45.00)'],
        ['oklch(0.40 0.07 170)', 'oklch(0.6000 0.1050 170.00)'],
        ['oklch(0.38 0.08 270)', 'oklch(0.6000 0.1263 270.00)'],
        ['oklch(0.39 0.07 110)', 'oklch(0.6000 0.1077 110.00)'],
        ['oklch(0.38 0.09 0)', 'oklch(0.6000 0.1421 0.00)'],
        ['oklch(0.38 0.08 260)', 'oklch(0.6000 0.1263 260.00)'],
        ['oklch(0.38 0.08 150)', 'oklch(0.6000 0.1263 150.00)'],
        ['oklch(0.38 0.08 30)', 'oklch(0.6000 0.1263 30.00)'],
        ['oklch(0.38 0.08 330)', 'oklch(0.6000 0.1263 330.00)'],
        ['oklch(0.38 0.08 200)', 'oklch(0.6000 0.1021 201.66)'],
        ['oklch(0.38 0.08 80)', 'oklch(0.6000 0.1245 79.48)'],
    ])('draws %s as %s', (color, lifted) => {
        expect(liftSignalColor(color)).toBe(lifted);
    });

    it('covers every stock colour', () => {
        expect(STOCK_COLOURS).toHaveLength(18);
    });
});

const channels = (color: Rgba) => color.slice(0, 3).map((channel) => Math.round(channel * 255));

describe('clip ink in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    // The mockup's color-mix of the stored colour, at 40% and 27% on the body, 70% on the top edge
    // and 52% on the notes, each over its own ground.
    it('mixes a colour as the mockup does, also one outside sRGB', () => {
        const ink = readTimelinePalette().clipInk('oklch(0.62 0.16 185)', 'rest');

        expect(channels(ink.bodyTop.rgba)).toEqual([8, 73, 65]);
        expect(channels(ink.bodyBottom.rgba)).toEqual([16, 50, 45]);
        expect(channels(ink.edge.rgba)).toEqual([55, 176, 156]);
        expect(channels(ink.content.rgba)).toEqual([123, 195, 172]);
    });

    it.each(TRACK_COLOR_PALETTE)('mixes %s unlifted and unlimited', (color) => {
        const palette = readTimelinePalette();
        const ground = parseCssColor('#171412')!;

        for (const [variant, weight] of [
            ['rest', 0.4],
            ['selected', 0.52],
        ] as const) {
            expect(channels(palette.clipInk(color, variant).bodyTop.rgba)).toEqual(
                channels(clampRgba(mixOklab(parseCssColor(color)!, weight, ground)))
            );
        }
    });

    it('darkens a colour the name cannot be read on only as far as 4.5:1, and only on the body', () => {
        const palette = readTimelinePalette();

        const ink = palette.clipInk('#ffffff', 'selected');

        const onBody = contrast(palette.clipName.rgba, ink.bodyTop.rgba);
        expect(onBody).toBeGreaterThanOrEqual(4.5);
        expect(onBody).toBeLessThan(4.6);
        expect(channels(ink.edge.rgba)).toEqual(
            channels(clampRgba(mixOklab([1, 1, 1, 1], 0.7, parseCssColor('#d8c8b0')!)))
        );
    });
});

describe('clip notes on near-black clips in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    const VARIANTS = [
        ['rest', 1],
        ['selected', 1],
        ['muted', 0.4],
        ['mutedSelected', 0.4],
    ] as const;
    const plainMix = (color: string, chroma: number, weight: number, ground: string) =>
        channels(clampRgba(mixOklab(scaleChroma(parseCssColor(color)!, chroma), weight, parseCssColor(ground)!)));

    it.each(['#000000', '#010101'])('lifts the notes of a %s clip to 3:1 on its body, and no further', (color) => {
        const palette = readTimelinePalette();

        for (const [variant, chroma] of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            const onBody = Math.min(
                contrast(ink.content.rgba, ink.bodyTop.rgba),
                contrast(ink.content.rgba, ink.bodyBottom.rgba)
            );
            expect(onBody, variant).toBeGreaterThanOrEqual(3);
            expect(onBody, variant).toBeLessThan(3.05);
            expect(channels(ink.edge.rgba)).toEqual(plainMix(color, chroma, 0.7, '#d8c8b0'));
        }
    });

    it.each([...TRACK_COLOR_PALETTE, ...TRACK_COLOR_PRESETS, '#000040'])(
        'leaves the notes and edge of a %s clip as mixed',
        (color) => {
            const palette = readTimelinePalette();

            for (const [variant, chroma] of VARIANTS) {
                const ink = palette.clipInk(color, variant);
                expect(channels(ink.content.rgba), variant).toEqual(plainMix(color, chroma, 0.52, '#f3e2c8'));
                expect(channels(ink.edge.rgba), variant).toEqual(plainMix(color, chroma, 0.7, '#d8c8b0'));
            }
        }
    );
});

describe('clip ink in the light theme', () => {
    beforeEach(() => applyTheme('light'));

    it.each(TRACK_COLOR_PALETTE)('still lifts %s before mixing it with the plate', (color) => {
        const lifted = parseCssColor(liftSignalColor(color))!;

        const ink = readTimelinePalette().clipInk(color, 'rest');

        expect(channels(ink.bodyTop.rgba)).toEqual(
            channels(clampRgba(mixOklab(lifted, 0.4, parseCssColor('#f5f1eb')!)))
        );
    });
});

describe('the playhead glow on light paper', () => {
    it('is too faint on the lane to read as a tint of its own', () => {
        applyTheme('light');
        const { lane, playheadGlow } = readTimelinePalette();
        const [red, green, blue, strength] = playheadGlow.rgba;
        const alpha = strength * getPlayheadShape(1).glow[0]!;
        const over = (channel: number, ground: number) => channel * alpha + ground * (1 - alpha);
        const tinted: Rgba = [over(red, lane.rgba[0]), over(green, lane.rgba[1]), over(blue, lane.rgba[2]), 1];

        // About 2 is barely visible, and this is the strongest column beside the line.
        expect(separation(tinted, lane.rgba)).toBeLessThan(2);
    });
});

describe.each(['dark', 'light'] as const)('timeline contrast in the %s theme', (theme) => {
    const ALL_COLOURS = [...STOCK_COLOURS, ...EXTREME_COLOURS];
    // In the light theme the body mixed from white or pure yellow stays under 5 from the pale lane.
    const APART_FROM_LANE =
        theme === 'light' ? ALL_COLOURS.filter((color) => color !== '#ffffff' && color !== '#ffff00') : ALL_COLOURS;
    const VARIANTS = ['rest', 'selected'] as const;

    it.each([...ALL_COLOURS, ...HUE_SWEEP])('keeps the name readable on a %s clip, at rest and selected', (color) => {
        applyTheme(theme);
        const palette = readTimelinePalette();

        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(contrast(palette.clipName.rgba, ink.bodyTop.rgba)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(palette.clipName.rgba, ink.bodyBottom.rgba)).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(ALL_COLOURS)('keeps the playhead line clear on a %s clip and on the lane', (color) => {
        applyTheme(theme);
        const palette = readTimelinePalette();

        expect(contrast(palette.playhead.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(3);
        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(contrast(palette.playhead.rgba, ink.bodyTop.rgba)).toBeGreaterThanOrEqual(3);
            expect(contrast(palette.playhead.rgba, ink.bodyBottom.rgba)).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(APART_FROM_LANE)('sets a %s clip apart from the lane', (color) => {
        applyTheme(theme);
        const palette = readTimelinePalette();

        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(separation(ink.bodyTop.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(5);
            expect(separation(ink.bodyBottom.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(5);
        }
    });

    it('keeps folder, empty-track, variation-lane and take text readable', () => {
        applyTheme(theme);
        const { textSecondary, textTertiary, lane, folderRow, folderLane } = readTimelinePalette();

        for (const ground of [lane, folderRow, folderLane]) {
            expect(contrast(textSecondary.rgba, ground.rgba)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(textTertiary.rgba, ground.rgba)).toBeGreaterThanOrEqual(4.5);
        }
    });
});
