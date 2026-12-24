import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;

// The surfaces a choice row or tab sits on: a panel's card and the sheet a dock's tabs stand on.
const SURFACE_TOKENS = ['--color-bg-panel', '--color-surface-base'] as const;

const parseRgbaToken = (value: string): { hex: string; alpha: number } => {
    const match = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/u.exec(value);
    if (match === null) {
        throw new Error(`expected an rgb() token with alpha, got ${value}`);
    }
    const [, red = '0', green = '0', blue = '0', alpha = '0'] = match;
    const hex = `#${[red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;
    return { hex, alpha: Number(alpha) };
};

// The colour a translucent fill token paints over the surface it sits on, as an opaque hex.
const paintedFill = (theme: Theme, fillToken: string, surfaceToken: string): string => {
    const { hex, alpha } = parseRgbaToken(readThemeToken(theme, fillToken));
    return mix(hex, readThemeToken(theme, surfaceToken), alpha);
};

describe.each(THEMES)('choice fill label contrast (%s theme)', (theme) => {
    it.each(SURFACE_TOKENS)('keeps the chosen label at 4.5:1 or more on the fill over %s', (surfaceToken) => {
        const label = readThemeToken(theme, '--color-choice');
        const fill = paintedFill(theme, '--color-choice-fill', surfaceToken);

        expect(contrastRatio(label, fill)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });

    it.each(SURFACE_TOKENS)('paints the chosen fill visibly apart from %s', (surfaceToken) => {
        const fill = paintedFill(theme, '--color-choice-fill', surfaceToken);

        expect(contrastRatio(fill, readThemeToken(theme, surfaceToken))).toBeGreaterThan(1);
    });

    it.each(SURFACE_TOKENS)(
        'keeps the unchosen hover label at 4.5:1 or more on the half fill over %s',
        (surfaceToken) => {
            const label = readThemeToken(theme, '--color-choice');
            const hoverFill = paintedFill(theme, '--color-choice-fill-hover', surfaceToken);

            expect(contrastRatio(label, hoverFill)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
        }
    );

    it.each(SURFACE_TOKENS)('keeps the unchosen label at 4.5:1 or more on %s with no fill', (surfaceToken) => {
        const label = readThemeToken(theme, '--color-choice-idle');

        expect(contrastRatio(label, readThemeToken(theme, surfaceToken))).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });
});
