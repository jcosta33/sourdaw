import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import { readColour, surfaceBackdrops } from '../testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';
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

/** A shadow token's layers, the first painted on top. */
function shadowLayers(theme: Theme, token: string): string[] {
    return readThemeToken(theme, token)
        .replaceAll(/\s+/gu, ' ')
        .split(/,(?![^()]*\))/u)
        .map((layer) => layer.trim());
}

/** The colour of the line a pad's shadow draws 1px under it. */
function underLine(theme: Theme, token: string): string {
    const lines = shadowLayers(theme, token).flatMap((layer) => /^0 [\d.]+px 0 (rgba?\(.+\))$/u.exec(layer)?.[1] ?? []);
    const line = lines.at(-1);
    if (line === undefined) {
        throw new Error(`${token} draws no line under the pad`);
    }
    return line;
}

const DARK_PAD_EDGE = 'inset 0 0 0 1px rgb(0 0 0 / 0.75)';
const DARK_PAD_LINE = '0 1px 0 rgb(255 238 214 / 0.1)';

describe('a dark Toaster pad against the sheet', () => {
    it('has a dark edge on all four sides and a light line under it at rest', () => {
        const rest = shadowLayers('dark', '--pad-shadow-rest');

        expect(rest).toEqual(['inset 0 1.5px 0.5px #020202', DARK_PAD_EDGE, DARK_PAD_LINE]);
        const edge = readColour('dark', 'rgb(0 0 0 / 0.75)');
        for (const face of padFaces('dark')) {
            const drawn = mix(edge.hex, face, edge.alpha);
            expect(contrastRatio(drawn, '#000000'), face).toBeLessThan(contrastRatio(face, '#000000'));
        }
        const line = readColour('dark', underLine('dark', '--pad-shadow-rest'));
        for (const sheet of surfaceBackdrops('dark', 'daw-floating-surface')) {
            const drawn = mix(line.hex, sheet, line.alpha);
            expect(contrastRatio(drawn, '#000000'), sheet).toBeGreaterThan(contrastRatio(sheet, '#000000'));
        }
    });

    it('keeps the same line under it while chosen or struck, and the same edge while struck', () => {
        expect(shadowLayers('dark', '--pad-shadow-chosen')).toEqual([DARK_PAD_LINE]);
        expect(shadowLayers('dark', '--pad-shadow-struck').slice(-2)).toEqual([DARK_PAD_EDGE, DARK_PAD_LINE]);
    });

    it('leaves a light pad at rest in the shared recess', () => {
        expect(readThemeToken('light', '--pad-shadow-rest')).toBe(readThemeToken('light', '--shadow-recess'));
    });

    it('draws a resting pad from its own token', () => {
        const pad = stylesheetRules().find((rule) => rule.selector === '.toaster-pad' && rule.conditional.length === 0);

        expect(pad?.declarations).toContainEqual({ property: '--tw-shadow', value: 'var(--pad-shadow-rest)' });
    });
});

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

    it("keeps a focused pad's ring at 3:1 or better on the light line under the pad above it", () => {
        const ring = readThemeToken(theme, '--color-ring');
        const line = readColour(theme, underLine(theme, '--pad-shadow-rest'));
        for (const sheet of surfaceBackdrops(theme, 'daw-floating-surface')) {
            expect(contrastRatio(ring, mix(line.hex, sheet, line.alpha)), sheet).toBeGreaterThanOrEqual(3);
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
