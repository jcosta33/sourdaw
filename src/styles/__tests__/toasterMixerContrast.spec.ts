import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import { contrastRatio, mix, mixInOklab, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const CAP = '.toaster-fader-cap';
const MUTED_CAP = '.toaster-fader-cap[data-muted]';
// The cap is 20px high and its line 1.5px in the middle: the shades from a pixel above it to a pixel below.
const BESIDE_THE_LINE = [8.25, 9.2, 10, 10.8, 11.75];

/** A declaration of the rule outside any query, with its line breaks folded to single spaces. */
function declared(selector: string, property: string): string | undefined {
    const rule = stylesheetRules().find(
        (candidate) => candidate.selector === selector && candidate.conditional.length === 0
    );
    const value = rule?.declarations.find((declaration) => declaration.property === property)?.value;
    return value?.replaceAll(/\s+/gu, ' ').replaceAll('( ', '(').replaceAll(' )', ')');
}

/** One of the mixer's own colours in a theme, as `main.css` sets it. */
function mixerColour(theme: Theme, property: string): string {
    const override = theme === 'light' ? declared(':root.light .toaster-mixer', property) : undefined;
    const value = override ?? declared('.toaster-mixer', property);
    if (value === undefined) {
        throw new Error(`main.css sets no ${property} on the mixer`);
    }
    const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    return token === undefined ? value : readThemeToken(theme, token);
}

function padLine(theme: Theme, pad: string): string {
    const share = Number.parseInt(readThemeToken(theme, '--pad-line-share'), 10) / 100;
    return mixInOklab(pad, readThemeToken(theme, '--pad-line-ink'), share);
}

/** The cap's face at a distance from its top, between the gradient's stops. */
function capShade(theme: Theme, at: number): string {
    const stops: readonly (readonly [number, string])[] = [
        [0, mixerColour(theme, '--mixer-cap-top')],
        [9.2, mixerColour(theme, '--mixer-cap-upper')],
        [10.8, mixerColour(theme, '--mixer-cap-lower')],
        [20, mixerColour(theme, '--mixer-cap-foot')],
    ];
    const after = stops.findIndex(([position], index) => index > 0 && position >= at);
    const [lowerAt, lower] = stops[after - 1] ?? [0, ''];
    const [upperAt, upper] = stops[after] ?? [0, ''];
    return mix(upper, lower, (at - lowerAt) / (upperAt - lowerAt));
}

function weakest(theme: Theme, lines: readonly string[]): number {
    return Math.min(...lines.flatMap((line) => BESIDE_THE_LINE.map((at) => contrastRatio(line, capShade(theme, at)))));
}

describe('the Toaster mixer fader cap', () => {
    // The sums below stand for these declarations, so a changed rule fails here first.
    it('draws its line and face as these cases read them', () => {
        expect(declared(CAP, 'background')).toBe(
            'linear-gradient(180deg, transparent calc(50% - 0.75px), var(--mixer-cap-line) 0 calc(50% + 0.75px), ' +
                'transparent 0), linear-gradient(180deg, var(--mixer-cap-top), var(--mixer-cap-upper) 46%, ' +
                'var(--mixer-cap-lower) 54%, var(--mixer-cap-foot))'
        );
        expect(declared(CAP, '--mixer-cap-line')).toBe('var(--pad-line)');
        expect(declared(MUTED_CAP, '--mixer-cap-line')).toBe('var(--color-text-tertiary)');
    });
});

describe.each(THEMES)('%s Toaster mixer contrast', (theme) => {
    it('keeps the line of every pad colour at 3:1 or better on the cap', () => {
        const lines = PAD_COLORS.map((pad) => padLine(theme, pad));

        expect(weakest(theme, lines)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the grey line of a muted pad at 3:1 or better on the cap', () => {
        expect(weakest(theme, [readThemeToken(theme, '--color-text-tertiary')])).toBeGreaterThanOrEqual(3);
    });

    it('keeps every strip name at 4.5:1 or better on the well, chosen or not', () => {
        const floor = readThemeToken(theme, '--color-recess-floor');
        const share = Number.parseInt(readThemeToken(theme, '--pad-text-share'), 10) / 100;
        const chosen = PAD_COLORS.map((pad) =>
            mixInOklab(padLine(theme, pad), readThemeToken(theme, '--pad-line-ink'), share)
        );
        const names = [...chosen, readThemeToken(theme, '--color-text-tertiary')];

        expect(Math.min(...names.map((name) => contrastRatio(name, floor)))).toBeGreaterThanOrEqual(4.5);
    });
});
