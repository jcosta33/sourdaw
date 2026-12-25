import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** The opaque colour a translucent `rgba()` token becomes once it is painted on the screen's bed. */
function paintedOnScreen(theme: Theme, name: string): string {
    const value = readThemeToken(theme, name);
    const channels = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(value);
    if (channels === null) {
        throw new Error(`Expected an rgba() colour for ${name}, received ${value}`);
    }
    const [, red = '', green = '', blue = '', alpha = ''] = channels;
    const top = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;

    return mix(top, readThemeToken(theme, '--color-screen'), Number(alpha));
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

    it.each(THEMES)(
        "ranks Gluten's curve over the reference line, and that over the grid, in the %s theme",
        (theme) => {
            const bed = readThemeToken(theme, '--color-screen');
            const grid = paintedOnScreen(theme, '--color-screen-grid');
            const gridContrast = contrastRatio(grid, bed);
            const referenceContrast = contrastOnScreen(theme, '--color-screen-reference');

            expect(contrastRatio(readThemeToken(theme, '--color-device-gluten'), grid)).toBeGreaterThanOrEqual(3);
            expect(referenceContrast).toBeGreaterThanOrEqual(3);
            expect(gridContrast).toBeLessThan(referenceContrast);
            expect(referenceContrast).toBeLessThan(contrastOnScreen(theme, '--color-device-gluten'));
        }
    );
});
