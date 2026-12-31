import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';
import { getHiddenTrackRowClass } from '../TrackHeader/HiddenTrackBadge';

const HOVER_QUERY = '@media (hover: hover)';

const rulesNaming = (part: string) => stylesheetRules().filter((rule) => rule.selector.includes(part));

describe('track rows in forced colours', () => {
    const FORCED = '@media (forced-colors: active)';
    const declaredBy = (selector: string): Record<string, string> => {
        const rules = stylesheetRules().filter(
            (rule) => rule.selector.replaceAll(/\s+/gu, ' ') === selector && rule.conditional.includes(FORCED)
        );
        expect(rules, selector).toHaveLength(1);
        return Object.fromEntries(rules[0]!.declarations.map(({ property, value }) => [property, value]));
    };

    const FOCUS_BOX = "[role='row']:focus-visible .track-row-ground::before";
    const alwaysDeclaredBy = (selector: string): Record<string, string> =>
        Object.fromEntries(
            stylesheetRules()
                .filter((rule) => rule.selector === selector && rule.conditional.length === 0)
                .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
        );

    it('marks a selected row, channel or folder, with a solid outline inside it', () => {
        expect(declaredBy('.track-row-ground[data-selected]')).toEqual({
            outline: '2px solid Highlight',
            'outline-offset': '-2px',
        });
    });

    it('stands a dashed box inside a row that holds the keyboard, and inside the selected outline', () => {
        expect({ ...alwaysDeclaredBy(FOCUS_BOX), ...declaredBy(FOCUS_BOX) }).toMatchObject({
            content: "''",
            position: 'absolute',
            inset: '0',
            'pointer-events': 'none',
            outline: '2px dashed CanvasText',
            'outline-offset': '-2px',
        });
        expect(declaredBy("[role='row']:focus-visible .track-row-ground[data-selected]::before")).toEqual({
            inset: '2px',
        });
    });

    it('draws the mark of a drop in the highlight colour', () => {
        expect(declaredBy("[role='row'][data-drop-target]")).toEqual({ 'border-top-color': 'Highlight' });
    });

    it('outlines only a row that holds the keyboard outside forced colours, 1px in the ring colour', () => {
        const outlined = stylesheetRules().filter(
            (rule) =>
                rule.selector.includes('.track-row-ground') &&
                !rule.conditional.includes(FORCED) &&
                rule.declarations.some(({ property }) => property.startsWith('outline'))
        );

        expect(outlined.map((rule) => [rule.selector, rule.conditional])).toEqual([[FOCUS_BOX, []]]);
        expect(alwaysDeclaredBy(FOCUS_BOX)).toEqual({
            content: "''",
            position: 'absolute',
            inset: '0',
            'z-index': '1',
            'pointer-events': 'none',
            outline: '1px solid var(--color-ring)',
            'outline-offset': '-1px',
        });
    });
});

