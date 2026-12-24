import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

function forced(selector: string): Map<string, string> {
    const declarations = stylesheetRules()
        .filter((rule) => rule.selector === selector && rule.conditional.join(' ').includes('forced-colors'))
        .flatMap((rule) => rule.declarations);
    return new Map(declarations.map(({ property, value }) => [property, value]));
}

describe('a Toaster pattern step under forced colours', () => {
    it('fills a step that is on and only outlines one that is off', () => {
        expect(forced('.toaster-step').get('forced-color-adjust')).toBe('none');
        expect(forced(".toaster-step[aria-checked='true']").get('background')).toBe('CanvasText');
        expect(forced(".toaster-step[aria-checked='false']").get('background')).toBe('Canvas');
        expect(forced(".toaster-step[aria-checked='false']").get('outline')).toBe('1px solid ButtonText');
    });

    it('draws the marks in the ground colour, on the fill', () => {
        expect(forced(".toaster-step[aria-checked='true']").get('color')).toBe('Canvas');
    });

    it('gives the playing column a thicker edge, on steps that are on and off', () => {
        expect(forced('.toaster-step[data-current]::after').get('border')).toBe('2px solid Highlight');
    });

    it("fills the chosen pad's row name", () => {
        expect(forced(".toaster-row-name[aria-pressed='true']").get('background')).toBe('Highlight');
    });

    // A ring is seen against what lies directly beside it, so it takes that ground's own text colour. The well
    // gives no room outside the name, and on the fill's edge the page lies beside it, so it stands in from
    // the edge by its own width, with the fill on both sides.
    it("rings a focused chosen pad's row name inside its fill", () => {
        const fill = forced(".toaster-row-name[aria-pressed='true']").get('background');
        const ring = forced(".toaster-row-name[aria-pressed='true']:focus-visible");
        const [, width, colour] = /^(\d+)px solid (\w+)$/u.exec(ring.get('outline') ?? '') ?? [];
        const offset = Number.parseInt(ring.get('outline-offset') ?? '', 10);
        const beside = offset <= -(Number(width) + 1) ? [fill] : [fill, 'Canvas'];

        expect(beside.map((ground) => (ground === 'Canvas' ? 'CanvasText' : 'HighlightText'))).toEqual([colour]);
        expect([width, offset]).toEqual(['2', -4]);
    });
});
