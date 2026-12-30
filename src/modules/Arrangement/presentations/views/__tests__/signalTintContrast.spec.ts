import { describe, expect, it } from 'vitest';

import {
    SIGNAL_SECTION_INK_CLASS,
    SIGNAL_SECTION_TINT_CLASS,
    SIGNAL_SHEER_BASE_CLASS,
    SIGNAL_TINT_CLASS,
} from '#/components/daw/signalTintStyle';
import { readStylesheet } from '#/styles/testing/readStylesheet';
import { readThemeToken } from '#/styles/testing/themeTokens';
import { MARKER_COLOR_PRESET_VALUES } from '#/utils/markerColorPalette';
import { liftSignalColor, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import { LAYER_COLORS } from '../../../stores/adjustmentLayer';

/** How much of the signal a class mixes into another colour, written as it appears in the class. */
const signalWeight = (classes: string, other: string): number => {
    const percent = classes
        .split('var(--signal)_')
        .slice(1)
        .map((rest) => rest.split(`%,${other})`))
        .find((parts) => parts.length > 1)?.[0];
    if (!percent) {
        throw new Error(`no signal mix into ${other} in ${classes}`);
    }
    return Number(percent) / 100;
};

const SECTION_GROUND = 'var(--signal-tint-base,var(--color-timeline-section-base))';

const TINT_WEIGHT = signalWeight(SIGNAL_TINT_CLASS, 'var(--color-bg-recess)');
const TEXT_WEIGHT = signalWeight(SIGNAL_TINT_CLASS, 'var(--color-text-primary)');
const SECTION_TINT_WEIGHT = signalWeight(SIGNAL_SECTION_TINT_CLASS, SECTION_GROUND);
const SECTION_INK_WEIGHT = signalWeight(SIGNAL_SECTION_INK_CLASS, 'var(--color-timeline-section-ink)');
const SHEER_BASE_PATTERN =
    /^\[--signal-tint-base:color-mix\(in_oklab,var\(--color-timeline-section-base\)_(\d+)%,transparent\)\]$/;
const SHEER_BASE_SHARE = Number(SHEER_BASE_PATTERN.exec(SIGNAL_SHEER_BASE_CLASS)?.[1]) / 100;
const AA_TEXT = 4.5;

const tokensCss = readStylesheet('src/styles/tokens.css');
const lightStart = tokensCss.indexOf(':root.light');

/** The last declaration wins, so the light block is read over the dark one. */
const readToken = (name: string, theme: 'dark' | 'light'): Rgba => {
    const source = theme === 'dark' ? tokensCss.slice(0, lightStart) : tokensCss;
    const declarations = [...source.matchAll(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6});`, 'g'))];
    const color = parseCssColor(declarations.at(-1)?.[1] ?? '');
    if (!color) {
        throw new Error(`token ${name} has no hex value in tokens.css`);
    }
    return color;
};

/** `top` at `alpha` over an opaque `under`, as the browser composites a tint. */
const composite = (top: Rgba, alpha: number, under: Rgba): Rgba => [
    top[0] * alpha + under[0] * (1 - alpha),
    top[1] * alpha + under[1] * (1 - alpha),
    top[2] * alpha + under[2] * (1 - alpha),
    1,
];

const luminance = ([red, green, blue]: Rgba): number => {
    const linear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
};

const contrast = (a: Rgba, b: Rgba): number => {
    const [darker = 0, lighter = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (lighter + 0.05) / (darker + 0.05);
};

// The scratch pad and chord lane colours are private to their module, so the hue circle at their
// lightness and chroma stands for them.
const HUE_SWEEP = Array.from({ length: 72 }, (_, index) => `oklch(0.38 0.08 ${String(index * 5)})`);

const COLORS = [
    ...TRACK_COLOR_PALETTE,
    ...SECTION_COLORS,
    ...LAYER_COLORS,
    ...MARKER_COLOR_PRESET_VALUES,
    ...HUE_SWEEP,
    '#ffffff',
    '#000000',
    '#ffff00',
    '#0000ff',
];

/** The colour stops of a `bg-[linear-gradient(angle,...)]` class, split at the commas between them. */
const gradientStops = (classes: string): string[] => {
    const start = 'bg-[linear-gradient(';
    const from = classes.indexOf(start) + start.length;
    const body = classes.slice(from, classes.indexOf(')]', from));
    const parts: string[] = [];
    let depth = 0;
    let part = '';
    for (const character of body) {
        if (character === ',' && depth === 0) {
            parts.push(part);
            part = '';
            continue;
        }
        if (character === '(') {
            depth += 1;
        }
        if (character === ')') {
            depth -= 1;
        }
        part += character;
    }
    parts.push(part);
    return parts.slice(1);
};

describe('the see-through tint', () => {
    it('lets what lies beneath show at every gradient stop', () => {
        const stops = gradientStops(SIGNAL_SECTION_TINT_CLASS);

        expect(stops).toHaveLength(2);
        for (const stop of stops) {
            expect(stop).toContain(SECTION_GROUND);
            expect(stop).not.toMatch(/--(color-)?(bg|surface)/);
        }
        expect(SIGNAL_SHEER_BASE_CLASS).toMatch(SHEER_BASE_PATTERN);
        expect(SHEER_BASE_SHARE).toBeLessThan(1);
    });
});

describe.each(['dark', 'light'] as const)('text on a signal tint in the %s theme', (theme) => {
    const recess = readToken('--color-bg-recess', theme);
    const primary = readToken('--color-text-primary', theme);
    const secondary = readToken('--color-text-secondary', theme);

    it.each(COLORS)('reads at AA on the top of the tint for %s', (color) => {
        const signal = parseCssColor(liftSignalColor(color))!;
        const tintTop = mixOklab(signal, TINT_WEIGHT, recess);
        const signalText = mixOklab(signal, TEXT_WEIGHT, primary);

        expect(contrast(signalText, tintTop)).toBeGreaterThanOrEqual(AA_TEXT);
        // Scratch pad beat counts sit on the same tint.
        expect(contrast(secondary, tintTop)).toBeGreaterThanOrEqual(AA_TEXT);
    });
});

describe.each(['dark', 'light'] as const)('a name on a section tint in the %s theme', (theme) => {
    const token = (name: string): Rgba => parseCssColor(readThemeToken(theme, name))!;
    const base = token('--color-timeline-section-base');
    const sectionInk = token('--color-timeline-section-ink');
    const slot = token('--color-timeline-header-slot');

    it.each(COLORS)('reads at AA on an opaque and on a see-through band for %s', (color) => {
        const signal = parseCssColor(liftSignalColor(color))!;
        const ink = mixOklab(signal, SECTION_INK_WEIGHT, sectionInk);
        const opaqueTop = mixOklab(signal, SECTION_TINT_WEIGHT, base);
        const sheerAlpha = SECTION_TINT_WEIGHT + (1 - SECTION_TINT_WEIGHT) * SHEER_BASE_SHARE;
        const sheerTop = composite(mixOklab(signal, SECTION_TINT_WEIGHT / sheerAlpha, base), sheerAlpha, slot);

        expect(contrast(ink, opaqueTop)).toBeGreaterThanOrEqual(AA_TEXT);
        expect(contrast(ink, sheerTop)).toBeGreaterThanOrEqual(AA_TEXT);
    });
});