describe('track row rules in main.css', () => {
    it('applies what hovering a row changes only where the pointer can hover, so a tap leaves nothing stuck', () => {
        const hovering = rulesNaming('.track-row-ground:hover');

        expect(hovering.length).toBeGreaterThan(0);
        for (const rule of hovering) {
            expect(rule.conditional).toContain(HOVER_QUERY);
        }
    });

    // A selector laid out over several lines reads the same as one on a single line.
    const flat = (selector: string): string =>
        selector.replaceAll(/\s+/gu, ' ').replaceAll(/\( | \)/gu, (at) => at.trim());

    it('keeps everything a hovered row draws or resizes off a list marked by touch, pressing or used', () => {
        const hovering = stylesheetRules().filter(
            (rule) =>
                rule.conditional.includes(HOVER_QUERY) &&
                rule.selector.includes('.track-row-') &&
                rule.selector.includes(':hover')
        );
        const resting = stylesheetRules().find((rule) => rule.selector === '.track-row-ground');
        const restingGround = resting?.declarations.filter(({ property }) => property === 'background');
        // The hover ground keeps its own selector, so the marked list puts the resting ground back over it.
        const putBack = ':where([data-touch-pointer]) .track-row-ground:hover';

        expect(restingGround).toHaveLength(1);
        expect(hovering.find((rule) => rule.selector === putBack)?.declarations).toEqual(restingGround);
        const others = hovering.filter(
            (rule) => rule.selector !== putBack && rule.selector !== '.track-row-ground:hover'
        );
        expect(others.length).toBeGreaterThan(0);
        for (const rule of others) {
            expect(flat(rule.selector)).toContain(':not(:where([data-touch-pointer] *))');
        }
    });

    it('draws what it draws without hover only on a list whose touch has ended', () => {
        const NO_HOVER_QUERY = '@media (hover: none)';
        const rules = stylesheetRules();
        const withoutHover = rules.filter(
            (rule) => rule.conditional.includes(NO_HOVER_QUERY) && rule.selector.includes('.track-row-')
        );

        expect(withoutHover.length).toBeGreaterThan(0);
        for (const rule of withoutHover) {
            const elsewhere = rule.conditional.filter((query) => query !== NO_HOVER_QUERY);
            const marked = rules.filter(
                (candidate) =>
                    candidate.conditional.join() === elsewhere.join() &&
                    flat(candidate.selector).includes(`:where([data-touch-pointer='used']) ${flat(rule.selector)}`)
            );
            expect(
                marked.flatMap((candidate) => candidate.declarations),
                rule.selector
            ).toEqual(expect.arrayContaining([...rule.declarations]));
        }

        // Either value of the mark draws nothing new: the one rule under it puts the resting ground back.
        const underEitherValue = rules.filter((rule) => flat(rule.selector).includes(':where([data-touch-pointer]) '));
        expect(underEitherValue.map((rule) => rule.selector)).toEqual([
            ':where([data-touch-pointer]) .track-row-ground:hover',
        ]);
    });

    it('holds the colour strip within the two lightness tokens, keeping hue and chroma', () => {
        const background = rulesNaming('.track-row-strip').flatMap((rule) =>
            rule.declarations.filter(({ property }) => property === 'background').map(({ value }) => value)
        );

        expect(background).toHaveLength(1);
        expect(background[0]?.replaceAll(/\s+/g, ' ')).toContain(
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
        expect(edges).toEqual([{ value: '1px', conditional: ['@media (forced-colors: active)'] }]);
    });

    it('draws nothing of a channel row’s keys, badges or rename field past its resize edge, at any width', () => {
        const room = stylesheetRules().flatMap((rule) =>
            rule.declarations
                .filter(({ property }) => property === '--track-key-room')
                .map(({ value }) => ({ selector: rule.selector, value }))
        );
        const caps = rulesNaming('.track-row-channel').filter((rule) =>
            rule.declarations.some(({ property }) => property === 'max-height')
        );
        const heights = rulesNaming('.track-row-channel').filter(
            (rule) =>
                !rule.selector.includes('::after') && rule.declarations.some(({ property }) => property === 'height')
        );

        expect(room).toEqual([
            { selector: '.track-row-ground', value: 'calc(var(--track-row-height) - 1px)' },
            { selector: '.track-row-channel', value: 'calc(var(--track-row-height) - 5px)' },
        ]);
        expect(caps).toHaveLength(1);
        expect(caps[0]?.conditional).toEqual([]);
        for (const part of [
            '[data-rest]',
            '[data-rest] > button',
            '[data-track-key]',
            '.track-row-name :is(button, input)',
        ]) {
            expect(caps[0]?.selector).toContain(part);
        }
        expect(caps[0]?.declarations).toEqual([{ property: 'max-height', value: 'var(--track-key-room)' }]);
        expect(heights).toEqual([]);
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
        const queries = Array.from(new Set(stylesheetRules().flatMap((rule) => rule.conditional))).filter((query) =>
            /@container track-(?:header|list) \(max-width/u.test(query)
        );

        // A folder row asks the list, which is the row's 9px of padding wider than a row's content.
        expect(queries).toEqual([
            '@container track-header (max-width: 196px)',
            '@container track-list (max-width: 205px)',
        ]);
    });

    it('presses every key over a 24px square centred on it, no taller than the row', () => {
        const declarations = stylesheetRules().flatMap((rule) => rule.declarations);
        const targetDeclarations = declarations.filter(({ property }) => property === '--track-key-target');
        const target = targetDeclarations.map(({ value }) => value);
        const layers = stylesheetRules().filter(
            (rule) => rule.selector.includes('.track-row-') && rule.selector.includes('::after')
        );
        const declared = Object.fromEntries(
            layers.flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
        );

        expect(target).toEqual(['24px']);
        expect(layers).toHaveLength(1);
        for (const part of ['[data-track-key]', '[data-rest] > button', '.track-row-name button', '[data-more]']) {
            expect(layers[0]?.selector).toContain(part);
        }
        expect(declared).toMatchObject({
            top: '50%',
            left: '50%',
            translate: '-50% -50%',
            width: 'var(--track-key-target)',
            height: 'min(var(--track-key-target), var(--track-key-room))',
        });
    });

    it('keeps the name’s line box inside a row too low for it', () => {
        const heights = rulesNaming('[data-track-name]').flatMap((rule) =>
            rule.declarations.filter(({ property }) => property === 'line-height').map(({ value }) => value)
        );

        // Its own odd line, or the room above the resize edge where that is less.
        expect(heights).toEqual(['min(25px, var(--track-key-room))']);
    });

    it('presses a folder row’s chevron and freeze badge over the square its More key takes', () => {
        const layer = stylesheetRules().find(
            (rule) => rule.selector.includes('.track-row-') && rule.selector.includes('::after')
        );

        expect(layer?.selector).toContain('.track-row-folder .track-row-chevron::after');
        expect(layer?.selector).toContain('.track-row-folder > [data-freeze-error]::after');
    });

    it('keeps those squares whole and apart in a narrow folder row', () => {
        const narrow = stylesheetRules().filter((rule) =>
            rule.conditional.includes('@container track-list (max-width: 205px)')
        );
        const declared = (selector: string): Record<string, string> =>
            Object.fromEntries(
                narrow
                    .filter((rule) => rule.selector.replaceAll(/\s+/gu, ' ') === selector)
                    .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
            );
        const clipped = narrow.find((rule) =>
            rule.declarations.some(({ property, value }) => property === 'overflow' && value === 'clip')
        );

        // The 20px chevron stands 2px in from the row's side, so its square starts at that side.
        expect(declared('.track-row-folder .track-row-chevron')).toEqual({
            'margin-left': 'calc(-10px - var(--track-indent-level, 0) * 7px)',
            'margin-right': '-5px',
        });
        // More's 20px key has a 24px square, which ends 4px inside the row, clear of the column's resize handle.
        expect(declared('.track-row-folder')).toMatchObject({ 'padding-right': '6px' });
        // The badge would cut its own square short, and stands 2px from More's.
        expect(clipped?.selector).toContain('[data-freeze-error]');
        expect(declared('.track-row-folder > [data-freeze-error]')).toEqual({ 'margin-right': '2px' });
    });

    it('ends a narrow row with no meter where a metered row’s keys end', () => {
        const withoutMeter = rulesNaming('.track-row-line:not(:has(> canvas))');

        expect(withoutMeter.map((rule) => rule.conditional)).toEqual([['@container track-header (max-width: 196px)']]);
        expect(withoutMeter[0]?.declarations.map(({ property, value }) => [property, value])).toEqual([
            ['margin-right', '-2px'],
        ]);
    });

    it('sets a narrow row’s keys 4px apart wherever they are drawn', () => {
        const margins = rulesNaming('.track-row-channel').flatMap((rule) =>
            rule.declarations
                .filter(({ property }) => property === 'margin-left' && !rule.selector.includes('canvas'))
                .map(({ value }) => value)
        );

        expect(margins.length).toBeGreaterThan(0);
        for (const margin of margins) {
            expect(['0', '0.25rem', 'calc(var(--track-unlit-shown, 0) * 0.25rem)']).toContain(margin);
        }
    });

    it('lets the name give way before the meter only in a column narrower than the narrowest', () => {
        const inColumn = stylesheetRules().filter((rule) =>
            rule.conditional.includes('@container track-column (width < 136px)')
        );
        const declared = inColumn.flatMap((rule) =>
            rule.declarations.map(({ property, value }) => `${property}: ${value}`)
        );

        expect(declared).toEqual(expect.arrayContaining(['--track-name-min: 0px', 'display: block']));
    });

    it('leaves a narrow row’s badge button its size, so no clip of its own rounds off its press area', () => {
        const clipsNameParts = rulesNaming('.track-row-channel').filter((rule) =>
            rule.selector.includes('.track-row-name >')
        );

        expect(clipsNameParts.map((rule) => rule.selector.replaceAll(/\s+/gu, ' '))).toContainEqual(
            expect.stringContaining(':not([data-track-name], input, button, [data-disabled-mark], :focus-visible)')
        );
        expect(
            rulesNaming('.track-row-name').flatMap((rule) =>
                rule.declarations.filter(({ property }) => property === 'overflow-clip-margin')
            )
        ).toEqual([]);
    });

    it('lowers a narrow row’s name floor beside the disabled mark, and keeps the floor’s override', () => {
        const besideMark = stylesheetRules()
            .filter((rule) => rule.selector.includes('.track-row-name:has(> [data-disabled-mark])'))
            .map((rule) => [rule.selector, rule.conditional, rule.declarations]);

        expect(besideMark).toEqual([
            [
                '.track-row-channel .track-row-name:has(> [data-disabled-mark]) > :is([data-track-name], input)',
                ['@container track-header (max-width: 196px)'],
                [{ property: 'min-width', value: 'var(--track-name-min, min(20px, calc(100% - 1rem)))' }],
            ],
        ]);
    });

    it('styles no channel row from inside its own size query, which an element cannot ask', () => {
        // With every bracketed part gone, what follows the last combinator of each selector is what it styles.
        const subjects = (selector: string): string[] => {
            let bare = selector;
            while (/\([^()]*\)/u.test(bare)) {
                bare = bare.replaceAll(/\([^()]*\)/gu, '');
            }
            return bare.split(',').map(
                (part) =>
                    part
                        .trim()
                        .split(/[\s>~+]+/u)
                        .at(-1) ?? ''
            );
        };
        const ownQuery = stylesheetRules()
            .filter((rule) => rule.conditional.some((query) => query.startsWith('@container track-header')))
            .filter((rule) => subjects(rule.selector).some((subject) => subject.includes('.track-row-channel')));

        expect(ownQuery.map((rule) => rule.selector).join(' | ')).toBe('');
    });

    it('draws the controls for keyboard focus anywhere in a row, whatever the pointer', () => {
        const focused = rulesNaming('.track-row-slot').filter((rule) => rule.selector.includes(':focus-visible'));

        expect(focused).toHaveLength(1);
        expect(focused[0]?.conditional).toEqual([]);
        expect(focused[0]?.selector).toContain('.track-row-ground:has(:focus-visible:not(input))');
        expect(focused[0]?.selector).toContain("[role='row']:focus-visible");
    });
});

describe('a hidden track row', () => {
    const hook = `.${getHiddenTrackRowClass(true)}`;
    const focused = `[role='row']:focus-visible ${hook}`;
    const declaredBy = (selector: string) =>
        stylesheetRules()
            .filter((rule) => rule.selector === selector && rule.conditional.length === 0)
            .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]));

    it('is dimmed whole at rest, at a strength written once', () => {
        expect(declaredBy(hook)).toEqual([
            ['--track-hidden-strength', '0.5'],
            ['opacity', 'var(--track-hidden-strength)'],
        ]);
        const strengths = stylesheetRules()
            .flatMap((rule) => rule.declarations)
            .filter(({ property }) => property === '--track-hidden-strength');
        expect(strengths).toHaveLength(1);
    });

    it('draws its sheet in full while it holds the keyboard, and dims all on it but the colour strip', () => {
        expect(declaredBy(focused)).toEqual([['opacity', '1']]);
        // A filter multiplies with a child's own opacity, where an opacity here would replace it.
        expect(declaredBy(`${focused} > :not(.track-row-strip)`)).toEqual([
            ['filter', 'opacity(var(--track-hidden-strength))'],
        ]);
    });
});
