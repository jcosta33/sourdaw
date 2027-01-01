/**
 * A focused resize handle under forced colours, which drop its ring. The handle also drops the browser's outline
 * in normal colours, so its forced outline has to be emitted after that rule.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { readStylesheet } from '../testing/readStylesheet';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
const handle = readFileSync(resolve(process.cwd(), 'src/components/ui/DragResizeHandle.tsx'), 'utf8');
const forced = handle.match(/forced-colors:focus-visible:[^\s']+/gu) ?? [];

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const css = compiler.build(['focus-visible:outline-none', ...forced]);

function positionOf(className: string): number {
    const position = css.indexOf(`.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}:focus-visible`);
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

const frame = readFileSync(
    resolve(process.cwd(), 'src/modules/WorkspaceShell/presentations/components/FloatingDevicePanel.tsx'),
    'utf8'
);
const frameForced = frame.match(/forced-colors:[\w:-]*border-(?:\[\w+\]|none|solid)/gu) ?? [];
const frameCss = compiler.build([...frameForced, 'border-transparent']);

describe("a device window's resize handle under forced colours", () => {
    it('has no border at rest, and a solid line when pointed at or dragged', () => {
        expect(frameForced).toEqual([
            'forced-colors:border-none',
            'forced-colors:hover:border-solid',
            'forced-colors:active:border-solid',
            'forced-colors:hover:border-[CanvasText]',
            'forced-colors:active:border-[CanvasText]',
        ]);
    });

    it('emits the style and colour of the lines after the resting rule, so they show', () => {
        const at = (selector: string): number => frameCss.indexOf(selector);
        const rest = at('.forced-colors\\:border-none');

        expect(rest).toBeGreaterThan(-1);
        expect(at('.forced-colors\\:hover\\:border-solid')).toBeGreaterThan(rest);
        expect(at('.forced-colors\\:active\\:border-solid')).toBeGreaterThan(rest);
        expect(at('.forced-colors\\:hover\\:border-\\[CanvasText\\]')).toBeGreaterThan(rest);
        expect(at('.forced-colors\\:active\\:border-\\[CanvasText\\]')).toBeGreaterThan(rest);
    });
});

describe('resize handle forced focus', () => {
    it('draws a solid 2px CanvasText outline inside the handle', () => {
        expect(forced).toEqual([
            'forced-colors:focus-visible:outline-solid',
            'forced-colors:focus-visible:outline-2',
            'forced-colors:focus-visible:-outline-offset-2',
            'forced-colors:focus-visible:outline-[CanvasText]',
        ]);
    });

    it.each(forced)('emits %s after the rule that drops the outline, so it wins', (className) => {
        expect(positionOf(className)).toBeGreaterThan(positionOf('focus-visible:outline-none'));
    });
});
