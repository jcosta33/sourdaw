/** Where a section's box is drawn in the arrangement bar. */

type SectionBoxView = { pixelsPerBeat: number; scrollX: number; viewWidth: number };

export type SectionBox = { left: number; width: number; isStartInView: boolean; isEndInView: boolean };

/** Null for a section outside the bar, which is culled unless it is kept. */
export function getSectionBox(
    span: { startBeat: number; endBeat: number },
    { pixelsPerBeat, scrollX, viewWidth }: SectionBoxView,
    isKept: boolean
): SectionBox | null {
    const left = span.startBeat * pixelsPerBeat - scrollX;
    const width = (span.endBeat - span.startBeat) * pixelsPerBeat;

    if (!isKept && (left + width < 0 || left > viewWidth)) {
        return null;
    }

    // The box ends with the view, so that the name's ellipsis is in sight; a section
    // that ends in view leaves one pixel free to part it from the next.
    const visibleLeft = Math.max(0, left);
    const endsInView = left + width <= viewWidth;
    const drawnWidth = endsInView ? Math.max(0, left + width - visibleLeft - 1) : Math.max(0, viewWidth - visibleLeft);

    return {
        left: visibleLeft,
        width: drawnWidth,
        isStartInView: left >= 0 && left <= viewWidth,
        isEndInView: left + width >= 0 && endsInView,
    };
}
