import { describe, expect, it, vi } from 'vitest';

import { colorDistance, contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resolveToken } from '#/utils/UI/resolveToken';

import { drawSilentRegions } from '../overlayRenderer';

vi.mock('#/utils/UI/resolveToken', () => ({ resolveToken: vi.fn() }));

type Fill = { colour: string; alpha: number; width: number };

function createRecordingContext(): { ctx: CanvasRenderingContext2D; fills: Fill[] } {
    const fills: Fill[] = [];
    const state = {
        fillStyle: '',
        globalAlpha: 1,
        save: () => undefined,
        restore: () => undefined,
        fillRect: (_x: number, _y: number, width: number) => {
            fills.push({ colour: state.fillStyle, alpha: state.globalAlpha, width });
        },
    };
    return { ctx: state as unknown as CanvasRenderingContext2D, fills };
}

// The dark shaded row is already almost black, so the veil has nowhere to take it.
const GRID_ROWS = {
    dark: ['--color-piano-roll-row'],
    light: ['--color-piano-roll-row', '--color-piano-roll-row-shaded'],
} as const;

describe.each(THEMES)('%s piano roll silent regions', (theme) => {
    it('shades the skipped notes darker than the grid and clearly apart from it', () => {
        vi.mocked(resolveToken).mockImplementation((property) => readThemeToken(theme, property));
        const { ctx, fills } = createRecordingContext();

        drawSilentRegions({
            ctx,
            window: { startBeat: 2, endBeat: 6, windowLengthBeats: 4 },
            beatWidth: 40,
            view: { leftPx: 0, rightPx: 400 },
            noteAreaHeight: 100,
        });

        // The 1px fills are the lines at the edges of the audible window.
        const veils = fills.filter((fill) => fill.width > 1);
        expect(veils.map((veil) => veil.width)).toEqual([80, 160]);
        for (const veil of veils) {
            for (const row of GRID_ROWS[theme]) {
                const grid = readThemeToken(theme, row);
                const veiled = mix(veil.colour, grid, veil.alpha);
                expect(contrastRatio(veiled, '#000000')).toBeLessThan(contrastRatio(grid, '#000000'));
                expect(colorDistance(veiled, grid)).toBeGreaterThanOrEqual(3);
            }
        }
    });
});
