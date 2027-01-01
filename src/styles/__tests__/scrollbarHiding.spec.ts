/**
 * Hiding one scroller's bar. main.css styles every element's scrollbar outside the cascade layers, which beats
 * any plain utility, so only an important one can take a bar away.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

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
const css = compiler.build(['scrollbar-none!']);

describe('hiding a scrollbar', () => {
    it('takes the bar away with a declaration the global scrollbar rule cannot beat', () => {
        expect(css).toMatch(/\.scrollbar-none\\! \{\s*scrollbar-width: none !important;\s*\}/u);
    });
});
