import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';

const HOVER_QUERY = '@media (hover: hover)';

const rulesNaming = (part: string) => stylesheetRules().filter((rule) => rule.selector.includes(part));

describe('track row rules in main.css', () => {
    it('applies what hovering a row changes only where the pointer can hover, so a tap leaves nothing stuck', () => {
        const hovering = rulesNaming('.track-row-ground:hover');

        expect(hovering.length).toBeGreaterThan(0);
        for (const rule of hovering) {
            expect(rule.conditional).toContain(HOVER_QUERY);
        }
    });

    it('holds the colour strip within the two lightness tokens, keeping hue and chroma', () => {
        const background = rulesNaming('.track-row-strip').flatMap((rule) =>
            rule.declarations.filter(({ property }) => property === 'background').map(({ value }) => value)
        );

        expect(background).toHaveLength(1);
        expect(background[0]?.replace(/\s+/g, ' ')).toContain(
            'clamp(var(--track-strip-min-lightness), l, var(--track-strip-max-lightness)) c h'
        );
    });

    it('draws the controls for keyboard focus anywhere in a row, whatever the pointer', () => {
        const focused = rulesNaming('.track-row-slot').filter((rule) => rule.selector.includes(':focus-visible'));

        expect(focused).toHaveLength(1);
        expect(focused[0]?.conditional).toEqual([]);
        expect(focused[0]?.selector).toContain('.track-row-ground:has(:focus-visible:not(input))');
        expect(focused[0]?.selector).toContain("[role='row']:focus-visible");
    });
});
