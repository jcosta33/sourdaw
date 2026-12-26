import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import {
    clampRgba,
    liftSignalColor,
    limitChroma,
    mixOklab,
    parseCssColor,
    scaleChroma,
    type Rgba,
} from '#/utils/UI/signalInk';

import {
    applyShippedTheme as applyTheme,
    applyTimelineTestTokens,
    removeShippedTheme,
    removeTimelineTestTokens,
} from '../../../__tests__/timelineThemeTokens';
import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import { clipFade, type ClipInkVariant, clipInkVariant, CONTENT_SHARE_BEHIND_TAKE_NAME } from '../clipAppearance';
import { getPlayheadShape } from '../playheadShape';
import { readTimelinePalette, type TakeInk, type TimelineInk, type TimelinePalette } from '../timelinePalette';
import { COMP_REGION_ALPHA, TAKE_NAME_INK } from '../timelineRows';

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
    removeShippedTheme();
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

    it.each([
        ['--timeline-clip-edge-weight', '50%'],
        ['--timeline-clip-body-top-weight', '50%'],
        ['--timeline-clip-body-bottom-weight', '50%'],
        ['--timeline-clip-handle-alpha', '50%'],
        ['--track-color-max-chroma', '0.1'],
    ])('drops the palette when the setting %s alone changes', (property, value) => {
        applyTimelineTestTokens();
        const first = readTimelinePalette();

        document.documentElement.style.setProperty(property, value);
        resetResolvedTokenCache();

        expect(readTimelinePalette()).not.toBe(first);
        document.documentElement.style.removeProperty(property);
    });
});

describe('liftSignalColor on the stock palettes', () => {
    // What the law gave before it had an upper limit; every stock colour is under the lower one.
    const LIFTED_STOCK_COLOURS = [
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
    ] as const;

    it.each(LIFTED_STOCK_COLOURS)('draws %s as %s', (color, lifted) => {
        expect(liftSignalColor(color)).toBe(lifted);
    });

    it('covers every stock colour', () => {
        expect(LIFTED_STOCK_COLOURS.map(([color]) => color)).toEqual(STOCK_COLOURS);
    });
});

const channels = (color: Rgba) => color.slice(0, 3).map((channel) => Math.round(channel * 255));

/** The least contrast of the clip name on the unfaded bodies of `colors`. */
function leastOnBodies(palette: TimelinePalette, colors: readonly string[], variant: ClipInkVariant): number {
    return Math.min(
        ...colors.flatMap((color) => {
            const ink = palette.clipInk(color, variant);
            return [ink.bodyTop, ink.bodyBottom].map((paint) => contrast(palette.clipName.rgba, paint.rgba));
        })
    );
}

describe('clip ink in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    // The mockup's color-mix of the stored colour, at 40% and 27% on the body, 58% on the top edge
    // and 52% on the notes, each over its own ground.
    it('mixes a colour as the mockup does, also one outside sRGB', () => {
        // No lighter than the stock colours, or its body would be darkened.
        const color = 'oklch(0.36 0.12 185)';
        const mixed = (share: number, ground: string) =>
            channels(clampRgba(mixOklab(parseCssColor(color)!, share, parseCssColor(ground)!)));

        const ink = readTimelinePalette().clipInk(color, 'rest');

        expect(channels(ink.bodyTop.rgba)).toEqual(mixed(0.4, '#171412'));
        expect(channels(ink.bodyBottom.rgba)).toEqual(mixed(0.27, '#110f0e'));
        expect(channels(ink.edge.rgba)).toEqual(mixed(0.58, '#171412'));
        expect(channels(ink.content.rgba)).toEqual(mixed(0.52, '#f3e2c8'));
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

    it('darkens a lighter colour only as far as the hardest stock body, and only on the body', () => {
        const palette = readTimelinePalette();
        const hardestStock = leastOnBodies(palette, OFFERED_COLOURS, 'selected');

        const ink = palette.clipInk('#ffffff', 'selected');

        const onBody = contrast(palette.clipName.rgba, ink.bodyTop.rgba);
        expect(onBody).toBeGreaterThanOrEqual(hardestStock);
        expect(onBody).toBeLessThan(hardestStock + 0.1);
        expect(channels(ink.edge.rgba)).toEqual(
            channels(clampRgba(mixOklab([1, 1, 1, 1], 0.58, parseCssColor('#171412')!)))
        );
    });
});

describe('clip notes on near-black clips in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    const PLAYING = ['rest', 'selected'] as const;
    // A muted clip's chroma is cut to 0.4; its body and edge are mixed, and its notes are then faded.
    const MUTED = [
        ['muted', 0.4, 0.27],
        ['mutedSelected', 0.52, 0.38],
    ] as const;
    const plainMix = (color: string, chroma: number, weight: number, ground: string) =>
        channels(clampRgba(mixOklab(scaleChroma(parseCssColor(color)!, chroma), weight, parseCssColor(ground)!)));

    it.each(['#000000', '#010101'])('lifts the notes of a %s clip to 3:1 on its body, and no further', (color) => {
        const palette = readTimelinePalette();

        for (const variant of PLAYING) {
            const ink = palette.clipInk(color, variant);
            const onBody = Math.min(
                contrast(ink.content.rgba, ink.bodyTop.rgba),
                contrast(ink.content.rgba, ink.bodyBottom.rgba)
            );
            expect(onBody, variant).toBeGreaterThanOrEqual(3);
            expect(onBody, variant).toBeLessThan(3.05);
            expect(channels(ink.edge.rgba)).toEqual(plainMix(color, 1, 0.58, '#171412'));
        }
        for (const [variant] of MUTED) {
            const ink = palette.clipInk(color, variant);
            expect(channels(ink.edge.rgba)).toEqual(plainMix(color, 0.4, 0.58, '#171412'));
        }
    });

    it.each([...TRACK_COLOR_PALETTE, ...TRACK_COLOR_PRESETS, '#000040'])(
        'leaves the notes and edge of a %s clip as mixed',
        (color) => {
            const palette = readTimelinePalette();

            for (const variant of PLAYING) {
                const ink = palette.clipInk(color, variant);
                expect(channels(ink.content.rgba), variant).toEqual(plainMix(color, 1, 0.52, '#f3e2c8'));
                expect(channels(ink.edge.rgba), variant).toEqual(plainMix(color, 1, 0.58, '#171412'));
            }
            for (const [variant, top, bottom] of MUTED) {
                const ink = palette.clipInk(color, variant);
                expect(channels(ink.bodyTop.rgba), variant).toEqual(plainMix(color, 0.4, top, '#171412'));
                expect(channels(ink.bodyBottom.rgba), variant).toEqual(plainMix(color, 0.4, bottom, '#110f0e'));
                expect(channels(ink.edge.rgba), variant).toEqual(plainMix(color, 0.4, 0.58, '#171412'));
            }
        }
    );
});

