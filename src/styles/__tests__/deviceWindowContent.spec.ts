/**
 * The one way a device panel's content stands on its window's inner edge.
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
const body = /\.device-window-content \{([^}]*)\}/u.exec(compiler.build(['device-window-content']))?.[1] ?? '';

describe('device-window-content', () => {
    it('pads the left by the edge, and nothing outside a device window', () => {
        expect(body).toContain('padding-left: var(--device-window-inset, 0px);');
    });

    it('pads the right by what the edge has left after the room the body already keeps, never under 1px', () => {
        expect(body).toContain(
            'padding-right: max(min(1px, var(--device-window-inset, 0px)), var(--device-window-inset, 0px) - (100cqw - 100%));'
        );
    });
});
