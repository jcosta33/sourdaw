import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

function forced(selector: string): Map<string, string> {
    const declarations = stylesheetRules()
        .filter((rule) => rule.selector === selector && rule.conditional.join(' ').includes('forced-colors'))
        .flatMap((rule) => rule.declarations);
    return new Map(declarations.map(({ property, value }) => [property, value]));
}

/** How close the pad's text comes to its outer edge: the name's and engine's right inset. */
const NEAREST_TEXT_PX = 6;

/** The first pixel length of a value, such as `4px solid Highlight`. */
function pixels(value: string | undefined): number {
    const found = /^(-?\d+)px/u.exec(value ?? '')?.[1];
    if (found === undefined) {
        throw new Error(`Expected a pixel length, received ${String(value)}`);
    }
    return Number(found);
}

describe('a Toaster pad under forced colours', () => {
    it('marks the chosen pad with a thicker edge, so it is told by shape as well as colour', () => {
        expect(forced('.toaster-pad').get('border')).toBe('1px solid ButtonBorder');
        expect(forced(".toaster-pad[aria-pressed='true']").get('border')).toBe('4px solid Highlight');
    });

    it('marks a struck pad with a dashed inner frame', () => {
        expect(forced('.toaster-pad[data-struck]::after').get('border')).toBe('2px dashed CanvasText');
    });

    it("draws a chosen struck pad's frame within its thick edge, clear of the text by 1px or more", () => {
        const chosenStruck = ".toaster-pad[aria-pressed='true'][data-struck]";
        const frame = new Map([...forced('.toaster-pad[data-struck]::after'), ...forced(`${chosenStruck}::after`)]);
        const edge = pixels(forced(".toaster-pad[aria-pressed='true']").get('border'));
        // An absolute box counts its inset from inside the border.
        const outer = edge + pixels(frame.get('inset'));
        const inner = outer + pixels(frame.get('border'));

        expect(inner).toBeLessThanOrEqual(NEAREST_TEXT_PX - 1);
        // Edge colour on both sides of the dashes, in the system colour paired with it.
        expect(outer).toBeGreaterThanOrEqual(1);
        expect(inner).toBeLessThan(edge);
        expect(frame.get('border')).toBe('2px dashed HighlightText');
        // Inside the border the frame is past the box's padding edge, where a clipping box would cut it off.
        expect(forced(chosenStruck).get('overflow')).toBe('visible');
    });
});
