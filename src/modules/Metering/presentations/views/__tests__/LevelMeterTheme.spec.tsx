/**
 * Level meter colours come from theme tokens through CSS, so a theme switch reaches
 * the meter without any script. Each theme has to give those tokens its own values.
 */
import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, limitChroma, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

/** The offered track colours, and every hue, as a saved or imported project may hold. */
const TRACK_COLORS = [
    ...TRACK_COLOR_PRESETS,
    ...Array.from({ length: 72 }, (_unused, index) => `oklch(0.6 0.15 ${index * 5})`),
    '#ffffff',
    '#000000',
];

const parse = (color: string): Rgba => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`cannot read the colour ${color}`);
    }
    return parsed;
};

const toHex = (color: Rgba): string =>
    `#${clampRgba(color)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        )
        .join('')}`;

/** The two ends of a selected strip's wash for one track colour, as the shipped stylesheet mixes it. */
function selectedGrounds(theme: Theme, trackColor: string): string[] {
    const shown = limitChroma(parse(trackColor), Number.parseFloat(readThemeToken(theme, '--track-color-max-chroma')));
    const washStart = mixOklab(
        shown,
        Number.parseFloat(readThemeToken(theme, '--mixer-strip-wash-weight')) / 100,
        parse(readThemeToken(theme, '--color-mixer-strip-wash-base'))
    );

    return [toHex(washStart), readThemeToken(theme, '--color-mixer-strip-wash-end')];
}

describe('LevelMeter theme', () => {
    it.each(['--color-meter-safe', '--color-meter-hot', '--color-meter-clip', '--color-meter-unlit'])(
        'gives %s its own value in each theme',
        (token) => {
            expect(readThemeToken('light', token)).not.toBe(readThemeToken('dark', token));
        }
    );

    it.each(THEMES)('holds the three bar colours at 3:1 against the well in the %s theme', (theme) => {
        const well = readThemeToken(theme, '--color-bg-well');

        for (const token of ['--color-meter-safe', '--color-meter-hot', '--color-meter-clip']) {
            expect(contrastRatio(readThemeToken(theme, token), well), token).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(THEMES)('holds the clip mark at 3:1 on a resting and a selected strip in the %s theme', (theme) => {
        const mark = readThemeToken(theme, '--color-meter-clip-mark');

        expect(contrastRatio(mark, readThemeToken(theme, '--color-surface-base'))).toBeGreaterThanOrEqual(3);
        for (const trackColor of TRACK_COLORS) {
            for (const ground of selectedGrounds(theme, trackColor)) {
                expect(contrastRatio(mark, ground), `${trackColor} on ${ground}`).toBeGreaterThanOrEqual(3);
            }
        }
    });
});
