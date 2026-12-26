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
    it('leaves the wide layout at the window width where the header container turns its title row compact', () => {
        // The header is the window less the shell's margin on each side.
        const windowWidth = compactRowMaxWidth() + 2 * SHELL_WINDOW_PADDING;

        vi.stubGlobal('innerWidth', windowWidth);
        expect(readTransportLayout()).toBe('compact');

        vi.stubGlobal('innerWidth', windowWidth + 1);
        expect(readTransportLayout()).toBe('wide');
    });
});
