import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';
import { liftSignalColor, parseCssColor } from '#/utils/UI/signalInk';

import { CLIP_COLOR_OPTIONS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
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

describe('the overview frame’s strength in the dark theme', () => {
    const { ground, shape, frame } = TIMELINE_OVERVIEW_PAINT;
    const groundColor = readThemeToken('dark', ground);
    const insideColor = readThemeToken('dark', frame.ground);
    const shapeToken = readThemeToken('dark', shape.token);
    const unders = [
        groundColor,
        insideColor,
        mix(shapeToken, groundColor, shape.alpha),
        mix(shapeToken, insideColor, shape.alpha),
    ];

    it.each([frame.rest, frame.bright])('stands %s no more than 3.25:1 from its hardest ground', (token) => {
        const line = readThemeToken('dark', token);

        expect(Math.min(...unders.map((under) => contrastRatio(line, under)))).toBeLessThanOrEqual(3.25);
    });

    it('shows the same line under the pointer as at rest', () => {
        expect(readThemeToken('dark', frame.bright)).toBe(readThemeToken('dark', frame.rest));
    });

    it('keeps the light theme’s two lines', () => {
        expect(readThemeToken('light', frame.rest)).toBe(readThemeToken('light', '--color-choice-idle'));
        expect(readThemeToken('light', frame.bright)).toBe(readThemeToken('light', '--color-text-secondary'));
    });
});

/** Every colour a track or a clip ships with; an empty clip option inherits its track's. */
const SHIPPED_COLORS = [...new Set([...TRACK_COLOR_PALETTE, ...CLIP_COLOR_OPTIONS.filter(Boolean)])];

const toHex = (color: string): string => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`unreadable colour ${color}`);
    }
    const [red, green, blue] = parsed.map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${red}${green}${blue}`;
};

describe('a clip on the tall overview strip', () => {
    const { ground, frame, clip } = TIMELINE_OVERVIEW_PAINT;
    const grounds = [
        { name: 'the strip', token: ground },
        { name: 'the ground inside the frame', token: frame.ground },
    ];

    const worstRatio = (theme: Theme, token: string, alpha: number): number => {
        const under = readThemeToken(theme, token);
        const ratios = SHIPPED_COLORS.map((color) =>
            contrastRatio(mix(toHex(liftSignalColor(color)), under, alpha), under)
        );
        return Math.min(...ratios);
    };

    it.each(grounds)('stands at least 3:1 from $name in the dark theme in every shipped colour', ({ token }) => {
        expect(worstRatio('dark', token, clip.alpha)).toBeGreaterThanOrEqual(3);
    });

    // The lifted colours are too light for the pale grounds, so 3:1 is out of reach at any strength.
    it.each([
        { name: 'the strip', token: ground, floor: 2.1 },
        { name: 'the ground inside the frame', token: frame.ground, floor: 2.3 },
    ])('stands at least $floor:1 from $name in the light theme', ({ token, floor }) => {
        expect(worstRatio('light', token, clip.alpha)).toBeGreaterThanOrEqual(floor);
    });
});
