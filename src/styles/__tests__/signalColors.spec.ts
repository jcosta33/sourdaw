import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import {
    colorDistance,
    contrastRatio,
    mix,
    mixInOklab,
    readThemeToken,
    THEMES,
    type Theme,
} from '../testing/themeTokens';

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

const LIT_TINT_ALPHA = 0.15;

describe.each(THEMES)('%s signal colours', (theme) => {
    const token = (name: string): string => readThemeToken(theme, name);

    it.each(distinctPairs)('keeps %s and %s at least 8 apart in OKLab', (first, second) => {
        expect(colorDistance(token(first), token(second))).toBeGreaterThanOrEqual(8);
    });

    it.each(signals)('keeps %s at 4.5:1 or better on the default surface', (signal) => {
        expect(contrastRatio(token(signal), token('--surface-default'))).toBeGreaterThanOrEqual(4.5);
    });

    it('keeps primary-foreground at 4.5:1 or better on --color-primary', () => {
        expect(contrastRatio(token('--color-primary-foreground'), token('--color-primary'))).toBeGreaterThanOrEqual(
            4.5
        );
    });

    it.each([...surfaces, ...wells])('keeps lit text at 4.5:1 or better on %s', (surface) => {
        expect(contrastRatio(token('--color-lit'), token(surface))).toBeGreaterThanOrEqual(4.5);
    });

    it.each(surfaces)('keeps lit text at 4.5:1 or better on its own tint over %s', (surface) => {
        const tint = mix(token('--color-lit'), token(surface), LIT_TINT_ALPHA);
        expect(contrastRatio(token('--color-lit'), tint)).toBeGreaterThanOrEqual(4.5);
    });
});

/** `--pad-line` for one pad colour, mixed as the shipped `pad-tint` rule names it. */
function padLine(theme: Theme, pad: string): string {
    const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
    const rule =
        /@utility pad-tint \{\s*--pad-line:\s*color-mix\(in oklab, var\(--pad\) var\((--[\w-]+)\), var\((--[\w-]+)\)\);/u.exec(
            stylesheet
        );
    const [, shareToken, inkToken] = rule ?? [];
    if (shareToken === undefined || inkToken === undefined) {
        throw new Error('main.css has no readable --pad-line mix');
    }
    const share = /^(\d+)%$/u.exec(readThemeToken(theme, shareToken))?.[1];
    if (share === undefined) {
        throw new Error(`${shareToken} is not a percentage`);
    }
    return mixInOklab(pad, readThemeToken(theme, inkToken), Number(share) / 100);
}

// The well, and the faces a flat key and a raised surface show.
const padGrounds = ['--color-bg-well', '--color-key-bottom', '--color-key-hover-bottom', '--surface-raised'];

describe.each(THEMES)('%s pad colours', (theme) => {
    it.each(padGrounds)('keeps the line of every pad colour at 3:1 or better on %s', (ground) => {
        for (const pad of PAD_COLORS) {
            const ratio = contrastRatio(padLine(theme, pad), readThemeToken(theme, ground));
            expect(ratio, `${pad} on ${ground}`).toBeGreaterThanOrEqual(3);
        }
    });
});
