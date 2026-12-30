import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, mixOklab, parseCssColor, separationOklab, type Rgba } from '#/utils/UI/signalInk';

import {
    CLIP_COLOR_OPTIONS,
    MARKER_COLOR_PRESETS,
    SECTION_COLORS,
    TRACK_COLOR_PALETTE,
} from '../../../models/ColorPalette';

/** The two ends of the menu sheet's gradient, and the overlay tone. */
const MENU_GROUNDS = ['--surface-plate-top', '--surface-base', '--surface-overlay'];

type ChipSet = {
    menu: string;
    colors: readonly string[];
};

/** Every colour a menu draws a chip for, the chips for no colour by the paint they stand in. */
const CHIP_SETS: readonly ChipSet[] = [
    { menu: 'track and mixer', colors: [...TRACK_COLOR_PRESETS, ...TRACK_COLOR_PALETTE] },
    { menu: 'clip', colors: ['var(--color-text-secondary)', ...CLIP_COLOR_OPTIONS.filter(Boolean)] },
    { menu: 'section', colors: SECTION_COLORS },
    { menu: 'marker', colors: ['var(--color-text-secondary)', ...MARKER_COLOR_PRESETS] },
];

/** A colour as a theme paints it, with a token reference followed. */
const resolveTokenReference = (theme: Theme, color: string): string => {
    const name = /^var\((--[\w-]+)\)$/u.exec(color)?.[1];
    if (name === undefined) {
        return color;
    }
    return readThemeToken(theme, name);
};

const themed = (theme: Theme, color: string): Rgba => {
    const parsed = parseCssColor(resolveTokenReference(theme, color));
    if (!parsed) {
        throw new Error(`cannot read ${color}`);
    }
    return parsed;
};

const toHex = (color: Rgba): string =>
    `#${clampRgba(color)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        )
        .join('')}`;

/** The fill a chip's own class and style give it. */
const chipFill = (theme: Theme, chip: HTMLElement): Rgba => {
    const [, share, line] =
        /bg-\[color:color-mix\(in_oklab,var\(--signal\)_(\d+)%,var\((--[\w-]+)\)\)\]/u.exec(chip.className) ?? [];
    if (!share || !line) {
        throw new Error(`no fill on ${chip.outerHTML}`);
    }

    const signal = themed(theme, chip.style.getPropertyValue('--signal'));
    return mixOklab(signal, Number(share) / 100, themed(theme, `var(${line})`));
};

const renderChips = (colors: readonly string[]): HTMLElement[] => {
    render(
        <DawSwatchRow
            colors={colors.map((color) => ({ value: color, label: color }))}
            value={undefined}
            onChange={vi.fn()}
        />
    );
    return screen.getAllByRole('button');
};

describe.each(THEMES)('menu colour chips in the %s theme', (theme) => {
    it.each(CHIP_SETS)('stand on the menu at 3:1 or better: $menu', ({ colors }) => {
        const faint = renderChips(colors).flatMap((chip) => {
            const fill = toHex(chipFill(theme, chip));
            return MENU_GROUNDS.map((ground) => ({
                chip: chip.getAttribute('aria-label'),
                ground,
                ratio: contrastRatio(fill, readThemeToken(theme, ground)),
            })).filter(({ ratio }) => ratio < 3);
        });

        expect(faint).toEqual([]);
    });

    it('tells neighbouring track preset chips apart', () => {
        const fills = renderChips(TRACK_COLOR_PRESETS).map((chip) => chipFill(theme, chip));
        const distances = fills.slice(1).map((fill, index) => separationOklab(fills[index]!, fill));

        expect(Math.min(...distances)).toBeGreaterThanOrEqual(4);
    });
});
