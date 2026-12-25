/**
 * Translucent screen parts keep 3:1 against the bed in both themes.
 *
 * Phase segments and goniometer points are drawn at an alpha over the bed, so the
 * colour a reader sees is the ink composited over the bed, not the ink itself. Each
 * composited colour must reach WCAG's 3:1 for graphical objects against that bed.
 */
import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { SCREEN_POINT_ALPHA, SCREEN_SEGMENT_ALPHA } from '../screenPalette';

const GRAPHICAL_CONTRAST_MINIMUM = 3;

/** The ink as it lands on the bed: the screen's alpha composited over the bed colour. */
const compositedOverBed = (theme: Theme, ink: string, alpha: number): { colour: string; bed: string } => {
    const bed = readThemeToken(theme, '--color-screen');
    return { colour: mix(readThemeToken(theme, ink), bed, alpha), bed };
};

describe.each(THEMES)('translucent screen inks in %s', (theme) => {
    it.each(['--color-screen-meter-safe', '--color-screen-meter-hot', '--color-screen-meter-clip'])(
        'keeps the %s segment at 3:1 against the bed at the segment alpha',
        (ink) => {
            const { colour, bed } = compositedOverBed(theme, ink, SCREEN_SEGMENT_ALPHA);

            expect(contrastRatio(colour, bed)).toBeGreaterThanOrEqual(GRAPHICAL_CONTRAST_MINIMUM);
        }
    );

    it('keeps the stereo point at 3:1 against the bed at the point alpha', () => {
        const { colour, bed } = compositedOverBed(theme, '--color-screen-trace-stereo', SCREEN_POINT_ALPHA);

        expect(contrastRatio(colour, bed)).toBeGreaterThanOrEqual(GRAPHICAL_CONTRAST_MINIMUM);
    });
});
