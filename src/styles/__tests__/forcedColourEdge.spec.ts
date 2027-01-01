/**
 * The edge a filled shape keeps under forced colours, which drop its fill and its inset line.
 *
 * It rests on what Tailwind emits and in which order, so this compiles `main.css` with the installed Tailwind.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';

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

// The kit button drops its outline at rest and hides it on focus, and the edge and the box have to beat both.
const css = compiler.build([
    'outline-none',
    'focus-visible:outline-hidden',
    'focus-visible:daw-forced-focus',
    ...FILLED_SHAPE_EDGE_CLASS_NAME.split(' '),
]);

/** Where the rule for an escaped selector stands, and what it declares before anything nested in it. */
function ruleOf(selector: string): { position: number; body: string } {
    const position = css.indexOf(`${selector} {`);
    expect(position, selector).toBeGreaterThan(-1);
    return { position, body: css.slice(position, css.indexOf('}', position)) };
}

describe('forced colour edge', () => {
    it.each([
        ['.forced-colors\\:outline-1', 'outline-width: 1px'],
        ['.forced-colors\\:outline-solid', 'outline-style: solid'],
        ['.forced-colors\\:outline-\\[CanvasText\\]', 'outline-color: CanvasText'],
    ])('emits %s under forced colours, after the rule that drops the outline', (selector, declaration) => {
        const edge = ruleOf(selector);
        const forced = css.lastIndexOf('@media (forced-colors: active)', edge.position);

        expect(edge.body).toContain(declaration);
        expect(forced).toBeGreaterThan(ruleOf('.outline-none').position);
    });

    it('draws the box of a key that asks for it on focus alone inside its edge, after what hides an outline', () => {
        const box = ruleOf('.focus-visible\\:daw-forced-focus:focus-visible');
        const hidden = ruleOf('.focus-visible\\:outline-hidden:focus-visible');

        expect(css.slice(box.position, box.position + 200)).toContain('outline-offset: -2px');
        expect(box.position).toBeGreaterThan(hidden.position);
    });

    it('turns the edge into a dashed 2px box for keyboard focus, after what hides a focus outline', () => {
        const box = ruleOf('.forced-colors\\:focus-visible\\:daw-forced-focus:focus-visible');

        expect(box.body).toContain('outline: 2px dashed CanvasText');
        expect(box.position).toBeGreaterThan(ruleOf('.focus-visible\\:outline-hidden:focus-visible').position);
    });
});
