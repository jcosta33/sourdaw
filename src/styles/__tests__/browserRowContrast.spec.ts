import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;
const WCAG_GLYPH_MINIMUM = 3;

// A browser category row is pressed into the floor; its hover fill replaces the floor. The panel is the tray behind
// the group headings and the quiet action rows.
const ROW_FLOOR = '--color-recess-floor';
const ROW_HOVER_FILL = '--color-browser-row-hover';
const PANEL = '--color-surface-tray';

describe.each(THEMES)('browser row contrast (%s theme)', (theme) => {
    it.each([
        ['--color-browser-row-glyph', ROW_FLOOR, WCAG_GLYPH_MINIMUM],
        ['--color-browser-row-glyph-hover', ROW_HOVER_FILL, WCAG_GLYPH_MINIMUM],
        ['--color-text-primary', ROW_FLOOR, WCAG_TEXT_MINIMUM],
        ['--color-browser-row-meta', ROW_FLOOR, WCAG_TEXT_MINIMUM],
        ['--color-browser-row-meta', ROW_HOVER_FILL, WCAG_TEXT_MINIMUM],
        ['--color-text-secondary', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-browser-heading-play-dough', PANEL, WCAG_TEXT_MINIMUM],
        ['--color-browser-row-meta', PANEL, WCAG_TEXT_MINIMUM],
    ])('keeps %s on %s at %s:1 or more', (foregroundToken, backgroundToken, minimum) => {
        const foreground = readThemeToken(theme, foregroundToken);

        expect(contrastRatio(foreground, readThemeToken(theme, backgroundToken))).toBeGreaterThanOrEqual(minimum);
    });
});
