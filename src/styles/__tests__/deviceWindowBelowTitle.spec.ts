/**
 * The low device window, as Tailwind emits it: the area under the title row becomes the scroller.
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
const css = compiler.build(['device-window-below-title']);
const rule = css.slice(css.indexOf('.device-window-below-title {')).replaceAll(/\s+/gu, ' ');
/** Everything the rule says before its height query, and from the query on. */
const [tall = '', query = ''] = rule.split('} @container device-window (height < 238px)');
/** `main.css` writes whole selectors. Read the scroller's own as `&:has(...)`, and as `&` where it leads another. */
const scroller = '.device-window-below-title:has(> :first-child:not(:empty))';
const low = query.replaceAll(`${scroller} {`, '&:has(> :first-child:not(:empty)) {').replaceAll(scroller, '&');

describe('device-window-below-title', () => {
    it('is no box in a window 240px high or more, so nothing there moves', () => {
        expect(tall.trim()).toBe('.device-window-below-title { display: contents;');
    });

    it('scrolls under 240px, only where there is a tab row, and keeps the scroll from the timeline', () => {
        expect(low).toContain(
            '&:has(> :first-child:not(:empty)) { display: block; flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none !important;'
        );
    });

    it('makes the body as high as the area, less the room for the height handle', () => {
        expect(low).toContain('& > :last-child { height: calc(100% - 5px); }');
    });

    it("has a panel's scrollers hand wheel and touch on, over whatever contains them", () => {
        expect(low).toContain('& * { overscroll-behavior-y: auto !important; }');
    });
});
