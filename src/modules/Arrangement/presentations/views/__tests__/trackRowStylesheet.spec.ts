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

    it('gives a narrow row’s keys side borders only in forced colours, where a key has them', () => {
        const widths = rulesNaming('.track-row-channel').flatMap((rule) =>
            rule.declarations.filter(({ property }) => property === 'border-inline-width').map(({ value }) => value)
        );
        const edges = stylesheetRules().flatMap((rule) =>
            rule.declarations
                .filter(({ property }) => property === '--track-key-edge')
                .map(({ value }) => ({ value, conditional: rule.conditional }))
        );

        expect(widths.length).toBeGreaterThan(0);
        for (const width of widths) {
            expect(width).toContain('var(--track-key-edge, 0px)');
        }
        expect(edges).toEqual([{ value: '1px', conditional: [expect.any(String), '@media (forced-colors: active)'] }]);
    });

    it('draws a narrow row’s latch keys 18px high, or less to leave their press area inside the row', () => {
        const heights = rulesNaming('.track-row-channel').flatMap((rule) =>
            rule.declarations
                .filter(({ property }) => property === 'height' && rule.selector.includes('[data-track-key]'))
                .map(({ value }) => ({ selector: rule.selector, value }))
        );

        expect(heights).toHaveLength(1);
        expect(heights[0]?.value).toBe('min(18px, calc(var(--track-row-height) - 3px))');
        expect(heights[0]?.selector).toContain('[data-rest] > button[data-active]');
    });

    it('clips a narrow row’s key that is not drawn, so its press area takes no click, and no drawn one', () => {
        const unlit = rulesNaming('.track-row-channel').filter((rule) =>
            rule.selector.includes("[data-track-key][data-lit='false']")
        );
        const overflows = unlit.map((rule) => rule.declarations.find(({ property }) => property === 'overflow')?.value);

        expect(overflows).toEqual(['var(--track-unlit-overflow, clip)', 'visible', 'visible']);
    });

    it('sets each drawn slot 4px from the one before, so wide-row keys are 24px apart', () => {
        const margins = rulesNaming('.track-row-slot').flatMap((rule) =>
            rule.declarations.filter(({ property }) => property === 'margin-left').map(({ value }) => value)
        );

        expect(margins.filter((value) => value !== '0')).toEqual(['0.25rem', '0.25rem', '0.25rem', '0.25rem']);
    });

    it('holds a row on one line until its content reaches 197px, folder rows by the same row width', () => {
        const queries = [...new Set(stylesheetRules().flatMap((rule) => rule.conditional))].filter((query) =>
            /@container track-(?:header|list) \(max-width/u.test(query)
        );

        // A folder row asks the list, which is the row's 9px of padding wider than a row's content.
        expect(queries).toEqual([
            '@container track-header (max-width: 196px)',
            '@container track-list (max-width: 205px)',
        ]);
    });

    it('draws the controls for keyboard focus anywhere in a row, whatever the pointer', () => {
        const focused = rulesNaming('.track-row-slot').filter((rule) => rule.selector.includes(':focus-visible'));

        expect(focused).toHaveLength(1);
        expect(focused[0]?.conditional).toEqual([]);
        expect(focused[0]?.selector).toContain('.track-row-ground:has(:focus-visible:not(input))');
        expect(focused[0]?.selector).toContain("[role='row']:focus-visible");
    });
});
