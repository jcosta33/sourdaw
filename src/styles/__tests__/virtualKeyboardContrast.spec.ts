/** The letters on the on-screen keys, in both themes, measured from the shipped recipe and tokens. */

import { describe, expect, it } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, parseCssColor } from '#/utils/UI/signalInk';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import {
    contrastRatio,
    lightnessOf,
    mixInOklab,
    readThemeToken,
    THEMES,
    withLightnessAndChroma,
    type Theme,
} from '../testing/themeTokens';

/** Every hue from deep to pale, as a saved or imported project may hold, and the ends of the range. */
const HUE_SWEEP = [0.25, 0.6, 0.95].flatMap((lightness) =>
    Array.from({ length: 36 }, (_unused, index) => `oklch(${lightness} 0.25 ${index * 10})`)
);
const TRACK_COLORS = [...TRACK_COLOR_PRESETS, ...HUE_SWEEP, '#ffffff', '#000000', '#ffff00', '#0000ff'];

const hex = (color: string): string => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`cannot read ${color}`);
    }
    const channels = clampRgba(parsed).slice(0, 3);
    return `#${channels.map((channel) => Math.round(channel * 255).toString(16).padStart(2, '0')).join('')}`;
};

const declarationOf = (selector: string, property: string): string => {
    const value = stylesheetRules()
        .find((rule) => rule.selector === selector && rule.conditional.length === 0)
        ?.declarations.find((declaration) => declaration.property === property)?.value;
    if (value === undefined) {
        throw new Error(`${selector} sets no ${property}`);
    }
    return value.replaceAll(/\s+/gu, ' ');
};

const heldRecipe = (): { share: number; mix: string; min: string; max: string } => {
    const groups =
        /^oklch\( from color-mix\(in oklab, var\(--track-color, var\(--color-lit\)\) (?<share>\d+)%, var\((?<mix>--[\w-]+)\)\) clamp\(var\((?<min>--[\w-]+)\), l, var\((?<max>--[\w-]+)\)\) c h \/ 1 \)$/u.exec(
            declarationOf('.virtual-keyboard-bed', '--virtual-key-held')
        )?.groups;
    if (!groups?.share || !groups.mix || !groups.min || !groups.max) {
        throw new Error('the held fill is not the track colour mixed and held between two lightness bounds');
    }
    return { share: Number(groups.share) / 100, mix: groups.mix, min: groups.min, max: groups.max };
};

/** The fill a held key takes from a track colour. */
const heldFill = (theme: Theme, color: string): string => {
    const { share, mix, min, max } = heldRecipe();
    const mixed = mixInOklab(hex(color), readThemeToken(theme, mix), share);
    const lightness = Math.min(
        Math.max(lightnessOf(mixed), Number(readThemeToken(theme, min))),
        Number(readThemeToken(theme, max))
    );
    return withLightnessAndChroma(mixed, lightness);
};

describe.each(THEMES)('on-screen keyboard contrast in the %s theme', (theme) => {
    const ratio = (ink: string, ground: string): number =>
        contrastRatio(readThemeToken(theme, ink), readThemeToken(theme, ground));

    it('keeps the letter on a held key at 4.5:1 or better for any track colour', () => {
        const ink = readThemeToken(theme, '--color-virtual-key-held-ink');
        const colors = [...TRACK_COLORS, readThemeToken(theme, '--color-lit')];
        const ratios = colors.map((color) => contrastRatio(ink, heldFill(theme, color)));

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
    });

    it.each(['--color-virtual-key-near-top', '--color-virtual-key-near-bottom'])(
        'keeps the letter on a playable white key at 4.5:1 or better on %s',
        (ivory) => {
            expect(ratio('--color-virtual-key-ink', ivory)).toBeGreaterThanOrEqual(4.5);
        }
    );

    it('keeps the letter on a black key at 4.5:1 or better', () => {
        expect(ratio('--color-virtual-key-black-ink', '--color-virtual-key-black')).toBeGreaterThanOrEqual(4.5);
    });

    it.each([".virtual-keyboard-white[aria-pressed='true']", ".virtual-keyboard-black[aria-pressed='true']"])(
        'letters %s in the held ink',
        (selector) => {
            expect(declarationOf(selector, 'color')).toBe('var(--color-virtual-key-held-ink)');
        }
    );

    it.each([".virtual-keyboard-white[aria-pressed='true']::before", ".virtual-keyboard-black[aria-pressed='true']"])(
        'fills %s with the held colour',
        (selector) => {
            expect(declarationOf(selector, 'background')).toBe('var(--virtual-key-held)');
        }
    );
});
