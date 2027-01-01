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

    it('thickens the ring of a focused fader and drops the line inside it', () => {
        const ring = forced('.toaster-fader:focus-visible::after');

        // What the forced rule does not set stands as outside it: its content, place and pointer-events.
        expect([...ring]).toEqual([
            ['border', '2px solid CanvasText'],
            ['box-shadow', 'none'],
        ]);
        // No outline as well, which the cap would cover.
        expect([...forced('.toaster-fader:focus-visible')]).toEqual([]);
    });

    it('fills the chosen name and underlines it, so colour is not the only mark', () => {
        const chosen = forced(".toaster-strip-name[aria-pressed='true']");

        expect(chosen.get('background')).toBe('Highlight');
        expect(chosen.get('color')).toBe('HighlightText');
        expect(chosen.get('text-decoration')).toBe('underline 2px');
    });

    // A ring is seen against what lies directly beside it, so it takes that ground's own text colour. Off the
    // fill's edge, with a gap, that ground is the page; on the edge it would be the fill and the page both.
    it('rings a focused chosen name outside its fill, with page colour between them', () => {
        const fill = forced(".toaster-strip-name[aria-pressed='true']").get('background');
        const ring = forced(".toaster-strip-name[aria-pressed='true']:focus-visible");
        const [, width, colour] = /^(\d+)px solid (\w+)$/u.exec(ring.get('outline') ?? '') ?? [];
        const offset = Number.parseInt(ring.get('outline-offset') ?? '', 10);
        const beside = offset >= 1 ? ['Canvas'] : [fill, 'Canvas'];

        expect(beside.map((ground) => (ground === 'Canvas' ? 'CanvasText' : 'HighlightText'))).toEqual([colour]);
        expect([width, offset]).toEqual(['2', 1]);
    });

    // The mixer scrolls, so it clips: it needs room for the ring under every name and beside the end ones. Room
    // at the scroller's sides would only be scrolled out of sight, so the end names are narrower instead.
    it("leaves the ring room inside the mixer's scroller, moving nothing above it", () => {
        const mixer = forced('.toaster-mixer');
        const ring = forced(".toaster-strip-name[aria-pressed='true']:focus-visible");
        const reach =
            Number.parseInt(ring.get('outline') ?? '', 10) + Number.parseInt(ring.get('outline-offset') ?? '', 10);

        expect(reach).toBe(3);
        expect(mixer.get('padding-bottom')).toBe(`${reach}px`);
        expect(mixer.get('height')).toBe(`calc(100% + ${reach}px)`);
        expect(mixer.get('margin-bottom')).toBe(`-${reach}px`);
        expect(mixer.has('padding')).toBe(false);
        for (const end of ['first', 'last']) {
            const name = forced(`.toaster-strip:${end}-child .toaster-strip-name`);
            expect(name.get('width'), end).toBe(`calc(100% - ${2 * reach}px)`);
        }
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
