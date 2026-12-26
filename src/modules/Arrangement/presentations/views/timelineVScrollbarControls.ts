/** The keys and the drag of the timeline's vertical scrollbar. */

import { type KeyboardEvent, type PointerEvent } from 'react';

import { setTimelineVerticalScrollbarScrollY } from '../../useCases/setTimelineVerticalScrollbarScrollY';

const ARROW_STEP_PX = 40;

type ScrollRange = {
    scrollY: number;
    maxScrollY: number;
    viewportHeight: number;
};

function getKeyboardScrollY(key: string, { scrollY, maxScrollY, viewportHeight }: ScrollRange): number | null {
    switch (key) {
        case 'ArrowUp':
            return scrollY - ARROW_STEP_PX;
        case 'ArrowDown':
            return scrollY + ARROW_STEP_PX;
        case 'PageUp':
            return scrollY - viewportHeight;
        case 'PageDown':
            return scrollY + viewportHeight;
        case 'Home':
            return 0;
        case 'End':
            return maxScrollY;
        default:
            return null;
    }
}

/** A modified key, and any key the bar has no use for, goes on to the shortcuts. */
export function handleTimelineVScrollbarKeyDown(event: KeyboardEvent<HTMLDivElement>, range: ScrollRange): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    const scrollY = getKeyboardScrollY(event.key, range);
    if (scrollY === null) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setTimelineVerticalScrollbarScrollY({ scrollY });
}

type ScrollbarDragInput = {
    scrollY: number;
    maxScrollY: number;
    /** How far the thumb can move. */
    travel: number;
    onEnd: () => void;
};

/** Captures the pointer and follows it, writing once a frame. Returns what ends the drag early. */
export function beginTimelineVScrollbarDrag(
    event: PointerEvent<HTMLDivElement>,
    { scrollY, maxScrollY, travel, onEnd }: ScrollbarDragInput
): () => void {
    const thumb = event.currentTarget;
    const { pointerId, clientY: startClientY } = event;
    let pendingScrollY: number | null = null;
    let frame: number | null = null;

    const flush = (): void => {
        frame = null;
        if (pendingScrollY !== null) {
            setTimelineVerticalScrollbarScrollY({ scrollY: pendingScrollY });
            pendingScrollY = null;
        }
    };

    const move = (moved: globalThis.PointerEvent): void => {
        if (moved.pointerId !== pointerId) {
            return;
        }
        const scrolled = travel > 0 ? ((moved.clientY - startClientY) / travel) * maxScrollY : 0;
        pendingScrollY = scrollY + scrolled;
        frame ??= requestAnimationFrame(flush);
    };

    const end = (): void => {
        thumb.removeEventListener('pointermove', move);
        thumb.removeEventListener('pointerup', release);
        thumb.removeEventListener('pointercancel', release);
        thumb.removeEventListener('lostpointercapture', release);
        if (frame !== null) {
            cancelAnimationFrame(frame);
        }
        flush();
        onEnd();
    };

    function release(released: globalThis.PointerEvent): void {
        if (released.pointerId === pointerId) {
            end();
        }
    }

    thumb.setPointerCapture(pointerId);
    thumb.addEventListener('pointermove', move);
    thumb.addEventListener('pointerup', release);
    thumb.addEventListener('pointercancel', release);
    thumb.addEventListener('lostpointercapture', release);

    return end;
}
