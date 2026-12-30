import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { act, render, screen } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, it, expect } from 'vitest';

import { parseStylesheet } from '#/styles/testing/mainStylesheetRules';
import { readStylesheet } from '#/styles/testing/readStylesheet';

import { DawCompactCheckbox } from '../DawCompactCheckbox';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

/** The compiled `@layer components` block, where the box is drawn, with `@apply` already written out. */
function componentsLayer(css: string): string {
    const start = css.indexOf('@layer components {');
    let depth = 0;
    for (let index = css.indexOf('{', start); start !== -1 && index < css.length; index += 1) {
        if (css[index] === '{') {
            depth += 1;
        } else if (css[index] === '}') {
            depth -= 1;
            if (depth === 0) {
                return css.slice(start, index + 1);
            }
        }
    }
    throw new Error('Tailwind emitted no components layer');
}

const rules = parseStylesheet(componentsLayer(compiler.build([]))).filter(({ selector }) =>
    selector.includes('.daw-choice-box')
);

const FORCED_COLOURS = '@media (forced-colors: active)';
const LINE = 'inset 0 0 0 1px var(--color-choice-edge)';

function specificity(selector: string): number {
    return selector.replaceAll(':not', '').match(/\.|\[|:(?!:)/gu)?.length ?? 0;
}

/** What the shipped rules give the element, or its `::after`, in the state it is in now. */
function styleOf(element: Element, pseudo: '' | '::after', condition = ''): Record<string, string> {
    const applying = rules.flatMap(({ selector, declarations, conditional }) => {
        if (conditional.some((query) => query !== condition)) {
            return [];
        }
        const parts = selector.split(',').map((part) => part.trim());
        const matching = parts
            .filter((part) => part.endsWith('::after') === (pseudo === '::after'))
            .filter((part) => element.matches(part.replace('::after', '')));
        return matching.length === 0 ? [] : [{ declarations, weight: Math.max(...matching.map(specificity)) }];
    });
    return Object.fromEntries(
        applying
            .toSorted((first, second) => first.weight - second.weight)
            .flatMap(({ declarations }) => declarations)
            .map(({ property, value }) => [property, value.replaceAll(/\s+/gu, ' ')])
    );
}

describe('DawCompactCheckbox', () => {
    it('should render checkbox with default type', () => {
        render(<DawCompactCheckbox defaultChecked aria-label="Mute" />);
        expect(screen.getByRole('checkbox', { name: 'Mute' })).toHaveAttribute('type', 'checkbox');
    });

    it.each(['checkbox', 'radio'] as const)('draws an empty %s as a 14px recess with a line round it', (type) => {
        render(<DawCompactCheckbox type={type} aria-label="Range" />);
        const box = screen.getByRole(type, { name: 'Range' });

        expect(box).toHaveClass('daw-choice-box');
        expect(styleOf(box, '')).toMatchObject({
            appearance: 'none',
            width: '14px',
            height: '14px',
            'background-color': 'var(--color-recess-floor)',
            '--tw-shadow': 'var(--shadow-recess)',
            '--tw-inset-ring-shadow': LINE,
        });
        // The line and the recess go through Tailwind's composition, so a ring utility adds to them.
        expect(styleOf(box, '')['box-shadow']).toContain('var(--tw-ring-shadow, 0 0 #0000), var(--tw-shadow)');
        expect(styleOf(box, '').opacity).toBeUndefined();
        expect(styleOf(box, '::after')).toEqual({});
    });

    it('marks a checked box with a tick in the chosen colour, keeping the line', () => {
        render(<DawCompactCheckbox defaultChecked aria-label="Mute" />);
        const box = screen.getByRole('checkbox', { name: 'Mute' });

        const mark = styleOf(box, '::after');
        expect(mark['background-color']).toBe('var(--color-choice)');
        expect(mark.mask).toContain('M3.5 7.5 6 10 10.5 5.5');
        expect(mark.mask).not.toMatch(/#|%23|rgb|black|white/u);
        expect(styleOf(box, '')['--tw-inset-ring-shadow']).toBe(LINE);
    });

    it('marks a chosen radio with a 6px dot in the chosen colour', () => {
        render(<DawCompactCheckbox type="radio" defaultChecked aria-label="Loop" />);
        const radio = screen.getByRole('radio', { name: 'Loop' });

        expect(styleOf(radio, '')['border-radius']).toBe('50%');
        expect(styleOf(radio, '::after')).toMatchObject({
            'background-color': 'var(--color-choice)',
            inset: '4px',
            'border-radius': '50%',
        });
        expect(styleOf(radio, '::after').mask).toBeUndefined();
    });

    it.each([false, true])('marks a mixed box with an 8 by 2 bar (checked: %s)', (checked) => {
        render(<DawCompactCheckbox defaultChecked={checked} aria-label="All" />);
        const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'All' });
        box.indeterminate = true;

        expect(styleOf(box, '::after')).toMatchObject({
            'background-color': 'var(--color-choice)',
            inset: '6px 3px',
            mask: 'none',
        });
    });

    it('draws no mark in a radio group that has nothing chosen', () => {
        render(<DawCompactCheckbox type="radio" name="range" aria-label="Loop" />);
        const radio = screen.getByRole('radio', { name: 'Loop' });

        expect(radio.matches(':indeterminate')).toBe(true);
        expect(styleOf(radio, '::after')).toEqual({});
    });

    it.each([false, true])(
        'lays a disabled box flat, with a fainter line and a quiet mark (checked: %s)',
        (checked) => {
            render(
                <>
                    <DawCompactCheckbox defaultChecked={checked} aria-label="Solo" />
                    <DawCompactCheckbox disabled defaultChecked={checked} aria-label="Mute" />
                </>
            );
            const enabled = screen.getByRole('checkbox', { name: 'Solo' });
            const box = screen.getByRole('checkbox', { name: 'Mute' });

            expect(styleOf(box, '')).toMatchObject({ 'background-color': 'transparent', '--tw-shadow': '0 0 #0000' });
            // Tailwind writes a one-theme fallback first, then the themed mix a current browser uses, nested.
            const line = styleOf(box, '')['--tw-inset-ring-shadow'];
            expect(line).toMatch(/^inset 0 0 0 1px color-mix\(in srgb, #[\da-f]{6} 50%, transparent\)$/u);
            expect(line).not.toBe(styleOf(enabled, '')['--tw-inset-ring-shadow']);
            expect(compiler.build([])).toContain(
                '--tw-inset-ring-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-choice-idle) 50%, transparent);'
            );
            expect(styleOf(box, '').opacity).toBeUndefined();
            expect(styleOf(box, '::after')['background-color']).toBe(checked ? 'var(--color-choice-idle)' : undefined);
        }
    );

    it.each(['checkbox', 'radio'] as const)('takes a pointer cursor over a %s only while it can be used', (type) => {
        render(
            <>
                <DawCompactCheckbox type={type} aria-label="Solo" />
                <DawCompactCheckbox type={type} disabled aria-label="Mute" />
            </>
        );

        expect(styleOf(screen.getByRole(type, { name: 'Solo' }), '').cursor).toBe('pointer');
        expect(styleOf(screen.getByRole(type, { name: 'Mute' }), '').cursor).toBe('default');
    });

    it('rings a box that has keyboard focus, clear of its line', () => {
        render(<DawCompactCheckbox aria-label="Mute" />);
        const box = screen.getByRole('checkbox', { name: 'Mute' });
        expect(styleOf(box, '').outline).toBeUndefined();

        act(() => box.focus());

        expect(styleOf(box, '')).toMatchObject({ outline: '1px solid var(--color-ring)', 'outline-offset': '2px' });
    });

    it.each(['checkbox', 'radio'] as const)('hands a %s back to the system under forced colours', (type) => {
        render(<DawCompactCheckbox type={type} defaultChecked aria-label="Mute" />);
        const box = screen.getByRole(type, { name: 'Mute' });

        expect(styleOf(box, '', FORCED_COLOURS)).toMatchObject({ appearance: 'auto', 'box-shadow': 'none' });
        expect(styleOf(box, '::after', FORCED_COLOURS).content).toBe('none');
    });
});
