/**
 * Text weight follows the size as seen on screen: up to 13px is 500, 14 to 17px is 400, 18px and up is 300.
 * No class or state sets a weight of its own.
 *
 * This compiles the stylesheet with the installed Tailwind and reads what it emits. jsdom does not resolve
 * `@layer` or `:where` in its cascade, so the cascade claims are asserted on the compiled selectors and their
 * layer, not on getComputedStyle.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { textWeightForSizePx } from '#/utils/UI/canvasFont';

import { readStylesheet } from '../testing/readStylesheet';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
const tokensSource = readStylesheet('src/styles/tokens.css');

// Every `--text-<name>: <n>rem` size token, in source order. Weight variants (`--text-<name>--font-weight`) do not match.
const sizeTokens = Array.from(
    tokensSource.matchAll(/^\s*--text-(\w+):\s*([\d.]+)rem;/gmu),
    ([, name = '', rem = '']) => ({
        name,
        px: Number(rem) * 16,
    })
);

const compiler = await compile(readStylesheet('src/styles/main.css'), {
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
    ...sizeTokens.map(({ name }) => `text-${name}`),
]);

// The weight an on-screen size calls for: up to 13px is 500, 14 to 17px is 400, 18px and up is 300.
function weightForPx(px: number): string {
    if (px <= 13) {
        return '500';
    }
    if (px < 18) {
        return '400';
    }
    return '300';
}

function escapeRegExp(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// Tailwind writes a class selector with its special characters escaped, so `text-[10px]` appears as `text-\[10px\]`.
function cssEscape(className: string): string {
    return className.replaceAll(/[^\w-]/gu, '\\$&');
}

// The rule body that a class selector opens, or undefined when Tailwind emitted no rule for it.
function ruleBodyFor(className: string): string | undefined {
    const selector = escapeRegExp(`.${cssEscape(className)}`);
    return new RegExp(`${selector}\\s*\\{([^}]*)\\}`, 'u').exec(css)?.[1];
}

// The value a custom property holds in the compiled sheet.
function declaredValue(property: string): string | undefined {
    const escaped = escapeRegExp(property);
    return new RegExp(`${escaped}:\\s*([^;}]+);`, 'u').exec(css)?.[1]?.trim();
}

// The weight a class's own rule ends up with, following each var() to its value. The rule reads
// `--tw-font-weight` first, which only a font-weight utility sets, and then the size's weight.
function weightOfClass(className: string): string | undefined {
    const body = ruleBodyFor(className);
    const reference = /font-weight:\s*var\(--tw-font-weight,\s*var\((--[\w-]+)\)\)/u.exec(body ?? '')?.[1];
    if (reference === undefined) {
        return undefined;
    }
    const value = declaredValue(reference);
    const next = /^var\((--[\w-]+)\)$/u.exec(value ?? '')?.[1];
    return next === undefined ? value : declaredValue(next);
}

// The name of the innermost `@layer` block around an index of the compiled sheet. It walks the braces before the
// index: a block opened after `@layer <name>` is named by it, and blocks of any other kind are skipped.
function innermostLayerAt(index: number): string | undefined {
    const openBlocks: (string | undefined)[] = [];
    let headerStart = 0;
    for (let position = 0; position < index; position += 1) {
        const character = css[position];
        if (character === '{') {
            const header = css.slice(headerStart, position);
            openBlocks.push(/@layer\s+([\w-]+)\s*$/u.exec(header)?.[1]);
            headerStart = position + 1;
        } else if (character === '}') {
            openBlocks.pop();
            headerStart = position + 1;
        } else if (character === ';') {
            headerStart = position + 1;
        }
    }
    return [...openBlocks].reverse().find((layer) => layer !== undefined);
}

describe('text weight utilities', () => {
    it.each<string>(['font-medium', 'font-semibold', 'font-bold'])('emits no rule for %s', (utility) => {
        expect(ruleBodyFor(utility)).toBeUndefined();
    });

    it.each<[string, string]>([
        ['text-xs', '500'],
        ['text-sm', '400'],
        ['text-base', '400'],
        ['text-lg', '300'],
        ['text-nano', '500'],
    ])('sets %s to weight %s from its size token', (utility, weight) => {
        expect(weightOfClass(utility)).toBe(weight);
    });

    it('gives the three weights their values', () => {
        expect(declaredValue('--weight-small')).toBe('500');
        expect(declaredValue('--weight-medium')).toBe('400');
        expect(declaredValue('--weight-large')).toBe('300');
    });
});

describe('every size token', () => {
    it('reads the size tokens from tokens.css', () => {
        expect(sizeTokens.length).toBeGreaterThan(0);
    });

    it.each(sizeTokens)('sets text-$name to the weight its $px px calls for', ({ name, px }) => {
        expect(weightOfClass(`text-${name}`)).toBe(weightForPx(px));
    });
});

describe('arbitrary pixel sizes', () => {
    // The selector list holds parentheses of its own (`var(--text-nano)`), so it is read up to the `) {` that closes it.
    // A selector list has no braces, so the match cannot run past the start of an earlier rule.
    const whereRule = /:where\(([^{]*?)\)\s*\{\s*font-weight:\s*var\(--weight-small\)/u.exec(css);
    const sizeRuleSelector = whereRule?.[1] ?? '';

    it('sets the small weight on each size up to 13px through a zero-specificity :where rule', () => {
        expect(whereRule, 'no :where rule sets the small weight').toBeDefined();
        for (const size of [5, 6, 7, 8, 9, 10, 11, 12, 13]) {
            expect(sizeRuleSelector, `${size}px`).toContain(`[class*='text-[${size}px]']`);
        }
    });

    it('lists the nano and metadata token sizes in that rule', () => {
        expect(sizeRuleSelector).toContain("[class*='text-[length:var(--text-nano)]']");
        expect(sizeRuleSelector).toContain("[class*='text-[length:var(--text-metadata)]']");
    });

    it('lists no size of 14px or more in that rule', () => {
        const pixelSizes = Array.from(sizeRuleSelector.matchAll(/text-\[(\d+)px\]/gu), ([, px = '']) => Number(px));
        const tokenNames = Array.from(
            sizeRuleSelector.matchAll(/text-\[length:var\(--text-(\w+)\)\]/gu),
            ([, name = '']) => name
        );
        const tokenSizes = tokenNames.map((name) => sizeTokens.find((token) => token.name === name)?.px);

        expect(pixelSizes.filter((px) => px >= 14)).toEqual([]);
        expect(tokenSizes.filter((px) => px === undefined || px >= 14)).toEqual([]);
    });

    it('places that rule in the base layer, below utilities', () => {
        const ruleIndex = whereRule?.index ?? -1;
        const utilitiesLayer = css.indexOf('@layer utilities', ruleIndex);

        expect(ruleIndex).toBeGreaterThanOrEqual(0);
        expect(innermostLayerAt(ruleIndex)).toBe('base');
        expect(utilitiesLayer).toBeGreaterThan(ruleIndex);
    });

    it('gives a 10px utility no weight of its own, so the rule supplies it', () => {
        const body = ruleBodyFor('text-[10px]');

        expect(body, 'no rule for text-[10px]').toBeDefined();
        expect(body).not.toContain('font-weight');
    });
});

// The tier boundaries and the sizes either side of them, which no size token covers.
const tierBoundarySizesPx = [13, 14, 17, 18];

// The weight the stylesheet's tiers give an on-screen size, read from the --weight-* values it declares.
function stylesheetWeightForPx(px: number): number {
    if (px <= 13) {
        return Number(declaredValue('--weight-small'));
    }
    if (px < 18) {
        return Number(declaredValue('--weight-medium'));
    }
    return Number(declaredValue('--weight-large'));
}

describe('canvas text weight agrees with the stylesheet', () => {
    it.each(sizeTokens)('gives canvas text at $px px (--text-$name) the weight the stylesheet sets', ({ name, px }) => {
        expect(textWeightForSizePx(px)).toBe(Number(weightOfClass(`text-${name}`)));
    });

    it.each(tierBoundarySizesPx)('gives canvas text at %i px the weight of its stylesheet tier', (px) => {
        expect(textWeightForSizePx(px)).toBe(stylesheetWeightForPx(px));
    });
});
