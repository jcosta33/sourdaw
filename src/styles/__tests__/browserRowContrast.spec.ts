import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;
const WCAG_GLYPH_MINIMUM = 3;

// A browser row lies flat on the panel, a plate shading from its top colour to its base colour, and its hover fill is
// a tint over it. The group headings and the quiet action rows stand on the same plate. The inspector's device glyph
// sits in a recess.
const PANEL_ENDS = ['--surface-plate-top', '--surface-base'];
const RECESS_FLOOR = '--color-recess-floor';
const ROW_HOVER_FILL = '--color-browser-row-hover';

// The colour the translucent hover token paints over the panel, as an opaque hex.
const paintedHover = (theme: Theme, panel: string): string => {
    const value = readThemeToken(theme, ROW_HOVER_FILL);
    const match = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/u.exec(value);
    if (match === null) {
        throw new Error(`expected an rgb() token with alpha, got ${value}`);
    }
    const [, red = '0', green = '0', blue = '0', alpha = '0'] = match;
    const tint = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;
    return mix(tint, readThemeToken(theme, panel), Number(alpha));
};

describe.each(THEMES)('browser row contrast (%s theme)', (theme) => {
    describe.each(PANEL_ENDS)('over %s', (panel) => {
        it.each([
            ['--color-browser-row-glyph', WCAG_GLYPH_MINIMUM],
            ['--color-text-primary', WCAG_TEXT_MINIMUM],
            ['--color-browser-row-meta', WCAG_TEXT_MINIMUM],
            ['--color-text-secondary', WCAG_TEXT_MINIMUM],
            ['--color-browser-heading-play-dough', WCAG_TEXT_MINIMUM],
        ])('keeps %s at %s:1 or more', (foregroundToken, minimum) => {
            const foreground = readThemeToken(theme, foregroundToken);

            expect(contrastRatio(foreground, readThemeToken(theme, panel))).toBeGreaterThanOrEqual(minimum);
        });

        it.each([
            ['--color-browser-row-glyph', WCAG_GLYPH_MINIMUM],
            ['--color-text-primary', WCAG_TEXT_MINIMUM],
            ['--color-browser-row-meta', WCAG_TEXT_MINIMUM],
        ])('keeps %s on the hover fill at %s:1 or more', (foregroundToken, minimum) => {
            const foreground = readThemeToken(theme, foregroundToken);

            expect(contrastRatio(foreground, paintedHover(theme, panel))).toBeGreaterThanOrEqual(minimum);
        });
    });

    it('keeps the device glyph on the recess floor at 3:1 or more', () => {
        const foreground = readThemeToken(theme, '--color-device-glyph');

        const recess = readThemeToken(theme, RECESS_FLOOR);

        expect(contrastRatio(foreground, recess)).toBeGreaterThanOrEqual(WCAG_GLYPH_MINIMUM);
    });
});
