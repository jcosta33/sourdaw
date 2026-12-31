import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;

// The menu sheet is a gradient between these two, so a row can sit on either end of it.
const SHEET_TOKENS = ['--surface-plate-top', '--surface-base'] as const;

describe.each(THEMES)('menu row contrast (%s theme)', (theme) => {
    const primary = readThemeToken(theme, '--color-text-primary');
    const accent = readThemeToken(theme, '--color-accent');

    it.each(SHEET_TOKENS)('keeps a resting row at 4.5:1 or more on %s', (sheetToken) => {
        const label = readThemeToken(theme, '--color-text-secondary');

        expect(contrastRatio(label, readThemeToken(theme, sheetToken))).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });

    it('keeps an acted-on row at 4.5:1 or more on the accent fill', () => {
        expect(contrastRatio(primary, accent)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });

    it.each(SHEET_TOKENS)('keeps a hovered hand-made row at 4.5:1 or more on its fills over %s', (sheetToken) => {
        const sheet = readThemeToken(theme, sheetToken);
        const halfAccent = mix(accent, sheet, 0.5);
        const faintWhite = mix('#ffffff', sheet, 0.06);

        expect(contrastRatio(primary, halfAccent)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
        expect(contrastRatio(primary, faintWhite)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });

    it.each(SHEET_TOKENS)('keeps a destructive row at 4.5:1 or more on %s and on its hover fill', (sheetToken) => {
        const sheet = readThemeToken(theme, sheetToken);
        const destructive = readThemeToken(theme, '--color-destructive');

        expect(contrastRatio(destructive, sheet)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
        expect(contrastRatio(destructive, mix(destructive, sheet, 0.1))).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });
});
