/**
 * An idle key is a flat face with a seam, a pressed one is the shared recess, and one of several has no lamp.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

const radioDropsLamp = '[&[role=radio]]:bg-none';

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
    'daw-key',
    'daw-key-hover',
    'daw-key-on',
    'daw-key-on-line',
    'aria-checked:daw-key-on',
    'active:daw-key-on',
    radioDropsLamp,
]);

function positionOf(className: string): number {
    const escaped = `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`;
    const literal = escaped.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const position = css.search(new RegExp(`${literal}(?=[\\s:\\[{)])`, 'u'));
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

/** The rule's declarations outside forced colours, and those inside. */
function ruleOf(className: string): { normal: string; forced: string } {
    const start = positionOf(className);
    const forcedBlock = /@media \(forced-colors: active\) \{([^{}]*)\}/u;
    let depth = 0;
    for (let index = css.indexOf('{', start); index < css.length; index += 1) {
        depth += css[index] === '{' ? 1 : css[index] === '}' ? -1 : 0;
        if (depth === 0) {
            const rule = css.slice(start, index + 1);
            return { normal: rule.replace(forcedBlock, ''), forced: forcedBlock.exec(rule)?.[1] ?? '' };
        }
    }
    throw new Error(`The rule for ${className} does not close`);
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
        expect(ruleOf('daw-key').forced).toContain('border: 1px solid ButtonBorder;');
    });

    // A key with a lamp at its foot takes the recess without the haze that would lie over the lamp.
    it.each([
        ['daw-key-on', '--shadow-recess-lamp'],
        ['daw-key-on-line', '--shadow-recess'],
    ])('presses %s into the recess, with no border', (utility, shadow) => {
        const { normal } = ruleOf(utility);

        expect(normal).toContain('var(--color-recess-floor)');
        expect(normal).toContain(`var(${shadow})`);
        expect(normal).not.toMatch(/border|light-edge|recess-cut/u);
    });

    // It takes the images away, so it has to come after every rule that lists the lamp as one.
    it.each(['aria-checked:daw-key-on', 'active:daw-key-on'])('takes the lamp of %s off a radio', (lit) => {
        expect(positionOf(radioDropsLamp)).toBeGreaterThan(positionOf(lit));
    });
});
