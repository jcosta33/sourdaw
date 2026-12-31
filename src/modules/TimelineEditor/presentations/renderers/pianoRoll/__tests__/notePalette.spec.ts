import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resolveToken } from '#/utils/UI/resolveToken';
import { type Rgba, mixOklab, parseCssColor } from '#/utils/UI/signalInk';

import { DEFAULT_CLIP_COLOR, getNotePalette, parseShare } from '../notePalette';

vi.mock('#/utils/UI/resolveToken', () => ({ resolveToken: vi.fn() }));

const STOCK_CLIP_COLORS = [...CLIP_COLOR_PRESETS, ...TRACK_COLOR_PRESETS, DEFAULT_CLIP_COLOR];

/** The track colours an arrangement hands out, those the demo songs set, and those an import assigns. */
const ASSIGNED_COLORS = [
    'oklch(0.40 0.08 250)',
    'oklch(0.38 0.09 20)',
    'oklch(0.40 0.08 150)',
    'oklch(0.40 0.08 70)',
    'oklch(0.38 0.08 300)',
    'oklch(0.38 0.08 340)',
    'oklch(0.40 0.07 200)',
    'oklch(0.39 0.08 45)',
    'oklch(0.40 0.07 170)',
    'oklch(0.38 0.08 270)',
    'oklch(0.39 0.07 110)',
    'oklch(0.38 0.09 0)',
    'oklch(0.7 0.08 105)',
    'oklch(0.7 0.08 170)',
    'oklch(0.7 0.1 190)',
    'oklch(0.7 0.14 85)',
    'oklch(0.72 0.1 195)',
    'oklch(0.74 0.07 205)',
    'oklch(0.74 0.08 90)',
    'oklch(0.75 0.07 190)',
    'oklch(0.75 0.18 260)',
    '#ef4444',
    '#f97316',
    '#eab308',
    '#22c55e',
    '#06b6d4',
    '#3b82f6',
    '#8b5cf6',
    '#ec4899',
];
/** A track colour can be chosen freely. */
const EXTREME_COLORS = ['#ffffff', '#000000', '#ffff00', '#00ffff'];
const EDGE_COLORS = [...STOCK_CLIP_COLORS, ...ASSIGNED_COLORS, ...EXTREME_COLORS];

function hexOf(channels: readonly number[]): string {
    const pairs = channels.slice(0, 3).map((channel) =>
        Math.round(Math.max(0, Math.min(1, channel)) * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${pairs.join('')}`;
}

function parsed(color: string): Rgba {
    const rgba = parseCssColor(color);
    if (!rgba) {
        throw new TypeError(`Unreadable colour ${color}`);
    }
    return rgba;
}

function toHex(color: string): string {
    return hexOf(parsed(color));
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

    function mockThemeTokens(): void {
        vi.mocked(resolveToken).mockImplementation((property) => readThemeToken(theme, property));
    }

    it('fills a louder note further from the ground at every velocity step', () => {
        mockThemeTokens();
        const direction = theme === 'dark' ? 1 : -1;

        for (const color of STOCK_CLIP_COLORS) {
            const levels = getNotePalette(color).fills.map((fill) => brightness(fill) * direction);
            expect(levels).toHaveLength(128);
            expect(levels).toEqual([...levels].sort((left, right) => left - right));
            expect(levels.at(-1)).toBeGreaterThan(Math.min(...levels));
        }
    });

    it('outlines every stock, assigned and extreme clip colour at 3:1 on both row colours', () => {
        mockThemeTokens();
        const rows = [
            readThemeToken(theme, '--color-piano-roll-row'),
            readThemeToken(theme, '--color-piano-roll-row-shaded'),
        ];

        for (const color of EDGE_COLORS) {
            const edge = toHex(getNotePalette(color).edge);
            for (const row of rows) {
                expect(contrastRatio(edge, row), `${color} on ${row}`).toBeGreaterThanOrEqual(3);
            }
        }
    });

    it('leaves an edge that already reads as the clip colour mixes it', () => {
        mockThemeTokens();
        const noteInk = parsed(readThemeToken(theme, '--color-piano-roll-note-ink'));
        const ground = parsed(readThemeToken(theme, '--color-piano-roll-note-ground'));
        const share = parseShare(readThemeToken(theme, '--piano-roll-note-edge-share'), 0);

        for (const color of STOCK_CLIP_COLORS) {
            const mixed = mixOklab(mixOklab(parsed(color), 0.62, noteInk), share, ground);
            expect(toHex(getNotePalette(color).edge), color).toBe(hexOf(mixed));
        }
    });

    it('tops every stock clip colour bar at 3:1 on the lane', () => {
        mockThemeTokens();
        const lane = readThemeToken(theme, '--color-piano-roll-lane');

        for (const color of STOCK_CLIP_COLORS) {
            const cap = toHex(getNotePalette(color).barCap);
            expect(contrastRatio(cap, lane), color).toBeGreaterThanOrEqual(3);
        }
    });

    it('writes lane numbers and the empty-lane sentence at 4.5:1 on the lane', () => {
        const lane = readThemeToken(theme, '--color-piano-roll-lane');

        for (const ink of ['--color-piano-roll-beat-number', '--color-piano-roll-bar-number']) {
            expect(contrastRatio(readThemeToken(theme, ink), lane), ink).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('mixes the edge again when a row colour changes', () => {
        mockThemeTokens();
        const before = getNotePalette(DEFAULT_CLIP_COLOR).edge;
        vi.mocked(resolveToken).mockImplementation((property) => {
            if (property === '--color-piano-roll-row') {
                return before;
            }
            return readThemeToken(theme, property);
        });

        expect(getNotePalette(DEFAULT_CLIP_COLOR).edge).not.toBe(before);
    });

    it('writes a note name at 4.5:1 or better on every fill', () => {
        mockThemeTokens();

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
        mockThemeTokens();

        expect(getNotePalette('not a colour').fills).toEqual(getNotePalette(DEFAULT_CLIP_COLOR).fills);
    });
});
