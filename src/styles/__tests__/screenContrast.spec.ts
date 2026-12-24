import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** A translucent `rgba()` token's colour once it is painted on the screen's bed. */
function tintOnScreen(theme: Theme, name: string): string {
    const value = readThemeToken(theme, name);
    const channels = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(value);
    if (channels === null) {
        throw new Error(`Expected an rgba() colour for ${name}, received ${value}`);
    }
    const [, red = '', green = '', blue = '', alpha = ''] = channels;
    const top = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;

    return mix(top, readThemeToken(theme, '--color-screen'), Number(alpha));
}

/** The contrast a translucent token has against the bed it is painted on. */
function tintContrast(theme: Theme, name: string): number {
    return contrastRatio(tintOnScreen(theme, name), readThemeToken(theme, '--color-screen'));
}

/** The screen at the glow's full strength, which no point inside it exceeds. */
function glowOnScreen(theme: Theme): string {
    return tintOnScreen(theme, '--color-screen-glow');
}

function contrastOnScreen(theme: Theme, name: string): number {
    return contrastRatio(readThemeToken(theme, name), readThemeToken(theme, '--color-screen'));
}

describe('a device screen', () => {
    it.each(THEMES)('keeps its labels readable in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-screen-label')).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)("shows Gluten's curve and its level dot in the %s theme", (theme) => {
        expect(contrastOnScreen(theme, '--color-device-gluten')).toBeGreaterThanOrEqual(3);
        expect(contrastOnScreen(theme, '--color-lit')).toBeGreaterThanOrEqual(3);
    });

    // The figures and the name are 11px text; the needle and both arcs are marks.
    it.each(THEMES)('keeps a needle scale readable over the bed and over its glow in the %s theme', (theme) => {
        for (const bed of [readThemeToken(theme, '--color-screen'), glowOnScreen(theme)]) {
            const on = (name: string): number => contrastRatio(readThemeToken(theme, name), bed);

            expect(on('--color-screen-scale')).toBeGreaterThanOrEqual(4.5);
            expect(on('--color-screen-scale-high')).toBeGreaterThanOrEqual(3);
            expect(on('--color-cap-pointer')).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(THEMES)("shows a level history's marks in the %s theme", (theme) => {
        const bed = readThemeToken(theme, '--color-screen');
        // The reduction line runs along the top of its own 13% fill.
        const reductionFill = mix(readThemeToken(theme, '--color-screen-reduction'), bed, 0.13);

        expect(contrastOnScreen(theme, '--color-screen-reduction')).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(readThemeToken(theme, '--color-screen-reduction'), reductionFill)).toBeGreaterThanOrEqual(
            3
        );
        expect(contrastOnScreen(theme, '--color-screen-now')).toBeGreaterThanOrEqual(3);
        expect(contrastOnScreen(theme, '--color-screen-before-key')).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)('tells the level before from the level after in the %s theme', (theme) => {
        const before = readThemeToken(theme, '--color-screen-before');
        const device = readThemeToken(theme, '--color-device-gluten');
        // The level after is a 30% fill of the device's colour, inside a line of that colour.
        const afterOverBefore = mix(device, before, 0.3);

        expect(contrastOnScreen(theme, '--color-screen-before')).toBeGreaterThanOrEqual(1.4);
        expect(contrastRatio(afterOverBefore, before)).toBeGreaterThanOrEqual(1.3);
        expect(contrastRatio(device, before)).toBeGreaterThanOrEqual(3);
    });

    it('draws the grid and the reference line as visibly in light as in dark', () => {
        const gridDifference =
            tintContrast('light', '--color-screen-grid') - tintContrast('dark', '--color-screen-grid');
        const referenceDifference =
            contrastOnScreen('light', '--color-screen-reference') -
            contrastOnScreen('dark', '--color-screen-reference');

        expect(Math.abs(gridDifference)).toBeLessThan(0.05);
        expect(Math.abs(referenceDifference)).toBeLessThan(0.2);
    });
});
