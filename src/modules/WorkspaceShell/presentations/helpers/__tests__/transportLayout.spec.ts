import { afterEach, describe, expect, it, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { SHELL_WINDOW_PADDING } from '#/utils/Layout/allocateMainFirstWidths';

import { readTransportLayout } from '../transportLayout';

/** The widest header that still draws the compact title grid, read from the shipped container query. */
const compactGridMaxWidth = (): number => {
    const compactGrid = stylesheetRules().filter(
        (rule) =>
            rule.selector === '.transport-bar__title-row' &&
            rule.declarations.some(
                ({ property, value }) =>
                    property === 'grid-template-columns' && value === 'minmax(0, 1fr) minmax(0, 2fr) auto'
            )
    );
    expect(compactGrid).toHaveLength(1);
    const query = /^@container \(max-width: (\d+)px\)$/u.exec(compactGrid[0]?.conditional.join(' ') ?? '');
    return Number(query?.[1]);
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('readTransportLayout', () => {
    it('leaves the wide layout at the window width where the header container turns its grid compact', () => {
        // The header is the window less the shell's margin on each side.
        const windowWidth = compactGridMaxWidth() + 2 * SHELL_WINDOW_PADDING;

        vi.stubGlobal('innerWidth', windowWidth);
        expect(readTransportLayout()).toBe('compact-title');

        vi.stubGlobal('innerWidth', windowWidth + 1);
        expect(readTransportLayout()).toBe('wide');
    });

    it.each([
        { width: 1180, layout: 'compact-title' },
        { width: 1179, layout: 'compact' },
        { width: 1000, layout: 'compact' },
        { width: 999, layout: 'narrow' },
    ])('reads $layout at $width wide', ({ width, layout }) => {
        vi.stubGlobal('innerWidth', width);
        expect(readTransportLayout()).toBe(layout);
    });
});
