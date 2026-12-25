import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { stylesheetRules } from '../../../styles/testing/mainStylesheetRules';
import { DawCompactSelect } from '../DawCompactSelect';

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

    it('draws the panel size 28px high with its own chevron, and only that size', () => {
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
            'pl-[9px]',
            'pr-6',
            'text-xs',
            'font-normal',
            'leading-[1.3]'
        );
        expect(screen.getByRole('combobox', { name: 'Small' })).not.toHaveClass('daw-select-chevron');
        expect(screen.getByRole('combobox', { name: 'Small' })).not.toHaveClass('leading-[1.3]');
    });

    it('draws the chevron from a theme token, and hands forced colours back to the system arrow', () => {
        const rules = stylesheetRules().filter((rule) => rule.selector === '.daw-select-chevron');
        const declared = (conditional: boolean): Map<string, string> =>
            new Map(
                rules
                    .filter((rule) => rule.conditional.length > 0 === conditional)
                    .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
            );

        expect(declared(false).get('appearance')).toBe('none');
        expect(declared(false).get('background-image')).toContain('var(--color-text-tertiary)');
        expect(declared(false).get('background-image')).not.toMatch(/#|rgb|url\(/u);
        expect(rules.flatMap((rule) => rule.conditional)).toEqual(['@media (forced-colors: active)']);
        expect(declared(true).get('appearance')).toBe('auto');
        expect(declared(true).get('background-image')).toBe('none');
    });

    it('draws the chevron as two halves of one triangle pointing down', () => {
        const declarations = stylesheetRules()
            .filter((rule) => rule.selector === '.daw-select-chevron' && rule.conditional.length === 0)
            .flatMap((rule) => rule.declarations);
        const declared = (name: string): string | undefined =>
            declarations.find(({ property }) => property === name)?.value.replaceAll(/\s+/gu, ' ');

        // The left half fills its top right, the right half its top left.
        expect(declared('background-image')).toBe(
            'linear-gradient(45deg, transparent 50%, var(--color-text-tertiary) 0), ' +
                'linear-gradient(-45deg, transparent 50%, var(--color-text-tertiary) 0)'
        );
        // Two 4px halves side by side, once each.
        expect(declared('background-position')).toBe('right 14px center, right 10px center');
        expect(declared('background-size')).toBe('4px 4px');
        expect(declared('background-repeat')).toBe('no-repeat');
    });

    it('draws the dialog size 28px high with 9px before its label', () => {
        render(
            <DawCompactSelect size="md" aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('h-7', 'pl-[9px]', 'rounded-sm', 'text-xs');
        expect(select).not.toHaveClass('h-6');
    });
});
