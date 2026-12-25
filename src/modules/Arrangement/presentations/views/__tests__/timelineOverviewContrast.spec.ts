import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';
import { liftSignalColor, mixOklab, parseCssColor } from '#/utils/UI/signalInk';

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
});

describe('the overview frame’s two lines in the light theme', () => {
    const { ground, frame } = TIMELINE_OVERVIEW_PAINT;
    const groundColor = readThemeToken('light', ground);

    it('rests on a quieter line than it shows under the pointer', () => {
        expect(contrastRatio(readThemeToken('light', frame.rest), groundColor)).toBeLessThan(
            contrastRatio(readThemeToken('light', frame.bright), groundColor)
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
    const channels = parsed.map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${channels.slice(0, 3).join('')}`;
};

describe('a clip on the tall overview strip', () => {
    const { ground, frame, clip } = TIMELINE_OVERVIEW_PAINT;
    const grounds = [
        { name: 'the strip', token: ground },
        { name: 'the ground inside the frame', token: frame.ground },
    ];

    /** The colour a clip is filled with: the lifted colour with the theme's share of text colour mixed in. */
    const clipFill = (theme: Theme, color: string): string => {
        const share = Number.parseFloat(readThemeToken(theme, clip.inkShare)) / 100;
        const ink = parseCssColor(readThemeToken(theme, clip.ink));
        const lifted = parseCssColor(liftSignalColor(color));
        if (!ink || !lifted) {
            throw new Error(`unreadable clip colour ${color}`);
        }
        const [red, green, blue] = mixOklab(ink, share, lifted);
        return toHex(`rgb(${[red, green, blue].map((channel) => Math.round(channel * 255)).join(', ')})`);
    };

    const worstRatio = (theme: Theme, token: string): number => {
        const under = readThemeToken(theme, token);
        const alpha = Number.parseFloat(readThemeToken(theme, clip.alpha));
        const ratios = SHIPPED_COLORS.map((color) => contrastRatio(mix(clipFill(theme, color), under, alpha), under));
        return Math.min(...ratios);
    };

    describe.each(THEMES)('in the %s theme', (theme) => {
        it.each(grounds)('stands at least 3:1 from $name in every shipped colour', ({ token }) => {
            expect(worstRatio(theme, token)).toBeGreaterThanOrEqual(3);
        });
    });
});
