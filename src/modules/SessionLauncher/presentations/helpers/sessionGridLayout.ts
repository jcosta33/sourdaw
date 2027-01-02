export const SESSION_SCENE_RAIL_WIDTH_PX = 81;
export const SESSION_TRACK_HEAD_HEIGHT_PX = 30;

function axisScale(rectSize: number, offsetSize: number): number {
    if (offsetSize > 0 && rectSize > 0) {
        return rectSize / offsetSize;
    }
    return 1;
}

function scrollOffsetForEdge(itemStart: number, itemEnd: number, leadingInset: number, viewportSize: number): number {
    if (itemStart < leadingInset) {
        return itemStart - leadingInset;
    }
    if (itemEnd > viewportSize) {
        return Math.min(itemEnd - viewportSize, itemStart - leadingInset);
    }
    return 0;
}

/** Scrolls a focused Session slot clear of the sticky scene rail and track heads. */
export function scrollSessionSlotIntoView(scroller: HTMLElement | null, slot: HTMLElement): void {
    if (!scroller) {
        return;
    }

    const scrollerRect = scroller.getBoundingClientRect();
    const slotRect = slot.getBoundingClientRect();
    const scaleX = axisScale(scrollerRect.width, scroller.offsetWidth);
    const scaleY = axisScale(scrollerRect.height, scroller.offsetHeight);

    const slotLeft = (slotRect.left - scrollerRect.left) / scaleX - scroller.clientLeft;
    const slotRight = (slotRect.right - scrollerRect.left) / scaleX - scroller.clientLeft;
    const slotTop = (slotRect.top - scrollerRect.top) / scaleY - scroller.clientTop;
    const slotBottom = (slotRect.bottom - scrollerRect.top) / scaleY - scroller.clientTop;

    if (scroller.clientWidth > 0) {
        const deltaLeft = scrollOffsetForEdge(slotLeft, slotRight, SESSION_SCENE_RAIL_WIDTH_PX, scroller.clientWidth);
        if (deltaLeft !== 0) {
            scroller.scrollLeft += deltaLeft;
        }
    }

    if (scroller.clientHeight > 0) {
        const deltaTop = scrollOffsetForEdge(slotTop, slotBottom, SESSION_TRACK_HEAD_HEIGHT_PX, scroller.clientHeight);
        if (deltaTop !== 0) {
            scroller.scrollTop += deltaTop;
        }
    }
}
