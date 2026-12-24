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

    it("rings a focused chosen pad's row name in the text colour of its fill", () => {
        expect(forced(".toaster-row-name[aria-pressed='true']:focus-visible").get('outline-color')).toBe(
            'HighlightText'
        );
    });
});
