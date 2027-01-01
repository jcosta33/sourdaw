import { describe, expect, it } from 'vitest';

import { contrastRatio, mixInOklab, readThemeToken, type Theme, THEMES } from '../testing/themeTokens';

/** The grounds of a selected mixer strip: the top of its wash in any track colour, and where the wash ends. */
function selectedGrounds(theme: Theme): string[] {
    const weight = Number.parseFloat(readThemeToken(theme, '--mixer-strip-wash-weight')) / 100;
    const base = readThemeToken(theme, '--color-mixer-strip-wash-base');
    // Black and white bound how dark and how light a track's colour can make the wash; the third is a track
    // with no colour of its own.
    const colours = ['#000000', '#ffffff', readThemeToken(theme, '--color-text-tertiary')];
    const tops = colours.map((colour) => mixInOklab(colour, base, weight));

    return [...tops, readThemeToken(theme, '--color-mixer-strip-wash-end')];
}

describe('the automation sign beside a mixer strip number', () => {
    // The ceiling keeps the sign as faint as the floor allows.
    it.each(THEMES)('stands just over 3:1 on a strip at rest in the %s theme', (theme) => {
        const sign = readThemeToken(theme, '--color-automation-sign');
        const ratio = contrastRatio(sign, readThemeToken(theme, '--color-surface-base'));

        expect(ratio).toBeGreaterThanOrEqual(3);
        expect(ratio).toBeLessThan(3.2);
    });

    it.each(THEMES)('stands just over 3:1 on the hardest ground of a selected strip in the %s theme', (theme) => {
        const sign = readThemeToken(theme, '--color-automation-sign-selected');
        const ratios = selectedGrounds(theme).map((ground) => contrastRatio(sign, ground));

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
        expect(Math.min(...ratios)).toBeLessThan(3.2);
    });
});
