/**
 * The one way a device panel's own scroller clears its window's width handle.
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
const css = compiler.build(['device-window-scroller']);
const scroller = /\.device-window-scroller \{([^}]*)\}/u.exec(css)?.[1] ?? '';

describe('device-window-scroller', () => {
    it('leaves at the right what the window says is still to be left, and nothing outside a device window', () => {
        expect(scroller.trim()).toBe('margin-right: var(--device-window-scroll-room, 0px);');
    });
});
