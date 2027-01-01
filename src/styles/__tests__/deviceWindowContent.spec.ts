/**
 * The one way a device panel's content stands on its window's inner edge.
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
const css = compiler.build(['device-window-content', '[--device-window-width:100cqw]']);

/** The declarations of one emitted rule, on one line. */
function ruleBody(selector: RegExp): string {
    const rule = new RegExp(`${selector.source} \\{([^}]*)\\}`, 'u').exec(css)?.[1] ?? '';
    return rule.replaceAll(/\s+/gu, ' ').replaceAll('( ', '(').replaceAll(' )', ')').trim();
}

const content = ruleBody(/\.device-window-content/u);

describe('device-window-content', () => {
    it('pads the left by the edge, and nothing outside a device window', () => {
        expect(content).toContain('padding-left: var(--device-window-inset, 0px);');
    });

    it('pads the right by what the edge has left of the room to the border, from 1px up to the edge itself', () => {
        expect(content).toContain(
            'padding-right: min(var(--device-window-inset, 0px), max(1px, var(--device-window-inset, 0px) - (var(--device-window-width) - 100%)));'
        );
    });

    it('registers the window width as an inherited length, so inner containers do not change it', () => {
        expect(ruleBody(/@property --device-window-width/u)).toBe(
            "syntax: '<length>'; inherits: true; initial-value: 0px;"
        );
    });

    it('measures the window width where the body sets it', () => {
        expect(css).toContain('--device-window-width: 100cqw;');
    });
});
