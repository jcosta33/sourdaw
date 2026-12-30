import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resolveToken } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { DEFAULT_CLIP_COLOR, getNotePalette } from '../notePalette';

vi.mock('#/utils/UI/resolveToken', () => ({ resolveToken: vi.fn() }));

const STOCK_CLIP_COLORS = [...CLIP_COLOR_PRESETS, ...TRACK_COLOR_PRESETS, DEFAULT_CLIP_COLOR];

function toHex(color: string): string {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new TypeError(`Unreadable colour ${color}`);
    }
    const channels = parsed.slice(0, 3).map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${channels.join('')}`;
}

/** Red, green and blue added up: rises as a colour gets lighter. */
function brightness(color: string): number {
    const parsed = parseCssColor(color) ?? [0, 0, 0, 1];
    return parsed[0] + parsed[1] + parsed[2];
}

describe.each(THEMES)('%s piano roll note palette', (theme) => {
    afterEach(() => {
        vi.mocked(resolveToken).mockReset();
    });

    function useTheme(): void {
        vi.mocked(resolveToken).mockImplementation((property) => readThemeToken(theme, property));
    }

    it('fills a louder note further from the ground at every velocity step', () => {
        useTheme();
        const direction = theme === 'dark' ? 1 : -1;

        for (const color of STOCK_CLIP_COLORS) {
            const levels = getNotePalette(color).fills.map((fill) => brightness(fill) * direction);
            expect(levels).toHaveLength(128);
            expect(levels).toEqual([...levels].sort((left, right) => left - right));
            expect(levels.at(-1)).toBeGreaterThan(Math.min(...levels));
        }
    });

    it('outlines every stock clip colour at 3:1 on both row colours', () => {
        useTheme();
        const rows = [
            readThemeToken(theme, '--color-piano-roll-row'),
            readThemeToken(theme, '--color-piano-roll-row-shaded'),
        ];

        for (const color of STOCK_CLIP_COLORS) {
            const edge = toHex(getNotePalette(color).edge);
            for (const row of rows) {
                expect(contrastRatio(edge, row), `${color} on ${row}`).toBeGreaterThanOrEqual(3);
            }
        }
    });

    it('writes a note name at 4.5:1 or better on every fill', () => {
        useTheme();

        for (const color of STOCK_CLIP_COLORS) {
            const palette = getNotePalette(color);
            const fills = [...palette.fills, ...palette.selectedFills];
            const inks = [...palette.labelInks, ...palette.selectedLabelInks];
            expect(inks).toHaveLength(fills.length);
            const worst = Math.min(...fills.map((fill, index) => contrastRatio(toHex(fill), String(inks[index]))));
            expect(worst, color).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('draws an unreadable clip colour in the default clip colour', () => {
        useTheme();

        expect(getNotePalette('not a colour').fills).toEqual(getNotePalette(DEFAULT_CLIP_COLOR).fills);
    });
});
