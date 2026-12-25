/**
 * An idle key is a flat face with a seam, a pressed one is the shared recess, and the lamp is drawn only
 * on a key that is on or off by itself.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const css = compiler.build(['daw-key', 'daw-key-hover', 'daw-key-on']);

function positionOf(className: string): number {
    const escaped = `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`;
    const literal = escaped.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const position = css.search(new RegExp(`${literal}(?=[\\s:\\[{)])`, 'u'));
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

/** The rule's declarations outside forced colours, and those inside when it has a forced-colours block. */
function ruleOf(className: string): { normal: string; forced: string | undefined } {
    const start = positionOf(className);
    const forcedBlock = /@media \(forced-colors: active\) \{([^{}]*)\}/u;
    let depth = 0;
    for (let index = css.indexOf('{', start); index < css.length; index += 1) {
        if (css[index] === '{') {
            depth += 1;
        } else if (css[index] === '}') {
            depth -= 1;
        }
        if (depth === 0) {
            const rule = css.slice(start, index + 1);
            return { normal: rule.replace(forcedBlock, ''), forced: forcedBlock.exec(rule)?.[1] };
        }
    }
    throw new Error(`The rule for ${className} does not close`);
}

/** The forced-colours declarations of a key that must have them: a missing block is a failure, not an empty one. */
function forcedBlockOf(className: string): string {
    const { forced } = ruleOf(className);
    if (forced === undefined) {
        throw new Error(`The rule for ${className} has no forced-colors block`);
    }
    return forced;
}

describe('flat keys', () => {
    it.each([
        ['daw-key', '--color-key-bottom'],
        ['daw-key-hover', '--color-key-hover-bottom'],
    ])('draws %s as a flat face with the seam and no border', (utility, face) => {
        const { normal } = ruleOf(utility);

        expect(normal).toContain(`background-color: var(${face});`);
        expect(normal).toContain('--tw-shadow: var(--shadow-seam);');
        expect(normal).not.toMatch(/gradient|border|light-edge/u);
    });

    it('gives an idle key a real border under forced colours', () => {
        expect(forcedBlockOf('daw-key')).toContain('border: 1px solid ButtonBorder;');
    });

    it.each(['daw-key-on'])('presses %s into the shared recess, with no border', (utility) => {
        const { normal } = ruleOf(utility);

        expect(normal).toContain('var(--color-recess-floor)');
        expect(normal).toContain('var(--shadow-recess)');
        expect(normal).not.toMatch(/border|light-edge|recess-cut/u);
    });

    // A radio, one of several, is matched by none of the lamp's selectors.
    it('draws the lamp only on a key that says by itself whether it is on', () => {
        const selectors = stylesheetRules()
            .map(({ selector }) => selector.replaceAll(/\s+/gu, ''))
            .filter((selector) => selector.includes('.daw-lamp'));

        expect(selectors).toEqual([
            ":is(.daw-lamp,.daw-lamp-over):is([aria-pressed],[role='switch'],[role='checkbox'])",
            ".daw-lamp-over:is([aria-pressed],[role='switch'],[role='checkbox'])",
            ":is(.daw-lamp,.daw-lamp-over):is([aria-pressed],[role='switch'],[role='checkbox'])::before",
            ":is(.daw-lamp,.daw-lamp-over):is([aria-pressed='true'],[role='switch'][aria-checked='true'],[role='checkbox'][aria-checked='true'])::before",
            ":is(.daw-lamp,.daw-lamp-over):is([aria-pressed],[role='switch'],[role='checkbox'])::before",
            ":is(.daw-lamp,.daw-lamp-over):is([aria-pressed='true'],[role='switch'][aria-checked='true'],[role='checkbox'][aria-checked='true'])::before",
        ]);
    });

    it.each([
        ['a radio', 'button', { role: 'radio', 'aria-checked': 'true' }, false],
        ['a tab', 'button', { role: 'tab', 'aria-selected': 'true' }, false],
        ['a plain button', 'button', {}, false],
        ['a key that only opens something', 'button', { 'aria-expanded': 'true' }, false],
        ['a key that can be pressed', 'button', { 'aria-pressed': 'false' }, true],
        ['a switch', 'button', { role: 'switch', 'aria-checked': 'true' }, true],
        ['a checkbox', 'button', { role: 'checkbox', 'aria-checked': 'false' }, true],
    ])('gives %s a lamp only if it says by itself whether it is on', (_, tag, attributes, lit) => {
        // The dot is the pseudo element. A rule for the key itself only makes room for it.
        const dotRules = stylesheetRules().filter(
            ({ selector, conditional }) => selector.endsWith('::before') && conditional.length === 0
        );
        const keySelectors = dotRules.map(({ selector }) => selector.replaceAll('::before', ''));
        const selectors = keySelectors.filter((selector) => selector.includes('.daw-lamp'));

        for (const lamp of ['daw-lamp', 'daw-lamp-over']) {
            const element = document.createElement(tag);
            element.className = lamp;
            for (const [name, value] of Object.entries(attributes)) {
                element.setAttribute(name, value);
            }

            expect(selectors.some((selector) => element.matches(selector))).toBe(lit);
        }
    });
});
