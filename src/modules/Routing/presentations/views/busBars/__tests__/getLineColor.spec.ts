import { describe, expect, it } from 'vitest';

import {
    demoTrackColors,
    newTrackColors,
    OKLCH_SWEEP,
    paintedTrackMark,
    readColor,
    SRGB,
    toHex,
} from '#/helpers/__tests__/trackMarkColors';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { rgbaToOklab } from '#/utils/UI/signalInk';
import { getDrawableColor } from '#/utils/UI/trackMarkColor';

import { getLineColor, getTintColor } from '../getLineColor';

const BRIGHT_AND_DARK = ['#eab308', '#22c55e', '#06b6d4', '#ffff00', '#00ff00', '#ffffff', '#000000'];

const UNREADABLE = ['#12345', '#1234567', '#zzzzzz', '#36c4', 'red', 'oklch(. 0.1 20)', 'rgb(., 2, 3)'];

// Colours far outside sRGB, which read under 3:1 in one theme or the other when drawn at full strength.
const FAR_OUTSIDE_SRGB = ['oklch(0.85 0.40 30)', 'oklch(0.20 0.40 305)', 'oklch(0.65 0.30 205)'];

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
    const { line } = paintedTrackMark(theme, getLineColor(color));
    return Math.min(contrastRatio(line, floor), contrastRatio(line, columnTint(theme, color)));
}

describe.each(THEMES)('%s routing line colour', (theme) => {
    it('keeps any track colour at 3:1 or better on the floor and its own column tint', () => {
        const colors = BRIGHT_AND_DARK.concat(FAR_OUTSIDE_SRGB, OKLCH_SWEEP);
        const faint = colors.filter((color) => lineContrast(theme, color) < 3);

        expect(faint).toEqual([]);
    });

    it('leaves the lightness of the colours Sourdaw gives tracks as it is', () => {
        const newColors = newTrackColors();
        expect(newColors.length).toBeGreaterThan(0);

        for (const color of [...newColors, ...TRACK_COLOR_PRESETS]) {
            const { mixed, line } = paintedTrackMark(theme, getLineColor(color));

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
