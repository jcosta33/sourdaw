import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** The contrast a translucent `rgba()` token has once it is painted on the screen's bed. */
function tintContrast(theme: Theme, name: string): number {
    const value = readThemeToken(theme, name);
    const channels = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(value);
    if (channels === null) {
        throw new Error(`Expected an rgba() colour for ${name}, received ${value}`);
    }
    const [, red = '', green = '', blue = '', alpha = ''] = channels;
    const top = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;
    const bed = readThemeToken(theme, '--color-screen');

    return contrastRatio(mix(top, bed, Number(alpha)), bed);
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

    it.each(THEMES)("shows Gluten's needle meter in the %s theme", (theme) => {
        // The marks and the name are 11px text; the needle and the hot arc are graphics.
        expect(contrastOnScreen(theme, '--color-lit')).toBeGreaterThanOrEqual(4.5);
        expect(contrastOnScreen(theme, '--color-text-primary')).toBeGreaterThanOrEqual(3);
        expect(contrastOnScreen(theme, '--color-meter-clip')).toBeGreaterThanOrEqual(3);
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
