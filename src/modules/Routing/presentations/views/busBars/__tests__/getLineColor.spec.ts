import { describe, expect, it } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, mixOklab, parseCssColor, rgbaToOklab, type Rgba, scaleLightness } from '#/utils/UI/signalInk';

import { getDrawableColor, getLineColor, getTintColor } from '../getLineColor';

const LINE_COLOR = /^oklch\(from (.+) clamp\(var\((--[\w-]+)\), l, var\((--[\w-]+)\)\) c h\)$/u;
const COLOR_MIX = /^color-mix\(in oklab, (.+) (\d+)%, var\((--[\w-]+)\)\)$/u;
const SRGB = /^color\(srgb (\S+) (\S+) (\S+)\)$/u;

const BRIGHT_AND_DARK = ['#eab308', '#22c55e', '#06b6d4', '#ffff00', '#00ff00', '#ffffff', '#000000'];

const UNREADABLE = ['#12345', '#1234567', '#zzzzzz', '#36c4', 'red', 'oklch(. 0.1 20)', 'rgb(., 2, 3)'];

// Colours far outside sRGB, which read under 3:1 in one theme or the other when drawn at full strength.
const FAR_OUTSIDE_SRGB = ['oklch(0.85 0.40 30)', 'oklch(0.20 0.40 305)', 'oklch(0.65 0.30 205)'];

// All of OKLCH in coarse steps: lightness to 1, chroma to 0.4, every hue.
const LIGHTNESSES = Array.from({ length: 21 }, (_, step) => step / 20);
const CHROMAS = Array.from({ length: 9 }, (_, step) => step / 20);
const HUES = Array.from({ length: 24 }, (_, step) => step * 15);
const SWEEP = LIGHTNESSES.flatMap((lightness) =>
    CHROMAS.flatMap((chroma) => HUES.map((hue) => `oklch(${lightness} ${chroma} ${hue})`))
);

const DEMO_TRACK_SOURCES = [
    'amberCrumb/createAmberCrumbBuses',
    'amberCrumb/createAmberCrumbTracks',
    'concretePulse/createConcretePulseShowcase',
    'concretePulse/createConcretePulseTracks',
    'glassCanopy/createGlassCanopyBuses',
    'glassCanopy/createGlassCanopyTracks',
    'nebulaDrift/createNebulaDriftTracks',
];

/** The colours a new track takes, read from their source: a spec here may not import another module's internals. */
function newTrackColors(): string[] {
    const source = readStylesheet('src/modules/Arrangement/models/ColorPalette.ts');
    const palette = /TRACK_COLOR_PALETTE = \[([^\]]*)\]/u.exec(source)?.[1] ?? '';
    return Array.from(palette.matchAll(/'(oklch\([^']*\))'/gu), (match) => match[1] ?? '');
}

/** The colours the demo projects write out for their tracks, read from their source like the palette. */
function demoTrackColors(): string[] {
    return DEMO_TRACK_SOURCES.flatMap((name) => {
        const source = readStylesheet(`src/modules/Project/useCases/demoProjects/${name}.ts`);
        return Array.from(source.matchAll(/color(?::| =) '(oklch\([^']*\))'/gu), (match) => match[1] ?? '');
    });
}

function readColor(color: string): Rgba {
    const srgb = SRGB.exec(color);
    if (srgb) {
        return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3]), 1];
    }
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`Cannot read the colour ${color}`);
    }
    return parsed;
}

/** The colour as a screen shows it, in the six-digit hex the contrast helpers read. */
function toHex(color: Rgba): string {
    const pairs = clampRgba(color)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        );
    return `#${pairs.join('')}`;
}

/** What `getLineColor` paints in a theme, and the same mix before its lightness is bounded. */
function painted(theme: Theme, color: string): { mixed: string; line: string } {
    const [, colorMix = '', minimum = '', maximum = ''] = LINE_COLOR.exec(getLineColor(color)) ?? [];
    const parts = COLOR_MIX.exec(colorMix);
    if (!parts) {
        throw new Error(`getLineColor no longer bounds the lightness of ${color}`);
    }
    const [, source = '', share = '', ink = ''] = parts;
    const inkColor = readColor(readThemeToken(theme, ink));
    const mixed = mixOklab(readColor(source), Number(share) / 100, inkColor);

    // CSS bounds the lightness of the mix as it is, and only what is left outside sRGB is clipped on screen.
    const { lightness } = rgbaToOklab(mixed);
    const floored = Math.max(lightness, Number(readThemeToken(theme, minimum)));
    const bounded = Math.min(floored, Number(readThemeToken(theme, maximum)));
    return { mixed: toHex(mixed), line: toHex(scaleLightness(mixed, bounded / lightness)) };
}

