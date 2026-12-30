import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { parseStylesheet, type StylesheetRule } from '../../../styles/testing/mainStylesheetRules';
import { readStylesheet } from '../../../styles/testing/readStylesheet';
import { DawCompactSelect } from '../DawCompactSelect';

const WEIGHT_CLASS = /(?:^|\s)(?:font-(?:normal|medium|semibold|bold|\[\d)|\[font-weight:)/u;

const chevronUtilityBody = (): string => {
    const mainStylesheet = readStylesheet('src/styles/main.css');
    return /@utility daw-select-chevron \{([\s\S]*?)\n\}/u.exec(mainStylesheet)?.[1] ?? '';
};

// The stylesheet scanner reads no utility, so the utility's block is rewritten as the two rules it compiles to.
const chevronRules = (): readonly StylesheetRule[] => {
    const [base = '', forced = ''] = chevronUtilityBody().split('@media (forced-colors: active) {');
    return parseStylesheet(
        `.daw-select-chevron {${base}}
        @media (forced-colors: active) { .daw-select-chevron {${forced.replace(/\}\s*$/u, '')}} }`
    );
};

describe('DawCompactSelect', () => {
    it('should render options', () => {
        render(
            <DawCompactSelect tone="inset" aria-label="Shape">
                <option value="a">A</option>
                <option value="b">B</option>
            </DawCompactSelect>
        );
        expect(screen.getByRole('combobox', { name: 'Shape' })).toHaveClass('daw-recess');
    });

    it('keeps a disabled select value at secondary text colour, not opacity', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });
        expect(select).toHaveClass('disabled:text-text-secondary');
        expect(select.className).not.toMatch(/opacity-/u);
    });

    it('takes the system grey when disabled under forced colours', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByRole('combobox', { name: 'Shape' })).toHaveClass('forced-colors:disabled:text-[GrayText]');
    });

    it('draws the panel size 28px high with its own chevron and line height, weighted by its size alone', () => {
        render(
            <>
                <DawCompactSelect size="panel" aria-label="Panel">
                    <option value="a">A</option>
                </DawCompactSelect>
                <DawCompactSelect aria-label="Small">
                    <option value="a">A</option>
                </DawCompactSelect>
            </>
        );

        expect(screen.getByRole('combobox', { name: 'Panel' })).toHaveClass(
            'daw-select-chevron',
            'h-7',
            'px-[9px]',
            'pr-[24px]',
            '[--select-chevron-inset:10px]',
            'text-xs',
            'leading-[1.3]'
        );
        expect(screen.getByRole('combobox', { name: 'Panel' }).className).not.toMatch(WEIGHT_CLASS);
        expect(screen.getByRole('combobox', { name: 'Small' })).not.toHaveClass('leading-[1.3]');
        expect(screen.getByRole('combobox', { name: 'Small' }).className).not.toMatch(WEIGHT_CLASS);
    });

    it('draws the sidebar size 26px high with its arrow 7px in from the edge', () => {
        render(
            <DawCompactSelect size="sidebar" aria-label="Sidebar">
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByRole('combobox', { name: 'Sidebar' })).toHaveClass(
            'h-[26px]',
            'rounded-sm',
            'pl-[9px]',
            'pr-[23px]',
            'daw-select-chevron',
            '[--select-chevron-inset:7px]',
            'text-xs'
        );
    });

    it('draws the chevron from a theme token, and hands forced colours back to the system arrow', () => {
        const rules = chevronRules();
        const declared = (conditional: boolean): Map<string, string> =>
            new Map(
                rules
                    .filter((rule) => rule.conditional.length > 0 === conditional)
                    .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
            );

        expect(declared(false).get('appearance')).toBe('none');
        expect(declared(false).get('background-image')).toContain('var(--color-choice-idle)');
        expect(declared(false).get('background-image')).not.toMatch(/#|rgb|url\(/u);
        expect(chevronUtilityBody().match(/@[a-z-]+[^{;]*(?=\{)/gu)).toEqual(['@media (forced-colors: active) ']);
        expect(declared(true).get('appearance')).toBe('auto');
        expect(declared(true).get('background-image')).toBe('none');
    });

    it('draws the chevron as a thin line in two halves of one V pointing down', () => {
        const declarations = chevronRules()
            .filter((rule) => rule.conditional.length === 0)
            .flatMap((rule) => rule.declarations);
        const declared = (name: string): string | undefined =>
            declarations
                .find(({ property }) => property === name)
                ?.value.replaceAll(/\s+/gu, ' ')
                .replaceAll('( ', '(')
                .replaceAll(' )', ')');
        // Clear, the token, clear again: a band the icons' stroke wide, with nothing filled beside it.
        const band =
            'transparent calc(50% - 0.07px - var(--icon-stroke-width) / 2), ' +
            'var(--color-choice-idle) calc(50% + 0.43px - var(--icon-stroke-width) / 2), ' +
            'var(--color-choice-idle) calc(50% - 0.07px + var(--icon-stroke-width) / 2), ' +
            'transparent calc(50% + 0.43px + var(--icon-stroke-width) / 2)';

        // The first layer is the left arm, falling to the right; the second rises from the foot.
        expect(declared('background-image')).toBe(`linear-gradient(45deg, ${band}), linear-gradient(-45deg, ${band})`);
        // The first layer lies left of the second, and they meet edge to edge, 2px inside the 10px box.
        expect(declared('background-position')).toBe(
            'right calc(var(--select-chevron-inset, 10px) + 5px) center, ' +
                'right calc(var(--select-chevron-inset, 10px) + 2px) center'
        );
        expect(declared('background-size')).toBe('3px 4px');
        expect(declared('background-repeat')).toBe('no-repeat');
    });

    it('draws the dialog size 28px high with 9px before its label and the chevron lane after it', () => {
        render(
            <DawCompactSelect size="md" aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('h-7', 'px-[9px]', 'rounded-sm', 'text-xs');
        expect(select).not.toHaveClass('h-6');
        expect(select).toHaveClass('daw-select-chevron', 'pr-[24px]', '[--select-chevron-inset:10px]');
    });

    it('draws its own chevron in a 24px lane 10px from the edge on the default size', () => {
        render(
            <DawCompactSelect aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[24px]');
        expect(select).toHaveClass('[--select-chevron-inset:10px]');
    });

    it('draws the micro chevron in an 18px lane 6px from the edge', () => {
        render(
            <DawCompactSelect aria-label="Shape" size="micro">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[18px]');
        expect(select).toHaveClass('[--select-chevron-inset:6px]');
        expect(select).not.toHaveClass('pr-[24px]');
    });

    it('keeps the lane when a caller pads the select, on either size', () => {
        const { unmount } = render(
            <DawCompactSelect aria-label="Shape" className="px-4 pr-0">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('px-4');
        expect(select).toHaveClass('pr-[24px]');
        expect(select).not.toHaveClass('pr-0');
        unmount();

        render(
            <DawCompactSelect aria-label="Shape" size="micro" className="px-0.5 pr-2">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const micro = screen.getByRole('combobox', { name: 'Shape' });

        expect(micro).toHaveClass('px-0.5');
        expect(micro).toHaveClass('pr-[18px]');
        expect(micro).not.toHaveClass('pr-2');
    });
});
