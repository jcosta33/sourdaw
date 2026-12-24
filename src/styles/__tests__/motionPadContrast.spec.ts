import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** The crosshair is the dot's lavender at the opacity the motion pad paints it. */
const CROSSHAIR_ALPHA = 0.3;

function contrastOnScreen(theme: Theme, name: string): number {
    return contrastRatio(readThemeToken(theme, name), readThemeToken(theme, '--color-screen'));
}

describe("Fermenter's motion pad on a device screen", () => {
    it.each(THEMES)('keeps its two labels readable in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-screen-label')).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)('shows the dot that carries the position in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-accent-lavender')).toBeGreaterThanOrEqual(3);
    });

    // The dot carries the position and the crosshair only helps, so these lines stay fainter than 3:1.
    it.each([
        ['dark', 1.6],
        ['light', 1.5],
    ] as const)('draws the crosshair faintly in the %s theme, at %s to 1', (theme, ratio) => {
        const screen = readThemeToken(theme, '--color-screen');
        const line = mix(readThemeToken(theme, '--color-accent-lavender'), screen, CROSSHAIR_ALPHA);

        expect(contrastRatio(line, screen)).toBeCloseTo(ratio, 1);
    });
});
