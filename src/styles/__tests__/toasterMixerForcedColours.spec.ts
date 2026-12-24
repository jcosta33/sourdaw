import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

function forced(selector: string): Map<string, string> {
    const declarations = stylesheetRules()
        .filter(
            (rule) =>
                rule.selector.split(/,\s*/u).includes(selector) && rule.conditional.join(' ').includes('forced-colors')
        )
        .flatMap((rule) => rule.declarations);
    return new Map(declarations.map(({ property, value }) => [property, value]));
}

describe('the Toaster mixer under forced colours', () => {
    it('draws the slot as an edged box', () => {
        expect(forced('.toaster-fader').get('forced-color-adjust')).toBe('none');
        expect(forced('.toaster-fader::before').get('border')).toBe('1px solid ButtonText');
        expect(forced('.toaster-fader::before').get('background')).toBe('Canvas');
    });

    it('draws the cap as a solid block with its line cut through it', () => {
        expect(forced('.toaster-fader-cap').get('forced-color-adjust')).toBe('none');
        expect(forced('.toaster-fader-cap').get('background')).toBe('CanvasText');
        expect(forced('.toaster-fader-cap::after').get('background')).toBe('Canvas');
        expect(forced('.toaster-fader-cap::after').get('inset')).toBe('9px 0');
    });

    it('thickens the edge of a focused fader', () => {
        expect(forced('.toaster-fader:focus-visible').get('outline')).toBe('2px solid CanvasText');
        // Inside its box: the strips' scroller clips an outline drawn above the fader.
        expect(forced('.toaster-fader:focus-visible').get('outline-offset')).toBe('-2px');
    });

    it('fills the chosen name and underlines it, so colour is not the only mark', () => {
        const chosen = forced(".toaster-strip-name[aria-pressed='true']");

        expect(chosen.get('background')).toBe('Highlight');
        expect(chosen.get('color')).toBe('HighlightText');
        expect(chosen.get('text-decoration')).toBe('underline 2px');
    });

    it('rings a focused chosen name in the text colour of its fill', () => {
        expect(forced(".toaster-strip-name[aria-pressed='true']:focus-visible").get('outline-color')).toBe(
            'HighlightText'
        );
    });

    // A key held down takes the thicker foot before it latches, and a click that lands there must still count.
    it('keeps the click area of a mute or solo key held down', () => {
        expect(forced('.toaster-strip-key:active::after').get('bottom')).toBe('-6px');
    });
});

describe('the Toaster mixer', () => {
    it('declares no transition or animation in any state', () => {
        const rules = stylesheetRules().filter(({ selector }) => /\.toaster-(?:mixer|strip|fader)/u.test(selector));
        const moving = rules.flatMap(({ selector, declarations }) =>
            declarations
                .filter(({ property }) => /^(?:transition|animation)/u.test(property))
                .map(({ property }) => `${selector} ${property}`)
        );

        expect(rules.length).toBeGreaterThan(0);
        expect(moving).toEqual([]);
    });
});