/** The selected column's tint: the colour at the tint's weight, held to what a screen takes, then laid on the floor. */
function columnTint(theme: Theme, color: string): string {
    const weight = Number.parseFloat(readThemeToken(theme, '--routing-selected-weight')) / 100;
    const [red, green, blue] = readColor(getTintColor(color));
    const [floorRed, floorGreen, floorBlue] = readColor(readThemeToken(theme, '--color-routing-floor'));
    const over = (channel: number, under: number): number =>
        Math.min(1, Math.max(0, channel * weight)) + under * (1 - weight);
    return toHex([over(red, floorRed), over(green, floorGreen), over(blue, floorBlue), 1]);
}

/** The lower of a line's contrasts on the floor and on the tint its own selected column takes. */
function lineContrast(theme: Theme, color: string): number {
    const floor = readThemeToken(theme, '--color-routing-floor');
    const { line } = painted(theme, color);
    return Math.min(contrastRatio(line, floor), contrastRatio(line, columnTint(theme, color)));
}

describe.each(THEMES)('%s routing line colour', (theme) => {
    it('keeps any track colour at 3:1 or better on the floor and its own column tint', () => {
        const faint = BRIGHT_AND_DARK.concat(FAR_OUTSIDE_SRGB, SWEEP).filter((color) => lineContrast(theme, color) < 3);

        expect(faint).toEqual([]);
    });

    it('leaves the lightness of the colours Sourdaw gives tracks as it is', () => {
        const newColors = newTrackColors();
        expect(newColors.length).toBeGreaterThan(0);

        for (const color of [...newColors, ...TRACK_COLOR_PRESETS]) {
            const { mixed, line } = painted(theme, color);

            expect(line, color).toBe(mixed);
        }
    });

    it.each([
        ['#3366cc40', '#3366cc'],
        ['#cc333300', '#cc3333'],
        ['rgba(51, 102, 204, 0.25)', '#3366cc'],
        ['rgb(51 102 204 / 25%)', '#3366cc'],
        ['oklch(0 0 0 / 0.5)', '#000000'],
    ])('draws the see-through %s fully opaque and at 3:1 or better', (color, opaque) => {
        expect(toHex(readColor(getTintColor(color)))).toBe(opaque);
        expect(lineContrast(theme, color)).toBeGreaterThanOrEqual(3);
    });

    it.each(UNREADABLE)('draws the unreadable %s in the neutral colour', (color) => {
        expect(getLineColor(color)).toBe('var(--color-text-tertiary)');
        expect(getTintColor(color)).toBe('var(--color-text-tertiary)');
    });
});

describe('a stored track colour', () => {
    it('is drawn as three finite sRGB channels or not at all, whatever form it was stored in', () => {
        const written = ['#abc', '  #ABC  ', 'ff0000', '#3366cc40', 'rgb(999, 0, 0)', 'oklch(0.9 0.4 150)', ''];
        const drawn = written.concat(UNREADABLE, TRACK_COLOR_PRESETS).map((color) => getDrawableColor(color));
        const malformed = drawn.filter((color) => {
            const channels = SRGB.exec(color ?? '')?.slice(1) ?? [];
            const isFiniteTriple = channels.length === 3 && channels.every((text) => Number.isFinite(Number(text)));
            return color !== null && !isFiniteTriple;
        });

        expect(malformed).toEqual([]);
    });

    it.each(['#ff0000', '#0000ff', '#00ff00'])('tones %s down to the cap in its own hue', (color) => {
        const stored = rgbaToOklab(readColor(color));
        const drawn = rgbaToOklab(readColor(getDrawableColor(color) ?? ''));

        expect(Math.hypot(drawn.a, drawn.b)).toBeCloseTo(0.2, 4);
        expect(drawn.lightness).toBeCloseTo(stored.lightness, 4);
        expect(Math.atan2(drawn.b, drawn.a)).toBeCloseTo(Math.atan2(stored.b, stored.a), 4);
    });

    it('keeps the channels of the colours Sourdaw gives tracks, those outside sRGB included', () => {
        const newColors = newTrackColors();
        const outside = newColors.filter((color) =>
            readColor(color)
                .slice(0, 3)
                .some((channel) => channel < 0 || channel > 1)
        );
        expect(outside.length).toBeGreaterThan(0);
        const demoColors = demoTrackColors();
        expect(demoColors.length).toBeGreaterThan(0);

        for (const color of newColors.concat(TRACK_COLOR_PRESETS, demoColors)) {
            const [red, green, blue] = readColor(color);

            expect(getDrawableColor(color), color).toBe(`color(srgb ${red} ${green} ${blue})`);
        }
    });
});

describe('routing line lightness bounds', () => {
    // The measured limits: any wider and some colour comes closer to its ground than these cases allow.
    it.each([
        ['dark', '0.52', '1'],
        ['light', '0', '0.475'],
    ] as const)('holds %s lines between %s and %s', (theme, minimum, maximum) => {
        expect(readThemeToken(theme, '--routing-line-min-lightness')).toBe(minimum);
        expect(readThemeToken(theme, '--routing-line-max-lightness')).toBe(maximum);
    });
});
