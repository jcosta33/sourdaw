import { describe, expect, it } from 'vitest';

import { demoTrackColors, newTrackColors, OKLCH_SWEEP, paintedTrackMark } from '#/helpers/__tests__/trackMarkColors';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { buildLineColor } from '../buildLineColor';

const EXTREMES = ['#ffff00', '#000000', '#ffffff', 'oklch(0.75 0.07 190)'];

/** The lower of a curve's contrasts on the lane and on its own fill over the lane. */
function curveContrast(theme: Theme, color: string): number {
    const ground = readThemeToken(theme, '--color-automation-lane');
    const { line } = paintedTrackMark(theme, buildLineColor(color));
    const fill = mix(line, ground, Number(readThemeToken(theme, '--automation-fill-alpha')));
    return Math.min(contrastRatio(line, ground), contrastRatio(line, fill));
}

describe.each(THEMES)('%s automation curve colour', (theme) => {
    it('keeps any lane colour at 3:1 or better on the lane and on its own fill', () => {
        const given = newTrackColors().concat(demoTrackColors());
        expect(given.length).toBeGreaterThan(0);

        const colors = given.concat(TRACK_COLOR_PRESETS, EXTREMES, OKLCH_SWEEP);
        const faint = colors.filter((color) => curveContrast(theme, color) < 3);

        expect(faint).toEqual([]);
    });

    it('holds the neutral theme colour of a lane without one, too', () => {
        expect(curveContrast(theme, 'var(--color-text-tertiary)')).toBeGreaterThanOrEqual(3);
    });
});

describe('a lane colour given as a theme variable', () => {
    it('is mixed as it stands, within the same lightness bounds', () => {
        expect(buildLineColor('var(--color-palette-steel)')).toBe(
            'oklch(from color-mix(in oklab, var(--color-palette-steel) 62%, var(--color-mixer-track-mark-mix)) clamp(var(--automation-line-min-lightness), l, var(--automation-line-max-lightness)) c h)'
        );
    });
});
