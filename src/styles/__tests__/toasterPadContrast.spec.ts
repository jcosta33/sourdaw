import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import { surfaceBackdrops } from '../testing/surfaceBackdrops';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';
import {
    PAD_LIGHT_REST,
    PAD_TEXT_ROWS,
    padFaces,
    padRowGround,
    padSide,
    padTintColour,
    seenOnPad,
    type PadRow,
} from '../testing/toasterPadColours';

/** What lies under a kind of text, at rest and under a full hit. */
function grounds(theme: Theme, pad: string, rows: PadRow[]): string[] {
    return rows.flatMap((row) => [PAD_LIGHT_REST, 1].map((heat) => padRowGround(theme, pad, row, heat)));
}

/** How far a chosen pad's element is held in from each side, in pixels. */
function chosenElementInset(): number {
    const clip = stylesheetRules()
        .filter(
            (rule) =>
                rule.selector === ".toaster-pad[aria-pressed='true'] > .toaster-pad-element" &&
                rule.conditional.length === 0
        )
        .flatMap((rule) => rule.declarations)
        .find((declaration) => declaration.property === 'clip-path');
    return Number(/^inset\(0 (\d+)px\)$/u.exec(clip?.value ?? '')?.[1] ?? 0);
}

/**
 * The least the chosen edge stands from what is drawn beside it anywhere down the pad's side. Beside it is the face
 * at that height, or the one colour given, as long as the element is clipped off the 1px edge and the 1px inside
 * it. Otherwise a hit line at full light lies there.
 */
function drawnEdgeRatio(theme: Theme, pad: string, ring?: string): number {
    const edge = padTintColour(theme, pad, '--pad-edge');
    const clear = chosenElementInset() >= 2;
    const ratios = padSide(theme).map(({ face, reach }) => {
        const lit = seenOnPad(theme, pad, { face, reach, onLine: true, heat: 1 });
        return contrastRatio(edge, clear ? (ring ?? face) : lit);
    });
    return worst(ratios);
}

function worst(ratios: number[]): number {
    return Math.min(...ratios);
}

describe.each(THEMES)('%s Toaster pads', (theme) => {
    it.each(['--color-text-primary', '--color-text-secondary', '--color-text-tertiary'] as const)(
        'keeps %s at 4.5:1 or better on a pad of every colour, at rest and struck',
        (token) => {
            const text = readThemeToken(theme, token);
            for (const pad of PAD_COLORS) {
                const under = grounds(theme, pad, PAD_TEXT_ROWS[token]);
                const ratio = worst(under.map((ground) => contrastRatio(text, ground)));
                expect(ratio, pad).toBeGreaterThanOrEqual(4.5);
            }
        }
    );

    it("keeps a pad's coloured text at 4.5:1 or better, at rest and struck", () => {
        for (const pad of PAD_COLORS) {
            const text = padTintColour(theme, pad, '--pad-text');
            const under = grounds(theme, pad, PAD_TEXT_ROWS['pad-coloured']);
            const ratio = worst(under.map((ground) => contrastRatio(text, ground)));
            expect(ratio, pad).toBeGreaterThanOrEqual(4.5);
        }
    });

    it("keeps the chosen edge at 3:1 or better on both ends of every pad's face, no brighter than needed", () => {
        const ratios = PAD_COLORS.map((pad) => {
            const edge = padTintColour(theme, pad, '--pad-edge');
            return worst(padFaces(theme).map((face) => contrastRatio(edge, face)));
        });

        expect(worst(ratios)).toBeGreaterThanOrEqual(3);
        expect(worst(ratios)).toBeLessThan(3.1);
        for (const pad of PAD_COLORS) {
            expect(drawnEdgeRatio(theme, pad), pad).toBeGreaterThanOrEqual(3);
        }
    });

    it("keeps a focused pad's ring at 3:1 or better on the sheet round the pads", () => {
        const ring = readThemeToken(theme, '--color-ring');
        for (const sheet of surfaceBackdrops(theme, 'daw-floating-surface')) {
            expect(contrastRatio(ring, sheet), sheet).toBeGreaterThanOrEqual(3);
        }
    });

    it('keeps the chosen edge off the struck shadow with a ring of face it reads against at 3:1', () => {
        const struck = stylesheetRules()
            .filter(
                (rule) =>
                    rule.selector === ".toaster-pad[aria-pressed='true'][data-struck]" && rule.conditional.length === 0
            )
            .flatMap((rule) => rule.declarations)
            .find((declaration) => declaration.property === '--tw-shadow');

        // Inset layers paint first over last: the edge, then 1px of face showing past it, then the shadow.
        expect(struck?.value.replaceAll(/\s+/gu, ' ')).toBe(
            'inset 0 0 0 1px var(--pad-edge), inset 0 0 0 2px var(--pad-struck-ring), var(--pad-shadow-struck)'
        );
        const ring = readThemeToken(theme, '--pad-struck-ring');
        expect(padFaces(theme)).toContain(ring);
        for (const pad of PAD_COLORS) {
            expect(contrastRatio(padTintColour(theme, pad, '--pad-edge'), ring), pad).toBeGreaterThanOrEqual(3);
            expect(drawnEdgeRatio(theme, pad, ring), pad).toBeGreaterThanOrEqual(3);
        }
    });
});
