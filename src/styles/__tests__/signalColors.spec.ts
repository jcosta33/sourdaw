import { describe, expect, it } from 'vitest';

import { colorDistance, contrastRatio, mix, readThemeToken, THEMES } from '../testing/themeTokens';

const signals = ['record', 'clip', 'solo', 'mute', 'play', 'selection'].map((name) => `--color-state-${name}`);

// Brass is the fill of the primary action: distance keeps it apart from the signals, its own text is
// measured on it, and it owes no contrast to a surface.
const distinctColours = ['--color-primary', ...signals];

const distinctPairs: [string, string][] = [
    ...distinctColours.flatMap((first, index) =>
        distinctColours.slice(index + 1).map((second): [string, string] => [first, second])
    ),
    ['--color-state-solo', '--color-lit'],
    ['--color-state-mute', '--color-lit'],
];

const surfaces = ['deep', 'base', 'default', 'plate-top', 'raised', 'overlay', 'dialog'].map(
    (name) => `--surface-${name}`
);
const wells = ['tray', 'well', 'recess', 'panelInset'].map((name) => `--color-bg-${name}`);

/** The second stop of the brass gradient that primary-foreground also sits on. */
const BRASS_DEEP = '#b5833f';
const LIT_TINT_ALPHA = 0.15;

describe.each(THEMES)('%s signal colours', (theme) => {
    const token = (name: string): string => readThemeToken(theme, name);

    it.each(distinctPairs)('keeps %s and %s at least 8 apart in OKLab', (first, second) => {
        expect(colorDistance(token(first), token(second))).toBeGreaterThanOrEqual(8);
    });

    it.each(signals)('keeps %s at 4.5:1 or better on the default surface', (signal) => {
        expect(contrastRatio(token(signal), token('--surface-default'))).toBeGreaterThanOrEqual(4.5);
    });

    it.each([
        { name: '--color-primary', fill: token('--color-primary') },
        { name: BRASS_DEEP, fill: BRASS_DEEP },
    ])('keeps primary-foreground at 4.5:1 or better on $name', ({ fill }) => {
        expect(contrastRatio(token('--color-primary-foreground'), fill)).toBeGreaterThanOrEqual(4.5);
    });

    it.each([...surfaces, ...wells])('keeps lit text at 4.5:1 or better on %s', (surface) => {
        expect(contrastRatio(token('--color-lit'), token(surface))).toBeGreaterThanOrEqual(4.5);
    });

    it.each(surfaces)('keeps lit text at 4.5:1 or better on its own tint over %s', (surface) => {
        const tint = mix(token('--color-lit'), token(surface), LIT_TINT_ALPHA);
        expect(contrastRatio(token('--color-lit'), tint)).toBeGreaterThanOrEqual(4.5);
    });
});
