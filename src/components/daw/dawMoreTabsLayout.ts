export type MoreTabsLayoutInput = {
    /** Each tab's width, outer margins included, in the order the tabs are shown. */
    tabWidths: readonly number[];
    /** Space between neighbouring segments in the row, the "more" key included. */
    gap: number;
    availableWidth: number;
    /** Width of the "more" key, reserved only when some tab is hidden. */
    moreKeyWidth: number;
    /** Index of the selected tab, or -1 when none is selected. The selected tab is never hidden. */
    selectedIndex: number;
};

const sumWidths = (widths: readonly number[]): number => widths.reduce((total, width) => total + width, 0);

/**
 * Indexes of the tabs that do not fit, in their original order. Hides from the end, one shown tab at a
 * time, always the last shown tab that is not the selected one, until the row fits with the "more" key.
 */
export const computeHiddenTabIndexes = ({
    tabWidths,
    gap,
    availableWidth,
    moreKeyWidth,
    selectedIndex,
}: MoreTabsLayoutInput): number[] => {
    const allFitWidth = sumWidths(tabWidths) + gap * Math.max(tabWidths.length - 1, 0);
    if (allFitWidth <= availableWidth) {
        return [];
    }

    const shown = tabWidths.map(() => true);
    let shownWidth = sumWidths(tabWidths);
    let shownCount = tabWidths.length;
    // The key sits after the shown tabs, so each shown tab adds one gap before it.
    const rowWidth = (): number => shownWidth + moreKeyWidth + gap * shownCount;

    for (let index = tabWidths.length - 1; index >= 0 && rowWidth() > availableWidth; index -= 1) {
        if (index === selectedIndex) {
            continue;
        }
        shown[index] = false;
        shownWidth -= tabWidths[index] ?? 0;
        shownCount -= 1;
    }

    return shown.flatMap((isShown, index) => (isShown ? [] : [index]));
};
