import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import {
    clampRgba,
    liftSignalColor,
    limitChroma,
    mixOklab,
    parseCssColor,
    scaleLightness,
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
import { clipFade, clipInkVariant, CONTENT_SHARE_BEHIND_TAKE_NAME, OVERLAP_BODY_ALPHA } from '../clipAppearance';
import { getPlayheadShape } from '../playheadShape';
import { readTimelinePalette, type TakeInk, type TimelineInk, type TimelinePalette } from '../timelinePalette';
import { COMP_REGION_ALPHA, TAKE_NAME_INK } from '../timelineRows';

function luminance([red, green, blue]: Rgba): number {
    const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrastFromLuminance(first: number, second: number): number {
    const [low, high] = first <= second ? [first, second] : [second, first];
    return (high + 0.05) / (low + 0.05);
}

function contrast(first: Rgba, second: Rgba): number {
    return contrastFromLuminance(luminance(first), luminance(second));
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

describe('readTimelinePalette', () => {
    afterEach(() => {
        removeShippedTheme();
        removeTimelineTestTokens();
    });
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

describe('clip ink in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    // The mockup's color-mix of the stored colour, at 40% and 27% on the body, 58% on the top edge
    // and 52% on the notes, each over its own ground.
    it('mixes a colour as the mockup does, also one outside sRGB', () => {
        const ink = readTimelinePalette().clipInk('oklch(0.62 0.16 185)', 'rest');

        expect(channels(ink.bodyTop.rgba)).toEqual([8, 73, 65]);
        expect(channels(ink.bodyBottom.rgba)).toEqual([16, 50, 45]);
        expect(channels(ink.edge.rgba)).toEqual([0, 99, 88]);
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
            channels(clampRgba(mixOklab([1, 1, 1, 1], 0.58, parseCssColor('#171412')!)))
        );
    });
});

describe('clip notes on near-black clips in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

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
    beforeAll(() => applyTheme('light'));
    afterAll(removeShippedTheme);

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
    afterEach(removeShippedTheme);

    const COLOUR = 'oklch(0.62 0.14 28)';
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
    afterEach(removeShippedTheme);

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
    afterEach(removeShippedTheme);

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
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

    const ALL_COLOURS = [...STOCK_COLOURS, ...EXTREME_COLOURS];
    const VARIANTS = ['rest', 'selected'] as const;

    it.each([...ALL_COLOURS, ...HUE_SWEEP])('keeps the name readable on a %s clip, at rest and selected', (color) => {
        const palette = readTimelinePalette();

        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(contrast(palette.clipName.rgba, ink.bodyTop.rgba)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(palette.clipName.rgba, ink.bodyBottom.rgba)).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(ALL_COLOURS)('keeps the playhead line clear on a %s clip and on the lane', (color) => {
        const palette = readTimelinePalette();

        expect(contrast(palette.playhead.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(3);
        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(contrast(palette.playhead.rgba, ink.bodyTop.rgba)).toBeGreaterThanOrEqual(3);
            expect(contrast(palette.playhead.rgba, ink.bodyBottom.rgba)).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(ALL_COLOURS)('sets a %s clip apart from the lane', (color) => {
        const palette = readTimelinePalette();

        for (const variant of VARIANTS) {
            const ink = palette.clipInk(color, variant);
            expect(separation(ink.bodyTop.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(5);
            expect(separation(ink.bodyBottom.rgba, palette.lane.rgba)).toBeGreaterThanOrEqual(5);
        }
    });

    it('keeps folder, empty-track, variation-lane and take text readable', () => {
        const { textSecondary, textTertiary, lane, folderRow, folderLane } = readTimelinePalette();

        for (const ground of [lane, folderRow, folderLane]) {
            expect(contrast(textSecondary.rgba, ground.rgba)).toBeGreaterThanOrEqual(4.5);
            expect(contrast(textTertiary.rgba, ground.rgba)).toBeGreaterThanOrEqual(4.5);
        }
    });
});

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

/** The 8-bit fill the renderers emit; the palette's stored rgba remains raw. */
function emittedFill(fill: Rgba): Rgba {
    const [red, green, blue, alpha] = clampRgba(fill);
    return [Math.round(red * 255) / 255, Math.round(green * 255) / 255, Math.round(blue * 255) / 255, alpha];
}

const CLIP_LOOKS = [false, true].flatMap((muted) =>
    [false, true].flatMap((selected) => [false, true].map((ghost) => ({ muted, selected, ghost })))
);
/** A clip of each look the renderer can draw; muted clips do not also draw a ghost. */
const STACK_LOOKS = CLIP_LOOKS.filter(({ muted, ghost }) => !(muted && ghost));
const WHITE: Rgba = [1, 1, 1, 1];

type ClipGround = {
    body: Rgba;
    edge: Rgba;
    underName: Rgba;
    underNotes: Rgba;
    underTakeName: Rgba;
    underTakeNotes: Rgba;
    /** The body, and that body with its waveform and notes at their drawn strength. */
    outline: Rgba[];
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
                outline: [body, over(ink.content.rgba, fade.content, body), over(ink.content.rgba, 1, body)],
            };
        });
    });
}

type StackGrounds = { bodies: Rgba[]; all: Rgba[] };

/** Every body and content ground of a stack, composed as it is drawn, without the palette's name pruning. */
function stackGrounds(palette: TimelinePalette, stack: readonly string[], thinned: boolean): StackGrounds {
    let bodies = [palette.lane.rgba];
    let all = [palette.lane.rgba];
    const share = thinned ? CONTENT_SHARE_BEHIND_TAKE_NAME : 1;
    for (const [index, color] of stack.entries()) {
        const nextBodies: Rgba[] = [];
        const nextAll: Rgba[] = [];
        for (const { muted, selected, ghost } of STACK_LOOKS) {
            const ink = palette.clipInk(color, clipInkVariant({ muted, selected }));
            const fade = clipFade({ muted, ghost });
            const bodyAlpha = fade.body * (index > 0 ? OVERLAP_BODY_ALPHA : 1);
            const contentAlphas = Array.from(new Set([fade.content, 1]), (alpha) => alpha * share);
            for (const paint of [ink.bodyTop, ink.bodyBottom]) {
                for (const ground of bodies) {
                    nextBodies.push(over(paint.rgba, bodyAlpha, ground));
                }
                for (const ground of all) {
                    const body = over(paint.rgba, bodyAlpha, ground);
                    nextAll.push(body, ...contentAlphas.map((alpha) => over(ink.content.rgba, alpha, body)));
                }
            }
        }
        bodies = nextBodies;
        all = nextAll;
    }
    return { bodies, all };
}

function shownTrackColour(theme: 'dark' | 'light', color: string): Rgba {
    if (theme === 'dark') {
        return clampRgba(parseCssColor(color) ?? [0.4, 0.4, 0.4, 1]);
    }
    return clampRgba(limitChroma(parseCssColor(liftSignalColor(color)) ?? [0.4, 0.4, 0.4, 1], 0.14));
}

/**
 * The fill the existing name-only rule gives a take over `grounds`: the shown colour while its
 * emitted 8-bit fill's name reads, otherwise the colour moved only as far as the name needs. The
 * fill gate is pinned against this independent calculation, not against the palette's own fill
 * search.
 */
function nameOnlyFillFromGrounds(
    palette: TimelinePalette,
    theme: 'dark' | 'light',
    trackColor: string,
    grounds: readonly Rgba[]
): Rgba {
    const shown = shownTrackColour(theme, trackColor);
    const name = palette[TAKE_NAME_INK].rgba;
    const reads = (fill: Rgba): boolean =>
        grounds.every((ground) => {
            const behind = over(emittedFill(fill), 0.65, ground);
            const tinted = over(palette.comp.rgba, COMP_REGION_ALPHA, behind);
            return contrast(name, behind) >= 4.5 && contrast(name, tinted) >= 4.5;
        });
    if (reads(shown)) {
        return shown;
    }
    const moved = (kept: number): Rgba => {
        if (luminance(name) > luminance(palette.lane.rgba)) {
            return clampRgba(scaleLightness(shown, kept));
        }
        return clampRgba(mixOklab(shown, kept, WHITE));
    };
    let good = 0;
    let bad = 1;
    for (let step = 0; step < 16; step++) {
        const middle = (good + bad) / 2;
        if (reads(moved(middle))) {
            good = middle;
        } else {
            bad = middle;
        }
    }
    return moved(good);
}

/** The name-only fill over every name ground and lane the stacks make. */
function nameOnlyFill(
    palette: TimelinePalette,
    theme: 'dark' | 'light',
    trackColor: string,
    stacks: readonly (readonly string[])[]
): Rgba {
    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
    return nameOnlyFillFromGrounds(palette, theme, trackColor, [
        ...stacks.flatMap((stack) => stackGrounds(palette, stack, true).all),
        ...lanes,
    ]);
}

type GroundBox = { lo: Rgba; hi: Rgba };
type StackPaint = { body: Rgba; bodyAlpha: number; content: Rgba; contentAlphas: readonly number[] };

/** One level of a stack's paints, matching the looks and fades the renderer can draw. */
function stackPaints(palette: TimelinePalette, color: string, index: number, thinned: boolean): StackPaint[] {
    const share = thinned ? CONTENT_SHARE_BEHIND_TAKE_NAME : 1;
    return STACK_LOOKS.flatMap(({ muted, selected, ghost }) => {
        const ink = palette.clipInk(color, clipInkVariant({ muted, selected }));
        const fade = clipFade({ muted, ghost });
        const bodyAlpha = fade.body * (index > 0 ? OVERLAP_BODY_ALPHA : 1);
        const contentAlphas = Array.from(new Set([fade.content, 1]), (alpha) => alpha * share);
        return [ink.bodyTop, ink.bodyBottom].map((paint) => ({
            body: paint.rgba,
            bodyAlpha,
            content: ink.content.rgba,
            contentAlphas,
        }));
    });
}

/** The channel-wise box covering `grounds`. */
function groundBox(grounds: readonly Rgba[]): GroundBox {
    let lo: Rgba = [Infinity, Infinity, Infinity, 1];
    let hi: Rgba = [-Infinity, -Infinity, -Infinity, 1];
    for (const [red, green, blue] of grounds) {
        lo = [Math.min(lo[0], red), Math.min(lo[1], green), Math.min(lo[2], blue), 1];
        hi = [Math.max(hi[0], red), Math.max(hi[1], green), Math.max(hi[2], blue), 1];
    }
    return { lo, hi };
}

function mergeGroundBoxes(one: GroundBox, other: GroundBox): GroundBox {
    return {
        lo: [Math.min(one.lo[0], other.lo[0]), Math.min(one.lo[1], other.lo[1]), Math.min(one.lo[2], other.lo[2]), 1],
        hi: [Math.max(one.hi[0], other.hi[0]), Math.max(one.hi[1], other.hi[1]), Math.max(one.hi[2], other.hi[2]), 1],
    };
}

function overBox(ink: Rgba, alpha: number, box: GroundBox): GroundBox {
    return { lo: over(ink, alpha, box.lo), hi: over(ink, alpha, box.hi) };
}

/** The eight corners of `box`, where its channel-wise extremes meet. */
function boxCorners({ lo, hi }: GroundBox): Rgba[] {
    return [lo[0], hi[0]].flatMap((red) =>
        [lo[1], hi[1]].flatMap((green) => [lo[2], hi[2]].map((blue): Rgba => [red, green, blue, 1]))
    );
}

/** The box covering every ground a level's paints make over `box`. */
function paintBox(box: GroundBox, paints: readonly StackPaint[], bodiesOnly: boolean): GroundBox {
    let result = groundBox([]);
    for (const paint of paints) {
        const body = overBox(paint.body, paint.bodyAlpha, box);
        result = mergeGroundBoxes(result, body);
        if (!bodiesOnly) {
            for (const alpha of paint.contentAlphas) {
                result = mergeGroundBoxes(result, overBox(paint.content, alpha, body));
            }
        }
    }
    return result;
}

/** Every body and content ground of a deep stack, as boxes covering them. */
function stackBoxes(palette: TimelinePalette, stack: readonly string[]): { bodies: GroundBox; all: GroundBox } {
    let bodies = groundBox([palette.lane.rgba]);
    let all = bodies;
    for (const [index, color] of stack.entries()) {
        const paints = stackPaints(palette, color, index, false);
        bodies = paintBox(bodies, paints, true);
        all = paintBox(all, paints, false);
    }
    return { bodies, all };
}

/** The Pareto-hard grounds for a light name, or the darkest for a dark one. */
function hardestGrounds(grounds: readonly Rgba[], lightName: boolean): Rgba[] {
    const towards = lightName ? 1 : -1;
    const covers = (one: Rgba, other: Rgba): boolean =>
        towards * (one[0] - other[0]) >= 0 && towards * (one[1] - other[1]) >= 0 && towards * (one[2] - other[2]) >= 0;

    let hardest: Rgba[] = [];
    for (const ground of grounds) {
        if (!hardest.some((kept) => covers(kept, ground))) {
            hardest = hardest.filter((kept) => !covers(ground, kept));
            hardest.push(ground);
        }
    }
    return hardest;
}

function composeGroundPoints(grounds: readonly Rgba[], paints: readonly StackPaint[], bodiesOnly: boolean): Rgba[] {
    return grounds.flatMap((ground) =>
        paints.flatMap((paint) => {
            const body = over(paint.body, paint.bodyAlpha, ground);
            if (bodiesOnly) {
                return [body];
            }
            return [body, ...paint.contentAlphas.map((alpha) => over(paint.content, alpha, body))];
        })
    );
}

/** Every name ground of a stack the palette's pruning could keep, without its cap. */
function stackNameFrontier(palette: TimelinePalette, stack: readonly string[]): Rgba[] {
    const lightName = luminance(palette[TAKE_NAME_INK].rgba) > luminance(palette.lane.rgba);
    let grounds = [palette.lane.rgba];
    for (const [index, color] of stack.entries()) {
        grounds = hardestGrounds(
            composeGroundPoints(grounds, stackPaints(palette, color, index, true), false),
            lightName
        );
    }
    return grounds;
}

/**
 * The name box the cap keeps: exact thinned frontiers until one exceeds 1024, then one box carried
 * through the remaining clips by its corners.
 */
function nameBoxAtCap(palette: TimelinePalette, stack: readonly string[]): GroundBox {
    const lightName = luminance(palette[TAKE_NAME_INK].rgba) > luminance(palette.lane.rgba);
    let grounds = [palette.lane.rgba];
    for (const [index, color] of stack.entries()) {
        grounds = hardestGrounds(
            composeGroundPoints(grounds, stackPaints(palette, color, index, true), false),
            lightName
        );
        if (grounds.length > 1024) {
            let box = groundBox(grounds);
            for (const [offset, rest] of stack.slice(index + 1).entries()) {
                const paints = stackPaints(palette, rest, index + 1 + offset, true);
                box = groundBox(boxCorners(box).flatMap((corner) => composeGroundPoints([corner], paints, false)));
            }
            return box;
        }
    }
    return groundBox(grounds);
}

/** Whether `line` sits outside `box`'s light range and reads at its nearest end. */
function readsBox(box: GroundBox, line: Rgba): boolean {
    const value = luminance(line);
    if (value > luminance(box.hi)) {
        return contrast(line, box.hi) >= 3;
    }
    if (value < luminance(box.lo)) {
        return contrast(line, box.lo) >= 3;
    }
    return false;
}

/** The boxes a deep take's outline reads over: chosen categories separate, other merged. */
function stackOutlineBoxes(
    palette: TimelinePalette,
    take: TakeInk,
    boxes: { bodies: GroundBox; all: GroundBox },
    laneBox: GroundBox,
    chosen: boolean
): GroundBox[] {
    if (!chosen) {
        return [mergeGroundBoxes(groundBox([palette.lane.rgba]), overBox(palette.lane.rgba, 0.6, boxes.all))];
    }
    return [
        boxes.bodies,
        overBox(take.fill.rgba, take.fillAlpha, boxes.all),
        laneBox,
        overBox(take.fill.rgba, take.fillAlpha, laneBox),
    ];
}

/** Names and both outlines of a deep stack read over the grounds it can make. */
function expectDeepTakeReadable(
    palette: TimelinePalette,
    trackColor: string,
    stack: readonly string[]
): {
    outlinesRead: boolean;
    outlinesReadUnderComp: boolean;
    minNameContrast: number;
    minNameContrastUnderComp: number;
    outlineChecks: number;
    nameChecks: number;
} {
    const boxes = stackBoxes(palette, stack);
    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
    const laneBox = groundBox(lanes);
    const names = [...stackNameFrontier(palette, stack), ...lanes];
    const comp = (color: Rgba): Rgba => over(palette.comp.rgba, COMP_REGION_ALPHA, color);
    const name = palette[TAKE_NAME_INK].rgba;
    let outlinesRead = true;
    let outlinesReadUnderComp = true;
    let minNameContrast = Number.POSITIVE_INFINITY;
    let minNameContrastUnderComp = Number.POSITIVE_INFINITY;
    let outlineChecks = 0;
    let nameChecks = 0;

    for (const chosen of [false, true]) {
        const take = palette.takeInk(trackColor, [stack], chosen);
        const lineBoxes = stackOutlineBoxes(palette, take, boxes, laneBox, chosen);
        const label = chosen ? 'chosen' : 'other';

        const plainOutlineReads = lineBoxes.every((box) => readsBox(box, take.line.rgba));
        const compOutlineReads = lineBoxes.every((box) => {
            const tinted = overBox(palette.comp.rgba, COMP_REGION_ALPHA, box);
            return readsBox(tinted, comp(take.line.rgba));
        });
        expect(plainOutlineReads, `${label} outline`).toBe(true);
        expect(compOutlineReads, `${label} outline under comp`).toBe(true);
        outlinesRead = outlinesRead && plainOutlineReads;
        outlinesReadUnderComp = outlinesReadUnderComp && compOutlineReads;
        outlineChecks += 2;

        for (const ground of names) {
            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, ground);
            const plainContrast = contrast(name, behind);
            const compContrast = contrast(name, comp(behind));
            expect(plainContrast, `${label} name`).toBeGreaterThanOrEqual(4.5);
            expect(compContrast, `${label} name under comp`).toBeGreaterThanOrEqual(4.5);
            minNameContrast = Math.min(minNameContrast, plainContrast);
            minNameContrastUnderComp = Math.min(minNameContrastUnderComp, compContrast);
            nameChecks += 2;
        }
    }
    return {
        outlinesRead,
        outlinesReadUnderComp,
        minNameContrast,
        minNameContrastUnderComp,
        outlineChecks,
        nameChecks,
    };
}

/**
 * Both names and both outlines of a deep stack read over the grounds they are drawn on. The
 * chosen name is read over the thinned name grounds; the other name over the lane veil and the
 * full clip grounds. Returns the chosen ink, the exact name-only fill and the exact frontier size.
 */
function expectDeepTakeNamesAndOutlines(
    palette: TimelinePalette,
    theme: 'dark' | 'light',
    trackColor: string,
    stack: readonly string[]
): { take: TakeInk; nameOnly: Rgba; frontier: number } {
    const boxes = stackBoxes(palette, stack);
    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
    const laneBox = groundBox(lanes);
    const frontier = stackNameFrontier(palette, stack);
    const names = [...frontier, ...lanes];
    const comp = (color: Rgba): Rgba => over(palette.comp.rgba, COMP_REGION_ALPHA, color);
    const name = palette[TAKE_NAME_INK].rgba;
    const other = palette.takeInk(trackColor, [stack], false);
    const chosen = palette.takeInk(trackColor, [stack], true);

    for (const { isChosen, take } of [
        { isChosen: false, take: other },
        { isChosen: true, take: chosen },
    ]) {
        const lineBoxes = stackOutlineBoxes(palette, take, boxes, laneBox, isChosen);
        const label = isChosen ? 'chosen' : 'other';

        const plainOutlineReads = lineBoxes.every((box) => readsBox(box, take.line.rgba));
        const compOutlineReads = lineBoxes.every((box) => {
            const tinted = overBox(palette.comp.rgba, COMP_REGION_ALPHA, box);
            return readsBox(tinted, comp(take.line.rgba));
        });
        expect(plainOutlineReads, `${label} outline`).toBe(true);
        expect(compOutlineReads, `${label} outline under comp`).toBe(true);

        const nameGrounds = isChosen ? names : [boxes.all.lo, boxes.all.hi, ...lanes];
        for (const ground of nameGrounds) {
            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, ground);
            expect(contrast(name, behind), `${label} name`).toBeGreaterThanOrEqual(4.5);
            expect(contrast(name, comp(behind)), `${label} name under comp`).toBeGreaterThanOrEqual(4.5);
        }
    }

    const nameOnly = nameOnlyFillFromGrounds(palette, theme, trackColor, names);
    return { take: chosen, nameOnly, frontier: frontier.length };
}

/** A chosen take over every exact per-stack name frontier and lane, plain and under comp. */
function multiStackNameContrasts(
    palette: TimelinePalette,
    trackColor: string,
    stacks: readonly (readonly string[])[]
): {
    frontiers: number[];
    minNameContrast: number;
    minNameContrastUnderComp: number;
} {
    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
    const frontiers = stacks.map((stack) => stackNameFrontier(palette, stack));
    const grounds = [...frontiers.flat(), ...lanes];
    const take = palette.takeInk(trackColor, stacks, true);
    const name = palette[TAKE_NAME_INK].rgba;
    const comp = (color: Rgba): Rgba => over(palette.comp.rgba, COMP_REGION_ALPHA, color);
    const behind = grounds.map((ground) => over(emittedFill(take.fill.rgba), take.fillAlpha, ground));

    return {
        frontiers: frontiers.map((frontier) => frontier.length),
        minNameContrast: Math.min(...behind.map((ground) => contrast(name, ground))),
        minNameContrastUnderComp: Math.min(...behind.map((ground) => contrast(name, comp(ground)))),
    };
}

describe('take names in the light theme', () => {
    beforeAll(() => applyTheme('light'));
    afterAll(removeShippedTheme);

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
            const take = palette.takeInk(color, [[color]], chosen);
            return grounds.map((ground) => over(emittedFill(take.fill.rgba), take.fillAlpha, ground));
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
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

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
 * What a take's outline must read on: the chosen one's on the bodies it can lie on, its fill over
 * every body and content ground and the lanes it can lie on; another's on its own veil over them and
 * the lane.
 */
function outlineGrounds(
    palette: TimelinePalette,
    take: TakeInk,
    grounds: readonly ClipGround[],
    chosen: boolean
): Rgba[] {
    const bodies = grounds.map(({ body }) => body);
    const all = grounds.flatMap(({ outline }) => outline);
    const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
    const filled = all.map((ground) => over(take.fill.rgba, take.fillAlpha, ground));
    if (chosen) {
        return [...bodies, ...filled, ...lanes, ...lanes.map((lane) => over(take.fill.rgba, take.fillAlpha, lane))];
    }
    return [palette.lane.rgba, ...filled];
}

describe('takes in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    it.each(OFFERED_COLOURS)('draws the chosen take of a %s track in its own colour and veils the others', (color) => {
        const palette = readTimelinePalette();

        const chosen = palette.takeInk(color, [[color]], true);
        const other = palette.takeInk(color, [[color]], false);

        expect(channels(chosen.fill.rgba)).toEqual(channels(clampRgba(parseCssColor(color)!)));
        expect(channels(other.fill.rgba)).toEqual(channels(palette.lane.rgba));
        // The other take's outline is grey. The chosen one can be lighter than textSecondary and
        // must still read on every ground it lies on.
        const comp = (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);
        for (const ground of outlineGrounds(palette, chosen, clipGrounds(palette, color), true)) {
            expect(contrast(chosen.line.rgba, ground)).toBeGreaterThanOrEqual(3);
            expect(contrast(comp(chosen.line.rgba), comp(ground))).toBeGreaterThanOrEqual(3);
        }
        expect(luminance(other.line.rgba)).toBeLessThan(luminance(palette.textSecondary.rgba));
        expect(channels(other.line.rgba)).not.toEqual(channels(chosen.line.rgba));
    });

    it('sets the chosen take apart from another of the same clip', () => {
        const palette = readTimelinePalette();
        const ratios = TRACK_COLOR_PALETTE.map((color) => {
            const body = palette.clipInk(color, 'rest').bodyBottom.rgba;
            const [chosen, other] = [true, false].map((selected) => {
                const take = palette.takeInk(color, [[color]], selected);
                return over(take.fill.rgba, take.fillAlpha, body);
            });
            return separation(chosen!, other!);
        });

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(15);
    });
});

describe.each(['dark', 'light'] as const)('take marks in the %s theme', (theme) => {
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

    // A clip can carry a colour of its own, so a take of one track colour can lie on a clip of any other.
    it('keeps the outlines at 3:1 and the names at 4.5:1 over a clip of every other offered colour', () => {
        const palette = readTimelinePalette();
        const comp = (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);
        const clips = OFFERED_COLOURS.map((color) => ({ color, grounds: clipGrounds(palette, color) }));
        const worstLine = { ratio: Number.POSITIVE_INFINITY, pair: '' };
        const worstName = { ratio: Number.POSITIVE_INFINITY, pair: '' };
        const keepWorst = (worst: typeof worstLine, ratio: number, pair: string) => {
            if (ratio < worst.ratio) {
                worst.ratio = ratio;
                worst.pair = pair;
            }
        };

        for (const trackColor of OFFERED_COLOURS) {
            for (const { color, grounds } of clips) {
                if (color === trackColor) {
                    continue;
                }
                for (const selected of [true, false]) {
                    const take = palette.takeInk(trackColor, [[color]], selected);
                    const pair = `${selected ? 'chosen' : 'other'} ${trackColor} take on a ${color} clip`;
                    for (const ground of outlineGrounds(palette, take, grounds, selected)) {
                        keepWorst(worstLine, contrast(take.line.rgba, ground), pair);
                        keepWorst(worstLine, contrast(comp(take.line.rgba), comp(ground)), pair);
                    }
                    for (const { body, underTakeName, underTakeNotes } of grounds) {
                        for (const ground of [body, underTakeName, underTakeNotes]) {
                            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, ground);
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
            const take = palette.takeInk(color, [[color]], selected);
            const grounds = clipGrounds(palette, color);
            const under = outlineGrounds(palette, take, grounds, selected);
            const comp = (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);
            const lines = under.flatMap((ground) => [
                contrast(take.line.rgba, ground),
                contrast(comp(take.line.rgba), comp(ground)),
            ]);
            expect(Math.min(...lines)).toBeGreaterThanOrEqual(3);
            expect(Math.min(...lines)).toBeLessThan(3.6);
            for (const { underTakeName, underTakeNotes } of grounds) {
                for (const ground of [underTakeName, underTakeNotes]) {
                    const behind = comp(over(emittedFill(take.fill.rgba), take.fillAlpha, ground));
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
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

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

    // In the dark theme the ink is held up by the lightest clips any colour can give, which leaves the
    // stock bodies over the 4.85 they alone would ask for; the light theme is held by the stock ones.
    it('dims the name about as far as stock and lightest bodies allow', () => {
        const palette = readTimelinePalette();
        const lowest = Math.min(...nameRatios(palette, OFFERED_COLOURS));

        expect(lowest).toBeGreaterThanOrEqual(4.5);
        expect(lowest).toBeLessThanOrEqual({ dark: 5.2, light: 4.9 }[theme]);
        expect(palette.clipNameInk(false)).toBe(palette.clipName);
    });

    it.each(['#ffffff', '#000000', '#ffff00', '#00ff00', '#eab308', '#22c55e', '#06b6d4'])(
        'keeps the name at 4.5:1 on a muted %s clip',
        (color) => {
            const palette = readTimelinePalette();

            expect(Math.min(...nameRatios(palette, [color]))).toBeGreaterThanOrEqual(4.5);
        }
    );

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

describe.each(['dark', 'light'] as const)('muted clip ink cache isolation in the %s theme', (theme) => {
    beforeEach(() => applyTheme(theme));
    afterEach(removeShippedTheme);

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
});

const SELECTED_LOOKS = [
    { variant: 'selected', fades: [clipFade({ muted: false, ghost: false }), clipFade({ muted: false, ghost: true })] },
    { variant: 'mutedSelected', fades: [clipFade({ muted: true, ghost: false })] },
] as const;

describe.each(['dark', 'light'] as const)('selection marks in the %s theme', (theme) => {
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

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
    afterEach(removeShippedTheme);

    it.each([
        ['dark', 1],
        ['light', 0.8],
    ] as const)('draws %s handles at %d', (theme, alpha) => {
        applyTheme(theme);

        expect(readTimelinePalette().handleAlpha).toBe(alpha);
    });
});

describe.each(['dark', 'light'] as const)('takes of any held colour in the %s theme', (theme) => {
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

    const comp = (palette: TimelinePalette, colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);

    it.each(HELD_COLOURS)('reads the name of a chosen %s take at 4.5:1', (color) => {
        const palette = readTimelinePalette();
        const take = palette.takeInk(color, [[color]], true);

        for (const { body, underTakeName, underTakeNotes } of clipGrounds(palette, color)) {
            for (const ground of [body, underTakeName, underTakeNotes]) {
                const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, ground);
                for (const drawn of [behind, comp(palette, behind)]) {
                    expect(contrast(palette[TAKE_NAME_INK].rgba, drawn)).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it.each(HELD_COLOURS)('keeps both outlines of a %s take at 3:1 outside and on their own fill', (color) => {
        const palette = readTimelinePalette();
        const grounds = clipGrounds(palette, color);

        for (const chosen of [true, false]) {
            const take = palette.takeInk(color, [[color]], chosen);
            const ratios = outlineGrounds(palette, take, grounds, chosen).flatMap((ground) => [
                contrast(take.line.rgba, ground),
                contrast(comp(palette, take.line.rgba), comp(palette, ground)),
            ]);
            expect(Math.min(...ratios), chosen ? 'chosen' : 'other').toBeGreaterThanOrEqual(3);
        }
    });

    it.each(HELD_COLOURS)('keeps the outlines and names of every take over a %s clip', (color) => {
        const palette = readTimelinePalette();
        const nameLum = luminance(palette[TAKE_NAME_INK].rgba);
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const lumPair = (ground: Rgba) => ({ plain: luminance(ground), comp: luminance(comp(palette, ground)) });
        const laneLums = lanes.map(lumPair);
        const grounds = clipGrounds(palette, color);
        const bodyLums = grounds.map(({ body }) => lumPair(body));
        const all = grounds.flatMap(({ outline }) => outline);
        const nameGrounds = grounds.flatMap(({ body, underTakeName, underTakeNotes }) => [
            body,
            underTakeName,
            underTakeNotes,
        ]);
        const worstLine = { ratio: Number.POSITIVE_INFINITY, pair: '' };
        const worstName = { ratio: Number.POSITIVE_INFINITY, pair: '' };

        for (const trackColor of TRACK_COLOR_PALETTE) {
            for (const chosen of [true, false]) {
                const take = palette.takeInk(trackColor, [[color]], chosen);
                const lineLum = luminance(take.line.rgba);
                const compLineLum = luminance(comp(palette, take.line.rgba));
                const fillEmitted = emittedFill(take.fill.rgba);
                const record = (worst: typeof worstLine, ratio: number) => {
                    if (ratio < worst.ratio) {
                        worst.ratio = ratio;
                        worst.pair = `${chosen ? 'chosen' : 'other'} ${trackColor} take on a ${color} clip`;
                    }
                };
                const checkLine = (plainLum: number, compLum: number) => {
                    record(worstLine, contrastFromLuminance(lineLum, plainLum));
                    record(worstLine, contrastFromLuminance(compLineLum, compLum));
                };

                if (chosen) {
                    for (const pair of bodyLums) {
                        checkLine(pair.plain, pair.comp);
                    }
                    for (const pair of laneLums) {
                        checkLine(pair.plain, pair.comp);
                    }
                    for (const ground of lanes) {
                        const filled = over(take.fill.rgba, take.fillAlpha, ground);
                        checkLine(luminance(filled), luminance(comp(palette, filled)));
                    }
                } else {
                    checkLine(laneLums[0]!.plain, laneLums[0]!.comp);
                }
                for (const ground of all) {
                    const filled = over(take.fill.rgba, take.fillAlpha, ground);
                    checkLine(luminance(filled), luminance(comp(palette, filled)));
                }
                for (const ground of nameGrounds) {
                    const behind = over(fillEmitted, take.fillAlpha, ground);
                    record(worstName, contrastFromLuminance(nameLum, luminance(behind)));
                    record(worstName, contrastFromLuminance(nameLum, luminance(comp(palette, behind))));
                }
            }
        }

        expect(worstLine.ratio, worstLine.pair).toBeGreaterThanOrEqual(3);
        expect(worstName.ratio, worstName.pair).toBeGreaterThanOrEqual(4.5);
    });

    it.runIf(theme === 'dark')('darkens a bright held fill only as far as its name and outlines need', () => {
        const palette = readTimelinePalette();
        const take = palette.takeInk('#ffffff', [['#ffffff']], true);
        const nameOnly = nameOnlyFill(palette, theme, '#ffffff', [['#ffffff']]);
        const grounds = clipGrounds(palette, '#ffffff');
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const filled = grounds.flatMap(({ outline }) =>
            outline.map((ground) => over(take.fill.rgba, take.fillAlpha, ground))
        );
        const lineGrounds = [
            ...grounds.map(({ body }) => body),
            ...filled,
            ...lanes,
            ...lanes.map((lane) => over(take.fill.rgba, take.fillAlpha, lane)),
        ];

        const nameRatios = grounds.map(({ underTakeNotes }) => {
            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, underTakeNotes);
            return contrast(palette[TAKE_NAME_INK].rgba, comp(palette, behind));
        });
        const lineRatios = lineGrounds.flatMap((ground) => [
            contrast(take.line.rgba, ground),
            contrast(comp(palette, take.line.rgba), comp(palette, ground)),
        ]);

        expect(channels(take.fill.rgba)).toEqual([81, 81, 81]);
        expect(channels(nameOnly)).toEqual([88, 88, 88]);
        expect(Math.min(...nameRatios)).toBeGreaterThanOrEqual(4.5);
        expect(Math.min(...nameRatios)).toBeLessThan(4.9);
        expect(Math.min(...lineRatios)).toBeGreaterThanOrEqual(3);
        expect(Math.min(...lineRatios)).toBeLessThan(3.2);
    });
});

describe.each(['dark', 'light'] as const)('the cause-based take fill gate in the %s theme', (theme) => {
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

    const comp = (palette: TimelinePalette, colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour);

    const arbitraryClips = [
        ...new Set([
            ...IMPORT_COLOURS,
            '#ffffff',
            '#ffff00',
            '#000000',
            '#00ff00',
            '#336699',
            'oklch(0.6 0.15 200)',
            'oklch(0.9 0.1 80)',
            'not-a-colour',
        ]),
    ];

    /** The fill gate's actual and expected channels for a chosen take, with its label. */
    const nameOnlyFillFor = (palette: TimelinePalette, trackColor: string, stack: readonly string[]) => {
        const take = palette.takeInk(trackColor, [stack], true);
        const expected = nameOnlyFill(palette, theme, trackColor, [stack]);
        return {
            actual: channels(take.fill.rgba),
            expected: channels(expected),
            label: `${trackColor} take over ${stack.join(' -> ')}`,
        };
    };

    it('keeps every offered track and clip pair to the shown fill or the name-only fill', () => {
        const palette = readTimelinePalette();

        for (const trackColor of OFFERED_COLOURS) {
            for (const clipColor of OFFERED_COLOURS) {
                const { actual, expected, label } = nameOnlyFillFor(palette, trackColor, [clipColor]);
                expect(actual, label).toEqual(expected);
            }
        }
    });

    it('keeps an offered track over any clip to the shown fill or the name-only fill', () => {
        const palette = readTimelinePalette();

        for (const trackColor of OFFERED_COLOURS) {
            for (const clipColor of arbitraryClips) {
                const { actual, expected, label } = nameOnlyFillFor(palette, trackColor, [clipColor]);
                expect(actual, label).toEqual(expected);
            }
        }
    });

    it('keeps an arbitrary track over any offered single clip to the shown fill or the name-only fill', () => {
        const palette = readTimelinePalette();

        for (const trackColor of arbitraryClips) {
            for (const clipColor of OFFERED_COLOURS) {
                const { actual, expected, label } = nameOnlyFillFor(palette, trackColor, [clipColor]);
                expect(actual, label).toEqual(expected);
            }
        }
    });

    it('keeps every canonical track over the custom white, yellow and black clips off the outline fill', () => {
        const palette = readTimelinePalette();

        for (const trackColor of TRACK_COLOR_PALETTE) {
            for (const clipColor of ['#ffffff', '#ffff00', '#000000']) {
                const { actual, expected, label } = nameOnlyFillFor(palette, trackColor, [clipColor]);
                expect(actual, label).toEqual(expected);
            }
        }
    });

    it('moves a mixed arbitrary stack only past its name-only fill, as far as its outlines need', () => {
        const palette = readTimelinePalette();
        const trackColor = '#ef4444';
        const stack = ['oklch(0.40 0.08 250)', '#ffffff'] as const;
        const take = palette.takeInk(trackColor, [stack], true);
        const nameOnly = nameOnlyFill(palette, theme, trackColor, [stack]);
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];

        // The palette reads a take over every clip look, waveform and notes, so check all their grounds.
        const full = stackGrounds(palette, stack, false);
        const names = stackGrounds(palette, stack, true).all;
        const lineGrounds = [
            ...full.bodies,
            ...full.all.map((ground) => over(take.fill.rgba, take.fillAlpha, ground)),
            ...lanes,
            ...lanes.map((lane) => over(take.fill.rgba, take.fillAlpha, lane)),
        ];
        const lineRatios = lineGrounds.flatMap((ground) => [
            contrast(take.line.rgba, ground),
            contrast(comp(palette, take.line.rgba), comp(palette, ground)),
        ]);
        const nameRatios = [...names, ...lanes].flatMap((ground) => {
            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, ground);
            return [
                contrast(palette[TAKE_NAME_INK].rgba, behind),
                contrast(palette[TAKE_NAME_INK].rgba, comp(palette, behind)),
            ];
        });

        expect(channels(take.fill.rgba)).toEqual(theme === 'dark' ? [208, 31, 41] : channels(nameOnly));
        expect(channels(nameOnly)).toEqual(theme === 'dark' ? [221, 49, 53] : channels(take.fill.rgba));
        expect(Math.min(...nameRatios)).toBeGreaterThanOrEqual(4.5);
        expect(Math.min(...lineRatios)).toBeGreaterThanOrEqual(3);
    });
});

describe('the chosen take outline after a clamped fade in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    it('reads the emitted chosen line at 3:1 over every chosen outline ground', () => {
        const palette = readTimelinePalette();
        const clipColor = 'oklch(0.40 0.08 250)';
        const take = palette.takeInk('#00ff00', [[clipColor]], true);
        const grounds = outlineGrounds(palette, take, clipGrounds(palette, clipColor), true);
        const comp = (color: Rgba): Rgba => over(palette.comp.rgba, COMP_REGION_ALPHA, color);
        const line = emittedFill(take.line.rgba);
        const ratios = grounds.flatMap((ground) => [contrast(line, ground), contrast(comp(line), comp(ground))]);

        expect(line.every((channel) => channel >= 0 && channel <= 1)).toBe(true);
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
    });
});

describe('the chosen take outline after a fallback fade in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    it('returns a line that reads over the comp-tinted chosen outline box at 3.05', () => {
        const palette = readTimelinePalette();
        const stack = ['#000000', 'oklch(0.80 0.15 20)', '#ff0000', '#ffff00'];
        const take = palette.takeInk('#ef4444', [stack], true);
        const boxes = stackBoxes(palette, stack);
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const laneBox = groundBox(lanes);
        const lineBoxes = stackOutlineBoxes(palette, take, boxes, laneBox, true);
        const comp = over(palette.comp.rgba, COMP_REGION_ALPHA, take.line.rgba);

        for (const box of lineBoxes) {
            const tinted = overBox(palette.comp.rgba, COMP_REGION_ALPHA, box);
            expect(luminance(comp)).toBeGreaterThan(luminance(tinted.hi));
            expect(contrast(comp, tinted.hi)).toBeGreaterThanOrEqual(3.05);
        }
    });
});

describe('an arbitrary saved track over a 4-deep saved stack in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    it('keeps the take at its name-only fill', () => {
        const palette = readTimelinePalette();
        const trackColor = '#ef4444';
        const stack = ['oklch(0.9 0.15 90)', 'oklch(0.9 0.15 165)', 'oklch(0.9 0.15 320)', 'oklch(0.9 0.15 200)'];

        const { take, nameOnly } = expectDeepTakeNamesAndOutlines(palette, 'dark', trackColor, stack);

        expect(channels(nameOnly)).toEqual([206, 27, 40]);
        expect(channels(take.fill.rgba)).toEqual(channels(nameOnly));
    });
});

describe.each(['dark', 'light'] as const)('deep overlapping take stacks in the %s theme', (theme) => {
    beforeAll(() => applyTheme(theme));
    afterAll(removeShippedTheme);

    it.each([4, 8])('reads the chosen name and both outlines on a %d-deep offered stack', (depth) => {
        const palette = readTimelinePalette();

        const checked = expectDeepTakeReadable(palette, TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE.slice(0, depth));
        expect(checked.outlinesRead).toBe(true);
        expect(checked.outlinesReadUnderComp).toBe(true);
        expect(checked.minNameContrast).toBeGreaterThanOrEqual(4.5);
        expect(checked.minNameContrastUnderComp).toBeGreaterThanOrEqual(4.5);
        expect(checked.outlineChecks).toBeGreaterThan(0);
        expect(checked.nameChecks).toBeGreaterThan(0);
    });

    it('keeps every offered track at the name-only fill over 4-deep and 8-deep offered stacks', () => {
        const palette = readTimelinePalette();
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const stacks = [4, 8].map((depth) => {
            const colors = TRACK_COLOR_PALETTE.slice(0, depth);
            return { depth, colors, nameGrounds: [...stackNameFrontier(palette, colors), ...lanes] };
        });

        for (const offeredTrack of OFFERED_COLOURS) {
            for (const { depth, colors, nameGrounds } of stacks) {
                const take = palette.takeInk(offeredTrack, [colors], true);
                const expected = nameOnlyFillFromGrounds(palette, theme, offeredTrack, nameGrounds);
                expect(channels(take.fill.rgba), `${offeredTrack} over a ${depth}-deep stack`).toEqual(
                    channels(expected)
                );
            }
        }
    });
});

describe('the light theme', () => {
    beforeAll(() => applyTheme('light'));
    afterAll(removeShippedTheme);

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

        const take = palette.takeInk(color, [[color]], true);

        const ratios = clipGrounds(palette, color).map(({ underTakeNotes }) => {
            const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, underTakeNotes);
            return contrast(palette[TAKE_NAME_INK].rgba, over(palette.comp.rgba, COMP_REGION_ALPHA, behind));
        });
        expect(luminance(take.fill.rgba)).toBeGreaterThan(luminance(shown));
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
        expect(Math.min(...ratios)).toBeLessThan(4.6);
        expect(luminance(take.line.rgba)).toBeLessThan(luminance(shown));
    });
});

describe('deep offered stacks beyond the name-ground cap in the light theme', () => {
    beforeAll(() => applyTheme('light'));
    afterAll(removeShippedTheme);

    it('keeps both names and outlines readable and records the covering box fill', () => {
        const palette = readTimelinePalette();
        const trackColor = 'oklch(0.40 0.08 70)';
        const stack = [
            'oklch(0.42 0.06 200)',
            'oklch(0.40 0.07 0)',
            'oklch(0.40 0.06 270)',
            'oklch(0.38 0.08 330)',
            'oklch(0.38 0.08 200)',
            'oklch(0.38 0.08 330)',
            'oklch(0.38 0.08 330)',
            'oklch(0.40 0.08 250)',
            'oklch(0.38 0.09 0)',
            'oklch(0.39 0.08 45)',
        ];

        const { take, nameOnly, frontier } = expectDeepTakeNamesAndOutlines(palette, 'light', trackColor, stack);

        // The exact frontier is above the 1024 name-ground cap, so the palette uses its covering box.
        // An offered-only stack cannot take outline-driven fill movement, so the difference is the name box.
        expect(frontier).toBe(1161);
        expect(frontier).toBeGreaterThan(1024);
        expect(channels(take.fill.rgba)).toEqual([191, 143, 85]);
        expect(channels(nameOnly)).toEqual([190, 142, 83]);
        expect(channels(take.fill.rgba)).not.toEqual(channels(nameOnly));
    });
});

describe('deep custom stacks beyond the name-ground cap in the dark theme', () => {
    beforeAll(() => applyTheme('dark'));
    afterAll(removeShippedTheme);

    it('reads the chosen name at the covering box light end and records the box fill', () => {
        const palette = readTimelinePalette();
        const trackColor = '#ffffff';
        const stack = [
            'oklch(0.9 0.15 90)',
            'oklch(0.9 0.15 95)',
            'oklch(0.9 0.15 165)',
            'oklch(0.9 0.15 320)',
            'oklch(0.9 0.15 160)',
            'oklch(0.9 0.15 160)',
            'oklch(0.9 0.15 175)',
            'oklch(0.9 0.15 355)',
            'oklch(0.9 0.15 195)',
            'oklch(0.9 0.15 205)',
            'oklch(0.9 0.15 100)',
            'oklch(0.9 0.15 295)',
        ];
        const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
        const frontier = stackNameFrontier(palette, stack);
        const nameBox = mergeGroundBoxes(nameBoxAtCap(palette, stack), groundBox(lanes));
        const take = palette.takeInk(trackColor, [stack], true);
        const exactNameOnly = nameOnlyFillFromGrounds(palette, 'dark', trackColor, [...frontier, ...lanes]);
        const name = palette[TAKE_NAME_INK].rgba;
        const behind = over(emittedFill(take.fill.rgba), take.fillAlpha, nameBox.hi);
        const tinted = over(palette.comp.rgba, COMP_REGION_ALPHA, behind);

        // The exact frontier reaches 1669 on the twelfth clip, so the palette uses the covering box.
        expect(frontier.length).toBe(1669);
        expect(frontier.length).toBeGreaterThan(1024);
        expect(channels(nameBox.hi)).toEqual([146, 152, 157]);
        expect(channels(take.fill.rgba)).toEqual([73, 73, 73]);
        expect(channels(exactNameOnly)).toEqual([73, 73, 73]);
        expect(channels(take.fill.rgba)).toEqual(channels(exactNameOnly));
        expect(contrast(name, behind)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(name, tinted)).toBeGreaterThanOrEqual(4.5);
    });
});

describe('take names over multiple deep stacks beyond the accumulated cap in the light theme', () => {
    beforeAll(() => applyTheme('light'));
    afterAll(removeShippedTheme);

    it('reads the chosen name over every ground of two 8-deep hex stacks', () => {
        const palette = readTimelinePalette();
        const stacks = [
            ['#2d16b1', '#e068d2', '#46cede', '#3d6222', '#0b6eaf', '#cfe45e', '#6d0a76', '#224135'],
            ['#3d4391', '#f67f15', '#f7e85b', '#e3ddf8', '#2bb8fa', '#41156d', '#71f691', '#d6f384'],
        ];

        const checked = multiStackNameContrasts(palette, '#ef4444', stacks);

        // The per-stack frontiers total 1537, above the 1024 accumulated budget.
        expect(checked.frontiers).toEqual([877, 660]);
        expect(checked.frontiers.reduce((total, count) => total + count, 0)).toBe(1537);
        expect(checked.minNameContrast).toBeGreaterThanOrEqual(4.5);
        expect(checked.minNameContrastUnderComp).toBeGreaterThanOrEqual(4.5);
    });

    it('reads the chosen name over every ground when the fourth stack crosses the cap', () => {
        const palette = readTimelinePalette();
        const stacks = [
            [
                'oklch(0.60 0.25 300)',
                'oklch(0.65 0.20 10)',
                'oklch(0.88 0.10 230)',
                'oklch(0.85 0.12 50)',
                'oklch(0.90 0.15 320)',
                'oklch(0.90 0.15 165)',
                'oklch(0.85 0.12 50)',
                'oklch(0.95 0.05 180)',
            ],
            [
                'oklch(0.88 0.10 230)',
                'oklch(0.90 0.15 90)',
                'oklch(0.50 0.20 100)',
                'oklch(0.75 0.18 260)',
                'oklch(0.85 0.12 50)',
                'oklch(0.55 0.22 200)',
                'oklch(0.75 0.18 260)',
                'oklch(0.90 0.15 165)',
            ],
            [
                'oklch(0.39 0.07 110)',
                'oklch(0.42 0.07 250)',
                'oklch(0.38 0.08 30)',
                'oklch(0.38 0.09 20)',
                'oklch(0.40 0.06 340)',
                'oklch(0.38 0.09 0)',
                'oklch(0.40 0.07 0)',
                'oklch(0.40 0.08 70)',
            ],
            Array.from({ length: 8 }, () => '#ffffff'),
        ];

        const checked = multiStackNameContrasts(palette, '#336699', stacks);

        // The per-stack frontiers total 1025; the fourth stack's first clip crosses the budget.
        expect(checked.frontiers).toEqual([428, 503, 93, 1]);
        expect(checked.frontiers.reduce((total, count) => total + count, 0)).toBe(1025);
        expect(checked.minNameContrast).toBeGreaterThanOrEqual(4.5);
        expect(checked.minNameContrastUnderComp).toBeGreaterThanOrEqual(4.5);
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
    textSecondary: '#423c37',
    textTertiary: '#4d4640',
    selection: '#1f4c86',
    ghost: '#4d3c65',
    linked: '#084f52',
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
