/**
 * Text weight follows the size as seen on screen: up to 13px is 500, 14 to 17px is 400, 18px and up is 300.
 * No class or state sets a weight of its own.
 *
 * This compiles `main.css` with the installed Tailwind and reads what it emits. jsdom does not resolve
 * `@layer` or `:where` in its cascade, so the cascade claims are asserted on the compiled selectors and their
 * layer, not on getComputedStyle.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

const css = compiler.build([
    'font-medium',
    'font-semibold',
    'font-bold',
    'text-xs',
    'text-sm',
    'text-base',
    'text-lg',
    'text-nano',
    'text-[10px]',
]);

// The rule body that a class selector opens, or undefined when Tailwind emitted no rule for it.
function ruleBodyFor(selector: string): string | undefined {
    const escaped = selector.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`\\.${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(css)?.[1];
}

// The value a custom property holds in the compiled sheet.
function declaredValue(property: string): string | undefined {
    const escaped = property.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`${escaped}:\\s*([^;}]+);`, 'u').exec(css)?.[1]?.trim();
}

// The weight a class's own rule ends up with, following each var() to its value. The rule reads
// `--tw-font-weight` first, which only a font-weight utility sets, and then the size's weight.
function weightOfClass(selector: string): string | undefined {
    const body = ruleBodyFor(selector);
    const reference = /font-weight:\s*var\(--tw-font-weight,\s*var\((--[\w-]+)\)\)/u.exec(body ?? '')?.[1];
    if (reference === undefined) {
        return undefined;
    }
    const value = declaredValue(reference);
    const next = /^var\((--[\w-]+)\)$/u.exec(value ?? '')?.[1];
    return next === undefined ? value : declaredValue(next);
}

describe('text weight utilities', () => {
    it.each(['font-medium', 'font-semibold', 'font-bold'])('emits no rule for %s', (utility) => {
        expect(ruleBodyFor(utility)).toBeUndefined();
    });

    it.each([
        ['text-xs', '500'],
        ['text-sm', '400'],
        ['text-base', '400'],
        ['text-lg', '300'],
        ['text-nano', '500'],
    ])('sets %s to weight %s from its size token', (utility, weight) => {
        expect(weightOfClass(utility)).toBe(weight);
    });

    it('gives the three weights their values', () => {
        expect(declaredValue('--text-weight-small')).toBe('500');
        expect(declaredValue('--text-weight-medium')).toBe('400');
        expect(declaredValue('--text-weight-large')).toBe('300');
    });
});

describe('arbitrary pixel sizes', () => {
    // The selector list holds parentheses of its own (`var(--text-nano)`), so it is read up to the `) {` that closes it.
    const sizeRuleSelector = /:where\(([\s\S]*?)\)\s*\{\s*font-weight:\s*var\(--text-weight-small\)/u.exec(css)?.[1];

    it('sets the small weight on each size up to 13px through a zero-specificity :where rule', () => {
        expect(sizeRuleSelector, 'no :where rule sets the small weight').toBeDefined();
        for (const size of [5, 6, 7, 8, 9, 10, 11, 12, 13]) {
            expect(sizeRuleSelector, `${size}px`).toContain(`[class*='text-[${size}px]']`);
        }
    });

    it('places that rule in the base layer, below utilities', () => {
        const whereRule = css.indexOf("[class*='text-[5px]']");
        const baseLayer = css.lastIndexOf('@layer base', whereRule);
        const utilitiesLayer = css.indexOf('@layer utilities', whereRule);

        expect(whereRule).toBeGreaterThanOrEqual(0);
        expect(baseLayer).toBeGreaterThanOrEqual(0);
        expect(utilitiesLayer).toBeGreaterThan(whereRule);
    });

    it('gives a 10px utility no weight of its own, so the rule supplies it', () => {
        expect(ruleBodyFor('text-[10px]')).toBeUndefined();
    });
});
