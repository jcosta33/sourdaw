import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;
const WCAG_GLYPH_MINIMUM = 3;

// A browser row lies flat on the panel; its hover fill is a tint over the panel. The group headings and the quiet
// action rows stand on the same panel. The inspector's device glyph sits in a recess.
const PANEL = '--color-surface-tray';
const RECESS_FLOOR = '--color-recess-floor';
const ROW_HOVER_FILL = '--color-browser-row-hover';

// The colour the translucent hover token paints over the panel, as an opaque hex.
const paintedHover = (theme: Theme): string => {
    const value = readThemeToken(theme, ROW_HOVER_FILL);
    const match = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/u.exec(value);
    if (match === null) {
        throw new Error(`expected an rgb() token with alpha, got ${value}`);
    }
    const [, red = '0', green = '0', blue = '0', alpha = '0'] = match;
    const tint = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;
    return mix(tint, readThemeToken(theme, PANEL), Number(alpha));
};

describe.each(THEMES)('browser row contrast (%s theme)', (theme) => {
    it.each([
        ['--color-browser-row-glyph', PANEL, WCAG_GLYPH_MINIMUM],
        ['--color-text-primary', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-browser-row-meta', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-text-secondary', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-browser-heading-play-dough', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-device-glyph', RECESS_FLOOR, WCAG_GLYPH_MINIMUM],
    ])('keeps %s on %s at %s:1 or more', (foregroundToken, backgroundToken, minimum) => {
        const foreground = readThemeToken(theme, foregroundToken);

        expect(contrastRatio(foreground, readThemeToken(theme, backgroundToken))).toBeGreaterThanOrEqual(minimum);
    });

    it.each([
        ['--color-browser-row-glyph', WCAG_GLYPH_MINIMUM],
        ['--color-text-primary', WCAG_TEXT_MINIMUM],
        ['--color-browser-row-meta', WCAG_TEXT_MINIMUM],
    ])('keeps %s on the hover fill over the panel at %s:1 or more', (foregroundToken, minimum) => {
        const foreground = readThemeToken(theme, foregroundToken);

        expect(contrastRatio(foreground, paintedHover(theme))).toBeGreaterThanOrEqual(minimum);
    });
});
