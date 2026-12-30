import { type ComponentProps } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, limitChroma, mixOklab, parseCssColor, scaleLightness, type Rgba } from '#/utils/UI/signalInk';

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
    tone: ComponentProps<typeof DawSwatchRow>['tone'];
    colors: readonly string[];
};

/** Every colour a menu draws a chip for, the chips for no colour by the paint they stand in. */
const CHIP_SETS: readonly ChipSet[] = [
    { menu: 'track and mixer', tone: 'track', colors: [...TRACK_COLOR_PRESETS, ...TRACK_COLOR_PALETTE] },
    { menu: 'clip', tone: 'track', colors: ['var(--color-muted)', ...CLIP_COLOR_OPTIONS.filter(Boolean)] },
    { menu: 'section', tone: 'section', colors: SECTION_COLORS },
    { menu: 'marker', tone: 'section', colors: ['var(--color-text-secondary)', ...MARKER_COLOR_PRESETS] },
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

const numberOf = (theme: Theme, name: string): number => Number.parseFloat(readThemeToken(theme, name));

/** The `l` that `oklch(from …)` reads. */
const oklabLightness = ([red, green, blue]: Rgba): number => {
    const linear = (value: number): number => {
        const size = Math.abs(value);
        if (size <= 0.04045) {
            return Math.sign(value) * (size / 12.92);
        }
        return Math.sign(value) * ((size + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, b] = [linear(red), linear(green), linear(blue)];
    const long = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const medium = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const short = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short;
};

const shippedChipValue = (property: string): string => {
    const value = stylesheetRules()
        .filter((rule) => rule.selector.split(',').some((selector) => selector.trim() === '.track-color-chip'))
        .flatMap((rule) => rule.declarations)
        .find((declaration) => declaration.property === property)?.value;
    if (value === undefined) {
        throw new Error(`the track chip does not set ${property}`);
    }
    return value.replaceAll(/\s+/gu, ' ');
};

/** The fill the shipped track chip rules give a colour. */
const trackFill = (theme: Theme, color: string): Rgba => {
    const limit = /^oklch\(from var\(--track-color\) l min\(c, var\((--[\w-]+)\)\) h\)$/u.exec(
        shippedChipValue('--track-color-shown')
    )?.[1];
    const strip =
        /^oklch\( from color-mix\( in oklab, var\(--track-color-shown, var\(--color-text-tertiary\)\) var\((?<weight>--[\w-]+)\), var\((?<base>--[\w-]+)\) \) clamp\(var\((?<min>--[\w-]+)\), l, var\((?<max>--[\w-]+)\)\) c h \)$/u.exec(
            shippedChipValue('background')
        )?.groups;
    if (!limit || !strip?.weight || !strip.base || !strip.min || !strip.max) {
        throw new Error('the track chip is not filled from its colour and the strip tokens');
    }

    const shown = limitChroma(themed(theme, color), numberOf(theme, limit));
    const mixed = mixOklab(shown, numberOf(theme, strip.weight) / 100, themed(theme, `var(${strip.base})`));
    const lightness = oklabLightness(mixed);
    const held = Math.min(Math.max(lightness, numberOf(theme, strip.min)), numberOf(theme, strip.max));
    return scaleLightness(mixed, held / lightness);
};

const sectionFill = (theme: Theme, chip: HTMLElement): Rgba => {
    const [, share, line] =
        /bg-\[color:color-mix\(in_oklab,var\(--signal\)_(\d+)%,var\((--[\w-]+)\)\)\]/u.exec(chip.className) ?? [];
    if (!share || !line) {
        throw new Error(`no fill on ${chip.outerHTML}`);
    }

    const signal = themed(theme, chip.style.getPropertyValue('--signal'));
    return mixOklab(signal, Number(share) / 100, themed(theme, `var(${line})`));
};

const chipFill = (theme: Theme, chip: HTMLElement): Rgba => {
    if (chip.classList.contains('track-color-chip')) {
        return trackFill(theme, chip.style.getPropertyValue('--track-color'));
    }
    return sectionFill(theme, chip);
};

describe.each(THEMES)('menu colour chips in the %s theme', (theme) => {
    it.each(CHIP_SETS)('stand on the menu at 3:1 or better: $menu', ({ tone, colors }) => {
        render(
            <DawSwatchRow
                colors={colors.map((color) => ({ value: color, label: color }))}
                value={undefined}
                onChange={vi.fn()}
                tone={tone}
            />
        );

        const faint = screen.getAllByRole('button').flatMap((chip) => {
            const fill = toHex(chipFill(theme, chip));
            return MENU_GROUNDS.map((ground) => ({
                chip: chip.getAttribute('aria-label'),
                ground,
                ratio: contrastRatio(fill, readThemeToken(theme, ground)),
            })).filter(({ ratio }) => ratio < 3);
        });

        expect(faint).toEqual([]);
    });
});
