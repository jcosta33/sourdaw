/**
 * The line round a group of keys that are one control, as Tailwind emits it: a real border, and key corners that
 * beat whatever radius a key gives itself.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { readStylesheet } from '../testing/readStylesheet';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
/** The radius classes a key may carry. */
const KEY_RADII = ['rounded-micro', 'rounded-sm', 'rounded-md', 'rounded-lg'];
const css = compiler.build([...KEY_GROUP_LINE_CLASS_NAME.split(' '), ...KEY_RADII]);

function positionOf(className: string): number {
    const position = css.indexOf(`.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)} {`);
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

describe('key group line', () => {
    it('is a 1px solid border in the resting edge colour, which forced colours draw by themselves', () => {
        expect(css).toMatch(/\.border \{\s*border-style: var\(--tw-border-style\);\s*border-width: 1px;\s*\}/u);
        expect(css).toMatch(/\.border-edge-sheet \{\s*border-color: var\(--color-edge-sheet\);\s*\}/u);
    });

    it('gives each key 3px corners from the group', () => {
        expect(css).toMatch(/:is\(\.\\\*\\:rounded-\\\[3px\\\] > \*\) \{\s*border-radius: 3px;\s*\}/u);
    });

    // Both selectors weigh one class, so the later rule wins, whatever order the classes are written in.
    it.each(KEY_RADII)('beats a key that carries %s', (radius) => {
        const groupRule = css.indexOf(':is(.\\*\\:rounded-\\[3px\\] > *)');

        expect(groupRule).toBeGreaterThan(positionOf(radius));
    });
});
