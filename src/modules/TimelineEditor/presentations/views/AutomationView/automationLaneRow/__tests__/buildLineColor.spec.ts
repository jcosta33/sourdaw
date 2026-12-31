import { describe, expect, it } from 'vitest';

import {
    automationGrounds,
    everyTrackColor,
    newTrackColors,
    paintedTrackMark,
} from '#/helpers/__tests__/trackMarkColors';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { buildLineColor } from '../buildLineColor';

/** The lower of a curve's contrasts on the lane and on its own fill over the lane. */
function curveContrast(theme: Theme, color: string): number {
    const { line, lane, fill } = automationGrounds(theme, buildLineColor(color));
    return Math.min(contrastRatio(line, lane), contrastRatio(line, fill));
}

/** The lowest of a token's contrasts on the lane, on the curve's fill and on an object over that fill. */
function inkContrast(theme: Theme, token: string, color: string): number {
    const ink = readThemeToken(theme, token);
    const { lane, fill, object } = automationGrounds(theme, buildLineColor(color));
    return Math.min(contrastRatio(ink, lane), contrastRatio(ink, fill), contrastRatio(ink, object));
}

describe.each(THEMES)('%s automation curve colour', (theme) => {
    const colors = everyTrackColor();

    it('keeps any lane colour at 3:1 or better on the lane and on its own fill', () => {
        const faint = colors.filter((color) => curveContrast(theme, color) < 3);

        expect(faint).toEqual([]);
    });

    it('keeps the chosen point and its ring at 3:1 or better on every ground of the lane', () => {
        const faint = colors.filter((color) => inkContrast(theme, '--color-automation-point-chosen', color) < 3);

        expect(faint).toEqual([]);
    });

    it('keeps a value at 4.5:1 or better on every ground of the lane', () => {
        const faint = colors.filter((color) => inkContrast(theme, '--color-automation-value', color) < 4.5);

        expect(faint).toEqual([]);
    });

    it('leaves the lightness of the colours Sourdaw gives new tracks and the presets as it is', () => {
        const newColors = newTrackColors();
        expect(newColors.length).toBeGreaterThan(0);

        for (const color of newColors.concat(TRACK_COLOR_PRESETS)) {
            const { mixed, line } = paintedTrackMark(theme, buildLineColor(color));

            expect(line, color).toBe(mixed);
        }
    });

    it('holds the neutral theme colour of a lane without one, too', () => {
        expect(curveContrast(theme, 'var(--color-text-tertiary)')).toBeGreaterThanOrEqual(3);
    });
});

describe('a lane colour that cannot be read', () => {
    it.each(['', 'nonsense'])('mixes the neutral theme colour in place of "%s"', (color) => {
        expect(buildLineColor(color)).toBe(buildLineColor('var(--color-text-tertiary)'));
    });
});

describe('a lane colour given as a theme variable', () => {
    it('is mixed as it stands, within the same lightness bounds', () => {
        expect(buildLineColor('var(--color-palette-steel)')).toBe(
            'oklch(from color-mix(in oklab, var(--color-palette-steel) 62%, var(--color-mixer-track-mark-mix)) clamp(var(--automation-line-min-lightness), l, var(--automation-line-max-lightness)) c h)'
        );
    });
});