describe('clip ink in the light theme', () => {
    beforeEach(() => applyTheme('light'));

    // At 25% this olive's plain mix would be lost in the lane, so its source is moved first.
    const NEAR_LANE = 'oklch(0.39 0.07 110)';
    const liftedOf = (color: string) => clampRgba(limitChroma(parseCssColor(liftSignalColor(color))!, 0.14));

    it.each(TRACK_COLOR_PALETTE.filter((color) => color !== NEAR_LANE))(
        'still lifts %s before mixing it with the plate',
        (color) => {
            const ink = readTimelinePalette().clipInk(color, 'rest');

            expect(channels(ink.bodyTop.rgba)).toEqual(
                channels(clampRgba(mixOklab(liftedOf(color), 0.36, parseCssColor('#f5f1eb')!)))
            );
        }
    );

    it(`moves ${NEAR_LANE} off the lane only as far as its body needs`, () => {
        const palette = readTimelinePalette();
        const plain = mixOklab(liftedOf(NEAR_LANE), 0.25, parseCssColor('#e9e4dc')!);

        const ink = palette.clipInk(NEAR_LANE, 'rest');

        expect(separation(plain, palette.lane.rgba)).toBeLessThan(5);
        expect(separation(ink.bodyBottom.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(5);
        expect(separation(ink.bodyBottom.rgba, palette.lane.rgba)).toBeLessThan(5.05);
        expect(channels(ink.bodyTop.rgba)).toEqual([202, 201, 169]);
    });
});

describe('the body shares of each theme', () => {
    const COLOUR = 'oklch(0.38 0.08 28)';
    const LOOKS = {
        light: {
            grounds: ['#f5f1eb', '#e9e4dc'],
            source: () => clampRgba(parseCssColor(liftSignalColor(COLOUR))!),
            shares: { rest: [0.36, 0.25], selected: [0.48, 0.36] },
        },
        dark: {
            grounds: ['#171412', '#110f0e'],
            source: () => parseCssColor(COLOUR)!,
            shares: { rest: [0.4, 0.27], selected: [0.52, 0.38] },
        },
    } as const;

    function bodiesOf(theme: 'dark' | 'light') {
        const { grounds, source, shares } = LOOKS[theme];
        const palette = readTimelinePalette();
        const actual: Record<string, number[][]> = {};
        const mixed: Record<string, number[][]> = {};

        for (const variant of ['rest', 'selected'] as const) {
            const ink = palette.clipInk(COLOUR, variant);
            actual[variant] = [channels(ink.bodyTop.rgba), channels(ink.bodyBottom.rgba)];
            mixed[variant] = shares[variant].map((share, index) =>
                channels(clampRgba(mixOklab(source(), share, parseCssColor(grounds[index]!)!)))
            );
        }
        return { actual, mixed };
    }

    it('mixes a body at its theme’s shares, and at the other’s once the theme is swapped', () => {
        for (const theme of ['light', 'dark', 'light'] as const) {
            applyTheme(theme);
            const { actual, mixed } = bodiesOf(theme);
            expect(actual, theme).toEqual(mixed);
        }
    });
});

describe('the chroma each theme shows', () => {
    const restingBody = (color: string) => {
        const ink = readTimelinePalette().clipInk(color, 'rest');
        return [channels(ink.bodyTop.rgba), channels(ink.bodyBottom.rgba)];
    };

    it('stops at 0.14 for a clip body in the light theme', () => {
        applyTheme('light');

        expect(restingBody('oklch(0.62 0.19 28)')).toEqual(restingBody('oklch(0.62 0.14 28)'));
    });

    it('is the stored one in the dark theme', () => {
        applyTheme('dark');

        expect(restingBody('oklch(0.62 0.19 28)')).not.toEqual(restingBody('oklch(0.62 0.14 28)'));
    });

    it.each(['dark', 'light'] as const)('leaves a colour within the limit as with no limit, in %s', (theme) => {
        applyTheme(theme);
        const limited = restingBody('oklch(0.61 0.12 65)');

        document.documentElement.style.removeProperty('--track-color-max-chroma');
        resetResolvedTokenCache();

        expect(restingBody('oklch(0.61 0.12 65)')).toEqual(limited);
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

    it.each(ALL_COLOURS)('sets a %s clip apart from the lane', (color) => {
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

/** Colours a clip can carry from an import or a saved project, lighter or darker than the stock ones. */
const ANY_COLOURS = ['#ffffff', '#000000', '#ffff00', '#00ff00', '#eab308', '#22c55e', '#06b6d4'];

describe.each(['dark', 'light'] as const)('clips of any colour in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));

    // Dark only: on light paper a grey can be moved a hair past the stock bodies to stand off the lane.
    it.runIf(theme === 'dark').each(ANY_COLOURS)('draws a %s clip no lighter than the hardest stock one', (color) => {
        const palette = readTimelinePalette();

        for (const variant of ['rest', 'selected', 'muted', 'mutedSelected'] as const) {
            expect(leastOnBodies(palette, [color], variant), variant).toBeGreaterThanOrEqual(
                leastOnBodies(palette, OFFERED_COLOURS, variant)
            );
        }
    });

    it.each(ANY_COLOURS)('keeps the name on a %s clip at 4.5:1, also over a short row’s waveform', (color) => {
        const palette = readTimelinePalette();
        const [red, green, blue, alpha] = palette.clipNameInk(true).rgba;
        const { underName } = clipFade({ muted: true, ghost: false });

        for (const variant of ['rest', 'selected', 'muted', 'mutedSelected'] as const) {
            expect(leastOnBodies(palette, [color], variant), variant).toBeGreaterThanOrEqual(4.5);
        }
        for (const variant of DIMMED_VARIANTS) {
            const { content } = palette.clipInk(color, variant);
            const grounds = dimmedBodies(palette, color, variant).flatMap((body) => [
                body,
                over(content.rgba, underName, body),
            ]);
            const ratios = grounds.map((ground) => contrast(over([red, green, blue, 1], alpha, ground), ground));
            expect(Math.min(...ratios), variant).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(ANY_COLOURS)('keeps the name over the content of a playing or ghost %s clip', (color) => {
        const palette = readTimelinePalette();

        for (const variant of ['rest', 'selected'] as const) {
            for (const ghost of [false, true]) {
                // Over some stock colours a light ghost clip’s notes leave the name under 4.5:1.
                const least = Math.min(4.5, leastOverContent(palette, OFFERED_COLOURS, variant, ghost));
                const look = `${variant}, ghost ${ghost}`;
                expect(leastOverContent(palette, [color], variant, ghost), look).toBeGreaterThanOrEqual(least);
            }
        }
    });
});

/** The least contrast of the clip name over notes or a waveform, as a short row thins them. */
function leastOverContent(
    palette: TimelinePalette,
    colors: readonly string[],
    variant: 'rest' | 'selected',
    ghost: boolean
): number {
    const fade = clipFade({ muted: false, ghost });
    const ratios = colors.flatMap((color) => {
        const ink = palette.clipInk(color, variant);
        return [ink.bodyTop, ink.bodyBottom].flatMap((paint) => {
            const body = over(paint.rgba, fade.body, palette.lane.rgba);
            const waveform = over(ink.content.rgba, fade.content * fade.underName, body);
            // Notes are not faded with a waveform.
            const notes = over(ink.content.rgba, fade.underName, body);
            return [waveform, notes].map((ground) => contrast(palette.clipName.rgba, ground));
        });
    });
    return Math.min(...ratios);
}

/** The colours a musician can give a track or a clip from the app. */
const OFFERED_COLOURS = [
    ...new Set([...TRACK_COLOR_PALETTE, ...SECTION_COLORS, ...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS]),
];

const over = (ink: Rgba, alpha: number, ground: Rgba): Rgba => [
    ink[0] * alpha + ground[0] * (1 - alpha),
    ink[1] * alpha + ground[1] * (1 - alpha),
    ink[2] * alpha + ground[2] * (1 - alpha),
    1,
];

const CLIP_LOOKS = [false, true].flatMap((muted) =>
    [false, true].flatMap((selected) => [false, true].map((ghost) => ({ muted, selected, ghost })))
);

type ClipGround = {
    body: Rgba;
    edge: Rgba;
    underName: Rgba;
    underNotes: Rgba;
    underTakeName: Rgba;
    underTakeNotes: Rgba;
};

/** Every body a clip of `color` can show, over the lane, with the content thinned behind a name on it. */
function clipGrounds(palette: TimelinePalette, color: string, looks = CLIP_LOOKS): ClipGround[] {
    const lane = palette.lane.rgba;
    return looks.flatMap(({ muted, selected, ghost }) => {
        const ink = palette.clipInk(color, clipInkVariant({ muted, selected }));
        const fade = clipFade({ muted, ghost });
        return [ink.bodyTop, ink.bodyBottom].map((paint) => {
            const body = over(paint.rgba, fade.body, lane);
            return {
                body,
                edge: over(ink.edge.rgba, fade.body, lane),
                underName: over(ink.content.rgba, fade.content * fade.underName, body),
                // Notes are drawn at their own strength, not faded with a waveform.
                underNotes: over(ink.content.rgba, fade.underName, body),
                underTakeName: over(ink.content.rgba, fade.content * CONTENT_SHARE_BEHIND_TAKE_NAME, body),
                underTakeNotes: over(ink.content.rgba, CONTENT_SHARE_BEHIND_TAKE_NAME, body),
            };
        });
    });
}

describe('take names in the light theme', () => {
    beforeEach(() => applyTheme('light'));

    it.each(OFFERED_COLOURS)('reads at 4.5:1 on a %s clip, and at 4:1 under a comp region', (color) => {
        const palette = readTimelinePalette();
        const name = palette[TAKE_NAME_INK].rgba;
        const heard = CLIP_LOOKS.filter(({ muted }) => !muted);
        const grounds = clipGrounds(palette, color, heard).flatMap(({ body, underTakeName, underTakeNotes }) => [
            body,
            underTakeName,
            underTakeNotes,
        ]);
        const behind = [true, false].flatMap((chosen) => {
            const take = palette.takeInk(color, chosen);
            return grounds.map((ground) => over(take.fill.rgba, take.fillAlpha, ground));
        });

        const plain = Math.min(...behind.map((ground) => contrast(name, ground)));
        const underComp = Math.min(
            ...behind.map((ground) => contrast(name, over(palette.comp.rgba, COMP_REGION_ALPHA, ground)))
        );

        expect(plain).toBeGreaterThanOrEqual(4.5);
        expect(underComp).toBeGreaterThanOrEqual(4);
    });
});

describe('the selected clip ring in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    it('stands at 3:1 or better against the lane and every clip body and edge', () => {
        const palette = readTimelinePalette();
        const ratios = OFFERED_COLOURS.flatMap((color) =>
            clipGrounds(palette, color).flatMap(({ body, edge }) => [
                contrast(palette.lit.rgba, body),
                contrast(palette.lit.rgba, edge),
            ])
        );

        expect(contrast(palette.lit.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(3);
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
        // Brought down as far as that allows.
        expect(Math.min(...ratios)).toBeLessThan(3.6);
    });

    it('keeps the generating outline and pulse on the ink they had, clear of the lane', () => {
        const palette = readTimelinePalette();

        const ink = palette.clipInk('#336699', 'rest');

        expect(channels(ink.mark.rgba)).toEqual(
            channels(clampRgba(mixOklab(parseCssColor('#336699')!, 0.7, parseCssColor('#d8c8b0')!)))
        );
        for (const color of TRACK_COLOR_PALETTE) {
            expect(contrast(palette.clipInk(color, 'rest').mark.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(3);
        }
    });
});

/**
 * What a take's outline must read on: the chosen one's on the bodies it can lie on and on its fill
 * over them, another's on its own veil over them. Both on the lane.
 */
function outlineGrounds(palette: TimelinePalette, take: TakeInk, bodies: readonly Rgba[], chosen: boolean): Rgba[] {
    const filled = bodies.map((body) => over(take.fill.rgba, take.fillAlpha, body));
    return chosen ? [...bodies, ...filled, palette.lane.rgba] : [...filled, palette.lane.rgba];
}

describe('takes in the dark theme', () => {
    beforeEach(() => applyTheme('dark'));

    it.each(OFFERED_COLOURS)('draws the chosen take of a %s track in its own colour and veils the others', (color) => {
        const palette = readTimelinePalette();

        const chosen = palette.takeInk(color, true);
        const other = palette.takeInk(color, false);

        expect(channels(chosen.fill.rgba)).toEqual(channels(clampRgba(parseCssColor(color)!)));
        expect(channels(other.fill.rgba)).toEqual(channels(palette.lane.rgba));
        // Neither outline is near white, and the other takes' is grey where the chosen one's is coloured.
        expect(luminance(chosen.line.rgba)).toBeLessThan(luminance(palette.textSecondary.rgba));
        expect(luminance(other.line.rgba)).toBeLessThan(luminance(palette.textSecondary.rgba));
        expect(channels(other.line.rgba)).not.toEqual(channels(chosen.line.rgba));
    });

    it('sets the chosen take apart from another of the same clip', () => {
        const palette = readTimelinePalette();
        const ratios = TRACK_COLOR_PALETTE.map((color) => {
            const body = palette.clipInk(color, 'rest').bodyBottom.rgba;
            const [chosen, other] = [true, false].map((selected) => {
                const take = palette.takeInk(color, selected);
                return over(take.fill.rgba, take.fillAlpha, body);
            });
            return separation(chosen!, other!);
        });

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(15);
    });
});

describe.each(['dark', 'light'] as const)('take marks in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));

    // A clip can carry a colour of its own, so a take of one track colour can lie on a clip of any other.
    it('keeps the outlines at 3:1 and the names at 4.5:1 over a clip of any other colour', () => {
        const palette = readTimelinePalette();
        const comp = (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);
        const clipColours = [...new Set([...OFFERED_COLOURS, ...ANY_COLOURS])];
        const clips = clipColours.map((color) => ({ color, grounds: clipGrounds(palette, color) }));
        const worstLine = { ratio: Number.POSITIVE_INFINITY, pair: '' };
        const worstName = { ratio: Number.POSITIVE_INFINITY, pair: '' };
        const keepWorst = (worst: typeof worstLine, ratio: number, pair: string) => {
            if (ratio < worst.ratio) {
                worst.ratio = ratio;
                worst.pair = pair;
            }
        };

        for (const trackColor of OFFERED_COLOURS) {
            for (const selected of [true, false]) {
                const take = palette.takeInk(trackColor, selected);
                for (const { color, grounds } of clips) {
                    if (color === trackColor) {
                        continue;
                    }
                    const pair = `${selected ? 'chosen' : 'other'} ${trackColor} take on a ${color} clip`;
                    const bodies = grounds.map(({ body }) => body);
                    for (const ground of outlineGrounds(palette, take, bodies, selected)) {
                        keepWorst(worstLine, contrast(take.line.rgba, ground), pair);
                        keepWorst(worstLine, contrast(comp(take.line.rgba), comp(ground)), pair);
                    }
                    for (const { body, underTakeName, underTakeNotes } of grounds) {
                        for (const ground of [body, underTakeName, underTakeNotes]) {
                            const behind = over(take.fill.rgba, take.fillAlpha, ground);
                            for (const drawn of [behind, comp(behind)]) {
                                keepWorst(worstName, contrast(palette[TAKE_NAME_INK].rgba, drawn), pair);
                            }
                        }
                    }
                }
            }
        }

        expect(worstLine.ratio, worstLine.pair).toBeGreaterThanOrEqual(3);
        expect(worstName.ratio, worstName.pair).toBeGreaterThanOrEqual(4.5);
    });

    it.each(OFFERED_COLOURS)('keeps the outlines at about 3:1 and the names at 4.5:1 on a %s clip', (color) => {
        const palette = readTimelinePalette();

        for (const selected of [true, false]) {
            const take = palette.takeInk(color, selected);
            const grounds = clipGrounds(palette, color);
            const under = outlineGrounds(
                palette,
                take,
                grounds.map(({ body }) => body),
                selected
            );
            const comp = (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);
            const lines = under.flatMap((ground) => [
                contrast(take.line.rgba, ground),
                contrast(comp(take.line.rgba), comp(ground)),
            ]);
            expect(Math.min(...lines)).toBeGreaterThanOrEqual(3);
            expect(Math.min(...lines)).toBeLessThan(3.6);
            for (const { underTakeName, underTakeNotes } of grounds) {
                for (const ground of [underTakeName, underTakeNotes]) {
                    const behind = comp(over(take.fill.rgba, take.fillAlpha, ground));
                    expect(contrast(palette[TAKE_NAME_INK].rgba, behind)).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });
});

/** The colours DAWproject import gives tracks. */
const IMPORT_COLOURS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899'];
const sweepAt = (lightness: number) =>
    Array.from({ length: 72 }, (_unused, index) => `oklch(${lightness} 0.15 ${index * 5})`);
/** Every colour a clip or track can carry: offered, imported, and whatever a saved project holds. */
const HELD_COLOURS = [
    ...OFFERED_COLOURS,
    ...IMPORT_COLOURS,
    '#ffffff',
    '#ffff00',
    '#000000',
    ...[0.3, 0.6, 0.9].flatMap(sweepAt),
    'not-a-colour',
];

const DIMMED_VARIANTS = ['muted', 'mutedSelected'] as const;

/** Both ends of a muted clip's body as drawn, over every ground a clip row is filled with. */
function dimmedBodies(palette: TimelinePalette, color: string, variant: (typeof DIMMED_VARIANTS)[number]): Rgba[] {
    const ink = palette.clipInk(color, variant);
    const { body } = clipFade({ muted: true, ghost: false });
    return [palette.lane, palette.folderRow, palette.folderLane].flatMap((ground) =>
        [ink.bodyTop, ink.bodyBottom].map((paint) => over(paint.rgba, body, ground.rgba))
    );
}

describe.each(['dark', 'light'] as const)('muted clips in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));

    /** The contrast of the muted name on every bare muted body of `colors`. */
    function nameRatios(palette: TimelinePalette, colors: readonly string[]): number[] {
        const [red, green, blue, alpha] = palette.clipNameInk(true).rgba;
        return DIMMED_VARIANTS.flatMap((variant) =>
            colors.flatMap((color) =>
                dimmedBodies(palette, color, variant).map((body) =>
                    contrast(over([red, green, blue, 1], alpha, body), body)
                )
            )
        );
    }

    it('dims the name about as far as the stock bodies allow', () => {
        const palette = readTimelinePalette();
        const lowest = Math.min(...nameRatios(palette, OFFERED_COLOURS));

        expect(lowest).toBeGreaterThanOrEqual(4.5);
        expect(lowest).toBeLessThanOrEqual(4.9);
        expect(palette.clipNameInk(false)).toBe(palette.clipName);
    });

    it.each(['#ffffff', '#000000', '#ffff00', '#00ff00', '#eab308', '#22c55e', '#06b6d4'])(
        'keeps the name at 4.5:1 on a muted %s clip',
        (color) => {
            const palette = readTimelinePalette();

            expect(Math.min(...nameRatios(palette, [color]))).toBeGreaterThanOrEqual(4.5);
        }
    );

    it('keeps the clip inks in use when it derives the muted name', () => {
        // A token no ink is mixed from, changed for a palette whose caches are still empty.
        document.documentElement.style.setProperty('--color-playhead-glow', 'rgba(1, 2, 3, 0.4)');
        resetResolvedTokenCache();
        const palette = readTimelinePalette();
        const drawn = Array.from({ length: 250 }, (_unused, index) => `#0040${index.toString(16).padStart(2, '0')}`);
        const inks = drawn.map((color) => palette.clipInk(color, 'muted'));

        palette.clipNameInk(true);

        expect(palette.clipInk(drawn[0]!, 'muted')).toBe(inks[0]);
    });

    it.each([...OFFERED_COLOURS, '#000000', '#010101'])(
        'draws the notes and waveform of a %s clip just over 3:1, under the name',
        (color) => {
            const palette = readTimelinePalette();
            const [red, green, blue, alpha] = palette.clipNameInk(true).rgba;

            for (const variant of DIMMED_VARIANTS) {
                const { content } = palette.clipInk(color, variant);
                const bodies = dimmedBodies(palette, color, variant);
                const onBody = Math.min(...bodies.map((body) => contrast(content.rgba, body)));
                const name = Math.min(
                    ...bodies.map((body) => contrast(over([red, green, blue, 1], alpha, body), body))
                );

                expect(onBody, variant).toBeGreaterThanOrEqual(3);
                expect(onBody, variant).toBeLessThan(3.1);
                expect(name - onBody, variant).toBeGreaterThan(1);
            }
        }
    );
});

const SELECTED_LOOKS = [
    { variant: 'selected', fades: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })] },
    { variant: 'mutedSelected', fades: [clipFade({ muted: true, ghost: false })] },
] as const;

describe.each(['dark', 'light'] as const)('selection marks in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));

    it.each(HELD_COLOURS)('keeps the ring and handles of a %s clip at 3:1', (color) => {
        const palette = readTimelinePalette();
        const lane = palette.lane.rgba;

        for (const { variant, fades } of SELECTED_LOOKS) {
            const ink = palette.clipInk(color, variant);
            for (const fade of fades) {
                for (const paint of [ink.bodyTop, ink.bodyBottom]) {
                    const body = over(paint.rgba, fade.body, lane);
                    const handle = over(ink.ring.rgba, palette.handleAlpha, body);
                    expect(contrast(ink.ring.rgba, body)).toBeGreaterThanOrEqual(3);
                    expect(contrast(handle, body)).toBeGreaterThanOrEqual(3);
                }
                const edge = over(ink.edge.rgba, fade.body, lane);
                // The ring is held to 3:1 only where the lit colour itself reaches it on that edge.
                let required = 0;
                if (contrast(palette.lit.rgba, edge) >= 3) {
                    required = 3;
                }
                expect(contrast(ink.ring.rgba, edge)).toBeGreaterThanOrEqual(required);
            }
            expect(contrast(ink.ring.rgba, lane)).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(OFFERED_COLOURS)('keeps the ring token on a %s clip', (color) => {
        const palette = readTimelinePalette();

        for (const { variant } of SELECTED_LOOKS) {
            expect(palette.clipInk(color, variant).ring.css).toBe(palette.lit.css);
        }
    });
});

describe('the handle strength of each theme', () => {
    it.each([
        ['dark', 1],
        ['light', 0.8],
    ] as const)('draws %s handles at %d', (theme, alpha) => {
        applyTheme(theme);

        expect(readTimelinePalette().handleAlpha).toBe(alpha);
    });
});

describe.each(['dark', 'light'] as const)('takes of any held colour in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));

    const comp = (palette: TimelinePalette, colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);

    it.each(HELD_COLOURS)('reads the name of a chosen %s take at 4.5:1', (color) => {
        const palette = readTimelinePalette();
        const take = palette.takeInk(color, true);

        for (const { body, underTakeName, underTakeNotes } of clipGrounds(palette, color)) {
            for (const ground of [body, underTakeName, underTakeNotes]) {
                const behind = over(take.fill.rgba, take.fillAlpha, ground);
                for (const drawn of [behind, comp(palette, behind)]) {
                    expect(contrast(palette[TAKE_NAME_INK].rgba, drawn)).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it.each(HELD_COLOURS)('keeps both outlines of a %s take at 3:1 outside and on their own fill', (color) => {
        const palette = readTimelinePalette();
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const bodies = clipGrounds(palette, color).map(({ body }) => body);

        for (const chosen of [true, false]) {
            const take = palette.takeInk(color, chosen);
            const grounds = [...outlineGrounds(palette, take, bodies, chosen)];
            if (chosen) {
                grounds.push(...lanes);
            }
            const ratios = grounds.flatMap((ground) => [
                contrast(take.line.rgba, ground),
                contrast(comp(palette, take.line.rgba), comp(palette, ground)),
            ]);
            expect(Math.min(...ratios), chosen ? 'chosen' : 'other').toBeGreaterThanOrEqual(3);
        }
    });

    it.runIf(theme === 'dark')('darkens the fill of a bright stored colour only as far as the name needs', () => {
        const palette = readTimelinePalette();
        const take = palette.takeInk('#ffffff', true);

        const ratios = clipGrounds(palette, '#ffffff').map(({ underTakeNotes }) => {
            const behind = over(take.fill.rgba, take.fillAlpha, underTakeNotes);
            return contrast(palette[TAKE_NAME_INK].rgba, comp(palette, behind));
        });

        expect(luminance(take.fill.rgba)).toBeLessThan(1);
        expect(Math.min(...ratios)).toBeLessThan(4.6);
    });
});

describe('the light theme', () => {
    beforeEach(() => applyTheme('light'));

    // Recorded before the dark theme's lines were faded.
    it('resolves every token to its recorded colour', () => {
        const palette = readTimelinePalette();

        const tokens = Object.fromEntries(
            LIGHT_TOKEN_NAMES.map((name) => [name, palette[name].css] satisfies [string, string])
        );
        expect(tokens).toEqual(LIGHT_TOKENS);
        expect(palette.clipMark.css).toBe(LIGHT_TOKENS.clipEdge);
    });

    it('mixes each track palette colour as recorded, and marks a generating clip with its edge', () => {
        const palette = readTimelinePalette();
        const hex = (part: TimelineInk) =>
            channels(part.rgba)
                .map((channel) => channel.toString(16).padStart(2, '0'))
                .join('');

        const drawn = TRACK_COLOR_PALETTE.map((color) =>
            (['rest', 'selected', 'muted', 'mutedSelected'] as const)
                .map((variant) => {
                    const ink = palette.clipInk(color, variant);
                    expect(ink.mark.css).toBe(ink.edge.css);
                    return [ink.bodyTop, ink.bodyBottom, ink.edge, ink.content].map(hex).join(' ');
                })
                .join(' | ')
        );

        expect(drawn).toEqual(LIGHT_CLIPS);
    });

    it('lightens the fill of a deep shown colour only as far as the name needs, and lines it darker', () => {
        const palette = readTimelinePalette();
        const color = 'oklch(0.38 0.09 0)';
        const shown = clampRgba(limitChroma(parseCssColor(liftSignalColor(color))!, 0.14));

        const take = palette.takeInk(color, true);

        const ratios = clipGrounds(palette, color).map(({ underTakeNotes }) => {
            const behind = over(take.fill.rgba, take.fillAlpha, underTakeNotes);
            return contrast(palette[TAKE_NAME_INK].rgba, over(palette.comp.rgba, COMP_REGION_ALPHA, behind));
        });
        expect(luminance(take.fill.rgba)).toBeGreaterThan(luminance(shown));
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
        expect(Math.min(...ratios)).toBeLessThan(4.6);
        expect(luminance(take.line.rgba)).toBeLessThan(luminance(shown));
    });
});

const LIGHT_TOKENS = {
    lane: '#ded8cf',
    folderRow: '#e3ddd4',
    folderLane: '#e3ddd4',
    gridBar: 'rgba(61, 50, 42, 0.16)',
    gridBeat: 'rgba(61, 50, 42, 0.07)',
    rowLine: 'rgba(61, 50, 42, 0.12)',
    lit: '#5a2c12',
    bodyTopGround: '#f5f1eb',
    bodyBottomGround: '#e9e4dc',
    noteGround: '#292521',
    clipEdge: '#3d322a',
    clipName: '#292521',
    playhead: '#5a2c12',
    playheadGlow: 'rgba(226, 164, 90, 0.45)',
    textPrimary: '#292521',
    textSecondary: '#4c4540',
    textTertiary: '#5f5750',
    selection: '#305f88',
    ghost: '#53406b',
    linked: '#0f343a',
    comp: '#1b6339',
};
const LIGHT_TOKEN_NAMES = Object.keys(LIGHT_TOKENS) as (keyof typeof LIGHT_TOKENS)[];

const LIGHT_CLIPS = [
    'b5cadf c0ccd8 456b94 3a5572 | a0bddb aec2d6 456b94 3a5572 | c0c7cd c7cacb 5d6a78 6f757c | b1bbc5 bac0c5 5d6a78 6b727a',
    'e9bbb6 e4c2bb 9b4e4d 77413f | e3a9a4 e1b3ad 9b4e4d 77413f | d4c0bc d5c5bf 805f5b 84706c | ccb3af cfbab5 805f5b 826c68',
    'b7cfb5 c1d0ba 47754a 3b5c3d | a2c4a3 b0c7ab 47754a 3b5c3d | c0c8bb c8cbbf 5f6d5b 6f776a | b2beaf bbc2b4 5f6d5b 6b7467',
    'dcc3a5 dbc7b0 8a5e28 6a4c27 | d4b38e d5bb9c 8a5e28 6a4c27 | cec3b6 d1c7bb 786450 7f7264 | c5b7a7 cabdae 786450 7c6f61',
    'cec1dd d1c6d7 735c91 5a4a6f | c1b1d8 c6b9d4 735c91 5a4a6f | c9c3cc cec8ca 6e6377 79727c | bdb6c4 c4bdc4 6e6377 766f79',
    'dfbccd ddc3cb 8c5275 6c445c | d7abc3 d7b4c3 8c5275 6c445c | d0c1c5 d2c6c5 7a606b 807075 | c7b4bb cbbbbe 7a606b 7d6d72',
    'afcfcd bcd0cb 327475 2e5b5c | 97c3c3 a8c7c4 327475 2e5b5c | bec8c5 c6cbc5 596d6c 6c7774 | aebdbb b8c2be 596d6c 687471',
    'e3bfac e0c4b4 945638 724631 | dcae97 dbb7a3 945638 724631 | d1c1b8 d3c6bc 7d6255 827167 | c9b5aa ccbcb1 7d6255 7f6e64',
    'b3cfbf bed0c2 3c755e 345c4b | 9cc4b1 abc7b6 3c755e 345c4b | bfc8c0 c7cbc2 5c6d62 6d776f | b0beb4 b9c2b8 5c6d62 6a746c',
    'bec6e2 c6cada 586598 465175 | acb8de b6bed9 586598 465175 | c4c5ce cac9cc 63677a 72747e | b5b9c7 bdbfc6 63677a 6f717b',
    'cac9a9 ceccb2 6e6b31 56552d | bdbd93 c3c2a0 6e6b31 56552d | c7c5b7 ccc9bc 6c6953 777566 | bcbba9 c2c0b0 6c6953 747262',
    'e6bac2 e2c1c3 974d63 75404e | e0a8b4 deb2b9 974d63 75404e | d3c0c1 d4c5c2 7f5e64 846f71 | cbb3b6 cebab9 7f5e64 816c6e',
];
