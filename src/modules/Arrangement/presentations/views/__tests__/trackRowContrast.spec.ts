import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { liftSignalColor, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { readThemeToken, THEMES, type Theme } from '../../../../../styles/testing/themeTokens';
import { TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';

const HUE_SWEEP = Array.from({ length: 72 }, (_, index) => `oklch(0.6 0.15 ${String(index * 5)})`);
const COLORS = [...TRACK_COLOR_PALETTE, ...TRACK_COLOR_PRESETS, ...HUE_SWEEP, '#ffffff', '#000000'];

// The row shares are plain `:root` properties: they name no utility, so they sit outside `@theme`.
const tokensStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
const SHARE_BLOCK: Record<Theme, RegExp> = {
    dark: /^:root\s*\{([^}]*)\}/mu,
    light: /^:root\.light\s*\{([^}]*)\}/mu,
};

const share = (theme: Theme, name: string): number => {
    const block = SHARE_BLOCK[theme].exec(tokensStylesheet)?.[1] ?? '';
    const percent = new RegExp(`${name}:\\s*([\\d.]+)%;`, 'u').exec(block)?.[1];
    if (percent === undefined) {
        throw new Error(`tokens.css gives ${name} no share in the ${theme} theme`);
    }
    return Number(percent) / 100;
};

const parse = (color: string): Rgba => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`cannot read ${color}`);
    }
    return parsed;
};

const token = (theme: Theme, name: string): Rgba => parse(readThemeToken(theme, name));

const luminance = ([red, green, blue]: Rgba): number => {
    const linear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
};

const contrast = (a: Rgba, b: Rgba): number => {
    const [darker = 0, lighter = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (lighter + 0.05) / (darker + 0.05);
};

/** Every ground a row puts its text and marks on: at rest, under the pointer and across the wash. */
const grounds = (theme: Theme, signal: Rgba): Rgba[] => {
    const rest = token(theme, '--color-surface-panel');
    return [
        rest,
        token(theme, '--color-surface-raised'),
        mixOklab(signal, share(theme, '--track-wash-weight'), rest),
        token(theme, '--color-surface-overlay'),
    ];
};

const worst = (theme: Theme, ink: (signal: Rgba) => Rgba): number =>
    Math.min(
        ...COLORS.flatMap((color) => {
            const signal = parse(liftSignalColor(color));
            return grounds(theme, signal).map((ground) => contrast(ink(signal), ground));
        })
    );

describe.each(THEMES)('track row contrast in the %s theme', (theme) => {
    it.each(['--color-text-primary', '--color-text-secondary', '--color-text-tertiary'])(
        'keeps %s at 4.5:1 or better on every row ground',
        (ink) => {
            expect(worst(theme, () => token(theme, ink))).toBeGreaterThanOrEqual(4.5);
        }
    );

    it.each(['--color-state-danger', '--color-state-warning', '--color-accent-cyan', '--color-accent-amber'])(
        'keeps the %s status mark at 3:1 or better on every row ground',
        (mark) => {
            expect(worst(theme, () => token(theme, mark))).toBeGreaterThanOrEqual(3);
        }
    );

    it('keeps the colour strip at 3:1 or better on every row ground', () => {
        const weight = share(theme, '--track-strip-weight');
        const strip = (signal: Rgba): Rgba => mixOklab(signal, weight, token(theme, '--color-text-primary'));

        expect(worst(theme, strip)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the focus ring at 3:1 or better on every row ground', () => {
        expect(worst(theme, () => token(theme, '--color-border-focus'))).toBeGreaterThanOrEqual(3);
    });
});
