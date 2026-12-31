import { describe, it, expect } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { CATEGORY_COLORS, CATEGORY_ICONS, PRESET_CATEGORIES } from '../sidebarConstants';

// The preset card fades from the raised surface to the base one, and takes the overlay one under the pointer.
const BADGE_SURFACES = ['--surface-raised', '--surface-base', '--surface-overlay'];

const TINTED_LABEL = /^bg-\[var\((--[\w-]+)\)\]\/\((--[\w-]+)\) text-\[var\((--[\w-]+)\)\]$/u;

/** The lowest contrast the badge's label has on its tint, over every surface of the card. */
function lowestBadgeRatio(theme: Theme, classNames: string): number {
    const match = TINTED_LABEL.exec(classNames);
    if (match === null) {
        throw new Error(`Not a label on a tint with a token strength: ${classNames}`);
    }
    const [, fillToken = '', shareToken = '', labelToken = ''] = match;
    const fill = readThemeToken(theme, fillToken);
    const share = Number.parseFloat(readThemeToken(theme, shareToken)) / 100;
    const label = readThemeToken(theme, labelToken);

    return Math.min(
        ...BADGE_SURFACES.map((surface) => contrastRatio(label, mix(fill, readThemeToken(theme, surface), share)))
    );
}

describe('sidebarConstants', () => {
    it.each(THEMES)('keeps every category badge label at 4.5:1 on its preset card in %s', (theme) => {
        const shortfalls = PRESET_CATEGORIES.flatMap((category) => {
            const ratio = lowestBadgeRatio(theme, CATEGORY_COLORS[category]);
            return ratio >= 4.5 ? [] : [`${category} ${ratio.toFixed(2)}`];
        });

        expect(shortfalls).toEqual([]);
    });

    it('should expose aligned category keys for icons and colors', () => {
        for (const category of PRESET_CATEGORIES) {
            expect(CATEGORY_ICONS[category]).toBeDefined();
            expect(CATEGORY_COLORS[category]).toMatch(/^bg-/);
        }
    });

    it('should use the same key set for categories, icons, and colors', () => {
        const fromList = [...PRESET_CATEGORIES].sort();
        const fromIcons = Object.keys(CATEGORY_ICONS).sort();
        const fromColors = Object.keys(CATEGORY_COLORS).sort();
        expect(fromIcons).toEqual(fromColors);
        expect(fromList).toEqual(fromIcons);
    });

    it('should map every category to a Lucide icon component', () => {
        for (const category of PRESET_CATEGORIES) {
            const Icon = CATEGORY_ICONS[category];
            expect(Icon).toBeTruthy();
            // Lucide exports may be `function` or `object` (e.g. forwardRef) depending on bundler/react version
            expect(['function', 'object']).toContain(typeof Icon);
        }
    });
});
