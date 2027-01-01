import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

const surfaces = [
    ...['deep', 'base', 'default', 'plate-top', 'raised', 'overlay', 'dialog'].map((name) => `--surface-${name}`),
    '--color-bg-well',
    '--color-bg-tray',
    // The grounds of the timeline's lanes, which its vertical scrollbar lies over.
    '--color-timeline-lane',
    '--color-timeline-folder-row',
    '--color-timeline-folder-lane',
];

describe('global scrollbar thumb', () => {
    it.each(THEMES)('keeps the thumb just over 3:1 on every surface in the %s theme', (theme) => {
        const thumb = readThemeToken(theme, '--color-scrollbar-thumb');
        const ratios = surfaces.map((surface) => contrastRatio(thumb, readThemeToken(theme, surface)));

        // WCAG 1.4.11 asks for 3:1 on the surface a non-text control sits on. The ceiling keeps the thumb
        // quiet rather than a second control.
        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
        expect(Math.min(...ratios)).toBeLessThan(3.2);
    });
});
