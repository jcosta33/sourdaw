import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';
import {
    DECLARED_PAD_PAINT,
    PAD_LIGHT_REST,
    PAD_TEXT_ROWS,
    padFaces,
    padRowGround,
    padTintColour,
    seenOnPad,
    type PadRow,
} from '../testing/toasterPadColours';

const stylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8').replaceAll(/\s+/gu, ' ');

const WEAK_HIT = 0.3;

function line(theme: Theme, pad: string, heat: number): string {
    const [top, bottom] = padFaces(theme);
    return seenOnPad(theme, pad, { face: mix(top, bottom, 0.5), reach: 1, onLine: true, heat });
}

type Text = { colour: (theme: Theme, pad: string) => string; rows: PadRow[] };

function inked(token: '--color-text-primary' | '--color-text-secondary' | '--color-text-tertiary'): Text {
    return { colour: (theme) => readThemeToken(theme, token), rows: PAD_TEXT_ROWS[token] };
}

const TEXTS: [string, Text][] = [
    ['tertiary', inked('--color-text-tertiary')],
    ['secondary', inked('--color-text-secondary')],
    ['primary', inked('--color-text-primary')],
    [
        'pad-coloured',
        { colour: (theme, pad) => padTintColour(theme, pad, '--pad-text'), rows: PAD_TEXT_ROWS['pad-coloured'] },
    ],
];

const STATES: [string, number][] = [
    ['at rest', PAD_LIGHT_REST],
    ['under a full hit', 1],
];

function spread(hex: string): number {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return Math.max(...channels) - Math.min(...channels);
}

/** Rises with luminance, so two colours can be ordered by brightness. */
function brightness(hex: string): number {
    return contrastRatio(hex, '#000000');
}

describe.each(THEMES)('%s Toaster pad light', (theme) => {
    it('is mixed the way these cases repeat it', () => {
        for (const declaration of DECLARED_PAD_PAINT) {
            expect(stylesheet).toContain(declaration);
        }
    });

    describe.each(TEXTS)('%s text', (_name, { colour, rows }) => {
        it.each(STATES)('reads at 4.5:1 or better on a pad of every colour %s', (_state, heat) => {
            for (const pad of PAD_COLORS) {
                const text = colour(theme, pad);
                const ratios = rows.map((row) => contrastRatio(text, padRowGround(theme, pad, row, heat)));
                expect(Math.min(...ratios), pad).toBeGreaterThanOrEqual(4.5);
            }
        });
    });

    it("keeps a chosen pad's element inside its edge, and inside the ring of face while struck", () => {
        const clips = stylesheetRules()
            .filter((rule) => rule.conditional.length === 0 && rule.selector.includes('.toaster-pad'))
            .flatMap(({ selector, declarations }) =>
                declarations.filter(({ property }) => property === 'clip-path').map(({ value }) => [selector, value])
            );

        // The edge is 1px and the ring the next, both drawn under the element; no other pad is clipped.
        expect(clips).toEqual([
            [".toaster-pad[aria-pressed='true'] > .toaster-pad-element", 'inset(0 1px)'],
            [".toaster-pad[aria-pressed='true'][data-struck] > .toaster-pad-element", 'inset(0 2px)'],
        ]);
    });

    it('clips what a pad holds to its corners', () => {
        const pad = stylesheetRules().find((rule) => rule.selector === '.toaster-pad' && rule.conditional.length === 0);

        expect(pad?.declarations).toContainEqual({ property: 'overflow', value: 'hidden' });
    });

    it("shows every pad's colour in its resting lines", () => {
        const least = theme === 'dark' ? 15 : 20;
        for (const pad of PAD_COLORS) {
            expect(spread(line(theme, pad, PAD_LIGHT_REST)), pad).toBeGreaterThanOrEqual(least);
        }
    });

    it('sets even a weak hit clearly apart from rest', () => {
        for (const pad of PAD_COLORS) {
            const rest = line(theme, pad, PAD_LIGHT_REST);
            const weak = line(theme, pad, WEAK_HIT);
            const heading = Math.sign(brightness(weak) - brightness(rest));
            expect(heading, pad).toBe(theme === 'dark' ? 1 : -1);
            expect(contrastRatio(weak, rest), pad).toBeGreaterThanOrEqual(1.15);
        }
    });
});
