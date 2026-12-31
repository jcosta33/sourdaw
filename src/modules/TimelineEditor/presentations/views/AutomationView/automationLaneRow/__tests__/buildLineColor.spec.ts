import { describe, expect, it } from 'vitest';

import { demoTrackColors, newTrackColors, OKLCH_SWEEP, paintedTrackMark } from '#/helpers/__tests__/trackMarkColors';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { buildLineColor } from '../buildLineColor';

const EXTREMES = ['#ffff00', '#000000', '#ffffff', 'oklch(0.75 0.07 190)'];

/** A curve's line, and the two grounds it lies on: the lane, and its own fill over the lane. */
function painted(theme: Theme, color: string): { line: string; lane: string; fill: string } {
    const lane = readThemeToken(theme, '--color-automation-lane');
    const { line } = paintedTrackMark(theme, buildLineColor(color));
    return { line, lane, fill: mix(line, lane, Number(readThemeToken(theme, '--automation-fill-alpha'))) };
}

/** The lower of a curve's contrasts on the lane and on its own fill over the lane. */
function curveContrast(theme: Theme, color: string): number {
    const { line, lane, fill } = painted(theme, color);
    return Math.min(contrastRatio(line, lane), contrastRatio(line, fill));
}

/** The lower of a token's contrasts on the lane and on the curve's fill. */
function inkContrast(theme: Theme, token: string, color: string): number {
    const ink = readThemeToken(theme, token);
    const { lane, fill } = painted(theme, color);
    return Math.min(contrastRatio(ink, lane), contrastRatio(ink, fill));
}

const givenColors = (): string[] => newTrackColors().concat(demoTrackColors(), TRACK_COLOR_PRESETS);

describe.each(THEMES)('%s automation curve colour', (theme) => {
    const colors = givenColors().concat(EXTREMES, OKLCH_SWEEP);

    it('keeps any lane colour at 3:1 or better on the lane and on its own fill', () => {
        const faint = colors.filter((color) => curveContrast(theme, color) < 3);

        expect(faint).toEqual([]);
    });

    it('keeps the chosen point and its ring at 3:1 or better on the lane and on any fill', () => {
        const faint = colors.filter((color) => inkContrast(theme, '--color-automation-point-chosen', color) < 3);

        expect(faint).toEqual([]);
    });

    it('keeps a value at 4.5:1 or better on the lane and on any fill', () => {
        const faint = colors.filter((color) => inkContrast(theme, '--color-automation-value', color) < 4.5);

        expect(faint).toEqual([]);
    });

    it('holds the neutral theme colour of a lane without one, too', () => {
        expect(curveContrast(theme, 'var(--color-text-tertiary)')).toBeGreaterThanOrEqual(3);
    });
});

describe('dark automation curve lightness', () => {
    it('is left as mixed for the colours Sourdaw gives new tracks and the presets', () => {
        const newColors = newTrackColors();
        expect(newColors.length).toBeGreaterThan(0);

        for (const color of newColors.concat(TRACK_COLOR_PRESETS)) {
            const { mixed, line } = paintedTrackMark('dark', buildLineColor(color));

            expect(line, color).toBe(mixed);
        }
    });
});

describe('a lane colour given as a theme variable', () => {
    it('is mixed as it stands, within the same lightness bounds', () => {
        expect(buildLineColor('var(--color-palette-steel)')).toBe(
            'oklch(from color-mix(in oklab, var(--color-palette-steel) 62%, var(--color-mixer-track-mark-mix)) clamp(var(--automation-line-min-lightness), l, var(--automation-line-max-lightness)) c h)'
        );
    });
});
