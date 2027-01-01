import { describe, expect, it } from 'vitest';

import { computeHiddenTabIndexes } from '../dawMoreTabsLayout';

const layout = (overrides: Partial<Parameters<typeof computeHiddenTabIndexes>[0]>) =>
    computeHiddenTabIndexes({
        tabWidths: [100, 100, 100, 100],
        gap: 0,
        availableWidth: 400,
        moreKeyWidth: 60,
        selectedIndex: 0,
        ...overrides,
    });

describe('computeHiddenTabIndexes', () => {
    it('hides nothing when every tab and its gaps fit', () => {
        expect(layout({ availableWidth: 400 })).toEqual([]);
        expect(layout({ tabWidths: [100, 100], gap: 10, availableWidth: 210 })).toEqual([]);
    });

    it('reserves the more key and hides tabs from the end until the row fits', () => {
        // Four 100px tabs need 400, which is over 390; with the 60px key reserved, three tabs fit in 360.
        expect(layout({ availableWidth: 390, selectedIndex: 0 })).toEqual([3]);
    });

    it('keeps the selected tab in the row when it is among the last tabs', () => {
        // Hiding goes from the end past the selected tab: 3 stays, and 2 and 1 go to fit 300.
        expect(layout({ selectedIndex: 3, availableWidth: 300 })).toEqual([1, 2]);
        expect(layout({ selectedIndex: 2, availableWidth: 300 })).toEqual([1, 3]);
    });

    it('keeps hidden tabs in their original order', () => {
        expect(layout({ tabWidths: [50, 50, 50, 50, 50], selectedIndex: 1, availableWidth: 170 })).toEqual([2, 3, 4]);
    });

    it('counts the gap before the more key as well as between tabs', () => {
        // Two shown tabs with gaps need 100 + 10 + 100 + 10 (gap before the key) + 60 = 280 > 270.
        expect(layout({ tabWidths: [100, 100, 100], gap: 10, availableWidth: 270, selectedIndex: 0 })).toEqual([1, 2]);
    });

    it('shows only the selected tab when nothing else can fit', () => {
        expect(layout({ tabWidths: [100, 100, 100], availableWidth: 50, moreKeyWidth: 40, selectedIndex: 1 })).toEqual([
            0, 2,
        ]);
    });

    it('hides every tab but the selected one when the row is narrower than the key', () => {
        expect(layout({ tabWidths: [100, 100], availableWidth: 10, moreKeyWidth: 60, selectedIndex: 0 })).toEqual([1]);
    });

    it('shows everything when widths measure zero', () => {
        expect(layout({ tabWidths: [0, 0, 0], availableWidth: 0, moreKeyWidth: 0, selectedIndex: 2 })).toEqual([]);
    });
});
