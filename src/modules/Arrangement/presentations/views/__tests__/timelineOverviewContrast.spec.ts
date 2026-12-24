import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { TIMELINE_OVERVIEW_PAINT } from '../timelineOverviewPaint';

describe.each(THEMES)('the overview frame in the %s theme', (theme) => {
    const { ground, shape, frame } = TIMELINE_OVERVIEW_PAINT;
    const groundColor = readThemeToken(theme, ground);
    const shapeColor = mix(readThemeToken(theme, shape.token), groundColor, shape.alpha);
    const frameColor = readThemeToken(theme, frame.token);

    it.each([
        { name: 'the strip', under: groundColor },
        { name: 'the shape', under: shapeColor },
        { name: 'its fill over the strip', under: mix(frameColor, groundColor, frame.fillAlpha) },
        { name: 'its fill over the shape', under: mix(frameColor, shapeColor, frame.fillAlpha) },
    ])('draws an edge of at least 3:1 against $name', ({ under }) => {
        expect(contrastRatio(frameColor, under)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the shape quieter than the frame', () => {
        expect(contrastRatio(shapeColor, groundColor)).toBeLessThan(contrastRatio(frameColor, groundColor) / 2);
    });
});
