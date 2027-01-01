import { describe, it, expect } from 'vitest';

import { selectorDeclaring } from '#/styles/testing/mainStylesheetRules';

import { TITLEBAR_NO_DRAG_SELECTOR } from '../titlebarDragRegion';

/**
 * Two selectors differing only in how the formatter wrapped them are the same
 * selector. Whitespace inside a list collapses; the descendant space between
 * compounds is meaning, so it survives.
 */
const canonical = (selector: string): string =>
    selector
        .replaceAll(/\s+/gu, ' ')
        .replaceAll(/\(\s/gu, '(')
        .replaceAll(/\s\)/gu, ')')
        .replaceAll(/\s*,\s*/gu, ', ')
        .trim();

describe('titlebar drag region', () => {
    it('keeps the stylesheet no-drag selector in sync with the double-click guard', () => {
        // CSS cannot import the double-click guard's selector, so the two copies are
        // compared here; drift would let a click start a window drag.
        expect(canonical(selectorDeclaring('app-region', 'no-drag'))).toBe(canonical(TITLEBAR_NO_DRAG_SELECTOR));
    });
});
