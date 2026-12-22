import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MARKER_COLOR_PRESET_VALUES } from '#/utils/markerColorPalette';
import { liftSignalColor, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';
import { SIGNAL_TEXT_CLASS, SIGNAL_TINT_CLASS } from '#/utils/UI/signalTintStyle';

import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';

/** How much of the signal a class mixes into the token. */
const signalWeight = (classes: string, token: string): number => {
    const percent = new RegExp(`var\\(--signal\\)_(\\d+)%,var\\(${token}\\)`).exec(classes)?.[1];
    if (!percent) {
        throw new Error(`no signal mix into ${token} in ${classes}`);
    }
    return Number(percent) / 100;
};

const TINT_WEIGHT = signalWeight(SIGNAL_TINT_CLASS, '--color-bg-recess');
const TEXT_WEIGHT = signalWeight(SIGNAL_TEXT_CLASS, '--color-text-primary');
const AA_TEXT = 4.5;

const tokensCss = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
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
    ...MARKER_COLOR_PRESET_VALUES,
    ...HUE_SWEEP,
    '#ffffff',
    '#000000',
    '#ffff00',
    '#0000ff',
];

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
