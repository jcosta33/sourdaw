/**
 * What an inline input draws while its value is invalid. jsdom loads no stylesheet, so this compiles the
 * input's own classes with the installed Tailwind and asks which of the emitted rules the element matches.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { createElement } from 'react';

import { render, screen } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { Input } from '#/components/ui/input';

import { shortfalls, tokenColor } from '../testing/controlSurfaces';
import { parseStylesheet } from '../testing/mainStylesheetRules';
import { readStylesheet } from '../testing/readStylesheet';
import { darkDeclarations, THEMES } from '../testing/themeTokens';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

/**
 * The values the element's classes give a property. A rule under a state outranks the resting one, so
 * the resting values count only when no state the element is in sets the property.
 */
function applied(element: Element, property: string): string[] {
    const classes = Array.from(element.classList);
    const resting = classes.map((className) => `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`);
    const matching = parseStylesheet(compiler.build(classes)).flatMap(({ selector, declarations }) => {
        const own = resting.find(
            (plain) => selector === plain || selector.startsWith(`${plain}:`) || selector.startsWith(`${plain}[`)
        );
        const values = declarations.filter((declaration) => declaration.property === property);
        if (own === undefined || values.length === 0 || !element.matches(selector)) {
            return [];
        }
        return values.map(({ value }) => ({ value, stated: selector !== own }));
    });
    const stated = matching.filter((match) => match.stated);
    return (stated.length > 0 ? stated : matching).map(({ value }) => value);
}

function inlineInput(invalid: boolean): HTMLElement {
    render(createElement(Input, { variant: 'inline', 'aria-label': 'Name', 'aria-invalid': invalid }));
    return screen.getByRole('textbox', { name: 'Name' });
}

const INVALID_LINE = 'var(--color-destructive)';
const SECOND_PIXEL = 'inset 0 -1px 0 var(--tw-shadow-color, var(--color-destructive))';

describe('the line under an inline input', () => {
    it('takes the focus colour on keyboard focus while the value is valid', () => {
        const input = inlineInput(false);
        input.focus();

        expect(applied(input, 'border-color')).toEqual(['var(--color-ring)']);
        expect(applied(input, '--tw-shadow')).toEqual([]);
    });

    it('is one red pixel while the value is invalid and the field is not focused', () => {
        const input = inlineInput(true);

        expect(applied(input, 'border-color')).toEqual([INVALID_LINE]);
        expect(applied(input, '--tw-shadow')).toEqual([]);
    });

    it('has only the invalid rule set its colour while the invalid field has focus', () => {
        const input = inlineInput(true);
        input.focus();

        // A second state rule would leave the colour to the order of the two in the stylesheet.
        expect(applied(input, 'border-color')).toEqual([INVALID_LINE]);
    });

    it('doubles without moving the text while the invalid field has focus', () => {
        const input = inlineInput(true);
        const restingWidth = applied(input, 'border-bottom-width');
        input.focus();

        expect(applied(input, '--tw-shadow')).toEqual([SECOND_PIXEL]);
        expect(applied(input, 'border-bottom-width')).toEqual(restingWidth);
    });
});

describe.each(THEMES)('the invalid inline line in %s', (theme) => {
    it('keeps 3:1 against every surface it can sit on', () => {
        const input = inlineInput(true);
        input.focus();
        const token = /^var\((--[\w-]+)\)$/u.exec(applied(input, 'border-color')[0] ?? '')?.[1];
        if (token === undefined) {
            throw new Error('The invalid line has no token colour');
        }
        const surfaces = Array.from(darkDeclarations.keys())
            .filter((name) => /^--(?:color-)?surface-/u.test(name))
            .map((surface) => tokenColor(theme, surface));

        expect(surfaces.map(({ name }) => name)).toContain('--color-surface-inset');
        expect(shortfalls(theme, tokenColor(theme, token), surfaces, 3)).toEqual([]);
    });
});
