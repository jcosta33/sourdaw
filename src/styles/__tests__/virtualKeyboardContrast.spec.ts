/** The letters on the on-screen keys, in both themes, measured from the shipped recipe and tokens. */

import { describe, expect, it } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, parseCssColor } from '#/utils/UI/signalInk';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import {
    contrastRatio,
    lightnessOf,
    mix,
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

const heldRecipe = (): { share: number; toward: string; min: string; max: string } => {
    const groups =
        /^oklch\( from color-mix\(in oklab, var\(--track-color, var\(--color-lit\)\) (?<share>\d+)%, var\((?<toward>--[\w-]+)\)\) clamp\(var\((?<min>--[\w-]+)\), l, var\((?<max>--[\w-]+)\)\) c h \/ 1 \)$/u.exec(
            declarationOf('.virtual-keyboard-bed', '--virtual-key-held')
        )?.groups;
    if (!groups?.share || !groups.toward || !groups.min || !groups.max) {
        throw new Error('the held fill is not the track colour mixed and held between two lightness bounds');
    }
    return { share: Number(groups.share) / 100, toward: groups.toward, min: groups.min, max: groups.max };
};

// The C names show on keys from this tall up, to the tallest the dock allows.
const SHORTEST_NAMED_KEY = 78;
const TALLEST_KEY = 388;

/** How far down a white key the C name's line box can start: the darkest ground the name ever meets. */
const highestNamePoint = (): number => {
    const groups = /^clamp\((?<low>\d+)px, (?<share>\d+)% - (?<drop>\d+)px, (?<high>\d+)px\)$/u.exec(
        declarationOf('.virtual-keyboard-name', 'bottom')
    )?.groups;
    if (!groups?.low || !groups.share || !groups.drop || !groups.high) {
        throw new Error('the C name is not placed by a share of the key held between two distances');
    }
    const { low, share, drop, high } = groups;
    const lineHeight = Number.parseFloat(declarationOf('.virtual-keyboard-name', 'line-height'));

    const keyHeights = Array.from(
        { length: TALLEST_KEY - SHORTEST_NAMED_KEY + 1 },
        (_unused, index) => SHORTEST_NAMED_KEY + index
    );
    const starts = keyHeights.map((height) => {
        const fromFoot = Math.min(Math.max(Number(low), (height * Number(share)) / 100 - Number(drop)), Number(high));
        return 1 - (fromFoot + lineHeight) / height;
    });
    return Math.min(...starts);
};

/** The fill a held key takes from a track colour. */
const heldFill = (theme: Theme, color: string): string => {
    const { share, toward, min, max } = heldRecipe();
    const mixed = mixInOklab(hex(color), readThemeToken(theme, toward), share);
    const lightness = Math.min(
        Math.max(lightnessOf(mixed), Number(readThemeToken(theme, min))),
        Number(readThemeToken(theme, max))
    );
    return withLightnessAndChroma(mixed, lightness);
};

/** The weakest pairing of the held ink, which draws a held key's letter and bar, with the fill behind it. */
const worstHeldContrast = (theme: Theme): number => {
    const ink = readThemeToken(theme, '--color-virtual-key-held-ink');
    const colors = [...TRACK_COLORS, readThemeToken(theme, '--color-lit')];
    return Math.min(...colors.map((color) => contrastRatio(ink, heldFill(theme, color))));
};

describe.each(THEMES)('on-screen keyboard contrast in the %s theme', (theme) => {
    const ratio = (ink: string, ground: string): number =>
        contrastRatio(readThemeToken(theme, ink), readThemeToken(theme, ground));

    it('keeps the letter on a held key at 4.5:1 or better for any track colour', () => {
        expect(worstHeldContrast(theme)).toBeGreaterThanOrEqual(4.5);
    });

    it('keeps the bar on a held key at 3:1 or better against its fill for any track colour', () => {
        expect(worstHeldContrast(theme)).toBeGreaterThanOrEqual(3);
    });

    it.each([".virtual-keyboard-white[aria-pressed='true']::before", ".virtual-keyboard-black[aria-pressed='true']"])(
        'draws the bar along the foot of %s, under the top shade',
        (selector) => {
            expect(declarationOf(selector, 'box-shadow')).toBe(
                'inset 0 2px 1px rgb(0 0 0 / 0.4), inset 0 -4px var(--color-virtual-key-held-ink)'
            );
        }
    );

    it.each(['--color-virtual-key-near-top', '--color-virtual-key-near-bottom'])(
        'keeps the letter on a playable white key at 4.5:1 or better on %s',
        (ivory) => {
            expect(ratio('--color-virtual-key-ink', ivory)).toBeGreaterThanOrEqual(4.5);
        }
    );

    it('keeps the C name on an unreached white key at 4.5:1 or better where it sits', () => {
        expect(declarationOf('.virtual-keyboard-white', 'color')).toBe('var(--color-virtual-key-ink)');
        expect(declarationOf('.virtual-keyboard-white::before', 'background')).toBe(
            'linear-gradient(180deg, var(--color-virtual-key-far-top), var(--color-virtual-key-far-bottom))'
        );
        const ground = mix(
            readThemeToken(theme, '--color-virtual-key-far-bottom'),
            readThemeToken(theme, '--color-virtual-key-far-top'),
            highestNamePoint()
        );

        expect(contrastRatio(readThemeToken(theme, '--color-virtual-key-ink'), ground)).toBeGreaterThanOrEqual(4.5);
    });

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
