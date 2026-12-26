import { afterEach, describe, expect, it, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { SHELL_WINDOW_PADDING } from '#/utils/Layout/allocateMainFirstWidths';

import { readTransportLayout } from '../transportLayout';

/** The widest header that still draws the compact title row, read from the shipped container query. */
const compactRowMaxWidth = (): number => {
    const compactRow = stylesheetRules().filter(
        (rule) =>
            rule.selector === '.transport-bar__title-prompt' &&
            rule.declarations.some(({ property, value }) => property === 'flex' && value === '1 1 0')
    );
    expect(compactRow).toHaveLength(1);
    const query = /^@container \(max-width: (\d+)px\)$/u.exec(compactRow[0]?.conditional.join(' ') ?? '');
    return Number(query?.[1]);
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('readTransportLayout', () => {
    it('leaves the command field centred from an 1180px window up', () => {
        // The header is the window less the shell's margin on each side.
        expect(compactRowMaxWidth() + 2 * SHELL_WINDOW_PADDING).toBe(1179);
    });

    it.each([
        { width: 1180, layout: 'wide' },
        { width: 1179, layout: 'compact' },
        { width: 1000, layout: 'compact' },
        { width: 999, layout: 'narrow' },
    ])('reads the $layout layout at a $width px window', ({ width, layout }) => {
        vi.stubGlobal('innerWidth', width);

        expect(readTransportLayout()).toBe(layout);
    });
});
