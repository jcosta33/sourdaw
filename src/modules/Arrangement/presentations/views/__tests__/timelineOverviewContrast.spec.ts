import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { TIMELINE_OVERVIEW_PAINT } from '../timelineOverviewPaint';

describe.each(THEMES)('the overview frame in the %s theme', (theme) => {
    const { ground, shape, frame } = TIMELINE_OVERVIEW_PAINT;
    const groundColor = readThemeToken(theme, ground);
    const insideColor = readThemeToken(theme, frame.ground);
    const shapeToken = readThemeToken(theme, shape.token);
    const shapeOutside = mix(shapeToken, groundColor, shape.alpha);
    const shapeInside = mix(shapeToken, insideColor, shape.alpha);

    describe.each([
        { state: 'at rest', token: frame.rest },
        { state: 'under the pointer or dragged', token: frame.bright },
    ])('$state', ({ token }) => {
        const lineColor = readThemeToken(theme, token);

        it.each([
            { name: 'the strip', under: groundColor },
            { name: 'the shape', under: shapeOutside },
            { name: 'the ground inside', under: insideColor },
            { name: 'the shape inside', under: shapeInside },
        ])('draws an edge of at least 3:1 against $name', ({ under }) => {
            expect(contrastRatio(lineColor, under)).toBeGreaterThanOrEqual(3);
        });

        it('keeps the shape quieter than the frame', () => {
            expect(contrastRatio(shapeOutside, groundColor)).toBeLessThan(contrastRatio(lineColor, groundColor) / 2);
        });
    });

    it('fills the frame with a ground lighter than the strip', () => {
        // Against black, the lighter of two colours has the higher ratio.
        expect(contrastRatio(insideColor, '#000000')).toBeGreaterThan(contrastRatio(groundColor, '#000000'));
    });

    it('fills the frame with the theme’s own step above the strip', () => {
        expect(frame.ground).toBe('--color-timeline-overview-view');
        expect(insideColor).toBe(readThemeToken(theme, theme === 'dark' ? '--surface-raised' : '--surface-base'));
    });

    it('rests on a quieter line than it shows under the pointer', () => {
        expect(contrastRatio(readThemeToken(theme, frame.rest), groundColor)).toBeLessThan(
            contrastRatio(readThemeToken(theme, frame.bright), groundColor)
        );
    });
});
