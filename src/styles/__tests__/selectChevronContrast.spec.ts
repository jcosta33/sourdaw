import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

describe('select chevron contrast', () => {
    it.each(THEMES)('draws the arrow in the choice-idle token, at least 3:1 on the recess floor (%s)', (theme) => {
        const arrow = readThemeToken(theme, '--color-choice-idle');
        const fill = readThemeToken(theme, '--color-recess-floor');

        expect(contrastRatio(arrow, fill)).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)('keeps the arrow of an unavailable select at least 3:1 on the recess floor (%s)', (theme) => {
        const arrow = readThemeToken(theme, '--color-label-unavailable');
        const fill = readThemeToken(theme, '--color-recess-floor');

        expect(contrastRatio(arrow, fill)).toBeGreaterThanOrEqual(3);
    });
});
