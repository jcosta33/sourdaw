import { describe, expect, it } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';
import {
    contrastRatio,
    lightnessOf,
    mix,
    readThemeToken,
    THEMES,
    type Theme,
    withLightnessAndChroma,
} from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { getDrawableColor, getLineColor, getTintColor } from '../getLineColor';

const LINE_COLOR = /^oklch\(from (.+) clamp\(var\((--[\w-]+)\), l, var\((--[\w-]+)\)\) c h\)$/u;
const COLOR_MIX = /^color-mix\(in oklab, (.+) (\d+)%, var\((--[\w-]+)\)\)$/u;
const SRGB = /^color\(srgb (\S+) (\S+) (\S+)\)$/u;

const BRIGHT_AND_DARK = ['#eab308', '#22c55e', '#06b6d4', '#ffff00', '#00ff00', '#ffffff', '#000000'];

const UNREADABLE = ['#12345', '#1234567', '#zzzzzz', '#36c4', 'red', 'oklch(. 0.1 20)', 'rgb(., 2, 3)'];

// Every fifteenth step of each channel, which reaches the colours hardest to read in either theme.
const STEPS = Array.from({ length: 18 }, (_, step) => (step * 15).toString(16).padStart(2, '0'));
const SWEEP = STEPS.flatMap((red) => STEPS.flatMap((green) => STEPS.map((blue) => `#${red}${green}${blue}`)));

/** The colours a new track takes, read from their source: a spec here may not import another module's internals. */
function newTrackColors(): string[] {
    const source = readStylesheet('src/modules/Arrangement/models/ColorPalette.ts');
    const palette = /TRACK_COLOR_PALETTE = \[([^\]]*)\]/u.exec(source)?.[1] ?? '';
    return Array.from(palette.matchAll(/'(oklch\([^']*\))'/gu), (match) => match[1] ?? '');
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
    const mixed = toHex(mixOklab(readColor(source), Number(share) / 100, inkColor));
    const floored = Math.max(lightnessOf(mixed), Number(readThemeToken(theme, minimum)));
    const bounded = Math.min(floored, Number(readThemeToken(theme, maximum)));
    return { mixed, line: withLightnessAndChroma(mixed, bounded) };
}

/** The lower of a line's contrasts on the floor and on the tint its own selected column takes. */
function lineContrast(theme: Theme, color: string): number {
    const floor = readThemeToken(theme, '--color-routing-floor');
    const weight = Number.parseFloat(readThemeToken(theme, '--routing-selected-weight')) / 100;
    const { line } = painted(theme, color);
    const tint = mix(toHex(readColor(getTintColor(color))), floor, weight);
    return Math.min(contrastRatio(line, floor), contrastRatio(line, tint));
}

describe.each(THEMES)('%s routing line colour', (theme) => {
    it('keeps bright and dark track colours at 3:1 or better on the floor and their own column tint', () => {
        const faint = BRIGHT_AND_DARK.concat(SWEEP).filter((color) => lineContrast(theme, color) < 3);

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
        ['#ff000000', '#ff0000'],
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

    it('keeps the channels of the colours Sourdaw gives tracks, those outside sRGB included', () => {
        const newColors = newTrackColors();
        const outside = newColors.filter((color) =>
            readColor(color)
                .slice(0, 3)
                .some((channel) => channel < 0 || channel > 1)
        );
        expect(outside.length).toBeGreaterThan(0);

        for (const color of newColors.concat(TRACK_COLOR_PRESETS)) {
            const [red, green, blue] = readColor(color);

            expect(getDrawableColor(color), color).toBe(`color(srgb ${red} ${green} ${blue})`);
        }
    });
});

describe('routing line lightness bounds', () => {
    // The measured limits: any wider and some colour comes closer to its ground than these cases allow.
    it.each([
        ['dark', '0.5', '1'],
        ['light', '0', '0.48'],
    ] as const)('holds %s lines between %s and %s', (theme, minimum, maximum) => {
        expect(readThemeToken(theme, '--routing-line-min-lightness')).toBe(minimum);
        expect(readThemeToken(theme, '--routing-line-max-lightness')).toBe(maximum);
    });
});
